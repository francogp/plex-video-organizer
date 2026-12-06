import type { ActiveParallelTask, JobPhase } from '../../domain/types.ts';

export interface ParsedTaskDisplay {
  readonly slotLabel: string;
  readonly stageText: string | undefined;
  readonly displayName: string;
}

export interface OverallBarLabelOptions {
  readonly percent: number;
  readonly completed: number;
  readonly total: number;
  readonly stageLabel?: string;
  readonly fallbackStage: string;
}

const TRAILING_COUNT_REGEX = /\s+\(\d+\/\d+\)$/;

function stripTrailingCount(label: string): string {
  return label.replace(TRAILING_COUNT_REGEX, '').trim();
}

/** Splits an active task filename/stage suffix into structured card display tokens. */
export function parseTaskDisplay(
  task: ActiveParallelTask,
  fallbackStageLabel?: string
): ParsedTaskDisplay {
  const slotLabel = `Slot ${String(task.slot + 1)}`;
  const separator = ' · ';
  const sepIdx = task.fileName.lastIndexOf(separator);
  if (sepIdx > 0) {
    const baseName = task.fileName.slice(0, sepIdx).trim();
    const suffixStage = stripTrailingCount(task.fileName.slice(sepIdx + separator.length));
    return {
      slotLabel,
      stageText: suffixStage || undefined,
      displayName: baseName || task.fileName
    };
  }
  const cleanFallback = fallbackStageLabel ? stripTrailingCount(fallbackStageLabel) : '';
  return {
    slotLabel,
    stageText: cleanFallback || undefined,
    displayName: task.fileName
  };
}

/** Formats a concise, non-redundant label for the overall progress bar. */
export function formatOverallBarLabel(options: OverallBarLabelOptions): string {
  if (options.total > 0) {
    return `Overall · ${String(options.percent)}% (${String(options.completed)}/${String(options.total)})`;
  }
  const activeStage = options.stageLabel?.trim() || options.fallbackStage;
  return `Overall · ${activeStage}`;
}

/** Returns the default stage label when a phase has no explicit active job stage yet. */
export function getPhaseFallbackStage(phase: JobPhase): string {
  return phase === 'SCANNING' ? 'Discovering media files' : 'Preparing job';
}
