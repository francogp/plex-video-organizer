import type {
  ConflictDecision,
  EtaState,
  LogLevel,
  MetadataLanguageCode,
  VerifierEntry,
  VerifierEntryId,
  VerifierState
} from '../../domain/types.ts';
import type { AppConfig } from '../config.ts';
import type { EtaPredictor } from './etaPredictor.ts';
import { JobProgressCoordinator } from './jobProgressCoordinator.ts';
import { applyVerifierRenames, scanLibrariesForCompliance } from './libraryVerifierService.ts';

const VERIFIER_FS_WEIGHT = 0.2;
const VERIFIER_PROBE_WEIGHT = 0.8;
const VERIFIER_FIX_WEIGHT = 0.5;

function createVerifierProgressCoordinator(
  onProgress: (progress: NonNullable<VerifierState['progress']>) => void
): {
  readonly coordinator: JobProgressCoordinator;
  readonly setEta: (etaSeconds: number | undefined, etaState: EtaState | undefined) => void;
} {
  let latestEtaSeconds: number | undefined;
  let latestEtaState: EtaState | undefined;
  const coordinator = new JobProgressCoordinator((snap) => {
    onProgress({
      completed: snap.completedItems,
      total: snap.totalItems,
      percent: snap.overallPercent,
      stageLabel: snap.stageLabel,
      activeTasks: snap.activeTasks,
      activeGroups: snap.activeGroups,
      etaSeconds: latestEtaSeconds,
      etaState: latestEtaState
    });
  });
  return {
    coordinator,
    setEta: (etaSeconds, etaState): void => {
      latestEtaSeconds = etaSeconds;
      latestEtaState = etaState;
    }
  };
}

export async function executeVerifierScan(options: {
  readonly config: AppConfig;
  readonly preferredLanguages: readonly MetadataLanguageCode[];
  readonly recalculateTags: boolean;
  readonly etaPredictor?: EtaPredictor;
  readonly onCoordinatorCreated?: (coordinator: JobProgressCoordinator) => void;
  readonly onLog: (level: LogLevel, message: string) => void;
  readonly onProgress: (progress: NonNullable<VerifierState['progress']>) => void;
  readonly onComplete: (
    nextState: VerifierState,
    issueCount: number,
    roots: number,
    files: number
  ) => void;
  readonly onError: (msg: string) => void;
}): Promise<void> {
  const { coordinator, setEta } = createVerifierProgressCoordinator(options.onProgress);
  coordinator.registerGroup({
    groupId: 'verifier_fs',
    badgeKey: 'verifier',
    label: 'Scanning libraries',
    totalItems: 0,
    weight: VERIFIER_FS_WEIGHT,
    active: true
  });
  coordinator.registerGroup({
    groupId: 'verifier_probe',
    badgeKey: 'probe',
    label: 'Checking compliance',
    totalItems: 0,
    weight: VERIFIER_PROBE_WEIGHT
  });
  options.onCoordinatorCreated?.(coordinator);

  try {
    const result = await scanLibrariesForCompliance(
      options.config,
      options.onLog,
      undefined,
      (progress): void => {
        setEta(progress.etaSeconds, progress.etaState);
        const isProbeStage =
          progress.activeTasks.length > 0 || progress.stageLabel.includes('Probe');
        if (isProbeStage) {
          coordinator.completeGroup('verifier_fs');
          coordinator.syncGroupTasks(
            'verifier_probe',
            progress.activeTasks,
            progress.completed,
            progress.total
          );
        } else {
          coordinator.updateGroupCount('verifier_fs', progress.completed, progress.total);
        }
      },
      options.preferredLanguages,
      options.recalculateTags,
      options.etaPredictor
    );
    coordinator.completeGroup('verifier_fs');
    coordinator.completeGroup('verifier_probe');
    options.onComplete(
      {
        scanning: false,
        fixing: false,
        progress: null,
        summary: result.summary,
        entries: result.entries,
        lastFixResult: null
      },
      result.summary.issueCount,
      result.summary.totalRootsAnalyzed,
      result.summary.totalFilesAnalyzed
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    options.onError(msg);
  } finally {
    coordinator.dispose();
  }
}

export async function executeVerifierFix(options: {
  readonly config: AppConfig;
  readonly preferredLanguages: readonly MetadataLanguageCode[];
  readonly selected: readonly VerifierEntry[];
  readonly conflictResolutions?: Readonly<Partial<Record<VerifierEntryId, ConflictDecision>>>;
  readonly recalculateTags?: boolean;
  readonly etaPredictor?: EtaPredictor;
  readonly onCoordinatorCreated?: (coordinator: JobProgressCoordinator) => void;
  readonly onLog: (level: LogLevel, message: string) => void;
  readonly onProgress: (progress: NonNullable<VerifierState['progress']>) => void;
  readonly onComplete: (nextState: VerifierState) => void;
  readonly onError: (msg: string) => void;
}): Promise<void> {
  const { coordinator, setEta } = createVerifierProgressCoordinator(options.onProgress);
  coordinator.registerGroup({
    groupId: 'verifier_fix',
    badgeKey: 'verifier',
    label: 'Applying bottom-up renames',
    totalItems: options.selected.length,
    weight: VERIFIER_FIX_WEIGHT,
    active: true
  });
  coordinator.registerGroup({
    groupId: 'verifier_rescan',
    badgeKey: 'probe',
    label: 'Re-verifying libraries',
    totalItems: 0,
    weight: VERIFIER_FIX_WEIGHT
  });
  options.onCoordinatorCreated?.(coordinator);

  try {
    const fixResult = await applyVerifierRenames(
      options.config,
      options.selected,
      options.onLog,
      (progress): void => {
        setEta(progress.etaSeconds, progress.etaState);
        coordinator.syncGroupTasks(
          'verifier_fix',
          progress.activeTasks,
          progress.completed,
          progress.total
        );
      },
      options.conflictResolutions,
      options.etaPredictor
    );
    coordinator.completeGroup('verifier_fix');
    options.onLog(
      fixResult.failures.length > 0 ? 'warn' : 'info',
      `Verifier fix finished: ${String(fixResult.fixedEntries)}/${String(options.selected.length)} fixed (${String(fixResult.renamedSteps)} rename steps, ${String(fixResult.movedToInput)} moved to INPUT).`
    );
    options.etaPredictor?.resetStages();
    const rescan = await scanLibrariesForCompliance(
      options.config,
      options.onLog,
      undefined,
      (progress): void => {
        setEta(progress.etaSeconds, progress.etaState);
        coordinator.syncGroupTasks(
          'verifier_rescan',
          progress.activeTasks,
          progress.completed,
          progress.total
        );
      },
      options.preferredLanguages,
      options.recalculateTags ?? false,
      options.etaPredictor
    );
    coordinator.completeGroup('verifier_rescan');
    options.onComplete({
      scanning: false,
      fixing: false,
      progress: null,
      summary: rescan.summary,
      entries: rescan.entries,
      lastFixResult: {
        renamedFiles: fixResult.renamedFiles,
        renamedDirs: fixResult.renamedDirs,
        movedToInput: fixResult.movedToInput,
        errors: fixResult.failures.map((f): string => `${f.currentRootName}: ${f.error}`)
      }
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    options.onError(msg);
  } finally {
    coordinator.dispose();
  }
}
