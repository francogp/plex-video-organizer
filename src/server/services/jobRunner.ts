import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import * as v from 'valibot';

import {
  DEFAULT_AUDIO_PREFERRED_LANGUAGES,
  DEFAULT_PREFERRED_LANGUAGES,
  JOB_RETRY_ATTEMPTS,
  MAX_JOB_RETRY_ATTEMPTS,
  MAX_SERVER_LOG_ENTRIES
} from '../../domain/constants.ts';
import { hasEffectiveSpanishAudio } from '../../domain/spanishAudioDetector.ts';
import {
  formatConfigSubtitlesPrefix,
  isSubtitleSyncReportBlocking,
  resolveSubtitleStorageScope,
  selectActiveSpanishSubtitle
} from '../../domain/subtitleSync.ts';
import {
  forceAudioOrderOnItem,
  hasUnresolvedUndeterminedAudio,
  reapplyAudioFilterToItem,
  shouldResetConflictResolution
} from '../../domain/trackSelection.ts';
import {
  AudioLanguageCodeSchema,
  MetadataLanguageCodeSchema,
  SubtitleProviderIdSchema,
  asJobId,
  sanitizeConflictResolutions,
  type ActiveJobProgress,
  type AudioLanguageCode,
  type ClientId,
  type ConflictDecision,
  type EpisodeOrderMode,
  type EtaSimulationSnapshot,
  type ExternalSubtitleFile,
  type ItemId,
  type ItemPatch,
  type JobId,
  type JobItemError,
  type JobPhase,
  type JobRetryAttempt,
  type LockErrorCode,
  type LogLevel,
  type MediaKind,
  type MetadataCandidate,
  type MetadataLanguageCode,
  type OrganizerStatePayload,
  type ScannedItem,
  type ServerInitStatus,
  type SseLogEvent,
  type SseProgressEvent,
  type SubtitleCandidate,
  type SubtitleProviderQuotaInfo,
  type SubtitleProviderSearchSummary,
  type SubtitleSearchResult,
  type SubtitleSyncProgressEvent,
  type SubtitleSyncReport,
  type VerifierEntry,
  type VerifierEntryId,
  type VerifierState
} from '../../domain/types.ts';
import {
  buildDisplayMountPathsMap,
  buildMountPathsMap,
  inspectMountAtomicRenameCapability,
  resolvePortableInputPath,
  resolveServerTag,
  type AppConfig
} from '../config.ts';
import { resolveAppTimeZone } from './apiRateLimitGuard.ts';
import { EtaPredictor } from './etaPredictor.ts';
import {
  computeFastFileFingerprint,
  getNonEmptyContentHash,
  type FileContentFingerprint
} from './fileFingerprint.ts';
import { cleanupOrphanTempFiles } from './fileMover.ts';
import {
  buildIdleEtaSimulationSnapshot,
  executeMoveJob,
  selectProcessableQueueItems
} from './jobExecutionService.ts';
import type { JobProgressCoordinator } from './jobProgressCoordinator.ts';
import { initVerifierFixEtaStage } from './libraryVerifierService.ts';
import { detectFfmpegVersion, probeMedia } from './media/ffmpegRunner.ts';
import { configureMetadataCache } from './metadata/metadataCache.ts';
import { runPreflightCheck, type PreflightReport } from './preflight.ts';
import {
  formatAutoSubtitleCompositeKey,
  openScanCacheDb,
  withAppDbPathSync,
  type AutoDownloadedSubtitleKey,
  type AutoDownloadedSubtitleRecord,
  type ItemManualOverride,
  type ItemTrackOverride,
  type PersistedActiveRun,
  type PersistedSubtitleProviderState,
  type ScanCacheDb
} from './scanCacheDb.ts';
import {
  annotateQueueItemsWithMounts,
  applyBulkPatchToItems,
  applyPatchToItem,
  attachDownloadedSubtitle,
  buildAutoSubtitleKey,
  buildItemManualOverridePayload,
  executeScanWorkflow,
  hasTrackOverridePatch,
  normalizePosixRelativePath,
  searchMetadataCatalog
} from './scanMetadataService.ts';
import {
  SubtitleProviderRegistry,
  parseCompleteSubtitleProviderOrder
} from './subtitles/subtitleProviderRegistry.ts';
import {
  downloadSubtitleCandidateForItem,
  searchSpanishSubtitlesForItem
} from './subtitles/subtitleService.ts';
import {
  SubtitleSyncValidationError,
  deleteItemSubtitleShadow as deleteSubtitleShadowFile,
  findBestSubtitleCandidateForItem,
  purgeExpiredBackups,
  repairItemSubtitleSync as repairSubtitleSyncFile,
  verifyItemSubtitleSync
} from './subtitles/subtitleSyncService.ts';
import { executeVerifierFix, executeVerifierScan } from './verifierJobService.ts';

export class LockConflictError extends Error {
  public readonly code: LockErrorCode;

