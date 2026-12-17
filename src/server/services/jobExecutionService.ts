import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createSlotTracker, runTrackedSlotPool } from '../../domain/concurrency.ts';
import {
  JOB_RETRY_ATTEMPTS,
  MAX_JOB_RETRY_ATTEMPTS,
  PROCESS_JOB_CONCURRENCY
} from '../../domain/constants.ts';
import {
  buildEtaAttemptTaskId,
  buildEtaStepId,
  computeLinearFallbackEta,
  resolveChannelProfile
} from '../../domain/eta.ts';
import {
  deduplicateShadowSpanishSubtitles,
  isSubtitleSyncReportBlocking,
  selectActiveSpanishSubtitle
} from '../../domain/subtitleSync.ts';
import {
  type ActiveParallelTask,
  type ConflictDecision,
  type EtaChannelProfile,
  type EtaSimulationSnapshot,
  type EtaState,
  type EtaWorkType,
  type ItemId,
  type JobId,
  type JobItemError,
  type JobRetryAttempt,
  type JobStageKind,
  type LogLevel,
  type ScannedItem,
  type SseProgressEvent
} from '../../domain/types.ts';
import {
  buildMountPathsMap,
  resolvePortableInputPath,
  resolveServerTag,
  type AppConfig
} from '../config.ts';
import {
  EtaPredictor,
  type EtaQueuePlanItemInput,
  type EtaQueueStepInput
} from './etaPredictor.ts';
import {
  backupAndCleanupAfterJob,
  buildOrganizingTempFileName,
  cleanupOrphanTempFiles,
  moveTempOutputFile,
  purgeExpiredBackups
} from './fileMover.ts';
import { JobProgressCoordinator } from './jobProgressCoordinator.ts';
import {
  buildFfmpegRemuxArgs,
  isMissingTimestampRemuxError,
  measureLoudnormPass1,
  normalizeSubtitleToUtf8,
  probeMedia,
  resolveAutoTranscodePlan,
  runFfmpegRemux,
  type FfmpegRemuxOptions,
  type LoudnormMeasurements
} from './media/ffmpegRunner.ts';
import { openScanCacheDb } from './scanCacheDb.ts';

const PERCENT_MAX = 100;
const LOUDNORM_PASS1_WEIGHT = 0.45;
const REMUX_WITH_LOUDNORM_WEIGHT = 0.45;
const REMUX_ONLY_WEIGHT = 0.9;
const VERIFY_STAGE_FRACTION = 0.9;
const MOVE_STAGE_WEIGHT = 0.1;
const MS_PER_SECOND = 1000;

type ProcessItemStage = Extract<JobStageKind, 'remuxing' | 'verifying' | 'moving' | 'cleanup'>;

export interface ExecuteMoveJobOptions {
  readonly config: AppConfig;
  readonly jobId: JobId;
  readonly toProcess: readonly ScannedItem[];
  readonly projectedByItemId: Readonly<Partial<Record<ItemId, string>>>;
  readonly conflictResolutions: Readonly<Partial<Record<ItemId, ConflictDecision>>>;
  readonly existingCollisionByItemId: Readonly<Partial<Record<ItemId, string>>>;
  readonly isCancelled: () => boolean;
  readonly isDraining?: () => boolean;
  readonly initialAttemptsByItemId?: Readonly<Partial<Record<ItemId, number>>>;
  readonly onItemAttemptStart?: (itemId: ItemId, attempt: JobRetryAttempt) => void;
  readonly onItemAttemptEnd?: (itemId: ItemId) => void;
  readonly createChildTracker: () => (child: ChildProcess | null) => void;
  readonly etaPredictor?: EtaPredictor;
  readonly onCoordinatorCreated?: (coordinator: JobProgressCoordinator) => void;
  readonly onLog: (level: LogLevel, message: string) => void;
  readonly onProgress: (progress: SseProgressEvent) => void;
  readonly onFinalizeMovedItems: (movedItems: readonly ScannedItem[]) => Promise<void>;
  readonly onComplete: (
    movedCount: number,
    attemptErrors: readonly JobItemError[]
  ) => Promise<void>;
  readonly onError: (message: string) => Promise<void>;
}

