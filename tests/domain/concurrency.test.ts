import { describe, expect, it, vi } from 'vite-plus/test';

import {
  createSlotTracker,
  createWeightedSubStep,
  runTrackedSlotPool
} from '../../src/domain/concurrency.ts';
import type { SlotProgressSnapshot } from '../../src/domain/types.ts';

describe('concurrency progress tracking', () => {
  it('clamps non-finite and out-of-range values and maps weighted sub-steps', () => {
    const fractions: number[] = [];
    const step1 = createWeightedSubStep(0, 0.45, (f) => fractions.push(f));
    const step2 = createWeightedSubStep(0.45, 0.9, (f) => fractions.push(f));
    step1(Number.NaN);
    step1(150);
    step2(50);
    expect(fractions[0]).toBe(0);
    expect(fractions[1]).toBeCloseTo(0.45, 5);
    expect(fractions[2]).toBeCloseTo(0.675, 5);
  });

  it('tracks single and multi-task slots with throttling and timer disposal', async () => {
    vi.useFakeTimers();
    try {
      const emitted: number[] = [];
      const tracker = createSlotTracker(2, (tasks) => emitted.push(tasks.length), 100);

      tracker.setSlotTask(0, { fileName: 'a.mkv', percent: 10 });
      expect(emitted).toEqual([1]);

      // Within 100ms throttle window: coalesced into pending timer
      tracker.setSlotTasks(1, [
        { fileName: 'b-track1', percent: 20 },
        { fileName: 'b-track2', percent: 40 }
      ]);
      expect(emitted).toEqual([1]);
      expect(tracker.getActiveTasks().map((t) => t.slot)).toEqual([0, 1, 2]);

      await vi.advanceTimersByTimeAsync(100);
      expect(emitted).toEqual([1, 3]);

      // Silent dispose cancels pending timer without emitting
      tracker.setSlotTask(0, { fileName: 'a.mkv', percent: 50 });
      tracker.dispose({ silent: true });
      await vi.advanceTimersByTimeAsync(200);
      expect(emitted).toEqual([1, 3]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('computes weighted overallFraction and activeFraction excluding cached items, supports onItemError and cancellation', async () => {
    const snapshots: SlotProgressSnapshot[] = [];
    const items = [
      { id: 'cached', bytes: 100, cached: true },
      { id: 'heavy', bytes: 300, cached: false },
      { id: 'failing', bytes: 100, cached: false }
    ];
    const errors: string[] = [];

    const results = await runTrackedSlotPool({
      items,
      concurrency: 2,
      describeTask: (item) => ({ fileName: item.id, percent: 0 }),
      getItemWeight: (item) => item.bytes,
      onItemError: (item, _idx, err) => {
        errors.push(`${item.id}:${err instanceof Error ? err.message : String(err)}`);
      },
      runItem: async (item, ctx) => {
        if (item.cached) {
          ctx.markExcludedFromActive();
          return 'cached-ok';
        }
        if (item.id === 'failing') {
          throw new Error('boom');
        }
        const sub = ctx.createSubStep(0, 0.5);
        sub(100);
        return 'heavy-ok';
      },
      onSnapshot: (snap) => snapshots.push(snap)
    });

    expect(results).toEqual(['cached-ok', 'heavy-ok', undefined]);
    expect(errors).toEqual(['failing:boom']);
    expect(snapshots.at(-1)?.overallFraction).toBe(1);
    expect(snapshots.at(-1)?.activeTasks).toEqual([]);

    // Discrete unit weighting via getItemUnits (e.g. 2 files in item A + 1000 files in item B -> totalUnits = 1002)
    const unitSnapshots: SlotProgressSnapshot[] = [];
    await runTrackedSlotPool({
      items: [
        { name: 'small-series', files: 2 },
        { name: 'huge-series', files: 1000 }
      ],
      concurrency: 1,
      describeTask: (item) => ({ fileName: item.name }),
      getItemUnits: (item) => item.files,
      runItem: async (item, ctx) => {
        if (item.name === 'huge-series') {
          ctx.reportFraction(0.5, { fileName: 'ep500.mkv', stageLabel: 'Moving' });
        }
      },
      onSnapshot: (snap) => unitSnapshots.push(snap)
    });
    const midSnap = unitSnapshots.find((s) => s.activeTasks[0]?.fileName === 'ep500.mkv');
    expect(midSnap?.totalUnits).toBe(1002);
    expect(midSnap?.completedUnits).toBe(502);
    expect(midSnap?.overallFraction).toBeCloseTo(502 / 1002, 4);
    expect(unitSnapshots.at(-1)?.completedUnits).toBe(1002);

    // Cancelled pool suppresses final emission
    const cancelSnapshots: SlotProgressSnapshot[] = [];
    let cancelled = false;
    await runTrackedSlotPool({
      items: ['one', 'two'],
      concurrency: 1,
      describeTask: (name) => ({ fileName: name }),
      isCancelled: () => cancelled,
      runItem: async (name) => {
        cancelled = true;
        return name;
      },
      onSnapshot: (snap) => cancelSnapshots.push(snap)
    });
    expect(cancelSnapshots.some((s) => s.activeTasks.length === 0)).toBe(false);
  });
});
