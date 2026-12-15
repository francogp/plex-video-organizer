import { JOB_STAGE_BADGE_LABELS, PROGRESS_COALESCE_MS } from '../../domain/constants.ts';
import type {
  ActiveParallelTask,
  ItemId,
  JobGroupProgress,
  JobStageBadgeKey
} from '../../domain/types.ts';

const PERCENT_SCALE = 100;

export type CoordinatorGroupStatus = 'pending' | 'active' | 'completed' | 'cancelled';

export interface JobProgressGroupConfig {
  readonly groupId: string;
  readonly badgeKey: JobStageBadgeKey;
  readonly label: string;
  readonly totalItems: number;
  readonly weight: number;
  readonly active?: boolean;
}

export interface JobProgressTaskConfig {
  readonly slot: number;
  readonly itemId?: ItemId;
  readonly fileName: string;
  readonly stageLabel?: string;
  readonly canSkip?: boolean;
  readonly getProgress?: () => number | undefined;
}

export interface JobProgressSnapshot {
  readonly overallFraction: number;
  readonly overallPercent: number;
  readonly totalItems: number;
  readonly completedItems: number;
  readonly stageLabel: string;
  readonly activeGroups: readonly JobGroupProgress[];
  readonly activeTasks: readonly ActiveParallelTask[];
}

interface InternalTask {
  readonly taskId: string;
  readonly groupId: string;
  readonly slot: number;
  readonly itemId?: ItemId;
  readonly fileName: string;
  readonly stageLabel?: string;
  readonly canSkip: boolean;
  readonly getProgress?: () => number | undefined;
}

interface InternalGroup {
  readonly groupId: string;
  readonly badgeKey: JobStageBadgeKey;
  label: string;
  totalItems: number;
  completedItems: number;
  readonly weight: number;
  status: CoordinatorGroupStatus;
  readonly tasks: Map<string, InternalTask>;
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function computeGroupFraction(group: InternalGroup): number {
  if (group.status === 'completed') {
    return 1;
  }
  if (group.totalItems <= 0) {
    return 0;
  }
  let activeFracSum = 0;
  for (const task of group.tasks.values()) {
    const raw = task.getProgress?.();
    if (raw !== undefined) {
      activeFracSum += clamp01(raw);
    }
  }
  const effectiveCompleted = Math.min(group.totalItems, group.completedItems + activeFracSum);
  return clamp01(effectiveCompleted / group.totalItems);
}

/**
 * Agnostic job progress coordinator that tracks registered work groups, pulls optional
 * live fraction progress from active worker tasks, and computes a monotonic weighted Overall.
 */
export class JobProgressCoordinator {
  readonly #groups = new Map<string, InternalGroup>();
  readonly #onEmit: (snapshot: JobProgressSnapshot) => void;
  readonly #coalesceMs: number;
  #monotonicFloor = 0;
  #lastSignature = '';
  #timer: ReturnType<typeof setTimeout> | null = null;
  #disposed = false;

  public constructor(
    onEmit: (snapshot: JobProgressSnapshot) => void,
    coalesceMs = PROGRESS_COALESCE_MS
  ) {
    this.#onEmit = onEmit;
    this.#coalesceMs = Math.max(10, coalesceMs);
  }