function isSameResolvedPath(leftPath: string, rightPath: string): boolean {
  const left = path.resolve(leftPath);
  const right = path.resolve(rightPath);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

const FINALIZE_PROGRESS_MOVE_WEIGHT = 0.7;

function resolveDominantAudioProfile(item: ScannedItem): EtaChannelProfile {
  const includedTracks = item.trackSelection.audioTracks.filter((t) => t.include);
  const streamByOrder = new Map(item.probe.audioStreams.map((s) => [s.streamOrder, s]));
  let maxChannels = 0;
  for (const track of includedTracks) {
    const ch = streamByOrder.get(track.streamOrder)?.channels ?? 0;
    if (ch > maxChannels) {
      maxChannels = ch;
    }
  }
  return resolveChannelProfile(maxChannels > 0 ? maxChannels : undefined);
}

function resolveTrackChannelProfile(
  streamByOrder: ReadonlyMap<number, ScannedItem['probe']['audioStreams'][number]>,
  streamOrder: number
): EtaChannelProfile {
  return resolveChannelProfile(streamByOrder.get(streamOrder)?.channels);
}

function resolveRemuxSpec(item: ScannedItem): {
  readonly workType: Extract<
    EtaWorkType,
    'remux_video_transcode' | 'remux_loudnorm' | 'remux_peak_gain' | 'remux_copy'
  >;
  readonly profile: EtaChannelProfile;
  readonly totalUnits: number;
  readonly trackCount: number;
} {
  const autoTranscode = resolveAutoTranscodePlan(item);
  const mode = item.trackSelection.audioNormalization?.mode ?? 'copy';
  const includedTracks = item.trackSelection.audioTracks.filter((t) => t.include);
  const trackCount = Math.max(1, includedTracks.length);
  const durationSec = Math.max(1, item.probe.durationSeconds);
  const sizeBytes = Math.max(1, item.probe.sizeBytes);
  const profile = resolveDominantAudioProfile(item);
  if (autoTranscode.video) {
    return {
      workType: 'remux_video_transcode',
      profile: 'default',
      totalUnits: durationSec,
      trackCount: 1
    };
  }
  if (mode === 'loudnorm') {
    return {
      workType: 'remux_loudnorm',
      profile,
      totalUnits: durationSec * trackCount,
      trackCount
    };
  }
  if (mode === 'peak' || autoTranscode.audio.length > 0) {
    return {
      workType: 'remux_peak_gain',
      profile,
      totalUnits: durationSec * trackCount,
      trackCount
    };
  }
  return { workType: 'remux_copy', profile: 'default', totalUnits: sizeBytes, trackCount };
}

/** Filters queue items eligible for processing, excluding ignored conflicts and blocking subtitle-sync issues. */
export function selectProcessableQueueItems(
  items: readonly ScannedItem[],
  conflictResolutions: Readonly<Partial<Record<ItemId, ConflictDecision>>>,
  configSubsDirPrefix?: string
): readonly ScannedItem[] {
  return items.filter((item) => {
    if (!item.include || conflictResolutions[item.id] === 'ignore') {
      return false;
    }
    const activeSpa = selectActiveSpanishSubtitle(item.externalSubtitles, configSubsDirPrefix);
    if (activeSpa && isSubtitleSyncReportBlocking(activeSpa.syncReport)) {
      return false;
    }
    return true;
  });
}

/** Builds ordered step-by-step ETA plans for every item scheduled for processing. */
function buildProcessQueuePlan(
  toProcess: readonly ScannedItem[]
): readonly EtaQueuePlanItemInput[] {
  const cpuCount = Math.max(1, os.cpus().length);
  return toProcess.map((item): EtaQueuePlanItemInput => {
    const durationSec = Math.max(1, item.probe.durationSeconds);
    const sizeBytes = Math.max(1, item.probe.sizeBytes);
    const includedTracks = item.trackSelection.audioTracks.filter((t) => t.include);
    const steps: EtaQueueStepInput[] = [];

    if (item.trackSelection.audioNormalization?.mode === 'loudnorm' && includedTracks.length > 0) {
      steps.push({
        stepId: buildEtaStepId('p1', item.id),
        workType: 'loudnorm_p1',
        profile: resolveDominantAudioProfile(item),
        totalUnits: durationSec * includedTracks.length,
        parallelTracks: Math.min(includedTracks.length, cpuCount)
      });
    }

    const remux = resolveRemuxSpec(item);
    steps.push({
      stepId: buildEtaStepId('remux', item.id),
      workType: remux.workType,
      profile: remux.profile,
      totalUnits: remux.totalUnits,
      parallelTracks: 1
    });

    steps.push({
      stepId: buildEtaStepId('finalize', item.id),
      workType: 'finalize_io',
      profile: 'default',
      totalUnits: sizeBytes,
      parallelTracks: 1
    });

    return {
      itemId: item.id,
      fileName: item.fileName,
      steps
    };
  });
}

/** Projects an idle queue ETA simulation snapshot from host SQLite baselines. */
export async function buildIdleEtaSimulationSnapshot(options: {
  readonly configDir: string;
  readonly serverId?: string;
  readonly items: readonly ScannedItem[];
  readonly conflictResolutions: Readonly<Partial<Record<ItemId, ConflictDecision>>>;
  readonly onDbFallbackWarning?: (msg: string) => void;
}): Promise<EtaSimulationSnapshot> {
  const db = await openScanCacheDb(options.configDir, undefined, options.onDbFallbackWarning);
  try {
    const predictor = new EtaPredictor({ db, serverId: options.serverId });
    const processable = selectProcessableQueueItems(options.items, options.conflictResolutions);
    const workerCount = Math.min(PROCESS_JOB_CONCURRENCY, Math.max(1, processable.length));
    predictor.initQueuePlan(buildProcessQueuePlan(processable), workerCount);
    return predictor.getSimulationSnapshot('preview');
  } finally {
    db.close();
  }
}

async function measureLoudnormForItem(
  item: ScannedItem,
  slot: number,
  attempt: JobRetryAttempt,
  downmixStereo: boolean,
  isCancelled: () => boolean,
  createChildTracker: () => (child: ChildProcess | null) => void,
  onLog: (level: LogLevel, message: string) => void,
  etaPredictor?: EtaPredictor,
  onProgress?: (
    fraction: number,
    label: string,
    activeTrackTasks: readonly ActiveParallelTask[]
  ) => void
): Promise<ReadonlyMap<number, LoudnormMeasurements>> {
  onLog('info', `Measuring EBU R128 loudness (pass 1) for ${item.fileName}...`);
  const includedTracks = item.trackSelection.audioTracks.filter((t) => t.include);
  const measuredMap = new Map<number, LoudnormMeasurements>();
  if (includedTracks.length === 0) {
    return measuredMap;
  }

  const workerCount = Math.min(includedTracks.length, Math.max(1, os.cpus().length));
  const streamByOrder = new Map(item.probe.audioStreams.map((s) => [s.streamOrder, s]));
  const durationSec = Math.max(1, item.probe.durationSeconds);

  await runTrackedSlotPool({
    items: includedTracks,
    concurrency: workerCount,
    describeTask: (track, trackIdx) => ({
      itemId: item.id,
      fileName: `${item.fileName} · audio #${String(trackIdx + 1)} (${track.language})`,
      percent: 0
    }),
    isCancelled,
    runItem: async (track, ctx): Promise<void> => {
      const p1StepId = buildEtaStepId('p1', item.id);
      const p1TaskId = buildEtaAttemptTaskId('p1', item.id, attempt, track.streamOrder);
      const trackProfile = resolveTrackChannelProfile(streamByOrder, track.streamOrder);
      etaPredictor?.startTask(
        p1TaskId,
        'loudnorm_p1',
        trackProfile,
        durationSec,
        {
          mediaDurationSec: durationSec,
          trackCount: 1
        },
        {
          itemId: item.id,
          stepId: p1StepId,
          slot
        }
      );

      let measured: LoudnormMeasurements;
      try {
        measured = await measureLoudnormPass1(
          item.sourcePath,
          track.streamOrder,
          downmixStereo,
          item.probe.durationSeconds,
          (update): void => {
            if (isCancelled()) {
              return;
            }
            etaPredictor?.recordTaskProgress(
              p1TaskId,
              update.outTimeSec ?? (update.percent / PERCENT_MAX) * durationSec,
              update.speed,
              update.outTimeSec
            );
            ctx.reportFraction(update.percent / PERCENT_MAX);
          },
          createChildTracker()
        );
      } catch (err) {
        etaPredictor?.skipTask(p1TaskId);
        throw err;
      }
      if (isCancelled()) {
        etaPredictor?.skipTask(p1TaskId);
        return;
      }
      etaPredictor?.completeTask(p1TaskId);
      measuredMap.set(track.streamOrder, measured);
    },
    onSnapshot: (snap): void => {
      const label = `Loudnorm Pass 1/2 (${String(snap.completed)}/${String(snap.total)} tracks)`;
      onProgress?.(snap.overallFraction, label, snap.activeTasks);
    }
  });
  return measuredMap;
}

async function pruneEmptyOldParentDirs(config: AppConfig, oldFilePath: string): Promise<void> {
  const maxPruneDepth = 2;
  const protectedRoots = Object.values(buildMountPathsMap(config));
  let current = path.resolve(path.dirname(oldFilePath));
  for (let depth = 0; depth < maxPruneDepth; depth += 1) {
    if (protectedRoots.some((root) => isSameResolvedPath(root, current))) {
      break;
    }
    try {
      await fs.rmdir(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

async function resolveJobItemInputs(options: {
  readonly config: AppConfig;
  readonly jobId: JobId;
  readonly item: ScannedItem;
}): Promise<{
  readonly resolvedItem: ScannedItem;
  readonly tempMkvPath: string;
  readonly subInputs: readonly {
    readonly sub: ScannedItem['externalSubtitles'][number];
    readonly inputPath: string;
  }[];
  readonly tempCreatedSubs: readonly string[];
}> {
  const { config, jobId, item } = options;
  const resolvedSourcePath = await resolvePortableInputPath(
    config,
    item.sourcePath,
    item.relativePath
  );
  const dedupedExternalSubs = deduplicateShadowSpanishSubtitles(
    item.externalSubtitles,
    config.configDir
  );

  const resolvedSubByStoredPath = new Map<string, (typeof item.externalSubtitles)[number]>();
  const resolvedExternalSubtitles = await Promise.all(
    dedupedExternalSubs.map(async (sub) => {
      const resolvedSubPath = await resolvePortableInputPath(config, sub.path, sub.relativePath);
      const resolvedSub = resolvedSubPath === sub.path ? sub : { ...sub, path: resolvedSubPath };
      resolvedSubByStoredPath.set(sub.path, resolvedSub);
      return resolvedSub;
    })
  );
  const resolvedItem: ScannedItem = {
    ...item,
    sourcePath: resolvedSourcePath,
    externalSubtitles: resolvedExternalSubtitles
  };
  const sourceDir = path.dirname(resolvedItem.sourcePath);
  const baseNoExt = path.basename(resolvedItem.sourcePath, path.extname(resolvedItem.sourcePath));
  const serverTag = resolveServerTag(config.serverId);
  const tempMkvPath = path.join(
    sourceDir,
    buildOrganizingTempFileName(baseNoExt, serverTag, jobId, resolvedItem.id)
  );
  const subInputs: {
    readonly sub: ScannedItem['externalSubtitles'][number];
    readonly inputPath: string;
  }[] = [];
  const tempCreatedSubs: string[] = [];
  for (const subPath of resolvedItem.trackSelection.externalSubtitleOrder) {
    const subObj = resolvedSubByStoredPath.get(subPath);
    if (!subObj) {
      continue;
    }
    const normalized = await normalizeSubtitleToUtf8(subObj, sourceDir);
    if (normalized.tempCreated) {
      tempCreatedSubs.push(normalized.tempCreated);
    }
    subInputs.push({ sub: subObj, inputPath: normalized.inputPath });
  }
  return { resolvedItem, tempMkvPath, subInputs, tempCreatedSubs };
}

async function runRemuxWithTimestampFallback(options: {
  readonly resolvedItem: ScannedItem;
  readonly tempMkvPath: string;
  readonly subInputs: readonly {
    readonly sub: ScannedItem['externalSubtitles'][number];
    readonly inputPath: string;
  }[];
  readonly loudnormByStreamOrder: ReadonlyMap<number, LoudnormMeasurements> | undefined;
  readonly videoThreads: number | undefined;
  readonly isCancelled: () => boolean;
  readonly onLog: (level: LogLevel, message: string) => void;
  readonly invokeRemux: (remuxArgs: readonly string[]) => Promise<void>;
}): Promise<void> {
  const {
    resolvedItem,
    tempMkvPath,
    subInputs,
    loudnormByStreamOrder,
    videoThreads,
    isCancelled,
    onLog,
    invokeRemux
  } = options;
  const baseRemuxOptions: FfmpegRemuxOptions | undefined = videoThreads
    ? { videoThreads }
    : undefined;
  const args = buildFfmpegRemuxArgs(
    resolvedItem,
    tempMkvPath,
    subInputs,
    loudnormByStreamOrder,
    baseRemuxOptions
  );
  try {
    await invokeRemux(args);
  } catch (remuxErr) {
    if (isCancelled() || !isMissingTimestampRemuxError(remuxErr)) {
      throw remuxErr;
    }
    const fallbackOptions: FfmpegRemuxOptions | null = !args.includes('+genpts')
      ? { forceGenpts: true, ...(videoThreads ? { videoThreads } : {}) }
      : args.includes('mpeg4_unpack_bframes')
        ? {
            forceGenpts: true,
            disableMpeg4UnpackBframes: true,
            ...(videoThreads ? { videoThreads } : {})
          }
        : null;
    if (!fallbackOptions) {
      throw remuxErr;
    }
    try {
      await fs.rm(tempMkvPath, { force: true });
    } catch (rmErr) {
      const msg = rmErr instanceof Error ? rmErr.message : String(rmErr);
      onLog('warn', `Failed to remove partial temp file "${tempMkvPath}": ${msg}`);
    }
    onLog('info', `Retrying remux for ${resolvedItem.fileName} with timestamp recovery...`);
    const fallbackArgs = buildFfmpegRemuxArgs(
      resolvedItem,
      tempMkvPath,
      subInputs,
      loudnormByStreamOrder,
      fallbackOptions
    );
    await invokeRemux(fallbackArgs);
  }
}

async function processSingleJobItem(options: {
  readonly config: AppConfig;
  readonly jobId: JobId;
  readonly attempt: JobRetryAttempt;
  readonly item: ScannedItem;
  readonly slot: number;
  readonly workerCount: number;
  readonly destPath: string;
  readonly allowOverwrite: boolean;
  readonly oldExistingPath: string | undefined;
  readonly createdTempSubs: string[];
  readonly isCancelled: () => boolean;
  readonly createChildTracker: () => (child: ChildProcess | null) => void;
  readonly etaPredictor?: EtaPredictor;
  readonly onCoordinatorCreated?: (coordinator: JobProgressCoordinator) => void;
  readonly onLog: (level: LogLevel, message: string) => void;
  readonly onProgress: (
    slotTasks: ActiveParallelTask | readonly ActiveParallelTask[] | undefined,
    itemFraction: number,
    stage: ProcessItemStage,
    stageLabel: string
  ) => void;
}): Promise<ScannedItem | null> {
  const {
    config,
    jobId,
    attempt,
    item,
    slot,
    workerCount,
    destPath,
    allowOverwrite,
    oldExistingPath,
    createdTempSubs,
    isCancelled,
    createChildTracker,
    etaPredictor,
    onLog,
    onProgress
  } = options;

  const { resolvedItem, tempMkvPath, subInputs, tempCreatedSubs } = await resolveJobItemInputs({
    config,
    jobId,
    item
  });
  createdTempSubs.push(...tempCreatedSubs);

  const autoTranscode = resolveAutoTranscodePlan(resolvedItem);
  const hasAutoTranscode = Boolean(autoTranscode.video) || autoTranscode.audio.length > 0;
  const videoThreads = autoTranscode.video
    ? Math.max(1, Math.floor(os.cpus().length / Math.max(1, workerCount)))
    : undefined;
  const initialStageLabel = hasAutoTranscode ? 'Transcoding' : 'Remuxing';

  onProgress(
    { slot, itemId: resolvedItem.id, fileName: resolvedItem.fileName, percent: 0 },
    0,
    'remuxing',
    initialStageLabel
  );
  if (hasAutoTranscode) {
    onLog(
      'info',
      `Transcoding legacy codecs (${autoTranscode.summary}) for ${resolvedItem.fileName} -> ${path.basename(destPath)}`
    );
  } else {
    onLog('info', `Remuxing ${resolvedItem.fileName} -> ${path.basename(destPath)}`);
  }

  const norm = resolvedItem.trackSelection.audioNormalization;
  const hasLoudnorm = norm?.mode === 'loudnorm';
  const remuxWeight = hasLoudnorm ? REMUX_WITH_LOUDNORM_WEIGHT : REMUX_ONLY_WEIGHT;
  const remuxOffset = hasLoudnorm ? LOUDNORM_PASS1_WEIGHT : 0;

  const loudnormByStreamOrder = hasLoudnorm
    ? await measureLoudnormForItem(
        resolvedItem,
        slot,
        attempt,
        norm.downmixStereo,
        isCancelled,
        createChildTracker,
        onLog,
        etaPredictor,
        (fraction, label, activeTrackTasks): void => {
          onProgress(activeTrackTasks, fraction * LOUDNORM_PASS1_WEIGHT, 'remuxing', label);
        }
      )
    : undefined;

  if (isCancelled()) {
    return null;
  }

  const remuxSpec = resolveRemuxSpec(resolvedItem);
  const remuxStepId = buildEtaStepId('remux', resolvedItem.id);
  const remuxTaskId = buildEtaAttemptTaskId('remux', resolvedItem.id, attempt);
  const finalizeStepId = buildEtaStepId('finalize', resolvedItem.id);
  const finalizeTaskId = buildEtaAttemptTaskId('finalize', resolvedItem.id, attempt);
  const durationSec = Math.max(1, resolvedItem.probe.durationSeconds);
  const sizeBytes = Math.max(1, resolvedItem.probe.sizeBytes);
  etaPredictor?.startTask(
    remuxTaskId,
    remuxSpec.workType,
    remuxSpec.profile,
    remuxSpec.totalUnits,
    {
      mediaDurationSec: durationSec,
      itemSizeBytes: sizeBytes,
      trackCount: remuxSpec.trackCount
    },
    {
      itemId: resolvedItem.id,
      stepId: remuxStepId,
      slot
    }
  );

  const remuxStageLabel = hasLoudnorm
    ? `Loudnorm Pass 2/2 (${initialStageLabel})`
    : initialStageLabel;
  const invokeRemux = (remuxArgs: readonly string[]): Promise<void> =>
    runFfmpegRemux(
      remuxArgs,
      resolvedItem.probe.durationSeconds,
      (percent, _eta, update): void => {
        const completedUnits =
          remuxSpec.workType === 'remux_copy'
            ? (percent / PERCENT_MAX) * sizeBytes
            : (update?.outTimeSec ?? (percent / PERCENT_MAX) * durationSec) * remuxSpec.trackCount;
        etaPredictor?.recordTaskProgress(
          remuxTaskId,
          completedUnits,
          update?.speed,
          update?.outTimeSec
        );
        onProgress(
          {
            slot,
            itemId: resolvedItem.id,
            fileName: hasLoudnorm ? `${resolvedItem.fileName} · Pass 2/2` : resolvedItem.fileName,
            percent
          },
          remuxOffset + (percent / PERCENT_MAX) * remuxWeight,
          'remuxing',
          remuxStageLabel
        );
      },
      createChildTracker(),
      { outputPath: tempMkvPath }
    );

  try {
    await runRemuxWithTimestampFallback({
      resolvedItem,
      tempMkvPath,
      subInputs,
      loudnormByStreamOrder,
      videoThreads,
      isCancelled,
      onLog,
      invokeRemux
    });

    if (isCancelled()) {
      etaPredictor?.skipTask(remuxTaskId);
      return null;
    }
    etaPredictor?.completeTask(remuxTaskId);

    const destFileName = path.basename(destPath);
    etaPredictor?.startTask(
      finalizeTaskId,
      'finalize_io',
      'default',
      sizeBytes,
      { itemSizeBytes: sizeBytes },
      { itemId: resolvedItem.id, stepId: finalizeStepId, slot }
    );
    onProgress(
      { slot, itemId: resolvedItem.id, fileName: `${destFileName} · Verifying` },
      VERIFY_STAGE_FRACTION,
      'verifying',
      'Verifying'
    );
    onLog('info', `Verifying ${destFileName}...`);
    const verifiedProbe = await probeMedia(tempMkvPath);
    if (
      autoTranscode.video &&
      (verifiedProbe.videoStreams.length === 0 || verifiedProbe.durationSeconds <= 0)
    ) {
      throw new Error(
        `Transcoded output verification failed for ${destFileName}: missing video stream or zero duration.`
      );
    }

    onProgress(
      { slot, itemId: resolvedItem.id, fileName: `${destFileName} · Moving` },
      VERIFY_STAGE_FRACTION,
      'moving',
      'Moving'
    );
    onLog('info', `Moving ${destFileName} to ${resolvedItem.category}`);

    await moveTempOutputFile(tempMkvPath, destPath, allowOverwrite, (movePercent): void => {
      etaPredictor?.recordTaskProgress(
        finalizeTaskId,
        (movePercent / PERCENT_MAX) * sizeBytes * FINALIZE_PROGRESS_MOVE_WEIGHT
      );
      onProgress(
        {
          slot,
          itemId: resolvedItem.id,
          fileName: `${destFileName} · Moving`,
          percent: movePercent
        },
        VERIFY_STAGE_FRACTION + (movePercent / PERCENT_MAX) * MOVE_STAGE_WEIGHT,
        'moving',
        'Moving'
      );
    });

    if (allowOverwrite && oldExistingPath && !isSameResolvedPath(oldExistingPath, destPath)) {
      await fs.rm(oldExistingPath, { force: true });
      await pruneEmptyOldParentDirs(config, oldExistingPath);
    }
  } catch (err) {
    etaPredictor?.skipTask(remuxTaskId);
    etaPredictor?.skipTask(finalizeTaskId);
    try {
      await fs.rm(tempMkvPath, { force: true });
    } catch (cleanupErr) {
      const cleanupMsg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      onLog('warn', `Failed to remove temp file ${path.basename(tempMkvPath)}: ${cleanupMsg}`);
    }
    throw err;
  }

  onProgress(undefined, 1, 'moving', 'Moved');
  return resolvedItem;
}

/** Executes the parallel remux, verification, move, and backup cleanup job pipeline. */
export async function executeMoveJob(options: ExecuteMoveJobOptions): Promise<void> {
  const {
    config,
    jobId,
    toProcess,
    projectedByItemId,
    conflictResolutions,
    existingCollisionByItemId,
    isCancelled,
    isDraining,
    initialAttemptsByItemId,
    onItemAttemptStart,
    onItemAttemptEnd,
    createChildTracker,
    etaPredictor,
    onLog,
    onProgress,
    onFinalizeMovedItems,
    onComplete,
    onError
  } = options;
  const movedItems: ScannedItem[] = [];
  const createdTempSubs: string[] = [];
  const serverTag = resolveServerTag(config.serverId);
  let finalizeChain: Promise<void> = Promise.resolve();

  let latestStage: ProcessItemStage = 'cleanup';
  let latestPercent = 0;
  let latestEtaSeconds: number | undefined;
  let latestEtaState: EtaState | undefined;
  const coordinator = new JobProgressCoordinator((snap) => {
    if (isCancelled()) {
      return;
    }
    onProgress({
      jobId,
      activeTasks: snap.activeTasks,
      totalItems: snap.totalItems,
      completedItems: snap.completedItems,
      percent: Math.max(snap.overallPercent, latestPercent),
      stage: latestStage,
      stageLabel: snap.stageLabel,
      etaSeconds: latestEtaSeconds,
      etaState: latestEtaState,
      activeGroups: snap.activeGroups
    });
  });
  coordinator.registerGroup({
    groupId: 'process',
    badgeKey: 'remux',
    label: 'Processing queue',
    totalItems: toProcess.length,
    weight: 1,
    active: true
  });
  options.onCoordinatorCreated?.(coordinator);

  try {
    const workerCount = Math.min(PROCESS_JOB_CONCURRENCY, Math.max(1, toProcess.length));
    if (etaPredictor) {
      etaPredictor.initQueuePlan(buildProcessQueuePlan(toProcess), workerCount);
      onLog('info', etaPredictor.formatBaselineSummaryLog());
    }

    const initialEta = etaPredictor?.getEstimate();
    latestEtaSeconds = initialEta?.etaSeconds;
    latestEtaState = initialEta?.etaState;
    coordinator.syncGroupTasks(
      'process',
      [{ slot: 0, fileName: 'Purging expired backups...', stageLabel: 'Purging expired backups' }],
      0,
      toProcess.length,
      'Purging expired backups'
    );
    const purged = await purgeExpiredBackups(config.backupDir);
    if (purged.removedFiles > 0) {
      onLog(
        'info',
        `Purged ${String(purged.removedFiles)} expired backup file(s) older than 7 days.`
      );
    }

    const slotTracker = createSlotTracker(workerCount);
    const slotStages: Array<{
      active: boolean;
      stage?: ProcessItemStage;
      stageLabel?: string;
    }> = Array.from({ length: workerCount }, () => ({ active: false }));
    const itemBytes = toProcess.map((item) => Math.max(1, item.probe.sizeBytes));
    const totalBytes = itemBytes.reduce((sum, b) => sum + b, 0);
    const itemFractions = toProcess.map(() => 0);
    const jobStartedAtMs = performance.now();
    let completedCount = 0;

    const resolveActiveStage = (
      fallbackStage: ProcessItemStage,
      fallbackLabel: string
    ): { readonly stage: ProcessItemStage; readonly stageLabel: string } => {
      for (const candidate of ['remuxing', 'verifying', 'moving', 'cleanup'] as const) {
        const activeSlot = slotStages.find((state) => state.active && state.stage === candidate);
        if (activeSlot) {
          return { stage: candidate, stageLabel: activeSlot.stageLabel ?? fallbackLabel };
        }
      }
      return { stage: fallbackStage, stageLabel: fallbackLabel };
    };

    const emitJobProgress = (
      fallbackStage: ProcessItemStage,
      fallbackLabel: string,
      fallbackTasks?: readonly ActiveParallelTask[]
    ): void => {
      if (isCancelled()) {
        return;
      }
      let doneBytes = 0;
      for (let i = 0; i < itemBytes.length; i++) {
        doneBytes += (itemBytes[i] ?? 0) * (itemFractions[i] ?? 0);
      }
      const overallFraction = totalBytes > 0 ? Math.max(0, Math.min(1, doneBytes / totalBytes)) : 1;
      const elapsedSec = (performance.now() - jobStartedAtMs) / MS_PER_SECOND;
      const etaEstimate = etaPredictor?.getEstimate();
      const progressFraction =
        etaPredictor && etaEstimate?.weightedFraction !== undefined
          ? etaEstimate.weightedFraction
          : overallFraction;
      const percent = Math.min(PERCENT_MAX, Math.round(progressFraction * PERCENT_MAX));
      const etaSeconds = etaPredictor
        ? etaEstimate?.etaSeconds
        : computeLinearFallbackEta(overallFraction, completedCount, toProcess.length, elapsedSec);
      const etaState: EtaState | undefined = etaEstimate?.etaState;
      const trackedTasks = slotTracker.getActiveTasks();
      const activeTasks = trackedTasks.length > 0 ? trackedTasks : (fallbackTasks ?? []);
      const resolved = resolveActiveStage(fallbackStage, fallbackLabel);
      latestStage = resolved.stage;
      latestPercent = percent;
      latestEtaSeconds = etaSeconds;
      latestEtaState = etaState;
      coordinator.syncGroupTasks(
        'process',
        activeTasks.map((t) => ({ ...t, stageLabel: resolved.stageLabel })),
        completedCount,
        toProcess.length,
        resolved.stageLabel
      );
    };

    const emitSlotCleanupStage = (
      slot: number,
      targetItem: ScannedItem,
      suffix: string,
      stageLabel: string,
      percent?: number
    ): void => {
      slotTracker.setSlotTask(slot, {
        itemId: targetItem.id,
        fileName: `${targetItem.fileName} · ${suffix}`,
        ...(percent === undefined ? {} : { percent })
      });
      slotStages[slot] = { active: true, stage: 'cleanup', stageLabel };
      emitJobProgress('cleanup', stageLabel);
    };

    const enqueueItemFinalization = (completedItem: ScannedItem, slot: number): Promise<void> => {
      const next = finalizeChain.then(async () => {
        etaPredictor?.markItemFinalizeActive(completedItem.id);
        emitSlotCleanupStage(slot, completedItem, 'Backing up & cleaning up', 'Cleaning up');
        await backupAndCleanupAfterJob(
          [completedItem],
          config.inputDir,
          config.backupDir,
          undefined,
          (_fileName, copyPercent) => {
            emitSlotCleanupStage(slot, completedItem, 'Backing up', 'Backing up', copyPercent);
          }
        );
        movedItems.push(completedItem);
        await onFinalizeMovedItems([completedItem]);
      });
      finalizeChain = next.catch((err: unknown) => {
        onLog('error', err instanceof Error ? err.message : String(err));
      });
      return next;
    };

    const attemptErrors: JobItemError[] = [];
    const attemptsByItemId = new Map<ItemId, number>();
    if (initialAttemptsByItemId) {
      for (const item of toProcess) {
        const prev = initialAttemptsByItemId[item.id];
        if (typeof prev === 'number' && prev > 0) {
          attemptsByItemId.set(item.id, prev);
        }
      }
    }
    const itemIndexById = new Map<ItemId, number>(toProcess.map((it, index) => [it.id, index]));
    let currentWave: ScannedItem[] = [...toProcess];
    let nextWave: ScannedItem[] = [];

    const runItemAttempt = async (item: ScannedItem, idx: number, slot: number): Promise<void> => {
      if (isCancelled() || isDraining?.()) {
        return;
      }
      const prevAttempts = attemptsByItemId.get(item.id) ?? 0;
      const attempt = JOB_RETRY_ATTEMPTS[prevAttempts];
      if (attempt === undefined) {
        etaPredictor?.markItemSkipped(item.id);
        itemFractions[idx] = 1;
        return;
      }

      attemptsByItemId.set(item.id, attempt);
      onItemAttemptStart?.(item.id, attempt);
      if (attempt > 1) {
        onLog(
          'info',
          `[Attempt ${String(attempt)}/${String(MAX_JOB_RETRY_ATTEMPTS)}] Retrying ${item.fileName}...`
        );
      }

      const attemptFinalizeTaskId = buildEtaAttemptTaskId('finalize', item.id, attempt);
      let movedToOutput = false;
      try {
        const destPath = projectedByItemId[item.id];
        if (!destPath) {
          throw new Error(`Missing projected destination for ${item.id}`);
        }
        const completedItem = await processSingleJobItem({
          config,
          jobId,
          attempt,
          item,
          slot,
          workerCount,
          destPath,
          allowOverwrite: conflictResolutions[item.id] === 'overwrite',
          oldExistingPath: existingCollisionByItemId[item.id],
          createdTempSubs,
          isCancelled,
          createChildTracker,
          etaPredictor,
          onLog,
          onProgress: (slotTasks, itemFraction, stage, stageLabel): void => {
            const tasks = Array.isArray(slotTasks) ? slotTasks : slotTasks ? [slotTasks] : [];
            slotTracker.setSlotTasks(slot, tasks);
            slotStages[slot] =
              tasks.length > 0 ? { active: true, stage, stageLabel } : { active: false };
            itemFractions[idx] = itemFraction;
            emitJobProgress(stage, stageLabel);
          }
        });
        if (!completedItem) {
          slotTracker.clearSlot(slot);
          slotStages[slot] = { active: false };
          etaPredictor?.markItemSkipped(item.id);
          return;
        }
        movedToOutput = true;
        emitSlotCleanupStage(slot, completedItem, 'Waiting for backup/cleanup', 'Cleaning up');
        etaPredictor?.markItemFinalizeWaiting(completedItem.id);
        await enqueueItemFinalization(completedItem, slot);
        slotTracker.clearSlot(slot);
        slotStages[slot] = { active: false };
        etaPredictor?.completeTask(attemptFinalizeTaskId);
        etaPredictor?.markItemCompleted(item.id);
        itemFractions[idx] = 1;
        completedCount += 1;
        if (isCancelled()) {
          return;
        }
        emitJobProgress('moving', 'Moved');
      } catch (err) {
        slotTracker.clearSlot(slot);
        slotStages[slot] = { active: false };
        etaPredictor?.skipTask(attemptFinalizeTaskId);
        if (isCancelled()) {
          etaPredictor?.markItemSkipped(item.id);
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        attemptErrors.push({
          itemId: item.id,
          fileName: item.fileName,
          attempt,
          message,
          timestamp: Temporal.Now.instant().toString()
        });
        if (movedToOutput) {
          etaPredictor?.markItemCompleted(item.id);
          itemFractions[idx] = 1;
          onLog('error', `Backup/cleanup failed after moving ${item.fileName}: ${message}`);
          return;
        }
        if (attempt < MAX_JOB_RETRY_ATTEMPTS) {
          etaPredictor?.resetItemForRetry(item.id);
          nextWave.push(item);
          itemFractions[idx] = 0;
          onLog(
            'error',
            `[Attempt ${String(attempt)}/${String(MAX_JOB_RETRY_ATTEMPTS)}] ${item.fileName} failed: ${message} — deferred for retry (${String(attempt + 1)}/${String(MAX_JOB_RETRY_ATTEMPTS)}).`
          );
        } else {
          etaPredictor?.markItemSkipped(item.id);
          itemFractions[idx] = 1;
          onLog(
            'error',
            `[Attempt ${String(attempt)}/${String(MAX_JOB_RETRY_ATTEMPTS)}] ${item.fileName} failed permanently: ${message} — max retries (${String(MAX_JOB_RETRY_ATTEMPTS)}) exhausted.`
          );
        }
      } finally {
        onItemAttemptEnd?.(item.id);
      }
    };

    while (currentWave.length > 0 && !isCancelled() && !isDraining?.()) {
      nextWave = [];
      await runTrackedSlotPool({
        items: currentWave,
        concurrency: workerCount,
        describeTask: (item) => ({ itemId: item.id, fileName: item.fileName }),
        isCancelled: (): boolean => isCancelled() || Boolean(isDraining?.()),
        runItem: (item, ctx) => runItemAttempt(item, itemIndexById.get(item.id) ?? 0, ctx.slot)
      });
      currentWave = nextWave;
    }

    await finalizeChain;
    if (isCancelled()) {
      return;
    }

    await onComplete(movedItems.length, attemptErrors);
  } catch (err) {
    await finalizeChain;
    if (isCancelled()) {
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    await cleanupOrphanTempFiles(config.inputDir, { serverTag, jobId });
    await onError(msg);
  } finally {
    coordinator.dispose();
    etaPredictor?.flush();
    for (const tempSub of createdTempSubs) {
      await fs.rm(tempSub, { force: true });
    }
  }
}
