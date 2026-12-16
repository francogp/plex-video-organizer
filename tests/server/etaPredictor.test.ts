import { describe, expect, it } from 'vite-plus/test';

import { buildEtaAttemptTaskId, buildEtaStageId, buildEtaStepId } from '../../src/domain/eta.ts';
import { asItemId } from '../../src/domain/types.ts';
import { EtaPredictor } from '../../src/server/services/etaPredictor.ts';
import { runEtaTrackedPool } from '../../src/server/services/etaSlotSupervisor.ts';
import { openScanCacheDb } from '../../src/server/services/scanCacheDb.ts';

describe('server/etaPredictor', () => {
  it('resolves explicit SERVER_ID or deterministic hw fingerprint', () => {
    expect(new EtaPredictor({ serverId: '  nas-main  ' }).hostKey).toBe('env:nas-main');
    const hw1 = new EtaPredictor({}).hostKey;
    const hw2 = new EtaPredictor({ serverId: '   ' }).hostKey;
    expect(hw1).toMatch(/^hw:[a-f0-9]{16}$/);
    expect(hw1).toBe(hw2);
  });

  it('persists eta_samples in ScanCacheDb with host isolation and max-per-key pruning', async () => {
    const db = await openScanCacheDb('', ':memory:');
    try {
      const now = 1_700_000_000_000;
      db.recordEtaSamplesBatch(
        [
          {
            hostKey: 'env:nas',
            workType: 'loudnorm_p1',
            profile: 'stereo',
            throughput: 1.2,
            workUnits: 120,
            durationMs: 100_000,
            createdAt: now
          },
          {
            hostKey: 'env:nas',
            workType: 'loudnorm_p1',
            profile: 'stereo',
            throughput: 1.4,
            workUnits: 140,
            durationMs: 100_000,
            createdAt: now
          },
          {
            hostKey: 'env:nas',
            workType: 'loudnorm_p1',
            profile: 'stereo',
            throughput: 1.6,
            workUnits: 160,
            durationMs: 100_000,
            createdAt: now
          },
          {
            hostKey: 'env:win-dev',
            workType: 'loudnorm_p1',
            profile: 'stereo',
            throughput: 15,
            workUnits: 150,
            durationMs: 10_000,
            createdAt: now
          },
          // Invalid sample rejected silently
          {
            hostKey: 'env:nas',
            workType: 'loudnorm_p1',
            profile: 'stereo',
            throughput: 0,
            workUnits: 10,
            durationMs: 10,
            createdAt: now
          }
        ],
        2,
        10_000,
        now
      );

      // Pruned to newest 2 for env:nas, and isolated from env:win-dev
      expect(db.getEtaSamples('env:nas', 'loudnorm_p1', 'stereo')).toEqual([1.6, 1.4]);
      expect(db.getEtaSamples('env:win-dev', 'loudnorm_p1', 'stereo')).toEqual([15]);

      // Orphan TTL prunes samples older than orphanTtlMs
      db.recordEtaSamplesBatch(
        [
          {
            hostKey: 'env:nas',
            workType: 'loudnorm_p1',
            profile: 'stereo',
            throughput: 2.0,
            workUnits: 100,
            durationMs: 50_000,
            createdAt: now + 20_000
          }
        ],
        10,
        5_000,
        now + 20_000
      );
      expect(db.getEtaSamples('env:nas', 'loudnorm_p1', 'stereo')).toEqual([2.0]);
      expect(db.getEtaSamples('env:win-dev', 'loudnorm_p1', 'stereo')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('tracks cold-start, warm live speed, in-flight deltas, skipTask, and batched flush', async () => {
    const db = await openScanCacheDb('', ':memory:');
    try {
      let clockMs = 1_000;
      const predictor = new EtaPredictor({
        db,
        serverId: 'nas-test',
        now: () => clockMs
      });

      predictor.initStageInventory('loudnorm_p1', [{ profile: 'stereo', units: 200 }], 1);
      predictor.initStageInventory('finalize_io', [{ profile: 'default', units: 1000 }], 1);
      expect(predictor.hasColdStartBuckets()).toBe(true);
      // Unified computeQueueEta projects cold-default ETA under 'calibrating'
      expect(predictor.getEstimate()).toMatchObject({
        etaState: 'calibrating',
        weightedFraction: 0
      });
      expect(predictor.getEstimate().etaSeconds).toBe(80);

      // Pending followup stage hides global numeric ETA while preserving slot simulation
      predictor.markStagePending('scan_probe');
      expect(predictor.getEstimate()).toMatchObject({
        etaSeconds: undefined,
        etaState: 'calibrating'
      });
      predictor.initStageInventory('scan_probe', [], 1);

      // Start task 1 (total 100s audio)
      predictor.setActiveStage('loudnorm_p1');
      predictor.startTask('t1', 'loudnorm_p1', 'stereo', 100, { trackCount: 1 });
      // Before warm-up (<5s outTime and <2s elapsed): stays calibrating
      clockMs += 1_000;
      predictor.recordTaskProgress('t1', 2, 10, 2);
      expect(predictor.getEstimate().etaState).toBe('calibrating');

      // After warm-up -> live blended ETA (remaining in loudnorm_p1: 200 - 20 = 180s at 2x => 90s)
      clockMs += 9_000;
      predictor.recordTaskProgress('t1', 20, 2, 20);
      expect(predictor.getEstimate()).toMatchObject({ etaSeconds: 90, etaState: 'live_blended' });

      // Concurrent startTask on a downstream stage must not overwrite activeWorkType
      predictor.startTask('m1', 'finalize_io', 'default', 1000);
      expect(predictor.getEstimate()).toMatchObject({ etaSeconds: 90, etaState: 'live_blended' });

      // Reconciling stage dynamically adjusts pending units
      predictor.reconcileStage('loudnorm_p1', [{ profile: 'stereo', units: 260, taskCount: 2 }], 1);
      expect(predictor.getEstimate()).toMatchObject({ etaSeconds: 120, etaState: 'live_blended' });
      predictor.reconcileStage('loudnorm_p1', [{ profile: 'stereo', units: 200, taskCount: 2 }], 1);

      // Complete task 1 at 50_000ms total -> rate = 100 / 50 = 2
      clockMs += 40_000;
      predictor.completeTask('t1');
      // Idempotent second call is ignored
      predictor.completeTask('t1');

      // Skip task 2 (100 units) without recording a sample
      predictor.startTask('t2', 'loudnorm_p1', 'stereo', 100, { trackCount: 1 });
      clockMs += 1_000;
      predictor.skipTask('t2');
      // Remaining in loudnorm_p1 is now 0; only finalize_io cold default remains (<50% or tiny)
      expect(predictor.getEstimate().weightedFraction).toBeCloseTo(1, 2);

      predictor.flush();
      expect(db.getEtaSamples('env:nas-test', 'loudnorm_p1', 'stereo')).toEqual([2]);
      expect(db.getEtaSamples('env:nas-test', 'finalize_io', 'default')).toEqual([]);
      expect(db.getAllEtaSamplesForHost('env:nas-test')).toEqual([
        { workType: 'loudnorm_p1', profile: 'stereo', samples: [2] }
      ]);

      // Also verify scanning simulation snapshot builds EtaStageId slots cleanly
      const scanSnap = predictor.getSimulationSnapshot('scanning', 1_700_000_000_000);
      expect(scanSnap.mode).toBe('scanning');
      expect(scanSnap.hostKey).toBe('env:nas-test');
      const stageIds = scanSnap.slots.flatMap((s) => s.items.map((it) => it.itemId));
      expect(stageIds).toContain(buildEtaStageId('finalize_io', 'default'));

      // New predictor on same DB reports loaded baseline counts
      const warmPredictor = new EtaPredictor({ db, serverId: 'nas-test' });
      warmPredictor.initStageInventory('loudnorm_p1', [{ profile: 'stereo', units: 100 }], 1);
      expect(warmPredictor.getBaselineSummary()).toEqual({
        hostKey: 'env:nas-test',
        coldStart: false,
        loadedBuckets: 1,
        totalBaselineSamples: 1
      });
    } finally {
      db.close();
    }
  });

  it('simulates full queue plans, multi-track step binding, retries, and snapshots', async () => {
    const db = await openScanCacheDb('', ':memory:');
    try {
      db.recordEtaSamplesBatch([
        {
          hostKey: 'env:sim-nas',
          workType: 'loudnorm_p1',
          profile: 'surround',
          throughput: 1,
          workUnits: 100,
          durationMs: 100_000
        },
        {
          hostKey: 'env:sim-nas',
          workType: 'remux_loudnorm',
          profile: 'surround',
          throughput: 2,
          workUnits: 200,
          durationMs: 100_000
        },
        {
          hostKey: 'env:sim-nas',
          workType: 'finalize_io',
          profile: 'default',
          throughput: 1000,
          workUnits: 10_000,
          durationMs: 10_000
        }
      ]);

      const item1 = asItemId('i1');
      const item2 = asItemId('i2');
      let nowMs = 10_000;
      const predictor = new EtaPredictor({ db, serverId: 'sim-nas', now: () => nowMs });
      predictor.initQueuePlan(
        [
          {
            itemId: item1,
            fileName: 'Ep1.mkv',
            steps: [
              {
                stepId: buildEtaStepId('p1', item1),
                workType: 'loudnorm_p1',
                profile: 'surround',
                totalUnits: 200,
                parallelTracks: 2
              },
              {
                stepId: buildEtaStepId('remux', item1),
                workType: 'remux_loudnorm',
                profile: 'surround',
                totalUnits: 200
              },
              {
                stepId: buildEtaStepId('finalize', item1),
                workType: 'finalize_io',
                profile: 'default',
                totalUnits: 5000
              }
            ]
          },
          {
            itemId: item2,
            fileName: 'Movie.mkv',
            steps: [
              {
                stepId: buildEtaStepId('remux', item2),
                workType: 'remux_peak_gain',
                profile: 'stereo',
                totalUnits: 300
              },
              {
                stepId: buildEtaStepId('finalize', item2),
                workType: 'finalize_io',
                profile: 'default',
                totalUnits: 5000
              }
            ]
          }
        ],
        2
      );

      const initialEst = predictor.getEstimate();
      expect(initialEst.etaState).toBe('estimated');
      expect(initialEst.etaSeconds).toBeGreaterThan(200);
      expect(initialEst.weightedFraction).toBe(0);

      const p1Attempt1 = buildEtaAttemptTaskId('p1', item1, 1, 0);
      predictor.startTask(
        p1Attempt1,
        'loudnorm_p1',
        'surround',
        100,
        { mediaDurationSec: 100, trackCount: 1 },
        { itemId: item1, stepId: buildEtaStepId('p1', item1), slot: 0 }
      );
      nowMs += 50_000;
      predictor.recordTaskProgress(p1Attempt1, 50, 1, 50);

      const snap = predictor.getSimulationSnapshot('processing', 1_700_000_000_000);
      expect(snap.mode).toBe('processing');
      expect(snap.workerCount).toBe(2);
      expect(snap.slots[0]?.items[0]?.status).toBe('active');
      expect(snap.etaState).toBe('live_blended');
      expect(snap.weightedFraction).toBeGreaterThan(0);

      predictor.completeTask(p1Attempt1);
      predictor.resetItemForRetry(item1);
      // After retry reset, Attempt 2 must re-bind slot, track in-flight progress, and progress through remux & finalize_io
      const p1Attempt2 = buildEtaAttemptTaskId('p1', item1, 2, 0);
      predictor.startTask(
        p1Attempt2,
        'loudnorm_p1',
        'surround',
        200,
        { mediaDurationSec: 200, trackCount: 1 },
        { itemId: item1, stepId: buildEtaStepId('p1', item1), slot: 1 }
      );
      predictor.recordTaskProgress(p1Attempt2, 100, 2, 100);
      const retrySnap = predictor.getSimulationSnapshot('processing', 1_700_000_010_000);
      expect(retrySnap.slots[1]?.items.some((item) => item.itemId === item1)).toBe(true);
      predictor.completeTask(p1Attempt2);

      const remuxAttempt2 = buildEtaAttemptTaskId('remux', item1, 2);
      predictor.startTask(
        remuxAttempt2,
        'remux_loudnorm',
        'surround',
        200,
        { mediaDurationSec: 200, trackCount: 1 },
        { itemId: item1, stepId: buildEtaStepId('remux', item1), slot: 1 }
      );
      predictor.recordTaskProgress(remuxAttempt2, 100, 2, 100);
      const remuxLiveSnap = predictor.getSimulationSnapshot('processing', 1_700_000_020_000);
      const item1RemuxStep = remuxLiveSnap.slots[1]?.items
        .find((it) => it.itemId === item1)
        ?.steps.find((st) => st.workType === 'remux_loudnorm');
      expect(item1RemuxStep?.completedUnits).toBe(100);
      predictor.completeTask(remuxAttempt2);

      const finalizeAttempt2 = buildEtaAttemptTaskId('finalize', item1, 2);
      predictor.startTask(
        finalizeAttempt2,
        'finalize_io',
        'default',
        5000,
        { itemSizeBytes: 5000 },
        { itemId: item1, stepId: buildEtaStepId('finalize', item1), slot: 1 }
      );
      predictor.recordTaskProgress(finalizeAttempt2, 2500);
      const finalizeLiveSnap = predictor.getSimulationSnapshot('processing', 1_700_000_025_000);
      const item1FinalizeStep = finalizeLiveSnap.slots[1]?.items
        .find((it) => it.itemId === item1)
        ?.steps.find((st) => st.workType === 'finalize_io');
      expect(item1FinalizeStep?.completedUnits).toBe(2500);

      // Skipping an item with active in-flight tasks drops its active units cleanly
      const remuxItem2 = buildEtaAttemptTaskId('remux', item2, 1);
      predictor.startTask(
        remuxItem2,
        'remux_peak_gain',
        'stereo',
        300,
        { mediaDurationSec: 300, trackCount: 1 },
        { itemId: item2, stepId: buildEtaStepId('remux', item2), slot: 0 }
      );
      predictor.recordTaskProgress(remuxItem2, 150, 2, 150);
      predictor.markItemSkipped(item2);
      predictor.markItemCompleted(item1);
      expect(predictor.getEstimate().etaSeconds).toBe(0);
    } finally {
      db.close();
    }
  });

  it('distributes mixed-profile active-stage slices across worker slots in stage simulation mode', async () => {
    const db = await openScanCacheDb('', ':memory:');
    try {
      const predictor = new EtaPredictor({ db, serverId: 'stage-slots' });
      predictor.initStageInventory(
        'volumedetect',
        [
          { profile: 'mono', units: 100, taskCount: 1 },
          { profile: 'stereo', units: 200, taskCount: 1 },
          { profile: 'surround', units: 300, taskCount: 1 }
        ],
        3
      );
      predictor.setActiveStage('volumedetect');
      predictor.startTask('vd:surround:1', 'volumedetect', 'surround', 300);

      const snap3 = predictor.getSimulationSnapshot('scanning', 1_700_000_030_000);
      expect(snap3.workerCount).toBe(3);
      expect(snap3.slots).toHaveLength(3);
      expect(snap3.slots.every((slot) => slot.items.length === 1)).toBe(true);
      expect(
        snap3.slots.every((slot) => slot.items.every((item) => item.status === 'active'))
      ).toBe(true);

      // When active slices exceed workerCount, only workerCount slots run 'active' items and overflow slices queue as 'pending'
      const predictor2 = new EtaPredictor({ db, serverId: 'stage-slots-overflow' });
      predictor2.initStageInventory(
        'volumedetect',
        [
          { profile: 'mono', units: 100, taskCount: 1 },
          { profile: 'stereo', units: 200, taskCount: 1 },
          { profile: 'surround', units: 300, taskCount: 1 }
        ],
        2
      );
      predictor2.setActiveStage('volumedetect');
      predictor2.startTask('vd:surround:1', 'volumedetect', 'surround', 300);

      const snap2 = predictor2.getSimulationSnapshot('scanning', 1_700_000_030_000);
      expect(snap2.workerCount).toBe(2);
      expect(snap2.slots).toHaveLength(2);
      const activeItems = snap2.slots.flatMap((slot) =>
        slot.items.filter((item) => item.status === 'active')
      );
      const pendingItems = snap2.slots.flatMap((slot) =>
        slot.items.filter((item) => item.status === 'pending')
      );
      expect(activeItems).toHaveLength(2);
      expect(pendingItems).toHaveLength(1);
      expect(snap2.slots.every((slot) => slot.items.length >= 1)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('restores bucket accounting cleanly on resetItemForRetry and clears unstarted steps on markItemSkipped', async () => {
    const db = await openScanCacheDb('', ':memory:');
    try {
      db.recordEtaSamplesBatch([
        {
          hostKey: 'env:retry-nas',
          workType: 'loudnorm_p1',
          profile: 'surround',
          throughput: 1,
          workUnits: 100,
          durationMs: 100_000
        },
        {
          hostKey: 'env:retry-nas',
          workType: 'remux_loudnorm',
          profile: 'surround',
          throughput: 1,
          workUnits: 100,
          durationMs: 100_000
        }
      ]);

      const item1 = asItemId('retry-1');
      const item2 = asItemId('skip-2');
      let nowMs = 1_000;
      const predictor = new EtaPredictor({ db, serverId: 'retry-nas', now: () => nowMs });
      predictor.initQueuePlan(
        [
          {
            itemId: item1,
            fileName: 'Ep1.mkv',
            steps: [
              {
                stepId: buildEtaStepId('p1', item1),
                workType: 'loudnorm_p1',
                profile: 'surround',
                totalUnits: 100
              },
              {
                stepId: buildEtaStepId('remux', item1),
                workType: 'remux_loudnorm',
                profile: 'surround',
                totalUnits: 100
              },
              {
                stepId: buildEtaStepId('finalize', item1),
                workType: 'finalize_io',
                profile: 'default',
                totalUnits: 5000
              }
            ]
          },
          {
            itemId: item2,
            fileName: 'Ep2.mkv',
            steps: [
              {
                stepId: buildEtaStepId('remux', item2),
                workType: 'remux_peak_gain',
                profile: 'stereo',
                totalUnits: 200
              },
              {
                stepId: buildEtaStepId('finalize', item2),
                workType: 'finalize_io',
                profile: 'default',
                totalUnits: 5000
              }
            ]
          }
        ],
        2
      );

      // Attempt 1: Pass 1 succeeds at 1x, Remux starts and fails -> skipTask -> resetItemForRetry
      const p1Attempt1 = buildEtaAttemptTaskId('p1', item1, 1, 0);
      predictor.startTask(
        p1Attempt1,
        'loudnorm_p1',
        'surround',
        100,
        { mediaDurationSec: 100, trackCount: 1 },
        { itemId: item1, stepId: buildEtaStepId('p1', item1), slot: 0 }
      );
      nowMs += 100_000;
      predictor.completeTask(p1Attempt1);

      const remuxAttempt1 = buildEtaAttemptTaskId('remux', item1, 1);
      predictor.startTask(
        remuxAttempt1,
        'remux_loudnorm',
        'surround',
        100,
        { mediaDurationSec: 100, trackCount: 1 },
        { itemId: item1, stepId: buildEtaStepId('remux', item1), slot: 0 }
      );
      nowMs += 5_000;
      predictor.skipTask(remuxAttempt1);
      predictor.resetItemForRetry(item1);

      // Attempt 2: Pass 1 pace EMA(1, 3): prevPace=1, samplePace=1/3 => nextPace=0.8 => liveRate=1.25.
      // Attempt 1 completed 1 loudnorm_p1 task (completedLiveSamples=1) => w = 1/(1+3) = 0.25 => pace = 0.25/1.25 + 0.75/1 = 0.95 => rate ~ 1.0526
      const p1Attempt2 = buildEtaAttemptTaskId('p1', item1, 2, 0);
      predictor.startTask(
        p1Attempt2,
        'loudnorm_p1',
        'surround',
        100,
        { mediaDurationSec: 100, trackCount: 1 },
        { itemId: item1, stepId: buildEtaStepId('p1', item1), slot: 1 }
      );
      nowMs += 10_000;
      predictor.recordTaskProgress(p1Attempt2, 50, 3, 50);
      const midP1Snap = predictor.getSimulationSnapshot('processing', 1_700_000_040_000);
      const p1Diag = midP1Snap.rates.find(
        (r) => r.workType === 'loudnorm_p1' && r.profile === 'surround'
      );
      expect(p1Diag?.effectiveRate).toBeCloseTo(1 / 0.95, 2);
      nowMs += 40_000;
      predictor.completeTask(p1Attempt2);

      // Attempt 2 Remux: liveRate=3, in-flight w=0.125 => pace = 0.125/3 + 0.875/1 = 0.91667 => rate ~ 1.0909
      const remuxAttempt2 = buildEtaAttemptTaskId('remux', item1, 2);
      predictor.startTask(
        remuxAttempt2,
        'remux_loudnorm',
        'surround',
        100,
        { mediaDurationSec: 100, trackCount: 1 },
        { itemId: item1, stepId: buildEtaStepId('remux', item1), slot: 1 }
      );
      nowMs += 10_000;
      predictor.recordTaskProgress(remuxAttempt2, 50, 3, 50);
      const midRemuxSnap = predictor.getSimulationSnapshot('processing', 1_700_000_050_000);
      const remuxDiag = midRemuxSnap.rates.find(
        (r) => r.workType === 'remux_loudnorm' && r.profile === 'surround'
      );
      expect(remuxDiag?.effectiveRate).toBeCloseTo(1.0909, 2);

      // Idempotent markItemSkipped decrements unstarted downstream steps cleanly without underflowing
      predictor.markItemSkipped(item2);
      predictor.markItemSkipped(item2);
      predictor.completeTask(remuxAttempt2);
      predictor.markItemCompleted(item1);
      expect(predictor.getEstimate().etaSeconds).toBe(0);
    } finally {
      db.close();
    }
  });

  it('supports stage-mode getSimulationSnapshot(processing) for verifier_fix without polluting finalize_io and resets cleanly via resetStages()', async () => {
    const db = await openScanCacheDb('', ':memory:');
    let nowMs = 1_000;
    try {
      const predictor = new EtaPredictor({ db, serverId: 'test', now: () => nowMs });
      predictor.initStageInventory('verifier_fix', [{ profile: 'default', units: 4 }], 1);
      predictor.setActiveStage('verifier_fix');
      predictor.startTask('verifier_fix:series-a', 'verifier_fix', 'default', 4);
      nowMs += 1_000;
      predictor.recordTaskProgress('verifier_fix:series-a', 2);

      const snap = predictor.getSimulationSnapshot('processing', 1_700_000_000_000);
      expect(snap.mode).toBe('processing');
      expect(snap.slots[0]?.items).toHaveLength(1);
      expect(snap.rates.some((r) => r.workType === 'verifier_fix')).toBe(true);

      nowMs += 1_000;
      predictor.completeTask('verifier_fix:series-a');
      predictor.flush();

      // finalize_io baseline must remain completely untouched by verifier_fix samples
      expect(db.getEtaSamples(predictor.hostKey, 'verifier_fix', 'default')).toHaveLength(1);
      expect(db.getEtaSamples(predictor.hostKey, 'finalize_io', 'default')).toHaveLength(0);

      // resetStages clears verifier_fix bucket before post-fix rescan
      predictor.resetStages();
      predictor.initStageInventory('verifier_scan_fs', [{ profile: 'default', units: 1 }], 2);
      predictor.setActiveStage('verifier_scan_fs');
      const rescanSnap = predictor.getSimulationSnapshot('scanning', 1_700_000_002_000);
      expect(rescanSnap.rates.some((r) => r.workType === 'verifier_fix')).toBe(false);
      expect(rescanSnap.rates.some((r) => r.workType === 'verifier_scan_fs')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('ignores ffmpeg speed= bursts for remux_copy, subtracts finalizeChain waitMs, and resets activeStage on retry', async () => {
    const db = await openScanCacheDb('', ':memory:');
    let nowMs = 1_000;
    try {
      const predictor = new EtaPredictor({ db, serverId: 'test', now: () => nowMs });
      const itemId = asItemId('copy-item-1');
      const remuxStepId = buildEtaStepId('remux', itemId);
      const finalizeStepId = buildEtaStepId('finalize', itemId);
      const sizeBytes = 100_000_000;

      predictor.initQueuePlan(
        [
          {
            itemId,
            fileName: 'CopyTest.avi',
            steps: [
              {
                stepId: remuxStepId,
                workType: 'remux_copy',
                profile: 'default',
                totalUnits: sizeBytes
              },
              {
                stepId: finalizeStepId,
                workType: 'finalize_io',
                profile: 'default',
                totalUnits: sizeBytes
              }
            ]
          }
        ],
        2
      );

      // 1. remux_copy recordTaskProgress with 500x speed= must NOT pollute liveRate
      const remuxTask = buildEtaAttemptTaskId('remux', itemId, 1);
      predictor.startTask(
        remuxTask,
        'remux_copy',
        'default',
        sizeBytes,
        { mediaDurationSec: 1_000, itemSizeBytes: sizeBytes },
        { itemId, stepId: remuxStepId, slot: 0 }
      );
      nowMs += 5_000;
      predictor.recordTaskProgress(remuxTask, 50_000_000, 500, 500);
      const midCopySnap = predictor.getSimulationSnapshot('processing', 1_700_000_000_000);
      const copyRateMid = midCopySnap.rates.find((r) => r.workType === 'remux_copy');
      expect(copyRateMid?.liveRate).toBeUndefined();

      nowMs += 5_000;
      predictor.completeTask(remuxTask);
      const afterCopySnap = predictor.getSimulationSnapshot('processing', 1_700_000_001_000);
      const copyRateDone = afterCopySnap.rates.find((r) => r.workType === 'remux_copy');
      expect(copyRateDone?.liveRate).toBeCloseTo(sizeBytes / 10, -2);

      // 2. finalize_io subtracts finalizeChain waitMs (30s waiting excluded from 10s active I/O)
      const finTask = buildEtaAttemptTaskId('finalize', itemId, 1);
      predictor.startTask(
        finTask,
        'finalize_io',
        'default',
        sizeBytes,
        { itemSizeBytes: sizeBytes },
        { itemId, stepId: finalizeStepId, slot: 0 }
      );
      nowMs += 5_000; // parallel move
      predictor.markItemFinalizeWaiting(itemId);
      nowMs += 30_000; // blocked waiting for finalizeChain lock
      predictor.markItemFinalizeActive(itemId);
      nowMs += 5_000; // active backup/cleanup
      predictor.completeTask(finTask);

      const afterFinSnap = predictor.getSimulationSnapshot('processing', 1_700_000_002_000);
      const finRate = afterFinSnap.rates.find((r) => r.workType === 'finalize_io');
      // Active time = 5s + 5s = 10s => 10_000_000 B/s (NOT 40s => 2_500_000 B/s)
      expect(finRate?.liveRate).toBeCloseTo(sizeBytes / 10, -2);

      // 3. resetItemForRetry clears activeStage cleanly
      predictor.markItemFinalizeWaiting(itemId);
      predictor.resetItemForRetry(itemId);
      const retryRemux = buildEtaAttemptTaskId('remux', itemId, 2);
      predictor.startTask(
        retryRemux,
        'remux_copy',
        'default',
        sizeBytes,
        { mediaDurationSec: 1_000, itemSizeBytes: sizeBytes },
        { itemId, stepId: remuxStepId, slot: 1 }
      );
      const retrySnap = predictor.getSimulationSnapshot('processing', 1_700_000_003_000);
      expect(retrySnap.slots[1]?.items[0]?.fileName).toBe('CopyTest.avi');
    } finally {
      db.close();
    }
  });

  it('bounds live/baseline rate by elapsed active time when scan_subtitle_sync stalls without progress ticks', () => {
    let nowMs = 1_700_000_000_000;
    const predictor = new EtaPredictor({ now: () => nowMs });
    const itemId = asItemId('sync-stall-item');
    const stepId = buildEtaStepId('p1', itemId);

    predictor.initStageInventory('scan_subtitle_sync', [{ profile: 'stereo', units: 600 }], 2);
    predictor.setActiveStage('scan_subtitle_sync');
    predictor.startTask(
      buildEtaAttemptTaskId('p1', itemId, 1),
      'scan_subtitle_sync',
      'stereo',
      600,
      { mediaDurationSec: 600 },
      { itemId, stepId, slot: 0 }
    );

    // After 10s (expected 600/60 = 10s at cold_default 60 audio_sec/s), rate stays ~60
    nowMs += 10_000;
    const atExpected = predictor.getSimulationSnapshot('scanning', nowMs);
    const rateAt10s = atExpected.rates.find((r) => r.workType === 'scan_subtitle_sync');
    expect(rateAt10s?.effectiveRate).toBe(60);

    // After 120s with 0% progress, elapsed-time bound caps rate below 600 / 120 = 5
    nowMs += 110_000;
    const stalledSnap = predictor.getSimulationSnapshot('scanning', nowMs);
    const rateAt120s = stalledSnap.rates.find((r) => r.workType === 'scan_subtitle_sync');
    expect(rateAt120s?.effectiveRate).toBeLessThanOrEqual(5);
    expect(stalledSnap.etaSeconds).toBeGreaterThanOrEqual(115);
  });

  it('treats floating-point residuals under 1e-6 as completed and distinguishes clearStage from completeWorkType', () => {
    let nowMs = 1_700_000_000_000;
    const predictor = new EtaPredictor({ now: () => nowMs });
    const itemA = asItemId('eps-a');
    const itemB = asItemId('eps-b');

    predictor.initStageInventory('volumedetect', [{ profile: 'stereo', units: 100 }], 1);
    predictor.initStageInventory('scan_subtitle_sync', [{ profile: 'stereo', units: 100 }], 1);
    predictor.setActiveStage('volumedetect');

    const taskVol = buildEtaAttemptTaskId('p1', itemA, 1);
    predictor.startTask(
      taskVol,
      'volumedetect',
      'stereo',
      100 - 1e-9,
      { mediaDurationSec: 100 },
      { itemId: itemA, stepId: buildEtaStepId('p1', itemA), slot: 0 }
    );
    nowMs += 1_000;
    predictor.completeTask(taskVol);

    const taskSync = buildEtaAttemptTaskId('p1', itemB, 1);
    predictor.startTask(
      taskSync,
      'scan_subtitle_sync',
      'stereo',
      100,
      { mediaDurationSec: 100 },
      { itemId: itemB, stepId: buildEtaStepId('p1', itemB), slot: 0 }
    );
    nowMs += 2_000;
    predictor.recordTaskProgress(taskSync, 50, 25, 2);

    // clearStage removes stage; completeWorkType closes buckets cleanly
    predictor.clearStage('volumedetect');
    const afterClear = predictor.getSimulationSnapshot('scanning', nowMs);
    const volRate = afterClear.rates.find((r) => r.workType === 'volumedetect');
    expect(volRate).toBeUndefined();

    predictor.completeWorkType('scan_subtitle_sync');
    const afterComplete = predictor.getSimulationSnapshot('scanning', nowMs);
    expect(afterComplete.etaSeconds).toBe(0);
    expect(afterComplete.weightedFraction).toBe(1);
  });

  it('runEtaTrackedPool enforces start, progress, completion, and error-safe cleanup', async () => {
    const predictor = new EtaPredictor({ now: () => 1_700_000_000_000 });
    predictor.initStageInventory('scan_subtitles', [{ profile: 'default', units: 2 }], 2);
    predictor.setActiveStage('scan_subtitles');

    const items = [asItemId('sup-1'), asItemId('sup-2')];
    const seenFractions: number[] = [];
    await expect(
      runEtaTrackedPool({
        items,
        concurrency: 1,
        etaPredictor: predictor,
        workType: 'scan_subtitles',
        getTaskId: (itemId) => `sub-${itemId}`,
        describeTask: (itemId) => ({ itemId, fileName: `${itemId}.mkv` }),
        getProfile: () => 'default',
        getUnits: () => 1,
        run: async (itemId, _ctx, reportProgress) => {
          reportProgress({ fraction: 0.5, percent: 50 });
          const snap = predictor.getSimulationSnapshot('scanning', 1_700_000_000_500);
          seenFractions.push(snap.weightedFraction);
          if (itemId === asItemId('sup-2')) {
            throw new Error('boom');
          }
          return { result: `ok:${itemId}` };
        }
      })
    ).rejects.toThrow('boom');

    expect(seenFractions.some((f) => f > 0)).toBe(true);
    const finalSnap = predictor.getSimulationSnapshot('scanning', 1_700_000_001_000);
    expect(finalSnap.etaSeconds).toBe(0);
  });
});
