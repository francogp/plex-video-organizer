import type { ActiveParallelTask, SlotProgressSnapshot } from './types.ts';

const PERCENT_MAX = 100;

/** Clamps any numeric fraction to `[0, 1]`, falling back to `0` for non-finite values. */
export function clampFraction(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

/** Clamps any numeric percentage to `[0, 100]`, falling back to `0` for non-finite values. */
function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(PERCENT_MAX, Math.round(value)));
}

/**
 * Maps a `0..100` percentage callback onto an asymmetric `[startFraction, endFraction]`
 * range within `[0, 1]` for multi-stage progress reporting.
 */
export function createWeightedSubStep(
  startFraction: number,
  endFraction: number,
  onFraction: (fraction: number) => void
): (percent: number) => void {
  const start = clampFraction(startFraction);
  const end = Math.max(start, clampFraction(endFraction));
  const span = end - start;
  return (percent: number): void => {
    const subFraction = clampPercent(percent) / PERCENT_MAX;
    onFraction(clampFraction(start + span * subFraction));
  };
}

export type SlotTaskInput = Omit<ActiveParallelTask, 'slot'>;

export interface SlotTracker {
  setSlotTask(slot: number, task: SlotTaskInput): void;
  setSlotTasks(slot: number, tasks: readonly SlotTaskInput[]): void;
  clearSlot(slot: number): void;
  getActiveTasks(): readonly ActiveParallelTask[];
  emitNow(): void;
  dispose(options?: { readonly silent?: boolean }): void;
}

/**
 * Tracks active tasks per worker slot (supporting both 1-task-per-slot and nested
 * multi-task sub-pools) with optional throttling and guaranteed timer cleanup.
 */
export function createSlotTracker(
  slotCount: number,
  onEmit?: (tasks: readonly ActiveParallelTask[]) => void,
  throttleMs = 0
): SlotTracker {
  const safeSlots = Math.max(1, slotCount);
  const slotTasks = Array.from<readonly SlotTaskInput[] | undefined>({ length: safeSlots });
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let lastEmitAtMs = -Infinity;

  const getActiveTasks = (): readonly ActiveParallelTask[] => {
    const hasMultiTaskSlot = slotTasks.some((tasks) => (tasks?.length ?? 0) > 1);
    if (!hasMultiTaskSlot) {
      const result: ActiveParallelTask[] = [];
      for (let slot = 0; slot < slotTasks.length; slot++) {
        const first = slotTasks[slot]?.[0];
        if (first) {
          result.push({ ...first, slot });
        }
      }
      return result;
    }
    const flattened: ActiveParallelTask[] = [];
    for (const tasks of slotTasks) {
      if (!tasks) {
        continue;
      }
      for (const task of tasks) {
        flattened.push({ ...task, slot: flattened.length });
      }
    }
    return flattened;
  };

  const clearPendingTimer = (): void => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  const emitNow = (): void => {
    clearPendingTimer();
    lastEmitAtMs = performance.now();
    onEmit?.(getActiveTasks());
  };

  const scheduleEmit = (): void => {
    if (!onEmit) {
      return;
    }
    if (throttleMs <= 0) {
      emitNow();
      return;
    }
    const elapsed = performance.now() - lastEmitAtMs;
    if (elapsed >= throttleMs) {
      emitNow();
      return;
    }
    if (pendingTimer === null) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        lastEmitAtMs = performance.now();
        onEmit(getActiveTasks());
      }, throttleMs - elapsed);
    }
  };

  return {
    setSlotTask(slot: number, task: SlotTaskInput): void {
      slotTasks[slot] = [task];
      scheduleEmit();
    },
    setSlotTasks(slot: number, tasks: readonly SlotTaskInput[]): void {
      slotTasks[slot] = tasks.length > 0 ? tasks : undefined;
      scheduleEmit();
    },
    clearSlot(slot: number): void {
      slotTasks[slot] = undefined;
    },
    getActiveTasks,
    emitNow,
    dispose(options?: { readonly silent?: boolean }): void {
      clearPendingTimer();
      if (!options?.silent) {
        onEmit?.(getActiveTasks());
      }
    }
  };
}

/**
 * Internal slot worker pool encapsulated in `concurrency.ts` so all callers use
 * `runTrackedSlotPool` or `createSlotTracker` for unified progress reporting.
 */
async function runSlotWorkerPool<T>(
  items: readonly T[],
  concurrency: number,
  workerFn: (item: T, index: number, slot: number) => Promise<void>,
  isCancelled?: () => boolean
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  const worker = async (slot: number): Promise<void> => {
    while (cursor < items.length && !isCancelled?.()) {
      const idx = cursor;
      cursor += 1;
      await workerFn(items[idx]!, idx, slot);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, async (_, slot) => worker(slot)));
}

export interface TrackedItemContext {
  readonly slot: number;
  readonly index: number;
  setTask(task: SlotTaskInput): void;
  setSubTasks(tasks: readonly SlotTaskInput[]): void;
  reportFraction(fraction: number, taskOverride?: Partial<SlotTaskInput>): void;
  createSubStep(
    startFraction: number,
    endFraction: number,
    taskOverride?: Partial<SlotTaskInput>
  ): (percent: number) => void;
  markExcludedFromActive(): void;
}