  public registerGroup(config: JobProgressGroupConfig): void {
    if (this.#disposed) {
      return;
    }
    const existing = this.#groups.get(config.groupId);
    if (existing) {
      existing.label = config.label;
      existing.totalItems = Math.max(0, config.totalItems);
      if (config.active) {
        existing.status = 'active';
      }
      return;
    }
    this.#groups.set(config.groupId, {
      groupId: config.groupId,
      badgeKey: config.badgeKey,
      label: config.label,
      totalItems: Math.max(0, config.totalItems),
      completedItems: 0,
      weight: Math.max(0, config.weight),
      status: config.active ? 'active' : 'pending',
      tasks: new Map()
    });
  }

  public activateGroup(groupId: string, totalItems?: number): void {
    const group = this.#groups.get(groupId);
    if (!group || this.#disposed) {
      return;
    }
    if (totalItems !== undefined) {
      group.totalItems = Math.max(0, totalItems);
    }
    if (group.status === 'pending') {
      group.status = 'active';
    }
    this.#emitIfChanged();
  }

  public completeGroup(groupId: string): void {
    const group = this.#groups.get(groupId);
    if (!group || this.#disposed) {
      return;
    }
    group.tasks.clear();
    group.status = 'completed';
    if (group.totalItems > 0 && group.completedItems < group.totalItems) {
      group.completedItems = group.totalItems;
    }
    this.#emitIfChanged();
    this.#syncPollingTimer();
  }

  public cancelGroup(groupId: string): void {
    const group = this.#groups.get(groupId);
    if (!group || this.#disposed) {
      return;
    }
    group.tasks.clear();
    group.status = 'cancelled';
    this.#emitIfChanged();
    this.#syncPollingTimer();
  }

  public updateGroupCount(groupId: string, completed: number, total?: number): void {
    const group = this.#groups.get(groupId);
    if (!group || this.#disposed || group.status === 'cancelled') {
      return;
    }
    if (total !== undefined) {
      group.totalItems = Math.max(0, total);
    }
    group.completedItems = Math.max(0, completed);
    if (group.status === 'pending') {
      group.status = 'active';
    }
    this.#scheduleOrEmit();
  }

  public syncGroupTasks(
    groupId: string,
    tasks: readonly ActiveParallelTask[],
    completed: number,
    total?: number,
    labelOverride?: string
  ): void {
    const group = this.#groups.get(groupId);
    if (!group || this.#disposed || group.status === 'cancelled') {
      return;
    }
    const buildKey = (
      list: Iterable<{
        readonly slot: number;
        readonly fileName: string;
        readonly stageLabel?: string;
        readonly getProgress?: () => number | undefined;
      }>
    ): string =>
      [...list]
        .map((t) => {
          const p = t.getProgress?.();
          return `${String(t.slot)}:${t.fileName}:${t.stageLabel ?? ''}:${p !== undefined && p > 0 ? 'p' : '0'}`;
        })
        .join('|');
    const prevCount = group.completedItems;
    const prevTaskKey = buildKey(group.tasks.values());
    if (total !== undefined) {
      group.totalItems = Math.max(0, total);
    }
    if (labelOverride !== undefined) {
      group.label = labelOverride;
    }
    group.completedItems = Math.max(0, completed);
    if (group.status === 'pending') {
      group.status = 'active';
    }
    group.tasks.clear();
    for (const task of tasks) {
      const frac = task.percent !== undefined ? task.percent / PERCENT_SCALE : undefined;
      group.tasks.set(`${groupId}:${String(task.slot)}:${task.fileName}`, {
        taskId: `${groupId}:${String(task.slot)}`,
        groupId,
        slot: task.slot,
        itemId: task.itemId,
        fileName: task.fileName,
        stageLabel: task.stageLabel,
        canSkip: Boolean(task.canSkip),
        getProgress: frac !== undefined ? () => frac : undefined
      });
    }
    const nextTaskKey = buildKey(group.tasks.values());
    if (completed !== prevCount || nextTaskKey !== prevTaskKey) {
      this.#emitIfChanged();
      this.#syncPollingTimer();
    } else {
      this.#scheduleOrEmit();
    }
  }

  public startTask(groupId: string, taskId: string, config: JobProgressTaskConfig): void {
    const group = this.#groups.get(groupId);
    if (!group || this.#disposed || group.status === 'cancelled') {
      return;
    }
    if (group.status === 'pending') {
      group.status = 'active';
    }
    group.tasks.set(taskId, {
      taskId,
      groupId,
      slot: config.slot,
      itemId: config.itemId,
      fileName: config.fileName,
      stageLabel: config.stageLabel,
      canSkip: Boolean(config.canSkip),
      getProgress: config.getProgress
    });
    this.#emitIfChanged();
    this.#syncPollingTimer();
  }

  public finishTask(groupId: string, taskId: string): void {
    this.#endTask(groupId, taskId);
  }

  public failTask(groupId: string, taskId: string): void {
    this.#endTask(groupId, taskId);
  }

  public getSnapshot(): JobProgressSnapshot {
    const activeGroups: JobGroupProgress[] = [];
    const activeTasks: ActiveParallelTask[] = [];
    let activeWeightSum = 0;
    let weightedSum = 0;
    let nonCancelledCount = 0;
    let completedCount = 0;

    for (const group of this.#groups.values()) {
      if (group.status !== 'cancelled') {
        nonCancelledCount += 1;
        if (group.status === 'completed') {
          completedCount += 1;
        }
        const frac = computeGroupFraction(group);
        activeWeightSum += group.weight;
        weightedSum += group.weight * frac;
      }

      if (group.status === 'active') {
        const frac = computeGroupFraction(group);
        activeGroups.push({
          groupId: group.groupId,
          badgeKey: group.badgeKey,
          badgeText: JOB_STAGE_BADGE_LABELS[group.badgeKey],
          label: group.label,
          completedItems: group.completedItems,
          totalItems: group.totalItems,
          percent: Math.round(frac * PERCENT_SCALE)
        });

        for (const task of group.tasks.values()) {
          const raw = task.getProgress?.();
          const taskPercent =
            raw !== undefined ? Math.round(clamp01(raw) * PERCENT_SCALE) : undefined;
          activeTasks.push({
            slot: task.slot,
            itemId: task.itemId,
            fileName: task.fileName,
            percent: taskPercent,
            taskKey: `${group.badgeKey}:${String(task.slot)}`,
            canSkip: task.canSkip,
            stageLabel: task.stageLabel ?? group.label
          });
        }
      }
    }

    const allCompleted = nonCancelledCount > 0 && completedCount === nonCancelledCount;
    const rawOverall = allCompleted
      ? 1
      : activeWeightSum > 0
        ? clamp01(weightedSum / activeWeightSum)
        : 0;
    this.#monotonicFloor = Math.max(this.#monotonicFloor, rawOverall);
    const overallFraction = allCompleted ? 1 : this.#monotonicFloor;
    const overallPercent = Math.round(overallFraction * PERCENT_SCALE);

    const primaryGroup = activeGroups[0];
    const stageLabel = primaryGroup ? primaryGroup.label : allCompleted ? 'Completed' : 'Preparing';

    return {
      overallFraction,
      overallPercent,
      totalItems: primaryGroup?.totalItems ?? 0,
      completedItems: primaryGroup?.completedItems ?? 0,
      stageLabel,
      activeGroups,
      activeTasks
    };
  }

  public emitNow(): void {
    if (this.#disposed) {
      return;
    }
    this.#emitIfChanged(true);
  }

  public dispose(): void {
    this.#disposed = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#groups.clear();
  }

  #endTask(groupId: string, taskId: string): void {
    const group = this.#groups.get(groupId);
    if (!group || this.#disposed) {
      return;
    }
    if (group.tasks.delete(taskId) && group.status !== 'cancelled') {
      group.completedItems += 1;
    }
    this.#emitIfChanged();
    this.#syncPollingTimer();
  }

  #hasPolledTasks(): boolean {
    for (const group of this.#groups.values()) {
      if (group.status !== 'active') {
        continue;
      }
      for (const task of group.tasks.values()) {
        if (task.getProgress) {
          return true;
        }
      }
    }
    return false;
  }

  #syncPollingTimer(): void {
    if (this.#disposed) {
      return;
    }
    if (!this.#hasPolledTasks()) {
      if (this.#timer !== null) {
        clearTimeout(this.#timer);
        this.#timer = null;
      }
      return;
    }
    if (this.#timer === null) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        if (!this.#disposed) {
          this.#emitIfChanged();
          this.#syncPollingTimer();
        }
      }, this.#coalesceMs);
    }
  }

  #scheduleOrEmit(): void {
    if (this.#disposed) {
      return;
    }
    if (this.#timer === null) {
      this.#emitIfChanged();
      this.#timer = setTimeout(() => {
        this.#timer = null;
        if (!this.#disposed) {
          this.#emitIfChanged();
          this.#syncPollingTimer();
        }
      }, this.#coalesceMs);
    }
  }

  #emitIfChanged(force = false): void {
    if (this.#disposed) {
      return;
    }
    const snapshot = this.getSnapshot();
    const sig = JSON.stringify(snapshot);
    if (!force && sig === this.#lastSignature) {
      return;
    }
    this.#lastSignature = sig;
    this.#onEmit(snapshot);
  }
}
