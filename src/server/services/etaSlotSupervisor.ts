import {
  clampFraction,
  runTrackedSlotPool,
  type SlotTaskInput,
  type TrackedItemContext
} from '../../domain/concurrency.ts';
import type { EtaFfmpegSpeedContext } from '../../domain/eta.ts';
import type { EtaChannelProfile, EtaWorkType, SlotProgressSnapshot } from '../../domain/types.ts';
import type { EtaPredictor } from './etaPredictor.ts';

export interface EtaProgressUpdate {
  readonly fraction: number;
  readonly percent?: number;
  readonly etaSeconds?: number;
  readonly outTimeSec?: number;
  readonly speed?: number;
}

export interface EtaTrackedTaskSpec<TItem, TResult> {
  readonly workType: EtaWorkType;
  readonly items: readonly TItem[];
  readonly concurrency: number;
  readonly etaPredictor?: EtaPredictor;
  readonly getTaskId: (item: TItem, index: number) => string;
  readonly describeTask: (item: TItem, index: number) => SlotTaskInput;
  readonly getProfile: (item: TItem) => EtaChannelProfile;
  readonly getUnits: (item: TItem) => number;
  readonly getContext?: (item: TItem) => EtaFfmpegSpeedContext;
  readonly isCancelled?: () => boolean;
  readonly isStageCancelled?: () => boolean;
  readonly onItemError?: (item: TItem, index: number, error: unknown) => void;
  readonly onSnapshot?: (snapshot: SlotProgressSnapshot) => void;
  readonly run: (
    item: TItem,
    ctx: TrackedItemContext,
    reportProgress: (update: EtaProgressUpdate) => void
  ) => Promise<{ readonly result: TResult; readonly excluded?: boolean }>;
}

/**
 * Supervises a parallel or sequential (`concurrency: 1`) stage pool so every worker
 * deterministically reports start, live progress (UI slot bar + ETA predictor), and completion/skip.
 */
export async function runEtaTrackedPool<TItem, TResult>(
  spec: EtaTrackedTaskSpec<TItem, TResult>
): Promise<readonly (TResult | undefined)[]> {
  const {
    workType,
    items,
    concurrency,
    etaPredictor,
    getTaskId,
    describeTask,
    getProfile,
    getUnits,
    getContext,
    isCancelled,
    isStageCancelled,
    onItemError,
    onSnapshot,
    run
  } = spec;

  if (items.length === 0) {
    return [];
  }

  const resolveItemUnits = (item: TItem): number => Math.max(1, getUnits(item));

  if (etaPredictor) {
    const entries = items.map((item) => ({
      profile: getProfile(item),
      units: resolveItemUnits(item)
    }));
    etaPredictor.initStageInventory(workType, entries, concurrency);
    etaPredictor.activateWorkType(workType);
  }

  try {
    return await runTrackedSlotPool<TItem, TResult>({
      items,
      concurrency,
      describeTask,
      getItemUnits: resolveItemUnits,
      isCancelled: () => Boolean(isCancelled?.() || isStageCancelled?.()),
      onItemError,
      onSnapshot,
      runItem: async (item, ctx): Promise<TResult> => {
        const taskId = getTaskId(item, ctx.index);
        const profile = getProfile(item);
        const totalUnits = resolveItemUnits(item);
        const context = getContext ? getContext(item) : {};
        let completedNormally = false;

        etaPredictor?.startTask(taskId, workType, profile, totalUnits, context);

        const reportProgress = (update: EtaProgressUpdate): void => {
          if (isCancelled?.() || isStageCancelled?.()) {
            return;
          }
          const clampedFraction = clampFraction(update.fraction);
          ctx.reportFraction(clampedFraction, {
            ...(update.percent !== undefined ? { percent: update.percent } : {}),
            ...(update.etaSeconds !== undefined ? { etaSeconds: update.etaSeconds } : {})
          });
          const completedUnits =
            update.outTimeSec !== undefined ? update.outTimeSec : clampedFraction * totalUnits;
          etaPredictor?.recordTaskProgress(taskId, completedUnits, update.speed, update.outTimeSec);
        };

        try {
          const outcome = await run(item, ctx, reportProgress);
          const excluded = Boolean(outcome.excluded);
          completedNormally = !excluded && !isCancelled?.() && !isStageCancelled?.();
          return outcome.result;
        } finally {
          if (completedNormally) {
            etaPredictor?.completeTask(taskId);
          } else {
            ctx.markExcludedFromActive();
            etaPredictor?.skipTask(taskId);
          }
        }
      }
    });
  } finally {
    if (isStageCancelled?.()) {
      etaPredictor?.clearStage(workType);
    } else {
      etaPredictor?.completeWorkType(workType);
    }
  }
}