export interface RunTrackedSlotPoolOptions<TItem, TResult> {
  readonly items: readonly TItem[];
  readonly concurrency: number;
  readonly describeTask: (item: TItem, index: number) => SlotTaskInput;
  readonly runItem: (item: TItem, ctx: TrackedItemContext) => Promise<TResult>;
  readonly getItemWeight?: (item: TItem) => number;
  readonly getItemUnits?: (item: TItem) => number;
  readonly throttleMs?: number;
  readonly isCancelled?: () => boolean;
  readonly onItemError?: (item: TItem, index: number, error: unknown) => void;
  readonly onSnapshot?: (snapshot: SlotProgressSnapshot) => void;
}

/**
 * Runs up to `concurrency` parallel workers with automatic slot tracking, weighted
 * overall/active fraction calculation, `finally` slot cleanup, and cancellation safety.
 */
export async function runTrackedSlotPool<TItem, TResult>(
  options: RunTrackedSlotPoolOptions<TItem, TResult>
): Promise<readonly (TResult | undefined)[]> {
  const {
    items,
    concurrency,
    describeTask,
    runItem,
    getItemWeight,
    getItemUnits,
    isCancelled,
    onItemError,
    onSnapshot
  } = options;
  const results = Array.from<TResult | undefined>({ length: items.length });
  if (items.length === 0) {
    return results;
  }

  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const units = items.map((item) => {
    const raw = getItemUnits ? getItemUnits(item) : 1;
    return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.round(raw)) : 1;
  });
  const totalUnits = units.reduce((acc, u) => acc + u, 0);
  const weights = items.map((item, idx) => {
    const raw = getItemWeight ? getItemWeight(item) : units[idx]!;
    return Number.isFinite(raw) && raw > 0 ? raw : 1;
  });
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  const itemFractions = Array.from({ length: items.length }, (): number => 0);
  const excludedIndices = new Set<number>();
  let completed = 0;
  let aborted = false;

  const computeSnapshot = (activeTasks: readonly ActiveParallelTask[]): SlotProgressSnapshot => {
    let weightedDone = 0;
    let activeWeight = 0;
    let activeDone = 0;
    let completedUnits = 0;
    for (let i = 0; i < items.length; i++) {
      const w = weights[i]!;
      const u = units[i]!;
      const f = itemFractions[i]!;
      weightedDone += f * w;
      completedUnits += f >= 1 ? u : Math.floor(f * u);
      if (!excludedIndices.has(i)) {
        activeWeight += w;
        activeDone += f * w;
      }
    }
    return {
      completed,
      total: items.length,
      completedUnits: Math.min(totalUnits, completedUnits),
      totalUnits,
      overallFraction: totalWeight > 0 ? clampFraction(weightedDone / totalWeight) : 1,
      activeFraction: activeWeight > 0 ? clampFraction(activeDone / activeWeight) : 1,
      activeTasks
    };
  };

  const tracker = createSlotTracker(
    workerCount,
    onSnapshot
      ? (activeTasks) => {
          if (!aborted && !isCancelled?.()) {
            onSnapshot(computeSnapshot(activeTasks));
          }
        }
      : undefined,
    options.throttleMs ?? 0
  );

  try {
    await runSlotWorkerPool(
      items,
      workerCount,
      async (item, index, slot) => {
        const initialTask = describeTask(item, index);
        tracker.setSlotTask(slot, initialTask);
        tracker.emitNow();

        const ctx: TrackedItemContext = {
          slot,
          index,
          setTask(task) {
            tracker.setSlotTask(slot, task);
          },
          setSubTasks(tasks) {
            tracker.setSlotTasks(slot, tasks);
          },
          reportFraction(fraction, taskOverride) {
            itemFractions[index] = clampFraction(fraction);
            const fallbackPercent = clampPercent(itemFractions[index] * PERCENT_MAX);
            tracker.setSlotTask(slot, {
              ...initialTask,
              ...taskOverride,
              percent: taskOverride?.percent ?? fallbackPercent
            });
          },
          createSubStep(startFraction, endFraction, taskOverride) {
            return createWeightedSubStep(startFraction, endFraction, (fraction) => {
              ctx.reportFraction(fraction, taskOverride);
            });
          },
          markExcludedFromActive() {
            excludedIndices.add(index);
          }
        };

        try {
          const result = await runItem(item, ctx);
          if (!isCancelled?.()) {
            results[index] = result;
            itemFractions[index] = 1;
            completed += 1;
          }
        } catch (err) {
          if (onItemError) {
            onItemError(item, index, err);
            itemFractions[index] = 1;
          } else {
            aborted = true;
            throw err;
          }
        } finally {
          tracker.clearSlot(slot);
          if (!aborted && !isCancelled?.()) {
            tracker.emitNow();
          }
        }
      },
      isCancelled
    );
  } finally {
    tracker.dispose({ silent: true });
  }

  if (!aborted && !isCancelled?.()) {
    onSnapshot?.(computeSnapshot([]));
  }
  return results;
}