  public constructor(code: LockErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export class ServerInitializingError extends Error {
  public constructor(message = 'Server is still initializing mounts and cache.') {
    super(message);
  }
}

export class InvalidPreferencesError extends Error {
  public constructor(
    message = 'Preferences must provide non-empty arrays of valid language codes.'
  ) {
    super(message);
  }
}

export class InvalidSubtitleProviderError extends Error {
  public constructor(message = 'Invalid subtitle provider or payload.') {
    super(message);
  }
}

function parseUniqueLanguageList<
  TSchema extends v.BaseSchema<unknown, string, v.BaseIssue<unknown>>
>(raw: unknown, itemSchema: TSchema): readonly v.InferOutput<TSchema>[] {
  const result = v.safeParse(v.pipe(v.array(itemSchema), v.minLength(1)), raw);
  if (!result.success) {
    throw new InvalidPreferencesError();
  }
  return Array.from(new Set(result.output));
}

export interface SseSubscriber {
  send(event: string, data: unknown): void;
}

function createMissingSpanishSubtitleError(): SubtitleSyncValidationError {
  return new SubtitleSyncValidationError('No active non-forced Spanish subtitle found for item.');
}

function hasManualOverridePatch(patch: ItemPatch): boolean {
  return (
    patch.mediaKind !== undefined ||
    patch.category !== undefined ||
    patch.selectedMetadata !== undefined ||
    patch.candidates !== undefined ||
    patch.edition !== undefined ||
    patch.episodeOrder !== undefined ||
    patch.include !== undefined
  );
}

export class JobRunner {
  readonly #config: AppConfig;
  #initStatus: ServerInitStatus = 'initializing';
  #ffmpegVersion: string | null = null;
  #phase: JobPhase = 'IDLE';
  #revision = 0;
  #lockOwnerClientId: ClientId | null = null;
  #items: ScannedItem[] = [];
  #conflictResolutions: Partial<Record<ItemId, ConflictDecision>> = {};
  #activeJob: ActiveJobProgress | null = null;
  #activeEtaPredictor: EtaPredictor | null = null;
  #activeCoordinator: JobProgressCoordinator | null = null;
  #lastError: string | null = null;
  readonly #activeChildren = new Set<ChildProcess>();
  readonly #activeScanChildrenByItemId = new Map<ItemId, ChildProcess>();
  readonly #skippedScanItemIds = new Set<ItemId>();
  #cancelledByUnlock = false;
  #audioAnalysisCancelled = false;
  #subtitlesCancelled = false;
  #shuttingDown = false;
  #drainingAfterCurrent = false;
  #activeRun: PersistedActiveRun | null = null;
  readonly #inFlightItemIds = new Set<ItemId>();
  #activeRunPromise: Promise<void> | null = null;
  readonly #recentLogs: SseLogEvent[] = [];
  readonly #subscribers = new Set<SseSubscriber>();
  #resolvedDbPath: string | null = null;
  #lastJobErrors: JobItemError[] = [];
  #queueFallbackWarned = false;
  #verifier: VerifierState = {
    scanning: false,
    fixing: false,
    summary: null,
    entries: [],
    lastFixResult: null
  };
  #lastVerifierRecalculateTags = false;
  #preferredLanguages: readonly MetadataLanguageCode[] = [...DEFAULT_PREFERRED_LANGUAGES];
  #audioPreferredLanguages: readonly AudioLanguageCode[] = [...DEFAULT_AUDIO_PREFERRED_LANGUAGES];
  readonly #autoDownloadSubtitles: boolean;
  readonly #searchSubtitles: typeof searchSpanishSubtitlesForItem;
  readonly #downloadSubtitle: typeof downloadSubtitleCandidateForItem;
  readonly #subtitleRegistry: SubtitleProviderRegistry;
  readonly #refreshSubtitleQuotasOnInit: boolean;
  readonly #serverTag: string;
  #hydratedSubtitleStates: readonly PersistedSubtitleProviderState[] = [];

  public constructor(
    config: AppConfig,
    options?: {
      readonly autoDownloadSubtitles?: boolean;
      readonly refreshSubtitleQuotasOnInit?: boolean;
      readonly searchSubtitles?: typeof searchSpanishSubtitlesForItem;
      readonly downloadSubtitle?: typeof downloadSubtitleCandidateForItem;
    }
  ) {
    this.#config = config;
    this.#serverTag = resolveServerTag(config.serverId);
    this.#autoDownloadSubtitles =
      options?.autoDownloadSubtitles ?? process.env['VITEST'] !== 'true';
    this.#refreshSubtitleQuotasOnInit =
      options?.refreshSubtitleQuotasOnInit ?? process.env['VITEST'] !== 'true';
    this.#searchSubtitles = options?.searchSubtitles ?? searchSpanishSubtitlesForItem;
    this.#downloadSubtitle = options?.downloadSubtitle ?? downloadSubtitleCandidateForItem;
    this.#subtitleRegistry = new SubtitleProviderRegistry({
      config: this.#config,
      loadStates: () => this.#hydratedSubtitleStates,
      saveState: (state) => {
        this.#withLogDb((db) => {
          db.upsertSubtitleProviderState(state);
        }, 'persist subtitle provider state');
      },
      onChange: (providers) => {
        this.#emitSubtitleProviders(providers);
      },
      onLog: (level, message) => {
        this.#emitLog(level, message);
      }
    });
  }

  #emitFallbackWarningOnce = (warning: string): void => {
    if (!this.#queueFallbackWarned) {
      this.#queueFallbackWarned = true;
      console.warn(warning);
      this.#emitLog('warn', warning);
    }
  };

  public async init(mountErrors: readonly string[] = []): Promise<void> {
    const removedOrphans = await cleanupOrphanTempFiles(this.#config.inputDir, {
      serverTag: this.#serverTag
    });
    await configureMetadataCache(this.#config.configDir, this.#emitFallbackWarningOnce);

    let interruptedRun: PersistedActiveRun | null = null;
    const db = await openScanCacheDb(
      this.#config.configDir,
      undefined,
      this.#emitFallbackWarningOnce
    );
    try {
      this.#resolvedDbPath = db.dbPath;
      const savedLogs = db.loadRecentLogs(MAX_SERVER_LOG_ENTRIES);
      if (savedLogs.length > 0) {
        this.#recentLogs.splice(0, this.#recentLogs.length, ...savedLogs);
      }
      interruptedRun = db.getActiveRun();
      const savedQueue = db.getQueueState();
      if (savedQueue) {
        this.#revision = savedQueue.revision;
        this.#items = [...savedQueue.items];
      }
      this.#conflictResolutions = db.getConflictResolutions();
      const savedPrefs = db.getPreferences();
      if (savedPrefs?.preferredLanguages) {
        this.#preferredLanguages = parseUniqueLanguageList(
          savedPrefs.preferredLanguages,
          MetadataLanguageCodeSchema
        );
      }
      if (savedPrefs?.audioPreferredLanguages) {
        this.#audioPreferredLanguages = parseUniqueLanguageList(
          savedPrefs.audioPreferredLanguages,
          AudioLanguageCodeSchema
        );
      }
      if (savedPrefs?.subtitleProviderOrder) {
        const validatedOrder = parseCompleteSubtitleProviderOrder(savedPrefs.subtitleProviderOrder);
        if (validatedOrder) {
          this.#subtitleRegistry.setProviderOrder(validatedOrder);
        }
      }
      this.#hydratedSubtitleStates = db.getAllSubtitleProviderStates();
      this.#subtitleRegistry.hydrate();
    } finally {
      db.close();
    }

    this.#ffmpegVersion = await detectFfmpegVersion();
    const atomicReport = await inspectMountAtomicRenameCapability(this.#config);
    if (atomicReport.allSameDevice) {
      this.#emitLog(
        'info',
        `Atomic rename ready: inputDir shares filesystem device with ${atomicReport.sameDeviceTargets.join(', ')}.`
      );
    } else if (atomicReport.crossDeviceTargets.length > 0) {
      this.#emitLog(
        'warn',
        `Cross-device mounts detected (${atomicReport.crossDeviceTargets.join(', ')}) — moves will fall back to copy+unlink (EXDEV). Share a single MEDIA_ROOT:/data bind mount on the same filesystem/dataset (nested ZFS datasets or Btrfs subvolumes also trigger EXDEV).`
      );
    }
    if (this.#items.length > 0) {
      this.#items = await annotateQueueItemsWithMounts(this.#items, this.#config);
      this.#phase = 'READY';
    }
    this.#emitLog(
      'info',
      `Server started (PID ${String(process.pid)}, Node ${process.version}, FFmpeg ${this.#ffmpegVersion ?? 'unknown'}, ${String(this.#items.length)} queued item(s)).`
    );
    if (removedOrphans > 0) {
      this.#emitLog(
        'warn',
        `Cleaned up ${String(removedOrphans)} orphan temporary file(s) from an interrupted run.`
      );
    }
    if (interruptedRun) {
      if (interruptedRun.kind === 'job') {
        await this.#resumeInterruptedJob(interruptedRun, mountErrors);
      } else {
        this.#clearActiveRun();
        const jobTag = interruptedRun.jobId ? ` (${interruptedRun.jobId})` : '';
        this.#emitLog(
          'warn',
          `Server restarted while ${interruptedRun.kind}${jobTag} was in progress (started ${interruptedRun.startedAt}, ${String(this.#items.length)} item(s) still in queue).`
        );
      }
    }
    this.#initStatus = 'ready';
    this.#emitState();
    if (this.#refreshSubtitleQuotasOnInit) {
      void this.#subtitleRegistry.refreshQuotas();
    }
  }

  #emitSubtitleProviders(providers: readonly SubtitleProviderQuotaInfo[]): void {
    const payload = { providers };
    for (const sub of this.#subscribers) {
      sub.send('subtitle-providers', payload);
    }
  }

  public subscribe(sub: SseSubscriber): () => void {
    this.#subscribers.add(sub);
    sub.send('state', this.getState());
    return (): void => {
      this.#subscribers.delete(sub);
    };
  }

  public getState(): OrganizerStatePayload {
    return {
      phase: this.#phase,
      initStatus: this.#initStatus,
      ffmpegVersion: this.#ffmpegVersion,
      revision: this.#revision,
      lockOwnerClientId: this.#lockOwnerClientId,
      mountPaths: buildDisplayMountPathsMap(this.#config),
      items: this.#items,
      activeJob: this.#activeJob,
      lastError: this.#lastError,
      lastJobErrors: [...this.#lastJobErrors],
      logs: [...this.#recentLogs],
      verifier: this.#verifier,
      preferredLanguages: [...this.#preferredLanguages],
      audioPreferredLanguages: [...this.#audioPreferredLanguages],
      conflictResolutions: { ...this.#conflictResolutions },
      appTimeZone: resolveAppTimeZone(),
      subtitleProviders: this.#subtitleRegistry.getSnapshots()
    };
  }

  /** Returns live snapshots for all 6 subtitle API providers. */
  public getSubtitleProviders(): readonly SubtitleProviderQuotaInfo[] {
    return this.#subtitleRegistry.getSnapshots();
  }

  /** Refreshes live subtitle provider quotas from upstream APIs. */
  public async refreshSubtitleProviders(
    clientId: ClientId
  ): Promise<readonly SubtitleProviderQuotaInfo[]> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    return await this.#subtitleRegistry.refreshQuotas();
  }

  /** Enables or disables a subtitle provider persistently in SQLite. */
  public setSubtitleProviderEnabled(
    clientId: ClientId,
    rawProvider: string,
    rawEnabled: unknown
  ): readonly SubtitleProviderQuotaInfo[] {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    const parsedProvider = v.safeParse(SubtitleProviderIdSchema, rawProvider);
    const parsedEnabled = v.safeParse(v.boolean(), rawEnabled);
    if (!parsedProvider.success || !parsedEnabled.success) {
      throw new InvalidSubtitleProviderError(
        `Invalid subtitle provider "${rawProvider}" or enabled flag.`
      );
    }
    const snapshots = this.#subtitleRegistry.setProviderEnabled(
      parsedProvider.output,
      parsedEnabled.output
    );
    this.#emitLog(
      'info',
      `Subtitle provider ${parsedProvider.output} ${parsedEnabled.output ? 'enabled' : 'disabled'} by ${clientId}.`
    );
    return snapshots;
  }

  /** Updates and persists the failover priority order of subtitle providers. */
  public async setSubtitleProviderOrder(
    clientId: ClientId,
    rawOrder: unknown
  ): Promise<readonly SubtitleProviderQuotaInfo[]> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    const validatedOrder = parseCompleteSubtitleProviderOrder(rawOrder);
    if (!validatedOrder) {
      throw new InvalidSubtitleProviderError(
        'Subtitle provider order must contain all 6 unique provider IDs.'
      );
    }
    const snapshots = this.#subtitleRegistry.setProviderOrder(validatedOrder);
    await this.#persistPreferences();
    this.#emitLog(
      'info',
      `Subtitle failover order updated by ${clientId}: ${validatedOrder.join(' -> ')}.`
    );
    return snapshots;
  }

  /** Returns live or pre-flight ETA simulation data across all parallel slots and pending items. */
  public async getEtaSimulationSnapshot(
    verifierEntryIds?: readonly VerifierEntryId[]
  ): Promise<EtaSimulationSnapshot> {
    if (this.#activeEtaPredictor) {
      const mode =
        this.#phase === 'SCANNING' || this.#verifier.scanning ? 'scanning' : 'processing';
      return this.#activeEtaPredictor.getSimulationSnapshot(
        mode,
        undefined,
        this.#activeCoordinator?.getSnapshot().overallFraction
      );
    }
    if (verifierEntryIds !== undefined) {
      const selectedSet = new Set(verifierEntryIds);
      const selectedEntries = this.#verifier.entries.filter((entry) => selectedSet.has(entry.id));
      if (selectedEntries.length === 0) {
        return new EtaPredictor({ serverId: this.#config.serverId }).getSimulationSnapshot(
          'preview'
        );
      }
      const session = await this.#createEtaPredictorSession();
      try {
        initVerifierFixEtaStage(session.etaPredictor, selectedEntries);
        return session.etaPredictor.getSimulationSnapshot('preview');
      } finally {
        session.dispose();
      }
    }
    return buildIdleEtaSimulationSnapshot({
      configDir: this.#config.configDir,
      serverId: this.#config.serverId,
      items: this.#items,
      conflictResolutions: this.#conflictResolutions,
      onDbFallbackWarning: this.#emitFallbackWarningOnce
    });
  }

  public async updatePreferences(input: {
    readonly preferredLanguages?: unknown;
    readonly audioPreferredLanguages?: unknown;
  }): Promise<OrganizerStatePayload> {
    this.#assertInitialized();
    const hasTitle = input.preferredLanguages !== undefined;
    const hasAudio = input.audioPreferredLanguages !== undefined;
    if (!hasTitle && !hasAudio) {
      throw new InvalidPreferencesError();
    }

    if (hasTitle) {
      this.#preferredLanguages = parseUniqueLanguageList(
        input.preferredLanguages,
        MetadataLanguageCodeSchema
      );
    }

    if (hasAudio) {
      this.#audioPreferredLanguages = parseUniqueLanguageList(
        input.audioPreferredLanguages,
        AudioLanguageCodeSchema
      );

      if (!this.#isActiveRun && this.#items.length > 0) {
        let updatedAny = false;
        this.#items = this.#items.map((item) => {
          const stem = path.basename(item.fileName, path.extname(item.fileName));
          const next = reapplyAudioFilterToItem(item, stem, this.#audioPreferredLanguages);
          if (next !== item) {
            updatedAny = true;
          }
          return next;
        });
        if (updatedAny) {
          this.#revision += 1;
          await this.#persistQueue();
        }
      }
    }

    await this.#persistPreferences();
    this.#emitState();
    return this.getState();
  }

  /**
   * Forces the active audio language priority order as the default track on the selected queued
   * items, overriding container defaults and per-item `audioFilterCustomized` flags.
   */
  public async forceAudioLanguageOrder(
    clientId: ClientId,
    revision: number,
    itemIds: readonly ItemId[]
  ): Promise<OrganizerStatePayload> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    this.#assertNoActiveJob();
    this.#assertVerifierIdle();
    this.#assertRevision(revision);

    const targetIds = new Set(itemIds);
    let selectedCount = 0;
    const updatedItems: ScannedItem[] = [];
    const nextItems = this.#items.map((item) => {
      if (!targetIds.has(item.id)) {
        return item;
      }
      selectedCount += 1;
      const stem = path.basename(item.fileName, path.extname(item.fileName));
      const next = forceAudioOrderOnItem(item, stem, this.#audioPreferredLanguages);
      if (next !== item) {
        updatedItems.push(next);
      }
      return next;
    });

    const orderSummary = this.#audioPreferredLanguages.join(' > ');
    if (updatedItems.length > 0) {
      const resolvedHashes = await this.#resolveMissingContentHashes(updatedItems);
      this.#assertIdleRevision(revision);
      const patchedUpdated = updatedItems.map((it) => {
        const hash = resolvedHashes.get(it.id);
        return hash ? { ...it, contentHash: hash } : it;
      });
      const updatedById = new Map(patchedUpdated.map((it) => [it.id, it]));
      this.#items = nextItems.map((it) => updatedById.get(it.id) ?? it);
      this.#revision += 1;
      this.#persistItemTrackOverrides(patchedUpdated);
      await this.#persistQueue();
      this.#emitLog(
        'info',
        `Forced audio language order (${orderSummary}) on ${String(updatedItems.length)}/${String(selectedCount)} selected item(s).`
      );
    } else {
      this.#emitLog(
        'info',
        `Audio language order (${orderSummary}) already matches all ${String(selectedCount)} selected item(s).`
      );
    }

    this.#emitState();
    return this.getState();
  }

  public clearLogs(): OrganizerStatePayload {
    this.#recentLogs.length = 0;
    this.#lastError = null;
    this.#lastJobErrors = [];
    this.#withLogDb((db) => {
      db.clearLogs();
    });
    this.#emitState();
    return this.getState();
  }

  #withLogDb(fn: Parameters<typeof withAppDbPathSync>[1], errorContext?: string): void {
    if (!this.#resolvedDbPath) {
      return;
    }
    try {
      withAppDbPathSync(this.#resolvedDbPath, fn);
    } catch (err) {
      if (errorContext) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`Failed to ${errorContext}: ${msg}`);
      }
      // Keep in-memory & SSE log delivery resilient if SQLite write fails
    }
  }

  #setActiveRun(run: PersistedActiveRun): void {
    this.#activeRun = run;
    this.#withLogDb((db) => {
      db.saveActiveRun(run);
    }, 'persist active_run state');
  }

  #clearActiveRun(): void {
    this.#activeRun = null;
    this.#withLogDb((db) => {
      db.clearActiveRun();
    });
  }

  #recordItemAttempt(itemId: ItemId, attempt: JobRetryAttempt): void {
    this.#inFlightItemIds.add(itemId);
    if (this.#activeRun?.kind !== 'job') {
      return;
    }
    this.#setActiveRun({
      ...this.#activeRun,
      itemAttempts: {
        ...this.#activeRun.itemAttempts,
        [itemId]: attempt
      }
    });
  }

  #refundInFlightAttempts(): void {
    if (this.#activeRun?.kind !== 'job' || this.#inFlightItemIds.size === 0) {
      return;
    }
    const nextAttempts: Partial<Record<ItemId, number>> = { ...this.#activeRun.itemAttempts };
    let changed = false;
    for (const itemId of this.#inFlightItemIds) {
      const current = nextAttempts[itemId];
      if (typeof current === 'number' && current > 0) {
        nextAttempts[itemId] = current - 1;
        changed = true;
      }
    }
    if (changed) {
      this.#setActiveRun({
        ...this.#activeRun,
        itemAttempts: nextAttempts
      });
    }
  }

  /** Persists and broadcasts a server lifecycle or diagnostic log entry. */
  public logServerEvent(level: LogLevel, message: string): void {
    this.#emitLog(level, message);
  }

  /** Terminates child processes and records shutdown state before process exit. */
  public handleShutdownSignal(signal: NodeJS.Signals): void {
    this.#shuttingDown = true;
    for (const child of this.#activeChildren) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Child may have already exited
      }
    }
    const isVerifierActive = this.#verifier.scanning || this.#verifier.fixing;
    const preserveJobForResume = this.#activeRun?.kind === 'job' && !this.#drainingAfterCurrent;
    if (preserveJobForResume) {
      this.#refundInFlightAttempts();
      const activeJobLabel = this.#activeJob?.jobId ?? this.#activeRun?.jobId ?? 'unknown';
      this.#emitLog(
        'warn',
        `Server shutting down (${signal}) while job ${activeJobLabel} was active (${String(this.#items.length)} item(s) in queue) — preserved for auto-resume.`
      );
      return;
    }
    if (this.#isActiveRun || isVerifierActive) {
      const activeLabel = this.#activeJob
        ? `job ${this.#activeJob.jobId}`
        : isVerifierActive
          ? 'verifier'
          : `phase ${this.#phase}`;
      this.#emitLog(
        'warn',
        `Server shutting down (${signal}) while ${activeLabel} was active (${String(this.#items.length)} item(s) in queue).`
      );
    } else {
      this.#emitLog('warn', `Server shutting down (${signal}).`);
    }
    this.#clearActiveRun();
  }

  /** Terminates child processes and logs a fatal error synchronously without clearing active_run. */
  public handleFatalError(kind: string, detail: string): void {
    for (const child of this.#activeChildren) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Child may have already exited
      }
    }
    this.#emitLog('error', `${kind}: ${detail}`);
  }

  #emitState(): void {
    const state = this.getState();
    for (const sub of this.#subscribers) {
      sub.send('state', state);
    }
  }

  #emitProgress(evt: SseProgressEvent): void {
    for (const sub of this.#subscribers) {
      sub.send('progress', evt);
    }
  }

  #updateProgress(evt: SseProgressEvent): void {
    this.#activeJob = {
      jobId: evt.jobId,
      totalItems: evt.totalItems ?? this.#activeJob?.totalItems ?? 0,
      completedItems: evt.completedItems ?? this.#activeJob?.completedItems ?? 0,
      activeTasks: evt.activeTasks,
      currentPercent: evt.percent,
      stage: evt.stage,
      stageLabel: evt.stageLabel,
      etaSeconds: evt.etaSeconds,
      etaState: evt.etaState,
      drainRequested: evt.drainRequested ?? this.#activeJob?.drainRequested,
      audioAnalysisActive: evt.audioAnalysisActive,
      subtitlesDownloadActive: evt.subtitlesDownloadActive,
      subtitleSyncActive: evt.subtitleSyncActive,
      activeGroups: evt.activeGroups
    };
    this.#emitProgress(evt);
  }

  #emitLog(level: LogLevel, message: string): void {
    const evt: SseLogEvent = { level, message, timestamp: Temporal.Now.instant().toString() };
    this.#recentLogs.push(evt);
    if (this.#recentLogs.length > MAX_SERVER_LOG_ENTRIES) {
      this.#recentLogs.shift();
    }
    this.#withLogDb((db) => {
      db.appendLog(evt, MAX_SERVER_LOG_ENTRIES);
    });
    for (const sub of this.#subscribers) {
      try {
        sub.send('log', evt);
      } catch {
        // Ignore broken SSE stream during shutdown or fatal error handling
      }
    }
  }

  async #persistQueue(): Promise<void> {
    const db = await openScanCacheDb(
      this.#config.configDir,
      undefined,
      this.#emitFallbackWarningOnce,
      true
    );
    try {
      db.saveQueueState(this.#revision, this.#items);
    } finally {
      db.close();
    }
  }

  async #persistPreferences(): Promise<void> {
    const db = await openScanCacheDb(
      this.#config.configDir,
      undefined,
      this.#emitFallbackWarningOnce,
      true
    );
    try {
      db.savePreferences({
        preferredLanguages: this.#preferredLanguages,
        audioPreferredLanguages: this.#audioPreferredLanguages,
        subtitleProviderOrder: this.#subtitleRegistry.getProviderOrder()
      });
    } finally {
      db.close();
    }
  }

  async #persistConflictResolutions(): Promise<void> {
    const db = await openScanCacheDb(
      this.#config.configDir,
      undefined,
      this.#emitFallbackWarningOnce,
      true
    );
    try {
      db.saveConflictResolutions(this.#conflictResolutions);
    } finally {
      db.close();
    }
  }

  public async updateConflictResolutions(
    clientId: ClientId,
    revision: number,
    resolutions: Readonly<Partial<Record<ItemId, ConflictDecision>>>
  ): Promise<OrganizerStatePayload> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    this.#assertIdleRevision(revision);

    this.#conflictResolutions = sanitizeConflictResolutions(resolutions);
    this.#revision += 1;
    await this.#persistConflictResolutions();
    this.#emitState();
    return this.getState();
  }

  async #pruneConflictResolutionsToCurrentItems(): Promise<void> {
    const validIds = new Set<string>(this.#items.map((item) => item.id));
    const filtered: Record<string, unknown> = {};
    let changed = false;
    for (const [id, decision] of Object.entries(this.#conflictResolutions)) {
      if (validIds.has(id)) {
        filtered[id] = decision;
      } else {
        changed = true;
      }
    }
    const sanitized = sanitizeConflictResolutions(filtered);
    if (
      changed ||
      Object.keys(sanitized).length !== Object.keys(this.#conflictResolutions).length
    ) {
      this.#conflictResolutions = sanitized;
      await this.#persistConflictResolutions();
    }
  }

  #persistPortableItemOverrides<T>(
    items: readonly ScannedItem[],
    buildEntry: (item: ScannedItem, relativePath: string) => T,
    persist: (db: ScanCacheDb, entries: readonly T[]) => void,
    actionLabel: string
  ): void {
    const entries = items
      .filter((item) => Boolean(item.relativePath))
      .map((item) => buildEntry(item, normalizePosixRelativePath(item.relativePath)));
    this.#withLogDb((db) => {
      persist(db, entries);
    }, actionLabel);
  }

  async #resolveMissingContentHashes(
    items: readonly ScannedItem[]
  ): Promise<ReadonlyMap<ItemId, string>> {
    const resolved = new Map<ItemId, string>();
    const cache = new Map<string, FileContentFingerprint | null>();
    for (const item of items) {
      if (item.contentHash || item.probe.sizeBytes <= 0 || !item.relativePath) {
        continue;
      }
      const portablePath = await resolvePortableInputPath(
        this.#config,
        item.sourcePath,
        item.relativePath
      );
      const fp = await computeFastFileFingerprint(portablePath, cache);
      if (fp && fp.sizeBytes > 0) {
        resolved.set(item.id, fp.contentHash);
      }
    }
    return resolved;
  }

  #persistItemTrackOverrides(items: readonly ScannedItem[]): void {
    this.#persistPortableItemOverrides(
      items,
      (item, relativePath) => ({
        relativePath,
        sizeBytes: item.probe.sizeBytes,
        trackSelection: item.trackSelection,
        ...(item.contentHash && item.probe.sizeBytes > 0 ? { contentHash: item.contentHash } : {})
      }),
      (db, entries) => db.upsertItemTrackOverrides(entries),
      'persist item track overrides'
    );
  }

  #persistItemManualOverrides(items: readonly ScannedItem[]): void {
    this.#persistPortableItemOverrides(
      items,
      (item, relativePath) => ({
        relativePath,
        sizeBytes: item.probe.sizeBytes,
        payload: buildItemManualOverridePayload(item),
        ...(item.contentHash && item.probe.sizeBytes > 0 ? { contentHash: item.contentHash } : {})
      }),
      (db, entries) => db.upsertItemManualOverrides(entries),
      'persist item manual overrides'
    );
  }

  #deleteItemTrackOverrides(items: readonly ScannedItem[]): void {
    const relPaths = items
      .map((item) => item.relativePath)
      .filter((rel): rel is string => Boolean(rel))
      .map((rel) => normalizePosixRelativePath(rel));
    this.#withLogDb((db) => {
      db.deleteItemTrackOverrides(relPaths);
      db.deleteAutoDownloadedSubtitlesByItems(relPaths);
    }, 'delete item track overrides');
  }

  async #tryDeleteAutoSubtitleFile(diskPath: string): Promise<boolean> {
    try {
      await fs.unlink(diskPath);
      return true;
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
      if (code === 'ENOENT') {
        return true;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.#emitLog('warn', `Could not remove auto-downloaded subtitle (${diskPath}): ${msg}`);
      return false;
    }
  }

  async #cleanupItemAutoSubtitles(
    item: ScannedItem,
    autoSubMap: ReadonlyMap<string, AutoDownloadedSubtitleRecord>,
    keysToDelete: AutoDownloadedSubtitleKey[]
  ): Promise<{ readonly item: ScannedItem; readonly removedCount: number }> {
    const shouldClean =
      Boolean(item.trackSelection.skipAutoSubtitles) ||
      hasEffectiveSpanishAudio(item.fileName, item.probe, {
        trackSelection: item.trackSelection
      });
    if (!shouldClean || item.externalSubtitles.length === 0) {
      return { item, removedCount: 0 };
    }

    const removedPaths = new Set<string>();
    for (const sub of item.externalSubtitles) {
      if (sub.downloadOrigin === 'manual') {
        continue;
      }
      const key = buildAutoSubtitleKey(this.#config, sub);
      const composite = formatAutoSubtitleCompositeKey(key.storageScope, key.relativePath);
      if (!autoSubMap.has(composite) && sub.downloadOrigin !== 'auto') {
        continue;
      }
      const diskPath =
        key.storageScope === 'config'
          ? path.join(this.#config.configDir, 'subtitles', path.basename(key.relativePath))
          : await resolvePortableInputPath(this.#config, sub.path, sub.relativePath);
      if (!(await this.#tryDeleteAutoSubtitleFile(diskPath))) {
        continue;
      }
      removedPaths.add(sub.path);
      keysToDelete.push(key);
    }

    if (removedPaths.size === 0) {
      return { item, removedCount: 0 };
    }

    const nextExternalSubtitles = item.externalSubtitles.filter(
      (sub) => !removedPaths.has(sub.path)
    );
    const hasRemainingDownloaded = nextExternalSubtitles.some((sub) => Boolean(sub.downloadedFrom));
    return {
      removedCount: removedPaths.size,
      item: {
        ...item,
        externalSubtitles: nextExternalSubtitles,
        trackSelection: {
          ...item.trackSelection,
          externalSubtitleOrder: item.trackSelection.externalSubtitleOrder.filter(
            (subPath) => !removedPaths.has(subPath)
          )
        },
        subtitleStatus: hasRemainingDownloaded ? item.subtitleStatus : undefined
      }
    };
  }

  async #cleanupAutoDownloadedSubtitlesIfUnneeded(
    items: readonly ScannedItem[]
  ): Promise<readonly ScannedItem[]> {
    let autoSubMap = new Map<string, AutoDownloadedSubtitleRecord>();
    this.#withLogDb((db) => {
      autoSubMap = db.getAllAutoDownloadedSubtitles();
    }, 'load auto-downloaded subtitles');

    const keysToDelete: AutoDownloadedSubtitleKey[] = [];
    const nextItems: ScannedItem[] = [];
    let removedCount = 0;

    for (const item of items) {
      const cleaned = await this.#cleanupItemAutoSubtitles(item, autoSubMap, keysToDelete);
      nextItems.push(cleaned.item);
      removedCount += cleaned.removedCount;
    }

    if (keysToDelete.length > 0) {
      this.#withLogDb((db) => {
        db.deleteAutoDownloadedSubtitlesByKeys(keysToDelete);
      }, 'delete cleaned auto-downloaded subtitle records');
    }
    if (removedCount > 0) {
      this.#emitLog(
        'info',
        `Removed ${String(removedCount)} auto-downloaded subtitle file(s) no longer needed.`
      );
    }
    return nextItems;
  }

  async #finalizeMovedItems(movedItems: readonly ScannedItem[]): Promise<void> {
    this.#removeMovedItems(movedItems);
    this.#deleteItemTrackOverrides(movedItems);
    await this.#pruneConflictResolutionsToCurrentItems();
    this.#revision += 1;
    await this.#persistQueue();
    this.#emitState();
  }

  get #isActiveRun(): boolean {
    return this.#phase === 'SCANNING' || this.#phase === 'PROCESSING' || this.#activeJob !== null;
  }

  #assertNoActiveJob(): void {
    if (this.#isActiveRun) {
      throw new LockConflictError(
        'JOB_IN_PROGRESS',
        `Operation already in progress (${this.#phase})`
      );
    }
  }

  #assertVerifierIdle(): void {
    if (this.#verifier.scanning || this.#verifier.fixing) {
      throw new LockConflictError('JOB_IN_PROGRESS', 'Library verifier is already running.');
    }
  }

  #assertIdleRevision(revision: number): void {
    this.#assertNoActiveJob();
    this.#assertVerifierIdle();
    this.#assertRevision(revision);
  }

  #assertLockOwner(clientId: ClientId): void {
    if (this.#lockOwnerClientId !== null && this.#lockOwnerClientId !== clientId) {
      throw new LockConflictError(
        'LOCK_HELD',
        `Queue is locked by client ${this.#lockOwnerClientId}`
      );
    }
  }

  #assertRevision(expectedRevision: number): void {
    if (expectedRevision !== this.#revision) {
      throw new LockConflictError(
        'STALE_REVISION',
        `Stale revision ${String(expectedRevision)}; current is ${String(this.#revision)}`
      );
    }
  }

  #trackActiveRun(runPromise: Promise<void>): void {
    const tracked = runPromise.finally(() => {
      if (this.#activeRunPromise === tracked) {
        this.#activeRunPromise = null;
      }
    });
    this.#activeRunPromise = tracked;
  }

  #removeMovedItems(movedItems: readonly ScannedItem[]): void {
    if (movedItems.length === 0) {
      return;
    }
    const movedIds = new Set(movedItems.map((m) => m.id));
    this.#items = this.#items.filter((item): boolean => !movedIds.has(item.id));
  }

  #assertInitialized(): void {
    if (this.#initStatus !== 'ready') {
      throw new ServerInitializingError();
    }
  }

  #killChildProcess(child: ChildProcess): void {
    try {
      if (!child.kill('SIGKILL')) {
        child.kill();
      }
    } catch {
      // Child may have already exited before kill.
    }
  }

  public skipScanItem(clientId: ClientId, itemId: ItemId): boolean {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    if (this.#phase !== 'SCANNING') {
      return false;
    }
    this.#skippedScanItemIds.add(itemId);
    this.#activeEtaPredictor?.skipTask(`volumedetect:${itemId}`);
    const activeTask = this.#activeJob?.activeTasks.find((t) => t.itemId === itemId);
    const label = activeTask?.fileName ?? itemId;
    const child = this.#activeScanChildrenByItemId.get(itemId);
    if (child) {
      this.#activeScanChildrenByItemId.delete(itemId);
      this.#killChildProcess(child);
    }
    this.#emitLog('warn', `Skipped audio analysis for "${label}" by user request.`);
    return true;
  }

  public cancelAudioAnalysis(clientId: ClientId): { readonly revision: number } {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    if (this.#phase !== 'SCANNING') {
      throw new LockConflictError(
        'JOB_IN_PROGRESS',
        'No active scan job to cancel audio analysis.'
      );
    }
    if (this.#audioAnalysisCancelled || !this.#activeJob?.audioAnalysisActive) {
      return { revision: this.#revision };
    }
    this.#audioAnalysisCancelled = true;
    for (const child of this.#activeScanChildrenByItemId.values()) {
      this.#killChildProcess(child);
    }
    this.#activeScanChildrenByItemId.clear();
    this.#activeEtaPredictor?.completeWorkType('volumedetect');
    this.#activeEtaPredictor?.clearStage('volumedetect');
    this.#activeCoordinator?.cancelGroup('audio');
    this.#activeJob = {
      ...this.#activeJob,
      audioAnalysisActive: false
    };
    this.#emitLog(
      'info',
      `Audio analysis cancelled by ${clientId}. Remaining scan stages will continue.`
    );
    this.#emitState();
    return { revision: this.#revision };
  }

  /** Cancels in-progress automatic Spanish subtitle downloads without aborting the rest of the scan. */
  public cancelSubtitlesDownload(clientId: ClientId): { readonly revision: number } {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    if (this.#phase !== 'SCANNING') {
      throw new LockConflictError(
        'JOB_IN_PROGRESS',
        'No active scan job to cancel subtitle downloads.'
      );
    }
    if (this.#subtitlesCancelled || !this.#activeJob?.subtitlesDownloadActive) {
      return { revision: this.#revision };
    }
    this.#subtitlesCancelled = true;
    this.#activeEtaPredictor?.completeWorkType('scan_subtitles');
    this.#activeCoordinator?.cancelGroup('subtitles');
    this.#activeJob = {
      ...this.#activeJob,
      subtitlesDownloadActive: false
    };
    this.#emitLog(
      'info',
      `Subtitle download cancelled by ${clientId}. Remaining scan stages will continue.`
    );
    this.#emitState();
    return { revision: this.#revision };
  }

  public startScan(clientId: ClientId): number {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    this.#assertNoActiveJob();
    this.#assertVerifierIdle();
    this.#lockOwnerClientId = clientId;
    this.#cancelledByUnlock = false;
    this.#audioAnalysisCancelled = false;
    this.#subtitlesCancelled = false;
    this.#drainingAfterCurrent = false;
    this.#skippedScanItemIds.clear();
    this.#activeScanChildrenByItemId.clear();
    this.#phase = 'SCANNING';
    this.#lastError = null;
    this.#activeJob = {
      jobId: asJobId('scan'),
      totalItems: 0,
      completedItems: 0,
      activeTasks: [],
      currentPercent: 0,
      stageLabel: 'Discovering media files',
      etaState: 'calibrating'
    };
    this.#revision += 1;
    this.#setActiveRun({
      kind: 'scan',
      totalItems: 0,
      startedAt: Temporal.Now.instant().toString()
    });
    this.#emitLog('info', `Input scan started by ${clientId}.`);
    this.#emitState();

    this.#trackActiveRun(this.#executeScan());
    return this.#revision;
  }

  async #createEtaPredictorSession(): Promise<{
    readonly etaPredictor: EtaPredictor;
    readonly dispose: () => void;
  }> {
    const db = await openScanCacheDb(
      this.#config.configDir,
      undefined,
      this.#emitFallbackWarningOnce
    );
    const etaPredictor = new EtaPredictor({ db, serverId: this.#config.serverId });
    return {
      etaPredictor,
      dispose: () => {
        etaPredictor.flush();
        db.close();
      }
    };
  }

  async #executeScan(): Promise<void> {
    const previousByPath = new Map(
      this.#items
        .filter((item) => Boolean(item.relativePath))
        .map((item) => [normalizePosixRelativePath(item.relativePath), item])
    );
    let persistedTrackOverrides = new Map<string, ItemTrackOverride>();
    let persistedManualOverrides = new Map<string, ItemManualOverride>();
    let persistedAutoSubtitles = new Map<string, AutoDownloadedSubtitleRecord>();
    this.#withLogDb((db) => {
      persistedTrackOverrides = db.getAllItemTrackOverrides();
      persistedManualOverrides = db.getAllItemManualOverrides();
      persistedAutoSubtitles = db.getAllAutoDownloadedSubtitles();
    }, 'load persisted track and subtitle overrides');
    const session = await this.#createEtaPredictorSession();
    this.#activeEtaPredictor = session.etaPredictor;
    const syncDb = this.#resolvedDbPath
      ? await openScanCacheDb(this.#config.configDir, this.#resolvedDbPath, undefined, true)
      : null;
    try {
      await executeScanWorkflow({
        config: this.#config,
        preferredLanguages: this.#preferredLanguages,
        audioPreferredLanguages: this.#audioPreferredLanguages,
        autoDownloadSubtitles: this.#autoDownloadSubtitles,
        etaPredictor: session.etaPredictor,
        onCoordinatorCreated: (coord) => {
          this.#activeCoordinator = coord;
        },
        previousItemsByPath: previousByPath,
        persistedTrackOverrides,
        persistedManualOverrides,
        persistedAutoSubtitles,
        scanCacheDb: syncDb,
        onTouchTrackOverrides: (relativePaths) => {
          this.#withLogDb((db) => {
            db.touchItemTrackOverrides(relativePaths);
          }, 'touch item track overrides');
        },
        onTouchManualOverrides: (relativePaths) => {
          this.#withLogDb((db) => {
            db.touchItemManualOverrides(relativePaths);
          }, 'touch item manual overrides');
        },
        onUpsertTrackOverrides: (entries) => {
          this.#withLogDb((db) => {
            db.upsertItemTrackOverrides(entries);
          }, 're-key item track overrides');
        },
        onUpsertManualOverrides: (entries) => {
          this.#withLogDb((db) => {
            db.upsertItemManualOverrides(entries);
          }, 're-key item manual overrides');
        },
        onBackfillOverrideContentHashes: (entries) => {
          this.#withLogDb((db) => {
            db.backfillItemOverrideContentHashes(entries);
          }, 'backfill item override content hashes');
        },
        onRecordAutoDownloadedSubtitle: (entry) => {
          this.#withLogDb((db) => {
            db.upsertAutoDownloadedSubtitle(entry);
          }, 'record auto-downloaded subtitle');
        },
        onRecordAutoDownloadedSubtitles: (entries) => {
          this.#withLogDb((db) => {
            db.upsertAutoDownloadedSubtitles(entries);
          }, 'record auto-downloaded subtitles');
        },
        isCancelled: () => this.#cancelledByUnlock || this.#shuttingDown,
        isAudioCancelled: () => this.#audioAnalysisCancelled,
        isSubtitlesCancelled: () => this.#subtitlesCancelled,
        providerRegistry: this.#subtitleRegistry,
        isItemSkipped: (itemId) => this.#skippedScanItemIds.has(itemId),
        createChildTracker: () => this.#createChildTracker(),
        createScanChildTracker: (itemId) => this.#createScanChildTracker(itemId),
        searchSubtitles: this.#searchSubtitles,
        downloadSubtitle: this.#downloadSubtitle,
        onLog: (level, message) => {
          this.#emitLog(level, message);
        },
        onProgress: (progress) => {
          this.#updateProgress(progress);
        },
        onCancelledItems: (items) => {
          if (previousByPath.size === 0) {
            this.#items = [...items];
          }
        },
        onCompleted: async (withSubtitles) => {
          this.#activeJob = null;
          this.#lastError = null;
          this.#items = [...withSubtitles];
          await this.#pruneConflictResolutionsToCurrentItems();
          this.#phase = withSubtitles.length > 0 ? 'READY' : 'IDLE';
          if (withSubtitles.length === 0) {
            this.#lockOwnerClientId = null;
          }
          this.#revision += 1;
          await this.#persistQueue();
          this.#emitLog(
            'info',
            `Scan completed: ${String(withSubtitles.length)} media file(s) found.`
          );
          this.#emitState();
        },
        onError: (msg) => {
          this.#activeJob = null;
          this.#lastError = msg;
          this.#phase = 'ERROR';
          this.#revision += 1;
          this.#emitLog('error', `Scan failed: ${msg}`);
          this.#emitState();
        }
      });
    } finally {
      this.#activeCoordinator = null;
      syncDb?.close();
      void purgeExpiredBackups(this.#config.configDir).catch((err: unknown) => {
        this.#emitLog(
          'warn',
          `Subtitle backup cleanup skipped: ${err instanceof Error ? err.message : String(err)}`
        );
      });
      if (!this.#shuttingDown) {
        this.#clearActiveRun();
      }
      if (this.#activeEtaPredictor === session.etaPredictor) {
        this.#activeEtaPredictor = null;
      }
      session.dispose();
    }
  }

  async #pathExists(targetPath: string): Promise<boolean> {
    return fs
      .access(targetPath)
      .then((): boolean => true)
      .catch((): boolean => false);
  }

  async #reconcileInterruptedQueueItems(): Promise<void> {
    const processable = selectProcessableQueueItems(this.#items, this.#conflictResolutions);
    const reconciledMoved: ScannedItem[] = [];
    const missingItems: ScannedItem[] = [];

    for (const item of processable) {
      const resolvedSrc = await resolvePortableInputPath(
        this.#config,
        item.sourcePath,
        item.relativePath
      );
      if (await this.#pathExists(resolvedSrc)) {
        continue;
      }

      const destPath = item.projectedDestination;
      if (destPath && (await this.#pathExists(destPath))) {
        try {
          await probeMedia(destPath);
          reconciledMoved.push(item);
          this.#emitLog(
            'info',
            `Reconciled already-moved item ${item.fileName} from interrupted run.`
          );
          continue;
        } catch {
          // Destination file is unreadable or corrupt; treat as missing source below
        }
      }

      missingItems.push(item);
      this.#emitLog(
        'warn',
        `Skipping ${item.fileName} on auto-resume: source file no longer exists on disk.`
      );
    }

    if (reconciledMoved.length > 0) {
      await this.#finalizeMovedItems(reconciledMoved);
    }
    if (missingItems.length > 0) {
      this.#removeMovedItems(missingItems);
      this.#deleteItemTrackOverrides(missingItems);
      await this.#pruneConflictResolutionsToCurrentItems();
      this.#revision += 1;
      await this.#persistQueue();
    }
  }

  #blockInterruptedResume(errorMessage: string, logMessage: string): void {
    this.#clearActiveRun();
    this.#phase = 'PREFLIGHT_BLOCKED';
    this.#lastError = errorMessage;
    this.#emitLog('warn', logMessage);
  }

  #partitionResumableItems(attemptsMap: Readonly<Partial<Record<ItemId, number>>>): {
    readonly eligible: ScannedItem[];
    readonly preExhaustedErrors: JobItemError[];
  } {
    const processable = selectProcessableQueueItems(this.#items, this.#conflictResolutions);
    const eligible: ScannedItem[] = [];
    const preExhaustedErrors: JobItemError[] = [];
    const finalAttempt: JobRetryAttempt = JOB_RETRY_ATTEMPTS.at(-1) ?? JOB_RETRY_ATTEMPTS[0];

    for (const item of processable) {
      const prevAttempts = attemptsMap[item.id] ?? 0;
      if (prevAttempts >= MAX_JOB_RETRY_ATTEMPTS) {
        const message = `Max retries (${String(MAX_JOB_RETRY_ATTEMPTS)}/${String(MAX_JOB_RETRY_ATTEMPTS)}) already exhausted before restart.`;
        preExhaustedErrors.push({
          itemId: item.id,
          fileName: item.fileName,
          attempt: finalAttempt,
          message,
          timestamp: Temporal.Now.instant().toString()
        });
        this.#emitLog('error', `Skipping ${item.fileName} on auto-resume: ${message}`);
      } else {
        eligible.push(item);
      }
    }
    return { eligible, preExhaustedErrors };
  }

  #finalizeEmptyResume(
    interruptedRun: PersistedActiveRun,
    jobTag: string,
    preExhaustedErrors: readonly JobItemError[]
  ): void {
    this.#clearActiveRun();
    this.#lastJobErrors = [...preExhaustedErrors];
    if (preExhaustedErrors.length > 0) {
      this.#phase = 'ERROR';
      this.#lastError = `${String(preExhaustedErrors.length)} item(s) exhausted max retries (${String(MAX_JOB_RETRY_ATTEMPTS)}/${String(MAX_JOB_RETRY_ATTEMPTS)}) across restarts. Check Server Logs.`;
    } else {
      this.#phase = this.#items.length > 0 ? 'READY' : 'IDLE';
    }
    this.#emitLog(
      preExhaustedErrors.length > 0 ? 'error' : 'warn',
      `Server restarted while job${jobTag} was in progress (started ${interruptedRun.startedAt}, ${String(this.#items.length)} item(s) still in queue).`
    );
  }

  #dispatchResumedJob(
    interruptedRun: PersistedActiveRun,
    eligible: readonly ScannedItem[],
    attemptsMap: Readonly<Partial<Record<ItemId, number>>>,
    preExhaustedErrors: readonly JobItemError[],
    projectedByItemId: Readonly<Partial<Record<ItemId, string>>>,
    existingCollisionByItemId: Readonly<Partial<Record<ItemId, string>>>
  ): void {
    const jobId = interruptedRun.jobId ?? asJobId(crypto.randomUUID().slice(0, 8));
    this.#lockOwnerClientId = null;
    this.#cancelledByUnlock = false;
    this.#drainingAfterCurrent = false;
    this.#phase = 'PROCESSING';
    this.#revision += 1;
    this.#activeJob = {
      jobId,
      totalItems: eligible.length,
      completedItems: 0,
      activeTasks: [],
      currentPercent: 0,
      etaState: 'calibrating'
    };
    this.#setActiveRun({
      kind: 'job',
      jobId,
      totalItems: eligible.length,
      startedAt: interruptedRun.startedAt,
      itemAttempts: attemptsMap
    });
    this.#emitLog(
      'warn',
      `Server restarted while job (${jobId}) was in progress (started ${interruptedRun.startedAt}). Auto-resuming ${String(eligible.length)} remaining item(s)...`
    );
    this.#trackActiveRun(
      this.#executeJob(
        jobId,
        eligible,
        projectedByItemId,
        this.#conflictResolutions,
        existingCollisionByItemId,
        attemptsMap,
        preExhaustedErrors
      )
    );
  }

  async #resumeInterruptedJob(
    interruptedRun: PersistedActiveRun,
    mountErrors: readonly string[]
  ): Promise<void> {
    const jobTag = interruptedRun.jobId ? ` (${interruptedRun.jobId})` : '';
    try {
      if (mountErrors.length > 0) {
        this.#blockInterruptedResume(
          'Auto-resume blocked due to mount directory errors. Check Server Logs.',
          `Server restarted while job${jobTag} was in progress, but auto-resume was blocked by mount warnings.`
        );
        return;
      }

      await this.#reconcileInterruptedQueueItems();

      const attemptsMap = interruptedRun.itemAttempts ?? {};
      const { eligible, preExhaustedErrors } = this.#partitionResumableItems(attemptsMap);
      if (eligible.length === 0) {
        this.#finalizeEmptyResume(interruptedRun, jobTag, preExhaustedErrors);
        return;
      }

      if (eligible.some(hasUnresolvedUndeterminedAudio)) {
        this.#blockInterruptedResume(
          'Auto-resume blocked: resolve undetermined (und) audio language in Track Inspector.',
          `Server restarted while job${jobTag} was in progress, but auto-resume was blocked by unresolved undetermined (und) audio language.`
        );
        return;
      }

      const mountPaths = buildMountPathsMap(this.#config);
      const report = await runPreflightCheck(this.#items, mountPaths, probeMedia);
      const { existingCollisionByItemId, unresolvedItemId } = this.#collectResolvedCollisions(
        report.conflicts,
        this.#conflictResolutions
      );
      const hasInsufficientSpace = report.diskSpace.some((entry) => !entry.sufficient);
      if (unresolvedItemId !== undefined || hasInsufficientSpace) {
        this.#blockInterruptedResume(
          'Auto-resume blocked by new destination conflicts or insufficient disk space.',
          `Server restarted while job${jobTag} was in progress, but auto-resume was blocked by preflight checks.`
        );
        return;
      }

      this.#dispatchResumedJob(
        interruptedRun,
        eligible,
        attemptsMap,
        preExhaustedErrors,
        report.projectedByItemId,
        existingCollisionByItemId
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#clearActiveRun();
      this.#phase = 'ERROR';
      this.#lastError = `Auto-resume failed: ${msg}`;
      this.#emitLog('error', `Failed to auto-resume job${jobTag}: ${msg}`);
    }
  }

  #requireItem(itemId: ItemId): ScannedItem {
    this.#assertInitialized();
    const item = this.#items.find((entry) => entry.id === itemId);
    if (!item) {
      throw new Error(`Item not found: ${itemId}`);
    }
    return item;
  }

  public async getItemPreviewStreamInfo(itemId: ItemId): Promise<{
    readonly sourcePath: string;
    readonly audioStreamOrder?: number;
  }> {
    const item = this.#requireItem(itemId);
    const preferredAudio = item.trackSelection.audioTracks.find((track) => track.include);
    return {
      sourcePath: await resolvePortableInputPath(this.#config, item.sourcePath, item.relativePath),
      audioStreamOrder: preferredAudio?.streamOrder
    };
  }

  public async getItemPreviewSubtitlePath(itemId: ItemId): Promise<string | undefined> {
    const item = this.#requireItem(itemId);
    const spaSub =
      item.externalSubtitles.find((sub) => sub.language === 'spa' && Boolean(sub.downloadedFrom)) ??
      item.externalSubtitles.find((sub) => sub.language === 'spa') ??
      item.externalSubtitles[0];
    if (!spaSub) {
      return undefined;
    }
    return resolvePortableInputPath(this.#config, spaSub.path, spaSub.relativePath);
  }

  public async searchItemSubtitles(itemId: ItemId): Promise<SubtitleSearchResult> {
    const item = this.#requireItem(itemId);
    let providerSummaries: readonly SubtitleProviderSearchSummary[] = [];
    const candidates = await this.#searchSubtitles(
      item,
      this.#config,
      {
        providerRegistry: this.#subtitleRegistry,
        includeExhaustedProviders: true,
        onProviderSummaries: (summaries) => {
          providerSummaries = summaries;
        }
      },
      (level, msg) => this.#emitLog(level, msg)
    );
    return { candidates, providerSummaries };
  }

  readonly #subtitleSyncLocks = new Map<ItemId, Promise<void>>();

  async #withItemSubtitleSyncLock<T>(itemId: ItemId, fn: () => Promise<T>): Promise<T> {
    const prev = this.#subtitleSyncLocks.get(itemId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#subtitleSyncLocks.set(
      itemId,
      prev.then(() => current)
    );
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.#subtitleSyncLocks.get(itemId) === current) {
        this.#subtitleSyncLocks.delete(itemId);
      }
    }
  }

  #assertSubtitleSyncIdle(): void {
    if (this.#phase === 'PROCESSING' || this.#phase === 'SCANNING') {
      throw new LockConflictError(
        'JOB_IN_PROGRESS',
        `Cannot modify subtitle sync while ${this.#phase}.`
      );
    }
  }

  async #withSyncDb<T>(fn: (db: ScanCacheDb | null) => Promise<T>): Promise<T> {
    const db = this.#resolvedDbPath
      ? await openScanCacheDb(this.#config.configDir, this.#resolvedDbPath, undefined, true)
      : null;
    try {
      return await fn(db);
    } finally {
      db?.close();
    }
  }

  async #runSingleItemSubtitleSync(
    clientId: ClientId,
    revision: number,
    itemId: ItemId,
    operation: (item: ScannedItem) => Promise<{
      readonly item: ScannedItem;
      readonly report?: SubtitleSyncReport | null;
      readonly startLog?: string;
      readonly finishLog?: string;
    }>
  ): Promise<{
    readonly item: ScannedItem;
    readonly report: SubtitleSyncReport | null;
    readonly state: OrganizerStatePayload;
  }> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    this.#assertSubtitleSyncIdle();
    return this.#withItemSubtitleSyncLock(itemId, async () => {
      const idx = this.#requireIdleItemIndex(revision, itemId);
      const item = this.#items[idx]!;
      const res = await operation(item);
      if (res.startLog) {
        this.#emitLog('info', res.startLog);
      }
      const targetIdx = this.#requireIdleItemIndex(revision, itemId);
      this.#items[targetIdx] = res.item;
      this.#revision += 1;
      await this.#persistQueue();
      if (res.finishLog) {
        this.#emitLog('info', res.finishLog);
      }
      this.#emitState();
      return { item: res.item, report: res.report ?? null, state: this.getState() };
    });
  }

  async #runBulkSubtitleSync(
    clientId: ClientId,
    revision: number,
    itemIds: readonly ItemId[],
    applyItem: (item: ScannedItem, db: ScanCacheDb | null) => Promise<ScannedItem>
  ): Promise<OrganizerStatePayload> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    this.#assertSubtitleSyncIdle();
    this.#assertIdleRevision(revision);
    for (const id of itemIds) {
      const idx = this.#items.findIndex((entry) => entry.id === id);
      if (idx < 0) {
        continue;
      }
      this.#items[idx] = await this.#withSyncDb((db) => applyItem(this.#items[idx]!, db));
    }
    this.#revision += 1;
    await this.#persistQueue();
    this.#emitState();
    return this.getState();
  }

  #emitSubtitleSyncProgress(itemId: ItemId, percent: number, stageLabel?: string): void {
    const payload: SubtitleSyncProgressEvent = {
      itemId,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      ...(stageLabel ? { stageLabel } : {})
    };
    for (const sub of this.#subscribers) {
      sub.send('subtitle-sync-progress', payload);
    }
  }

  #createSubtitleSyncProgressReporter(
    itemId: ItemId
  ): (update: { readonly percent?: number }) => void {
    let lastPct = -1;
    return (update): void => {
      if (typeof update.percent === 'number') {
        const pct = Math.round(update.percent);
        if (pct !== lastPct) {
          lastPct = pct;
          this.#emitSubtitleSyncProgress(itemId, pct);
        }
      }
    };
  }

  public async recheckItemSubtitleSync(
    clientId: ClientId,
    revision: number,
    itemId: ItemId,
    bypassCache = true
  ): Promise<{
    readonly item: ScannedItem;
    readonly report: SubtitleSyncReport | null;
    readonly state: OrganizerStatePayload;
  }> {
    return this.#runSingleItemSubtitleSync(clientId, revision, itemId, async (item) => {
      this.#emitLog('info', `Checking subtitle sync for ${item.fileName}...`);
      const res = await this.#withSyncDb((db) =>
        verifyItemSubtitleSync(item, this.#config, db, {
          bypassCache,
          onLog: (level, msg) => this.#emitLog(level, msg),
          onProgress: this.#createSubtitleSyncProgressReporter(item.id)
        })
      );
      if (!res.report) {
        throw createMissingSpanishSubtitleError();
      }
      const sign = res.report.offsetSec >= 0 ? '+' : '';
      return {
        item: res.item,
        report: res.report,
        finishLog: `Subtitle sync for ${item.fileName}: ${res.report.classification} (${String(res.report.confidencePercent)}%, ${sign}${res.report.offsetSec.toFixed(2)}s via ${res.report.referenceSource}).`
      };
    });
  }

  async #runSyncDbAction(
    action: 'repair' | 'find-best',
    clientId: ClientId,
    revision: number,
    itemId: ItemId
  ): Promise<{
    readonly item: ScannedItem;
    readonly report: SubtitleSyncReport | null;
    readonly state: OrganizerStatePayload;
  }> {
    return this.#runSingleItemSubtitleSync(clientId, revision, itemId, async (item) => {
      const startLog =
        action === 'repair'
          ? `Repairing subtitle sync for ${item.fileName}...`
          : `Searching and analyzing best subtitle for ${item.fileName}...`;
      this.#emitLog('info', startLog);
      const res = await this.#withSyncDb((db) =>
        action === 'repair'
          ? repairSubtitleSyncFile(item, this.#config, db)
          : findBestSubtitleCandidateForItem(
              item,
              this.#config,
              db,
              { providerRegistry: this.#subtitleRegistry },
              (level, msg) => this.#emitLog(level, msg)
            )
      );
      return {
        item: res.item,
        report: res.report,
        finishLog:
          action === 'repair'
            ? `Repaired subtitle sync for ${item.fileName}.`
            : `Finished best-subtitle search for ${item.fileName}: ${res.report?.classification ?? 'none'}.`
      };
    });
  }

  public repairItemSubtitleSync(
    clientId: ClientId,
    revision: number,
    itemId: ItemId
  ): Promise<{
    readonly item: ScannedItem;
    readonly report: SubtitleSyncReport | null;
    readonly state: OrganizerStatePayload;
  }> {
    return this.#runSyncDbAction('repair', clientId, revision, itemId);
  }

  public findBestItemSubtitle(
    clientId: ClientId,
    revision: number,
    itemId: ItemId
  ): Promise<{
    readonly item: ScannedItem;
    readonly report: SubtitleSyncReport | null;
    readonly state: OrganizerStatePayload;
  }> {
    return this.#runSyncDbAction('find-best', clientId, revision, itemId);
  }

  public async setItemSubtitleSyncIgnored(
    clientId: ClientId,
    revision: number,
    itemId: ItemId,
    ignored: boolean
  ): Promise<{
    readonly item: ScannedItem;
    readonly report: SubtitleSyncReport | null;
    readonly state: OrganizerStatePayload;
  }> {
    return this.#setItemSubtitleSyncFlag(clientId, revision, itemId, 'ignored', ignored);
  }

  public async setItemSubtitleSyncManualVerified(
    clientId: ClientId,
    revision: number,
    itemId: ItemId,
    manualVerified: boolean
  ): Promise<{
    readonly item: ScannedItem;
    readonly report: SubtitleSyncReport | null;
    readonly state: OrganizerStatePayload;
  }> {
    return this.#setItemSubtitleSyncFlag(
      clientId,
      revision,
      itemId,
      'manualVerified',
      manualVerified
    );
  }

  async #setItemSubtitleSyncFlag(
    clientId: ClientId,
    revision: number,
    itemId: ItemId,
    flag: 'ignored' | 'manualVerified',
    enabled: boolean
  ): Promise<{
    readonly item: ScannedItem;
    readonly report: SubtitleSyncReport | null;
    readonly state: OrganizerStatePayload;
  }> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    const idx = this.#requireIdleItemIndex(revision, itemId);
    const item = this.#items[idx]!;
    const shadowPrefix = formatConfigSubtitlesPrefix(this.#config.configDir);
    const activeSub = selectActiveSpanishSubtitle(item.externalSubtitles, shadowPrefix);
    if (!activeSub) {
      throw createMissingSpanishSubtitleError();
    }
    const resolvedSubPath = await resolvePortableInputPath(
      this.#config,
      activeSub.path,
      activeSub.relativePath
    );
    const stat = await fs.stat(resolvedSubPath);
    const subFp = stat.size > 0 ? await computeFastFileFingerprint(resolvedSubPath) : null;
    const subHash = getNonEmptyContentHash(subFp);
    const scope = resolveSubtitleStorageScope(resolvedSubPath, this.#config.configDir);
    const targetIdx = this.#requireIdleItemIndex(revision, itemId);
    this.#withLogDb((db) => {
      if (flag === 'ignored') {
        db.setSubtitleSyncOverride(scope, activeSub.relativePath, stat.size, enabled, subHash);
      } else {
        db.setSubtitleSyncManualVerified(
          scope,
          activeSub.relativePath,
          stat.size,
          enabled,
          subHash
        );
      }
    }, `persist subtitle sync ${flag} flag`);
    const nextReport: SubtitleSyncReport | undefined = activeSub.syncReport
      ? flag === 'ignored'
        ? { ...activeSub.syncReport, ignoredByUser: enabled }
        : { ...activeSub.syncReport, manualVerified: enabled }
      : undefined;
    const updatedItem: ScannedItem = {
      ...this.#items[targetIdx]!,
      externalSubtitles: this.#items[targetIdx]!.externalSubtitles.map((s) =>
        s.path === activeSub.path ? { ...s, syncReport: nextReport } : s
      )
    };
    this.#items[targetIdx] = updatedItem;
    this.#revision += 1;
    await this.#persistQueue();
    this.#emitState();
    return { item: updatedItem, report: nextReport ?? null, state: this.getState() };
  }

  public async deleteItemSubtitleShadow(
    clientId: ClientId,
    revision: number,
    itemId: ItemId
  ): Promise<{ readonly item: ScannedItem; readonly state: OrganizerStatePayload }> {
    const res = await this.#runSingleItemSubtitleSync(clientId, revision, itemId, async (item) => {
      const updatedItem = await this.#withSyncDb((db) =>
        deleteSubtitleShadowFile(item, this.#config, db)
      );
      return { item: updatedItem };
    });
    return { item: res.item, state: res.state };
  }

  public async bulkRecheckSubtitleSync(
    clientId: ClientId,
    revision: number,
    itemIds: readonly ItemId[]
  ): Promise<OrganizerStatePayload> {
    return this.#runBulkSubtitleSync(clientId, revision, itemIds, async (item, db) => {
      const res = await verifyItemSubtitleSync(item, this.#config, db, {
        bypassCache: true,
        onProgress: this.#createSubtitleSyncProgressReporter(item.id)
      });
      return res.item;
    });
  }

  public async bulkRepairSubtitleSync(
    clientId: ClientId,
    revision: number,
    itemIds: readonly ItemId[]
  ): Promise<OrganizerStatePayload> {
    return this.#runBulkSubtitleSync(clientId, revision, itemIds, async (item, db) => {
      try {
        const res = await repairSubtitleSyncFile(item, this.#config, db);
        return res.item;
      } catch {
        return item;
      }
    });
  }

  #requireIdleItemIndex(revision: number, itemId: ItemId): number {
    this.#assertIdleRevision(revision);
    const targetIdx = this.#items.findIndex((entry): boolean => entry.id === itemId);
    if (targetIdx < 0) {
      throw new Error(`Item not found: ${itemId}`);
    }
    return targetIdx;
  }

  public async downloadItemSubtitle(
    clientId: ClientId,
    revision: number,
    itemId: ItemId,
    candidate?: SubtitleCandidate
  ): Promise<{ readonly state: OrganizerStatePayload; readonly downloaded: ExternalSubtitleFile }> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    const idx = this.#requireIdleItemIndex(revision, itemId);
    const item = this.#items[idx]!;
    let chosen = candidate;
    if (!chosen) {
      const candidates = await this.#searchSubtitles(
        item,
        this.#config,
        { providerRegistry: this.#subtitleRegistry },
        (level, msg) => this.#emitLog(level, msg)
      );
      chosen = candidates[0];
    }
    if (!chosen) {
      const targetIdx = this.#requireIdleItemIndex(revision, itemId);
      this.#items[targetIdx] = {
        ...this.#items[targetIdx]!,
        subtitleStatus: { status: 'not_found' }
      };
      this.#revision += 1;
      await this.#persistQueue();
      this.#emitState();
      throw new Error('No Spanish subtitles found across configured providers.');
    }

    this.#requireIdleItemIndex(revision, itemId);
    const preActiveSub = selectActiveSpanishSubtitle(
      item.externalSubtitles,
      formatConfigSubtitlesPrefix(this.#config.configDir)
    );
    const preResolvedPath = preActiveSub
      ? await resolvePortableInputPath(this.#config, preActiveSub.path, preActiveSub.relativePath)
      : undefined;
    const preSubFp = preResolvedPath ? await computeFastFileFingerprint(preResolvedPath) : null;
    const preSubHash = getNonEmptyContentHash(preSubFp);
    const preScope =
      preActiveSub && preResolvedPath
        ? resolveSubtitleStorageScope(preResolvedPath, this.#config.configDir)
        : undefined;
    const resolvedHashes = await this.#resolveMissingContentHashes([item]);
    const downloaded = await this.#downloadSubtitle(item, chosen, this.#config, {
      providerRegistry: this.#subtitleRegistry
    });
    const targetIdx = this.#requireIdleItemIndex(revision, itemId);
    const attached = attachDownloadedSubtitle(
      this.#items[targetIdx]!,
      downloaded,
      chosen,
      'manual'
    );
    const resolvedHash = resolvedHashes.get(item.id);
    const updatedItem: ScannedItem = {
      ...attached,
      ...(resolvedHash ? { contentHash: resolvedHash } : {}),
      trackSelection: {
        ...attached.trackSelection,
        subtitlesCustomized: true
      }
    };
    this.#items[targetIdx] = updatedItem;
    this.#persistItemTrackOverrides([updatedItem]);
    const manualKey = buildAutoSubtitleKey(this.#config, downloaded);
    this.#withLogDb((db) => {
      db.deleteAutoDownloadedSubtitlesByKeys([manualKey]);
      if (preActiveSub && preScope) {
        db.deleteSubtitleSyncManualVerified(
          preScope,
          preActiveSub.relativePath,
          preSubHash,
          preSubFp?.sizeBytes
        );
        db.deleteSubtitleSyncOverride(
          preScope,
          preActiveSub.relativePath,
          preSubHash,
          preSubFp?.sizeBytes
        );
      }
      if (
        !preActiveSub ||
        preScope !== manualKey.storageScope ||
        preActiveSub.relativePath !== manualKey.relativePath
      ) {
        db.deleteSubtitleSyncManualVerified(manualKey.storageScope, manualKey.relativePath);
        db.deleteSubtitleSyncOverride(manualKey.storageScope, manualKey.relativePath);
      }
    }, 'untrack manual subtitle download');
    this.#revision += 1;
    await this.#persistQueue();
    this.#emitLog(
      'info',
      `Downloaded spa subtitle for ${item.fileName} (${chosen.provider}, ${chosen.variant})`
    );
    this.#emitState();
    return { state: this.getState(), downloaded };
  }

  public async patchItem(
    clientId: ClientId,
    revision: number,
    itemId: ItemId,
    patch: ItemPatch
  ): Promise<OrganizerStatePayload> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    const idx = this.#requireIdleItemIndex(revision, itemId);

    let updatedItem = await applyPatchToItem(
      this.#items[idx]!,
      patch,
      this.#config.tvdbApiKey,
      undefined,
      this.#preferredLanguages
    );
    if (hasTrackOverridePatch(patch)) {
      const [cleanedItem] = await this.#cleanupAutoDownloadedSubtitlesIfUnneeded([updatedItem]);
      updatedItem = cleanedItem ?? updatedItem;
    }
    if (hasTrackOverridePatch(patch) || hasManualOverridePatch(patch)) {
      const resolvedHashes = await this.#resolveMissingContentHashes([updatedItem]);
      const hash = resolvedHashes.get(updatedItem.id);
      if (hash) {
        updatedItem = { ...updatedItem, contentHash: hash };
      }
    }
    const targetIdx = this.#requireIdleItemIndex(revision, itemId);
    this.#items[targetIdx] = updatedItem;

    if (this.#phase === 'PREFLIGHT_BLOCKED') {
      this.#phase = 'READY';
    }
    if (hasTrackOverridePatch(patch)) {
      this.#persistItemTrackOverrides([updatedItem]);
    }
    if (hasManualOverridePatch(patch)) {
      this.#persistItemManualOverrides([updatedItem]);
    }
    if (shouldResetConflictResolution(patch) && this.#conflictResolutions[itemId] !== undefined) {
      const nextResolutions = { ...this.#conflictResolutions };
      delete nextResolutions[itemId];
      this.#conflictResolutions = nextResolutions;
      await this.#persistConflictResolutions();
    }
    this.#revision += 1;
    await this.#persistQueue();
    this.#emitState();
    return this.getState();
  }

  public async patchItemsBulk(
    clientId: ClientId,
    revision: number,
    itemIds: readonly ItemId[],
    patch: ItemPatch
  ): Promise<OrganizerStatePayload> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    this.#assertIdleRevision(revision);

    const { nextItems, updatedCount } = await applyBulkPatchToItems(
      this.#items,
      itemIds,
      patch,
      this.#config.tvdbApiKey,
      this.#preferredLanguages
    );
    this.#assertIdleRevision(revision);

    let finalItems = nextItems;
    const idSet = new Set(itemIds);
    const isTrackPatch = hasTrackOverridePatch(patch);
    const isManualPatch = hasManualOverridePatch(patch);
    const affectedForHash =
      isTrackPatch || isManualPatch ? nextItems.filter((item) => idSet.has(item.id)) : [];
    const resolvedHashes =
      affectedForHash.length > 0
        ? await this.#resolveMissingContentHashes(affectedForHash)
        : new Map<ItemId, string>();
    const withResolvedHash = (item: ScannedItem): ScannedItem => {
      const hash = resolvedHashes.get(item.id);
      return hash ? { ...item, contentHash: hash } : item;
    };
    if (isTrackPatch) {
      const affected = nextItems.filter((item) => idSet.has(item.id)).map(withResolvedHash);
      const cleanedAffected = await this.#cleanupAutoDownloadedSubtitlesIfUnneeded(affected);
      const cleanedById = new Map(cleanedAffected.map((item) => [item.id, item]));
      finalItems = nextItems.map((item) => cleanedById.get(item.id) ?? item);
      this.#assertIdleRevision(revision);
      this.#items = finalItems;
      this.#persistItemTrackOverrides(cleanedAffected);
    } else if (isManualPatch) {
      finalItems = nextItems.map((item) => (idSet.has(item.id) ? withResolvedHash(item) : item));
      this.#assertIdleRevision(revision);
      this.#items = finalItems;
    } else {
      this.#items = finalItems;
    }
    if (isManualPatch) {
      const affected = finalItems.filter((item) => idSet.has(item.id));
      this.#persistItemManualOverrides(affected);
    }
    if (shouldResetConflictResolution(patch)) {
      let resolutionChanged = false;
      const nextResolutions = { ...this.#conflictResolutions };
      for (const id of itemIds) {
        if (nextResolutions[id] !== undefined) {
          delete nextResolutions[id];
          resolutionChanged = true;
        }
      }
      if (resolutionChanged) {
        this.#conflictResolutions = nextResolutions;
        await this.#persistConflictResolutions();
      }
    }
    if (this.#phase === 'PREFLIGHT_BLOCKED') {
      this.#phase = 'READY';
    }
    this.#revision += 1;
    await this.#persistQueue();
    this.#emitLog('info', `Updated ${String(updatedCount)} queue item(s) in bulk.`);
    this.#emitState();
    return this.getState();
  }

  public async searchMetadata(
    clientId: ClientId,
    params: {
      readonly query: string;
      readonly year?: number;
      readonly kind: MediaKind;
      readonly imdbId?: string;
      readonly tvdbId?: string;
      readonly episodeOrder?: EpisodeOrderMode;
    }
  ): Promise<readonly MetadataCandidate[]> {
    this.#assertLockOwner(clientId);
    return searchMetadataCatalog(this.#config, this.#preferredLanguages, params);
  }

  public async preflight(
    clientId: ClientId,
    revision: number
  ): Promise<PreflightReport & { readonly revision: number }> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    this.#assertIdleRevision(revision);

    const mountPaths = buildMountPathsMap(this.#config);
    const report = await runPreflightCheck(this.#items, mountPaths, probeMedia);
    this.#assertIdleRevision(revision);

    this.#items = this.#items.map((item) => ({
      ...item,
      projectedDestination: report.projectedByItemId[item.id] ?? item.projectedDestination
    }));

    this.#phase = report.ok ? 'READY' : 'PREFLIGHT_BLOCKED';
    this.#revision += 1;
    await this.#persistQueue();
    this.#emitState();
    return { ...report, revision: this.#revision };
  }

  public async startJob(
    clientId: ClientId,
    revision: number,
    conflictResolutions: Readonly<Partial<Record<ItemId, ConflictDecision>>>
  ): Promise<{ readonly jobId: JobId; readonly revision: number }> {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    this.#assertIdleRevision(revision);

    const shadowPrefix = formatConfigSubtitlesPrefix(this.#config.configDir);
    for (const item of this.#items) {
      if (item.include && hasUnresolvedUndeterminedAudio(item)) {
        throw new Error(`Unresolved undetermined (und) audio language for ${item.fileName}`);
      }
      if (
        item.include &&
        (!item.selectedMetadata?.title.trim() || item.trackSelection.needsUserPrompt)
      ) {
        throw new Error(`Unresolved metadata or track prompt for ${item.fileName}`);
      }
      const activeSpa = selectActiveSpanishSubtitle(item.externalSubtitles, shadowPrefix);
      if (item.include && activeSpa && isSubtitleSyncReportBlocking(activeSpa.syncReport)) {
        throw new Error(`Unresolved subtitle sync issue for ${item.fileName}`);
      }
    }

    const mountPaths = buildMountPathsMap(this.#config);
    const report = await runPreflightCheck(this.#items, mountPaths, probeMedia);
    this.#assertIdleRevision(revision);
    const { existingCollisionByItemId, unresolvedItemId } = this.#collectResolvedCollisions(
      report.conflicts,
      conflictResolutions
    );
    if (unresolvedItemId !== undefined) {
      throw new Error(`Unresolved conflict for item ${unresolvedItemId}`);
    }

    const jobId = asJobId(crypto.randomUUID().slice(0, 8));
    this.#lockOwnerClientId = clientId;
    this.#cancelledByUnlock = false;
    this.#phase = 'PROCESSING';
    this.#drainingAfterCurrent = false;
    this.#conflictResolutions = sanitizeConflictResolutions(conflictResolutions);
    await this.#persistConflictResolutions();
    this.#revision += 1;

    const toProcess = selectProcessableQueueItems(
      this.#items,
      this.#conflictResolutions,
      shadowPrefix
    );
    this.#activeJob = {
      jobId,
      totalItems: toProcess.length,
      completedItems: 0,
      activeTasks: [],
      currentPercent: 0,
      etaState: 'calibrating'
    };
    this.#setActiveRun({
      kind: 'job',
      jobId,
      totalItems: toProcess.length,
      startedAt: Temporal.Now.instant().toString(),
      itemAttempts: {}
    });
    this.#emitState();

    this.#trackActiveRun(
      this.#executeJob(
        jobId,
        toProcess,
        report.projectedByItemId,
        this.#conflictResolutions,
        existingCollisionByItemId
      )
    );
    return { jobId, revision: this.#revision };
  }

  #createChildTracker(): (child: ChildProcess | null) => void {
    let tracked: ChildProcess | null = null;
    return (child): void => {
      if (tracked && tracked !== child) {
        this.#activeChildren.delete(tracked);
      }
      tracked = child;
      if (child) {
        this.#activeChildren.add(child);
      }
    };
  }

  #createScanChildTracker(itemId: ItemId): (child: ChildProcess | null) => void {
    const baseTracker = this.#createChildTracker();
    return (child): void => {
      baseTracker(child);
      if (child) {
        this.#activeScanChildrenByItemId.set(itemId, child);
      } else {
        this.#activeScanChildrenByItemId.delete(itemId);
      }
    };
  }

  #collectResolvedCollisions(
    conflicts: readonly { readonly itemId: ItemId; readonly existingPath?: string }[],
    resolutions: Readonly<Partial<Record<ItemId, ConflictDecision>>>
  ): {
    readonly existingCollisionByItemId: Partial<Record<ItemId, string>>;
    readonly unresolvedItemId: ItemId | undefined;
  } {
    const existingCollisionByItemId: Partial<Record<ItemId, string>> = {};
    for (const conflict of conflicts) {
      if (!Object.hasOwn(resolutions, conflict.itemId)) {
        return { existingCollisionByItemId, unresolvedItemId: conflict.itemId };
      }
      if (conflict.existingPath) {
        existingCollisionByItemId[conflict.itemId] = conflict.existingPath;
      }
    }
    return { existingCollisionByItemId, unresolvedItemId: undefined };
  }

  async #executeJob(
    jobId: JobId,
    toProcess: readonly ScannedItem[],
    projectedByItemId: Readonly<Partial<Record<ItemId, string>>>,
    conflictResolutions: Readonly<Partial<Record<ItemId, ConflictDecision>>>,
    existingCollisionByItemId: Readonly<Partial<Record<ItemId, string>>>,
    initialAttemptsByItemId?: Readonly<Partial<Record<ItemId, number>>>,
    preExhaustedErrors: readonly JobItemError[] = []
  ): Promise<void> {
    const session = await this.#createEtaPredictorSession();
    this.#activeEtaPredictor = session.etaPredictor;
    this.#lastJobErrors = [...preExhaustedErrors];
    this.#lastError = null;
    try {
      await executeMoveJob({
        config: this.#config,
        jobId,
        toProcess,
        projectedByItemId,
        conflictResolutions,
        existingCollisionByItemId,
        initialAttemptsByItemId,
        onItemAttemptStart: (itemId, attempt) => {
          this.#recordItemAttempt(itemId, attempt);
        },
        onItemAttemptEnd: (itemId) => {
          this.#inFlightItemIds.delete(itemId);
        },
        etaPredictor: session.etaPredictor,
        onCoordinatorCreated: (coord) => {
          this.#activeCoordinator = coord;
        },
        isCancelled: () => this.#cancelledByUnlock || this.#shuttingDown,
        isDraining: () => this.#drainingAfterCurrent,
        createChildTracker: () => this.#createChildTracker(),
        onLog: (level, message) => {
          this.#emitLog(level, message);
        },
        onProgress: (progress) => {
          this.#updateProgress(progress);
        },
        onFinalizeMovedItems: async (movedItems) => {
          await this.#finalizeMovedItems(movedItems);
        },
        onComplete: async (movedCount, attemptErrors) => {
          const wasDraining = this.#drainingAfterCurrent;
          this.#drainingAfterCurrent = false;
          this.#activeJob = null;
          const allErrors = [...preExhaustedErrors, ...attemptErrors];
          this.#lastJobErrors = allErrors;
          const finalFailedCount = allErrors.filter(
            (entry) => entry.attempt === MAX_JOB_RETRY_ATTEMPTS
          ).length;
          const remainingProcessable = selectProcessableQueueItems(
            this.#items,
            this.#conflictResolutions
          ).length;
          if (finalFailedCount > 0 && movedCount === 0 && !wasDraining) {
            this.#phase = 'ERROR';
            this.#lastError = `${String(finalFailedCount)} item(s) failed after retry. Check Server Logs.`;
          } else if (finalFailedCount > 0) {
            this.#phase = 'READY';
            this.#lastError = `${String(movedCount)} organized, ${String(finalFailedCount)} failed after retry. Check Server Logs.`;
          } else {
            this.#phase =
              remainingProcessable > 0 || preExhaustedErrors.length > 0 ? 'READY' : 'IDLE';
          }
          if (this.#phase === 'IDLE') {
            this.#lockOwnerClientId = null;
          }
          this.#revision += 1;
          await this.#persistQueue();
          const failedSummary =
            finalFailedCount > 0 ? `, ${String(finalFailedCount)} failed after retry` : '';
          this.#emitLog(
            finalFailedCount > 0 ? 'warn' : 'info',
            wasDraining
              ? `Job ${jobId} stopped after current tasks: ${String(movedCount)} file(s) organized${failedSummary}, ${String(remainingProcessable)} remaining in queue.`
              : `Job ${jobId} completed: ${String(movedCount)} file(s) organized${failedSummary}.`
          );
          this.#emitState();
        },
        onError: async (msg) => {
          this.#drainingAfterCurrent = false;
          this.#phase = 'ERROR';
          this.#activeJob = null;
          this.#revision += 1;
          await cleanupOrphanTempFiles(this.#config.inputDir, {
            serverTag: this.#serverTag,
            jobId
          });
          this.#emitLog('error', `Job ${jobId} failed: ${msg}`);
          this.#emitState();
        }
      });
    } finally {
      this.#drainingAfterCurrent = false;
      this.#inFlightItemIds.clear();
      if (!this.#shuttingDown) {
        this.#clearActiveRun();
      }
      if (this.#activeEtaPredictor === session.etaPredictor) {
        this.#activeEtaPredictor = null;
      }
      session.dispose();
    }
  }

  public requestDrain(clientId: ClientId): OrganizerStatePayload {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    if (!this.#activeJob || this.#activeJob.jobId === 'scan') {
      return this.getState();
    }
    if (!this.#drainingAfterCurrent) {
      this.#drainingAfterCurrent = true;
      this.#activeJob = { ...this.#activeJob, drainRequested: true };
      this.#emitLog(
        'warn',
        `Drain requested: finishing active tasks and stopping job... (by ${clientId})`
      );
      this.#emitState();
    }
    return this.getState();
  }

  public async unlock(clientId: ClientId, force: boolean): Promise<OrganizerStatePayload> {
    this.#assertInitialized();
    if (!force) {
      this.#assertLockOwner(clientId);
    }
    const wasRunning = this.#isActiveRun;
    const activeJobId = this.#activeJob?.jobId;
    this.#cancelledByUnlock = true;
    this.#drainingAfterCurrent = false;
    for (const child of this.#activeChildren) {
      child.kill('SIGKILL');
    }
    this.#activeChildren.clear();
    if (this.#activeRunPromise) {
      await this.#activeRunPromise;
    }
    this.#clearActiveRun();
    this.#activeEtaPredictor?.flush();
    await cleanupOrphanTempFiles(this.#config.inputDir, {
      serverTag: this.#serverTag,
      jobId: activeJobId && activeJobId !== 'scan' ? activeJobId : undefined
    });
    if (wasRunning && activeJobId === 'scan' && this.#items.length > 0) {
      const existingItems: ScannedItem[] = [];
      for (const item of this.#items) {
        try {
          await fs.access(item.sourcePath);
          existingItems.push(item);
        } catch {
          // Drop files that were removed from disk before the cancelled rescan.
        }
      }
      this.#items = existingItems;
      await this.#pruneConflictResolutionsToCurrentItems();
    }
    this.#lockOwnerClientId = null;
    this.#activeJob = null;
    this.#phase = wasRunning && this.#items.length > 0 ? 'READY' : 'IDLE';
    this.#revision += 1;
    await this.#persistQueue();
    const jobSuffix = activeJobId ? ` (job: ${activeJobId})` : '';
    const actionLog = wasRunning
      ? force
        ? `Job cancelled (forced unlock) by ${clientId}.${jobSuffix}`
        : `Job cancelled by ${clientId}.${jobSuffix}`
      : `Session unlocked${force ? ' (forced)' : ''} by ${clientId}.`;
    this.#emitLog('warn', actionLog);
    this.#emitState();
    return this.getState();
  }

  public startVerifierScan(clientId: ClientId, recalculateTags = false): number {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    this.#assertNoActiveJob();
    this.#assertVerifierIdle();
    this.#lastVerifierRecalculateTags = recalculateTags;
    this.#verifier = {
      ...this.#verifier,
      scanning: true,
      progress: {
        completed: 0,
        total: 0,
        percent: 0,
        stageLabel: 'Discovering libraries...',
        activeTasks: [],
        etaState: 'calibrating'
      },
      lastFixResult: null
    };
    this.#revision += 1;
    this.#setActiveRun({
      kind: 'verifier_scan',
      totalItems: 0,
      startedAt: Temporal.Now.instant().toString()
    });
    this.#emitLog(
      'info',
      recalculateTags
        ? 'Starting Plex naming compliance scan with FFprobe tag recalculation...'
        : 'Starting Plex naming compliance scan across all libraries...'
    );
    this.#emitState();
    void this.#runVerifierScan(recalculateTags);
    return this.#revision;
  }

  async #withVerifierSession(
    operation: 'scan' | 'fix',
    run: (ctx: {
      readonly etaPredictor: EtaPredictor;
      readonly onCoordinatorCreated: (coordinator: JobProgressCoordinator) => void;
      readonly onLog: (level: LogLevel, message: string) => void;
      readonly onProgress: (progress: NonNullable<VerifierState['progress']>) => void;
      readonly onError: (msg: string) => void;
    }) => Promise<void>
  ): Promise<void> {
    const session = await this.#createEtaPredictorSession();
    this.#activeEtaPredictor = session.etaPredictor;
    const VERIFIER_PROGRESS_THROTTLE_MS = 150;
    let lastProgressEmitAt = 0;
    let lastStageLabel = '';
    try {
      await run({
        etaPredictor: session.etaPredictor,
        onCoordinatorCreated: (coord) => {
          this.#activeCoordinator = coord;
        },
        onLog: (level, message): void => {
          this.#emitLog(level, message);
        },
        onProgress: (progress): void => {
          this.#verifier = { ...this.#verifier, progress };
          const now = performance.now();
          const stageChanged = progress.stageLabel !== lastStageLabel;
          const isComplete = progress.total > 0 && progress.completed >= progress.total;
          if (
            stageChanged ||
            isComplete ||
            now - lastProgressEmitAt >= VERIFIER_PROGRESS_THROTTLE_MS
          ) {
            lastProgressEmitAt = now;
            lastStageLabel = progress.stageLabel;
            for (const sub of this.#subscribers) {
              sub.send('verifier-progress', progress);
            }
          }
        },
        onError: (msg): void => {
          this.#failVerifierOperation(operation, msg);
        }
      });
    } finally {
      this.#activeCoordinator = null;
      if (this.#activeEtaPredictor === session.etaPredictor) {
        this.#activeEtaPredictor = null;
      }
      if (!this.#shuttingDown) {
        this.#clearActiveRun();
      }
      session.dispose();
    }
  }

  async #runVerifierScan(recalculateTags = false): Promise<void> {
    await this.#withVerifierSession('scan', (ctx) =>
      executeVerifierScan({
        config: this.#config,
        preferredLanguages: this.#preferredLanguages,
        recalculateTags,
        ...ctx,
        onComplete: (nextState, issueCount, roots, files): void => {
          this.#verifier = nextState;
          this.#revision += 1;
          this.#emitLog(
            'info',
            `Verifier scan complete: ${String(issueCount)} issue(s) across ${String(roots)} folder(s) and ${String(files)} file(s).`
          );
          this.#emitState();
        }
      })
    );
  }

  public startVerifierFix(
    clientId: ClientId,
    entryIds: readonly VerifierEntryId[],
    conflictResolutions?: Readonly<Partial<Record<VerifierEntryId, ConflictDecision>>>,
    recalculateTags?: boolean
  ): number {
    this.#assertInitialized();
    this.#assertLockOwner(clientId);
    this.#assertNoActiveJob();
    this.#assertVerifierIdle();
    const idSet = new Set(entryIds);
    const selected = this.#verifier.entries.filter((entry): boolean => idSet.has(entry.id));
    if (selected.length === 0) {
      throw new Error('No matching verifier entries selected.');
    }
    this.#verifier = {
      ...this.#verifier,
      fixing: true,
      progress: {
        completed: 0,
        total: selected.length,
        percent: 0,
        stageLabel: 'Applying bottom-up renames...',
        activeTasks: [],
        etaState: 'calibrating'
      },
      lastFixResult: null
    };
    this.#revision += 1;
    this.#setActiveRun({
      kind: 'verifier_fix',
      totalItems: selected.length,
      startedAt: Temporal.Now.instant().toString()
    });
    this.#emitLog(
      'info',
      `Applying bottom-up Plex renames for ${String(selected.length)} selected item(s)...`
    );
    this.#emitState();
    void this.#runVerifierFix(
      selected,
      conflictResolutions,
      recalculateTags ?? this.#lastVerifierRecalculateTags
    );
    return this.#revision;
  }

  async #runVerifierFix(
    selected: readonly VerifierEntry[],
    conflictResolutions?: Readonly<Partial<Record<VerifierEntryId, ConflictDecision>>>,
    recalculateTags = false
  ): Promise<void> {
    await this.#withVerifierSession('fix', (ctx) =>
      executeVerifierFix({
        config: this.#config,
        preferredLanguages: this.#preferredLanguages,
        selected,
        conflictResolutions,
        recalculateTags,
        ...ctx,
        onComplete: (nextState): void => {
          this.#verifier = nextState;
          this.#revision += 1;
          this.#emitState();
        }
      })
    );
  }

  #failVerifierOperation(operation: 'scan' | 'fix', err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.#verifier = {
      ...this.#verifier,
      scanning: false,
      fixing: false,
      progress: null,
      lastFixResult: { renamedFiles: 0, renamedDirs: 0, errors: [msg] }
    };
    this.#revision += 1;
    this.#emitLog('error', `Verifier ${operation} failed: ${msg}`);
    this.#emitState();
  }
}
