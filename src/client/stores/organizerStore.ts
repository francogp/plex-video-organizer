import gsap from 'gsap';
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';

import { APP_DEFAULT_TIMEZONE, MAX_SERVER_LOG_ENTRIES } from '../../domain/constants.ts';
import {
  formatConfigSubtitlesPrefix,
  isSubtitleSyncReportBlocking,
  selectActiveSpanishSubtitle
} from '../../domain/subtitleSync.ts';
import {
  hasUnresolvedUndeterminedAudio,
  shouldResetConflictResolution
} from '../../domain/trackSelection.ts';
import type {
  ActiveJobProgress,
  AudioLanguageCode,
  ClientId,
  ConflictComparison,
  ConflictDecision,
  ConnectionStatus,
  DiskSpaceCheck,
  EpisodeOrderMode,
  EtaSimulationSnapshot,
  ExternalSubtitleFile,
  ItemId,
  ItemPatch,
  JobId,
  JobItemError,
  JobPhase,
  MediaKind,
  MetadataCandidate,
  MetadataLanguageCode,
  MountPathsMap,
  OrganizerStatePayload,
  ScannedItem,
  ServerInitStatus,
  SseLogEvent,
  SubtitleCandidate,
  SubtitleSyncBusyState,
  SubtitleProviderId,
  SubtitleProviderQuotaInfo,
  SubtitleProviderSearchSummary,
  SubtitleSearchResult,
  SubtitleSyncReport,
  TrackSelection,
  VerifierEntryId,
  VerifierState
} from '../../domain/types.ts';
import type { ErrorToastState, PendingServerAction } from '../types.ts';
import {
  createOrganizerSseSource,
  executeJsonFetch,
  type ApiErrorEnvelope,
  type OrganizerSseConnection
} from '../utils/organizerApi.ts';
import {
  getInitialAudioPreferredLanguages,
  getInitialPreferredLanguages,
  getInitialThemeMode,
  getOrCreateClientId,
  saveAudioPreferredLanguages,
  savePreferredLanguages,
  saveThemeMode,
  type ThemeMode
} from '../utils/storage.ts';

const HTTP_CONFLICT_STATUS = 409;
const MAX_STALE_REVISION_ATTEMPTS = 2;
const GLOBAL_WAIT_CHROME_DELAY_MS = 300;
const WAIT_TICK_INTERVAL_MS = 1000;

function logsMatch(a: readonly SseLogEvent[], b: readonly SseLogEvent[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      !left ||
      !right ||
      left.timestamp !== right.timestamp ||
      left.level !== right.level ||
      left.message !== right.message
    ) {
      return false;
    }
  }
  return true;
}

export const useOrganizerStore = defineStore('organizer', () => {
  const clientId = ref<ClientId>(getOrCreateClientId() as ClientId);
  const theme = ref<ThemeMode>(getInitialThemeMode());
  const preferredLanguages = ref<readonly MetadataLanguageCode[]>(getInitialPreferredLanguages());
  const audioPreferredLanguages = ref<readonly AudioLanguageCode[]>(
    getInitialAudioPreferredLanguages()
  );
  const connectionStatus = ref<ConnectionStatus>('connecting');
  const serverInitStatus = ref<ServerInitStatus>('initializing');
  const ffmpegVersion = ref<string | null>(null);
  const phase = ref<JobPhase>('IDLE');
  const revision = ref<number>(0);
  const lockOwnerClientId = ref<ClientId | null>(null);
  const mountPaths = ref<MountPathsMap | null>(null);
  const items = ref<ScannedItem[]>([]);
  const activeJob = ref<ActiveJobProgress | null>(null);
  const isCancellingAudio = ref<boolean>(false);
  const isCancellingSubtitles = ref<boolean>(false);
  const appTimeZone = ref<string>(APP_DEFAULT_TIMEZONE);
  const subtitleProviders = ref<readonly SubtitleProviderQuotaInfo[]>([]);
  const refreshingSubtitleProviders = ref<boolean>(false);
  const subtitleSyncBusyById = ref<Partial<Record<ItemId, SubtitleSyncBusyState>>>({});
  const subtitleSyncProgressById = ref<Partial<Record<ItemId, number>>>({});
  const bulkMutationLabel = ref<string | null>(null);
  const pendingActions = ref<PendingServerAction[]>([]);
  const scanWaitStartedAtMs = ref<number | null>(null);
  const pendingElapsedSeconds = ref<number>(0);
  const showGlobalWaitChrome = ref<boolean>(false);
  let waitChromeCall: gsap.core.Tween | null = null;
  let waitTickCall: gsap.core.Tween | null = null;
  let pendingActionSeq = 0;
  const logs = ref<SseLogEvent[]>([]);
  const preflightConflicts = ref<ConflictComparison[]>([]);
  const preflightDiskSpace = ref<DiskSpaceCheck[]>([]);
  const savedConflictResolutions = ref<Partial<Record<ItemId, ConflictDecision>>>({});
  const verifierState = ref<VerifierState>({
    scanning: false,
    fixing: false,
    summary: null,
    entries: [],
    lastFixResult: null
  });
  const errorMessage = ref<string | null>(null);
  const lastJobErrors = ref<readonly JobItemError[]>([]);
  const errorToast = ref<ErrorToastState>({
    visible: false,
    count: 0,
    latestMessage: ''
  });
  let eventSource: OrganizerSseConnection | null = null;

  const isLockedByOther = computed(
    (): boolean => lockOwnerClientId.value !== null && lockOwnerClientId.value !== clientId.value
  );

  const isBusy = computed(
    (): boolean =>
      phase.value === 'SCANNING' || phase.value === 'PROCESSING' || activeJob.value !== null
  );

  function isActionPending(key: string): boolean {
    return pendingActions.value.some((entry) => entry.key === key);
  }

  const isWaitingScanStart = computed(
    (): boolean =>
      isActionPending('scan-input') || (phase.value === 'SCANNING' && activeJob.value === null)
  );

  const hasPendingServerAction = computed(
    (): boolean => pendingActions.value.length > 0 || isWaitingScanStart.value
  );

  const pendingWaitLabel = computed((): string | null => {
    if (!showGlobalWaitChrome.value || !hasPendingServerAction.value) {
      return null;
    }
    return `Waiting server · ${String(pendingElapsedSeconds.value)}s`;
  });

  function clearWaitTimers(): void {
    waitChromeCall?.kill();
    waitChromeCall = null;
    waitTickCall?.kill();
    waitTickCall = null;
  }

  function updatePendingElapsed(): void {
    const earliestAction = pendingActions.value.reduce(
      (min, entry) => Math.min(min, entry.startedAtMs),
      Number.POSITIVE_INFINITY
    );
    const origin = Math.min(earliestAction, scanWaitStartedAtMs.value ?? Number.POSITIVE_INFINITY);
    if (!Number.isFinite(origin)) {
      pendingElapsedSeconds.value = 0;
      return;
    }
    pendingElapsedSeconds.value = Math.max(
      0,
      Math.floor((performance.now() - origin) / MS_PER_SECOND)
    );
  }

  function scheduleWaitTick(): void {
    if (waitTickCall !== null || !hasPendingServerAction.value) {
      return;
    }
    waitTickCall = gsap.delayedCall(WAIT_TICK_INTERVAL_MS / MS_PER_SECOND, () => {
      waitTickCall = null;
      if (!hasPendingServerAction.value) {
        return;
      }
      updatePendingElapsed();
      scheduleWaitTick();
    });
  }

  function syncWaitTimers(): void {
    if (!isWaitingScanStart.value) {
      scanWaitStartedAtMs.value = null;
    }
    if (!hasPendingServerAction.value) {
      clearWaitTimers();
      showGlobalWaitChrome.value = false;
      pendingElapsedSeconds.value = 0;
      return;
    }
    updatePendingElapsed();
    if (waitChromeCall === null && !showGlobalWaitChrome.value) {
      waitChromeCall = gsap.delayedCall(GLOBAL_WAIT_CHROME_DELAY_MS / MS_PER_SECOND, () => {
        waitChromeCall = null;
        if (hasPendingServerAction.value) {
          showGlobalWaitChrome.value = true;
        }
      });
    }
    scheduleWaitTick();
  }

  watch([() => pendingActions.value.length, isWaitingScanStart], () => {
    syncWaitTimers();
  });

  async function trackPendingAction<T>(
    key: string,
    label: string,
    fn: () => Promise<T>,
    options: { readonly deduplicate?: boolean } = {}
  ): Promise<T> {
    if (options.deduplicate && isActionPending(key)) {
      return undefined as T;
    }
    pendingActionSeq += 1;
    const id = `${key}:${String(pendingActionSeq)}`;
    pendingActions.value = [
      ...pendingActions.value,
      { id, key, label, startedAtMs: performance.now() }
    ];
    syncWaitTimers();
    try {
      return await fn();
    } finally {
      pendingActions.value = pendingActions.value.filter((entry) => entry.id !== id);
      syncWaitTimers();
    }
  }

  const isVerifierActive = computed(
    (): boolean => verifierState.value.scanning || verifierState.value.fixing
  );

  const isInitializing = computed(
    (): boolean => connectionStatus.value !== 'ready' || serverInitStatus.value !== 'ready'
  );

  const hasUnresolvedConflicts = computed((): boolean =>
    preflightConflicts.value.some(
      (c): boolean =>
        savedConflictResolutions.value[c.itemId] !== 'overwrite' &&
        savedConflictResolutions.value[c.itemId] !== 'ignore'
    )
  );

  const unresolvedSubtitleSyncCount = computed((): number => {
    const configPrefix = mountPaths.value?.configDir
      ? formatConfigSubtitlesPrefix(mountPaths.value.configDir)
      : undefined;
    let count = 0;
    for (const item of items.value) {
      if (!item.include) {
        continue;
      }
      const activeSpa = selectActiveSpanishSubtitle(item.externalSubtitles, configPrefix);
      if (activeSpa && isSubtitleSyncReportBlocking(activeSpa.syncReport)) {
        count += 1;
      }
    }
    return count;
  });

  const canProcessQueue = computed((): boolean => {
    if (isInitializing.value || isLockedByOther.value || isBusy.value || isVerifierActive.value) {
      return false;
    }
    const included = items.value.filter((item) => item.include);
    return (
      included.length > 0 &&
      unresolvedSubtitleSyncCount.value === 0 &&
      included.every(
        (item): boolean =>
          Boolean(item.selectedMetadata?.title.trim()) &&
          !item.trackSelection.needsUserPrompt &&
          !hasUnresolvedUndeterminedAudio(item)
      )
    );
  });

  function applyThemeToDocument(mode: ThemeMode): void {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = mode;
    }
  }

  function toggleTheme(): void {
    theme.value = theme.value === 'dark' ? 'light' : 'dark';
    saveThemeMode(theme.value);
    applyThemeToDocument(theme.value);
  }

  function applyServerState(
    state: OrganizerStatePayload,
    options?: { readonly allowRevisionRollback?: boolean }
  ): void {
    if (options?.allowRevisionRollback === false && state.revision < revision.value) {
      return;
    }
    phase.value = state.phase;
    serverInitStatus.value = state.initStatus ?? 'ready';
    if (state.ffmpegVersion !== undefined) {
      ffmpegVersion.value = state.ffmpegVersion;
    }
    revision.value = state.revision;
    lockOwnerClientId.value = state.lockOwnerClientId;
    mountPaths.value = state.mountPaths;
    items.value = [...state.items];
    activeJob.value = state.activeJob;
    if (state.phase !== 'SCANNING' || !state.activeJob?.audioAnalysisActive) {
      isCancellingAudio.value = false;
    }
    if (state.phase !== 'SCANNING' || !state.activeJob?.subtitlesDownloadActive) {
      isCancellingSubtitles.value = false;
    }
    if (state.appTimeZone) {
      appTimeZone.value = state.appTimeZone;
    }
    if (Array.isArray(state.subtitleProviders)) {
      subtitleProviders.value = state.subtitleProviders;
    }
    if (state.phase === 'SCANNING') {
      preflightConflicts.value = [];
      preflightDiskSpace.value = [];
    } else if (preflightConflicts.value.length > 0 || preflightDiskSpace.value.length > 0) {
      const activeIncludedIds = new Set(
        state.items.filter((item) => item.include).map((item) => item.id)
      );
      if (activeIncludedIds.size === 0) {
        preflightConflicts.value = [];
        preflightDiskSpace.value = [];
      } else {
        preflightConflicts.value = preflightConflicts.value.filter((conflict) =>
          activeIncludedIds.has(conflict.itemId)
        );
      }
    }
    if (Array.isArray(state.logs) && !logsMatch(logs.value, state.logs)) {
      logs.value = [...state.logs];
    }
    if (state.verifier) {
      verifierState.value = state.verifier;
    }
    if (state.preferredLanguages && state.preferredLanguages.length > 0) {
      preferredLanguages.value = state.preferredLanguages;
    }
    if (state.audioPreferredLanguages && state.audioPreferredLanguages.length > 0) {
      audioPreferredLanguages.value = state.audioPreferredLanguages;
    }
    if (state.conflictResolutions) {
      savedConflictResolutions.value = { ...state.conflictResolutions };
    }
    if (Array.isArray(state.lastJobErrors)) {
      lastJobErrors.value = [...state.lastJobErrors];
    }
    if (state.phase === 'ERROR' && state.lastError) {
      if (errorMessage.value !== state.lastError) {
        triggerErrorToast(state.lastError);
      }
      errorMessage.value = state.lastError;
    }
  }

  function triggerErrorToast(message: string): void {
    errorToast.value = {
      visible: true,
      count: errorToast.value.count + 1,
      latestMessage: message
    };
  }

  function dismissErrorToast(): void {
    errorToast.value = {
      visible: false,
      count: 0,
      latestMessage: ''
    };
  }

  async function updateLanguagePreference<T extends string>(
    languages: readonly T[],
    targetRef: { value: readonly T[] },
    saveFn: (langs: readonly T[]) => void,
    payloadKey: 'preferredLanguages' | 'audioPreferredLanguages'
  ): Promise<void> {
    if (languages.length === 0) {
      return;
    }
    targetRef.value = [...languages];
    saveFn(languages);
    const next = await requestJson<OrganizerStatePayload>('/api/preferences', {
      method: 'POST',
      body: JSON.stringify({ [payloadKey]: languages })
    });
    applyServerState(next);
  }

  async function setPreferredLanguages(languages: readonly MetadataLanguageCode[]): Promise<void> {
    await updateLanguagePreference(
      languages,
      preferredLanguages,
      savePreferredLanguages,
      'preferredLanguages'
    );
  }

  async function setAudioPreferredLanguages(
    languages: readonly AudioLanguageCode[]
  ): Promise<void> {
    await updateLanguagePreference(
      languages,
      audioPreferredLanguages,
      saveAudioPreferredLanguages,
      'audioPreferredLanguages'
    );
  }

  async function forceAudioLanguageOrder(itemIds: readonly ItemId[]): Promise<void> {
    if (itemIds.length === 0) {
      return;
    }
    await enqueueMutation(async () => {
      await trackPendingAction(
        'force-audio-order',
        'Forcing audio order…',
        async () => {
          const next = await requestRevisionMutation<OrganizerStatePayload>(
            '/api/queue/force-audio-order',
            () => ({
              method: 'POST',
              body: JSON.stringify({ revision: revision.value, itemIds })
            })
          );
          applyServerState(next);
        },
        { deduplicate: true }
      );
    });
  }

  async function clearLogs(): Promise<void> {
    logs.value = [];
    const next = await requestJson<OrganizerStatePayload>('/api/logs/clear', { method: 'POST' });
    applyServerState(next);
  }

  function clearError(): void {
    errorMessage.value = null;
  }

  let mutationChain: Promise<void> = Promise.resolve();

  function enqueueMutation<T>(task: () => Promise<T>): Promise<T> {
    const run = mutationChain.then(task, task);
    mutationChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  function throwApiError(status: number, data: ApiErrorEnvelope): never {
    if (data.state) {
      applyServerState(data.state);
    }
    const msg = data.message ?? data.error ?? `HTTP ${String(status)}`;
    errorMessage.value = msg;
    throw new Error(msg);
  }

  async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    errorMessage.value = null;
    try {
      const { ok, status, data } = await executeJsonFetch<T>(clientId.value, url, init);
      if (!ok) {
        throwApiError(status, data);
      }
      return data;
    } catch (err) {
      if (errorMessage.value === null) {
        errorMessage.value = err instanceof Error ? err.message : String(err);
      }
      throw err;
    }
  }

  async function requestRevisionMutation<T>(url: string, buildInit: () => RequestInit): Promise<T> {
    errorMessage.value = null;
    for (let attempt = 0; attempt < MAX_STALE_REVISION_ATTEMPTS; attempt += 1) {
      const { ok, status, data } = await executeJsonFetch<T>(clientId.value, url, buildInit());
      if (ok) {
        return data;
      }
      if (data.state) {
        applyServerState(data.state);
      }
      const isRetryableStale =
        attempt === 0 &&
        status === HTTP_CONFLICT_STATUS &&
        data.error === 'STALE_REVISION' &&
        data.state !== undefined &&
        !isBusy.value &&
        !isVerifierActive.value;
      if (isRetryableStale) {
        errorMessage.value = null;
        continue;
      }
      throwApiError(status, data);
    }
    throw new Error('Mutation exceeded stale-revision retry limit');
  }

  async function fetchState(): Promise<void> {
    applyThemeToDocument(theme.value);
    const state = await requestJson<OrganizerStatePayload>('/api/state');
    connectionStatus.value = 'ready';
    applyServerState(state);
    if (state.preferredLanguages) {
      savePreferredLanguages(state.preferredLanguages);
    }
    if (state.audioPreferredLanguages) {
      saveAudioPreferredLanguages(state.audioPreferredLanguages);
    }
  }

  let bootstrapCall: gsap.core.Tween | null = null;
  const BOOTSTRAP_RETRY_SECONDS = 0.5;

  async function bootstrapConnection(): Promise<void> {
    try {
      await fetchState();
      connectSse();
      await refreshPreflightSafely();
    } catch {
      errorMessage.value = null;
      bootstrapCall?.kill();
      bootstrapCall = gsap.delayedCall(BOOTSTRAP_RETRY_SECONDS, (): void => {
        bootstrapCall = null;
        void bootstrapConnection();
      });
    }
  }

  function clearVerifierErrors(): void {
    if (!verifierState.value.lastFixResult) {
      return;
    }
    verifierState.value = {
      ...verifierState.value,
      lastFixResult: {
        ...verifierState.value.lastFixResult,
        errors: []
      }
    };
  }

  let sseHadError = false;
  let lastSseActivityAt = 0;
  let syncPollCall: gsap.core.Tween | null = null;
  const SSE_STALL_FALLBACK_MS = 2000;
  const MS_PER_SECOND = 1000;

  async function resyncStateSafely(): Promise<void> {
    try {
      await fetchState();
    } catch (err) {
      console.warn('[SSE resync]', err);
    }
  }

  function stopSyncFallback(): void {
    syncPollCall?.kill();
    syncPollCall = null;
  }

  function ensureSyncFallback(): void {
    if (syncPollCall !== null) {
      return;
    }
    const scheduleTick = (): void => {
      syncPollCall = gsap.delayedCall(SSE_STALL_FALLBACK_MS / MS_PER_SECOND, (): void => {
        syncPollCall = null;
        const stillRunning =
          isBusy.value ||
          Boolean(activeJob.value) ||
          verifierState.value.scanning ||
          verifierState.value.fixing;
        if (!stillRunning) {
          return;
        }
        if (performance.now() - lastSseActivityAt >= SSE_STALL_FALLBACK_MS) {
          lastSseActivityAt = performance.now();
          void resyncStateSafely();
        }
        scheduleTick();
      });
    };
    scheduleTick();
  }

  function connectSse(): void {
    if (eventSource) {
      return;
    }
    eventSource = createOrganizerSseSource({
      onOpen: (): void => {
        lastSseActivityAt = performance.now();
        if (sseHadError) {
          sseHadError = false;
          void resyncStateSafely();
        }
      },
      onError: (): void => {
        sseHadError = true;
      },
      onState: (payload): void => {
        lastSseActivityAt = performance.now();
        applyServerState(payload, { allowRevisionRollback: false });
      },
      onProgress: (prog): void => {
        lastSseActivityAt = performance.now();
        if (activeJob.value && activeJob.value.jobId === prog.jobId) {
          activeJob.value = {
            ...activeJob.value,
            activeTasks: prog.activeTasks,
            totalItems: prog.totalItems ?? activeJob.value.totalItems,
            completedItems: prog.completedItems ?? activeJob.value.completedItems,
            currentPercent: prog.percent,
            stage: prog.stage ?? activeJob.value.stage,
            stageLabel: prog.stageLabel ?? activeJob.value.stageLabel,
            etaSeconds: prog.etaSeconds,
            etaState: prog.etaState,
            drainRequested: prog.drainRequested ?? activeJob.value.drainRequested,
            audioAnalysisActive: prog.audioAnalysisActive ?? activeJob.value.audioAnalysisActive,
            subtitlesDownloadActive:
              prog.subtitlesDownloadActive ?? activeJob.value.subtitlesDownloadActive,
            subtitleSyncActive: prog.subtitleSyncActive ?? activeJob.value.subtitleSyncActive,
            activeGroups: prog.activeGroups
          };
          if (!prog.audioAnalysisActive) {
            isCancellingAudio.value = false;
          }
          if (!prog.subtitlesDownloadActive) {
            isCancellingSubtitles.value = false;
          }
        }
      },
      onLog: (log): void => {
        lastSseActivityAt = performance.now();
        logs.value = [...logs.value.slice(-(MAX_SERVER_LOG_ENTRIES - 1)), log];
        if (log.level === 'error') {
          triggerErrorToast(log.message);
        }
      },
      onSubtitleProviders: (payload): void => {
        lastSseActivityAt = performance.now();
        subtitleProviders.value = payload.providers;
      },
      onVerifierProgress: (progress): void => {
        lastSseActivityAt = performance.now();
        verifierState.value = {
          ...verifierState.value,
          progress
        };
      },
      onSubtitleSyncProgress: (progress): void => {
        lastSseActivityAt = performance.now();
        subtitleSyncProgressById.value = {
          ...subtitleSyncProgressById.value,
          [progress.itemId]: progress.percent
        };
      }
    });
  }

  function disconnectSse(): void {
    eventSource?.close();
    eventSource = null;
    stopSyncFallback();
    clearWaitTimers();
    pendingActions.value = [];
    scanWaitStartedAtMs.value = null;
    showGlobalWaitChrome.value = false;
    pendingElapsedSeconds.value = 0;
  }

  async function setConflictResolutions(
    resolutions: Readonly<Partial<Record<ItemId, ConflictDecision>>>
  ): Promise<void> {
    const previous = { ...savedConflictResolutions.value };
    const next = { ...resolutions };
    savedConflictResolutions.value = next;
    try {
      await trackPendingAction('queue-mutation', 'Saving changes', () =>
        enqueueMutation(async () => {
          const state = await requestRevisionMutation<OrganizerStatePayload>(
            '/api/conflict-resolutions',
            () => ({
              method: 'POST',
              body: JSON.stringify({
                revision: revision.value,
                conflictResolutions: next
              })
            })
          );
          applyServerState(state, { allowRevisionRollback: false });
        })
      );
    } catch (err: unknown) {
      savedConflictResolutions.value = previous;
      errorMessage.value = err instanceof Error ? err.message : String(err);
    }
  }

  function clearConflictResolutions(): void {
    savedConflictResolutions.value = {};
  }

  function clearConflictResolutionsForItems(itemIds: readonly ItemId[]): void {
    const next = { ...savedConflictResolutions.value };
    let changed = false;
    for (const id of itemIds) {
      if (next[id] !== undefined) {
        delete next[id];
        changed = true;
      }
    }
    if (changed) {
      savedConflictResolutions.value = next;
    }
  }

  async function refreshPreflightSafely(): Promise<void> {
    if (isLockedByOther.value || isBusy.value || isVerifierActive.value) {
      return;
    }
    const hasIncluded = items.value.some((item) => item.include);
    if (!hasIncluded) {
      preflightConflicts.value = [];
      preflightDiskSpace.value = [];
      return;
    }
    try {
      await runPreflight();
    } catch {
      // Non-fatal background check; explicit runPreflight() on process surfaces errors
    }
  }

  async function startScan(): Promise<void> {
    await trackPendingAction(
      'scan-input',
      'Starting Scan',
      async () => {
        lastSseActivityAt = performance.now();
        scanWaitStartedAtMs.value ??= performance.now();
        await requestJson<{ readonly revision: number }>('/api/scan', { method: 'POST' });
        if (phase.value !== 'SCANNING') {
          phase.value = 'SCANNING';
        }
        ensureSyncFallback();
      },
      { deduplicate: true }
    );
  }

  async function skipScanTask(itemId: ItemId): Promise<void> {
    await requestJson<{ readonly skipped: boolean }>('/api/scan/skip', {
      method: 'POST',
      body: JSON.stringify({ itemId })
    });
  }

  async function cancelAudioAnalysis(): Promise<void> {
    if (isCancellingAudio.value) {
      return;
    }
    isCancellingAudio.value = true;
    try {
      const res = await requestJson<{ readonly revision: number }>('/api/scan/cancel-audio', {
        method: 'POST'
      });
      revision.value = res.revision;
      if (activeJob.value) {
        activeJob.value = {
          ...activeJob.value,
          audioAnalysisActive: false,
          activeGroups: activeJob.value.activeGroups?.filter((g) => g.groupId !== 'audio')
        };
      }
    } finally {
      isCancellingAudio.value = false;
    }
  }

  async function cancelSubtitlesDownload(): Promise<void> {
    if (isCancellingSubtitles.value) {
      return;
    }
    isCancellingSubtitles.value = true;
    try {
      const res = await requestJson<{ readonly revision: number }>('/api/scan/cancel-subtitles', {
        method: 'POST'
      });
      revision.value = res.revision;
      if (activeJob.value) {
        activeJob.value = {
          ...activeJob.value,
          subtitlesDownloadActive: false,
          activeGroups: activeJob.value.activeGroups?.filter((g) => g.groupId !== 'subtitles')
        };
      }
    } finally {
      isCancellingSubtitles.value = false;
    }
  }

  async function refreshSubtitleProviders(): Promise<void> {
    if (refreshingSubtitleProviders.value) {
      return;
    }
    refreshingSubtitleProviders.value = true;
    try {
      const res = await requestJson<{ readonly providers: readonly SubtitleProviderQuotaInfo[] }>(
        '/api/subtitles/providers/refresh',
        { method: 'POST' }
      );
      subtitleProviders.value = res.providers;
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : String(err);
    } finally {
      refreshingSubtitleProviders.value = false;
    }
  }

  async function setSubtitleProviderEnabled(
    provider: SubtitleProviderId,
    enabled: boolean
  ): Promise<void> {
    const res = await requestJson<{ readonly providers: readonly SubtitleProviderQuotaInfo[] }>(
      `/api/subtitles/providers/${encodeURIComponent(provider)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ enabled })
      }
    );
    subtitleProviders.value = res.providers;
  }

  async function setSubtitleProviderOrder(order: readonly SubtitleProviderId[]): Promise<void> {
    const res = await requestJson<{ readonly providers: readonly SubtitleProviderQuotaInfo[] }>(
      '/api/subtitles/providers/order',
      {
        method: 'PUT',
        body: JSON.stringify({ order })
      }
    );
    subtitleProviders.value = res.providers;
  }

  async function scanVerifier(recalculateTags = false): Promise<void> {
    await trackPendingAction(
      'verifier-action',
      'Starting Verifier',
      async () => {
        lastSseActivityAt = performance.now();
        verifierState.value = {
          ...verifierState.value,
          scanning: true,
          progress: {
            completed: 0,
            total: 0,
            percent: 0,
            stageLabel: 'Discovering libraries...',
            activeTasks: []
          },
          lastFixResult: null
        };
        await requestJson<{ readonly revision: number }>('/api/verifier/scan', {
          method: 'POST',
          body: JSON.stringify({ recalculateTags })
        });
        ensureSyncFallback();
      },
      { deduplicate: true }
    );
  }

  async function fixVerifier(
    entryIds: readonly VerifierEntryId[],
    conflictResolutions?: Readonly<Partial<Record<VerifierEntryId, ConflictDecision>>>
  ): Promise<void> {
    if (entryIds.length === 0) {
      return;
    }
    await trackPendingAction(
      'verifier-action',
      'Starting Verifier',
      async () => {
        lastSseActivityAt = performance.now();
        verifierState.value = {
          ...verifierState.value,
          fixing: true,
          progress: {
            completed: 0,
            total: entryIds.length,
            percent: 0,
            stageLabel: 'Applying bottom-up renames...',
            activeTasks: []
          },
          lastFixResult: null
        };
        await requestJson<{ readonly revision: number }>('/api/verifier/fix', {
          method: 'POST',
          body: JSON.stringify({ entryIds, conflictResolutions })
        });
        ensureSyncFallback();
      },
      { deduplicate: true }
    );
  }

  async function patchItem(itemId: ItemId, patch: ItemPatch): Promise<void> {
    await trackPendingAction('queue-mutation', 'Saving changes', () =>
      enqueueMutation(async () => {
        if (shouldResetConflictResolution(patch)) {
          clearConflictResolutionsForItems([itemId]);
        }
        const next = await requestRevisionMutation<OrganizerStatePayload>(
          `/api/queue/items/${itemId}`,
          () => ({
            method: 'PATCH',
            body: JSON.stringify({ revision: revision.value, patch })
          })
        );
        applyServerState(next, { allowRevisionRollback: false });
      })
    );
  }

  async function patchItemsBulk(
    itemIds: readonly ItemId[],
    patch: ItemPatch,
    label?: string
  ): Promise<void> {
    if (itemIds.length === 0) {
      return;
    }
    const effectiveLabel = label ?? 'Applying changes';
    await trackPendingAction('queue-mutation', effectiveLabel, () =>
      enqueueMutation(async () => {
        bulkMutationLabel.value = effectiveLabel;
        try {
          if (shouldResetConflictResolution(patch)) {
            clearConflictResolutionsForItems(itemIds);
          }
          const next = await requestRevisionMutation<OrganizerStatePayload>(
            '/api/queue/items/bulk',
            () => ({
              method: 'PATCH',
              body: JSON.stringify({ revision: revision.value, itemIds, patch })
            })
          );
          applyServerState(next, { allowRevisionRollback: false });
        } finally {
          bulkMutationLabel.value = null;
        }
      })
    );
  }

  async function applyTracksToSeries(sourceItem: ScannedItem): Promise<void> {
    const seriesTitle = sourceItem.parsedTitle;
    const targetIds = items.value
      .filter(
        (item) =>
          item.mediaKind === 'tv' && item.parsedTitle === seriesTitle && item.id !== sourceItem.id
      )
      .map((item) => item.id);
    if (targetIds.length === 0) {
      return;
    }
    await patchItemsBulk(
      targetIds,
      {
        category: sourceItem.category,
        edition: sourceItem.edition,
        selectedMetadata: sourceItem.selectedMetadata,
        episodeOrder: sourceItem.episodeOrder,
        trackSelectionTemplate: sourceItem.trackSelection
      },
      'Applying series tracks'
    );
  }

  async function applyTracksToItems(
    targetIds: readonly ItemId[],
    templateSelection: TrackSelection
  ): Promise<void> {
    await patchItemsBulk(
      targetIds,
      { trackSelectionTemplate: templateSelection },
      'Applying tracks'
    );
  }

  async function searchMetadata(params: {
    readonly query: string;
    readonly year?: number;
    readonly kind: MediaKind;
    readonly imdbId?: string;
    readonly tvdbId?: string;
    readonly episodeOrder?: EpisodeOrderMode;
  }): Promise<readonly MetadataCandidate[]> {
    const res = await requestJson<{ readonly candidates: readonly MetadataCandidate[] }>(
      '/api/metadata/search',
      {
        method: 'POST',
        body: JSON.stringify(params)
      }
    );
    return res.candidates;
  }

  async function searchItemSubtitles(itemId: ItemId): Promise<SubtitleSearchResult> {
    const res = await requestJson<{
      readonly candidates: readonly SubtitleCandidate[];
      readonly providerSummaries?: readonly SubtitleProviderSearchSummary[];
    }>(`/api/queue/items/${encodeURIComponent(itemId)}/subtitles/search`, {
      method: 'POST',
      body: JSON.stringify({})
    });
    return {
      candidates: res.candidates,
      providerSummaries: res.providerSummaries ?? []
    };
  }

  async function downloadItemSubtitle(
    itemId: ItemId,
    candidate?: SubtitleCandidate
  ): Promise<ExternalSubtitleFile> {
    const res = await requestJson<{
      readonly state: OrganizerStatePayload;
      readonly downloaded: ExternalSubtitleFile;
    }>(`/api/queue/items/${encodeURIComponent(itemId)}/subtitles/download`, {
      method: 'POST',
      body: JSON.stringify({ revision: revision.value, candidate })
    });
    applyServerState(res.state, { allowRevisionRollback: false });
    return res.downloaded;
  }

  async function runPreflight(): Promise<boolean> {
    return enqueueMutation(async () => {
      const res = await requestRevisionMutation<{
        readonly revision: number;
        readonly ok: boolean;
        readonly diskSpace: DiskSpaceCheck[];
        readonly conflicts: ConflictComparison[];
      }>('/api/preflight', () => ({
        method: 'POST',
        body: JSON.stringify({ revision: revision.value })
      }));
      revision.value = res.revision;
      preflightConflicts.value = res.conflicts;
      preflightDiskSpace.value = res.diskSpace;
      return res.ok;
    });
  }

  async function startJob(
    conflictResolutions: Readonly<Partial<Record<ItemId, ConflictDecision>>> = {}
  ): Promise<void> {
    await trackPendingAction(
      'process-queue',
      'Starting Queue',
      () =>
        enqueueMutation(async () => {
          await requestJson<{ readonly jobId: JobId; readonly revision: number }>(
            '/api/jobs/start',
            {
              method: 'POST',
              body: JSON.stringify({ revision: revision.value, conflictResolutions })
            }
          );
        }),
      { deduplicate: true }
    );
  }

  async function unlock(force: boolean): Promise<void> {
    const next = await requestJson<OrganizerStatePayload>('/api/jobs/unlock', {
      method: 'POST',
      body: JSON.stringify({ force })
    });
    preflightConflicts.value = [];
    preflightDiskSpace.value = [];
    applyServerState(next, { allowRevisionRollback: false });
  }

  async function drainJob(): Promise<void> {
    const next = await requestJson<OrganizerStatePayload>('/api/jobs/drain', {
      method: 'POST'
    });
    applyServerState(next, { allowRevisionRollback: false });
  }

  async function fetchEtaSimulation(
    verifierEntryIds?: readonly VerifierEntryId[]
  ): Promise<EtaSimulationSnapshot> {
    const query =
      verifierEntryIds !== undefined
        ? `?verifierEntryIds=${encodeURIComponent(verifierEntryIds.join(','))}`
        : '';
    return requestJson<EtaSimulationSnapshot>(`/api/eta/simulation${query}`);
  }

  async function runItemSubtitleSyncMutation(
    itemId: ItemId,
    endpoint: string,
    method: 'POST' | 'DELETE',
    buildBody: () => Record<string, unknown>
  ): Promise<SubtitleSyncReport | null> {
    if (subtitleSyncBusyById.value[itemId]) {
      return null;
    }
    subtitleSyncBusyById.value = { ...subtitleSyncBusyById.value, [itemId]: 'running' };
    try {
      const res = await requestRevisionMutation<{
        readonly item: ScannedItem;
        readonly report?: SubtitleSyncReport | null;
        readonly state: OrganizerStatePayload;
      }>(endpoint, () => ({
        method,
        body: JSON.stringify({ revision: revision.value, ...buildBody() })
      }));
      applyServerState(res.state, { allowRevisionRollback: false });
      return res.report ?? null;
    } finally {
      const next = { ...subtitleSyncBusyById.value };
      delete next[itemId];
      subtitleSyncBusyById.value = next;
      const nextProg = { ...subtitleSyncProgressById.value };
      delete nextProg[itemId];
      subtitleSyncProgressById.value = nextProg;
    }
  }

  function recheckItemSubtitleSync(
    itemId: ItemId,
    bypassCache = true
  ): Promise<SubtitleSyncReport | null> {
    return runItemSubtitleSyncMutation(
      itemId,
      `/api/queue/items/${encodeURIComponent(itemId)}/subtitle-sync/recheck`,
      'POST',
      () => ({ bypassCache })
    );
  }

  function repairItemSubtitleSync(itemId: ItemId): Promise<SubtitleSyncReport | null> {
    return runItemSubtitleSyncMutation(
      itemId,
      `/api/queue/items/${encodeURIComponent(itemId)}/subtitle-sync/repair`,
      'POST',
      () => ({})
    );
  }

  function findBestItemSubtitle(itemId: ItemId): Promise<SubtitleSyncReport | null> {
    return runItemSubtitleSyncMutation(
      itemId,
      `/api/queue/items/${encodeURIComponent(itemId)}/subtitle-sync/find-best`,
      'POST',
      () => ({})
    );
  }

  async function setItemSubtitleSyncFlag(
    itemId: ItemId,
    endpointSuffix: 'ignore' | 'manual-verified',
    payload: Readonly<Record<string, unknown>>
  ): Promise<SubtitleSyncReport | null> {
    return trackPendingAction('queue-mutation', 'Saving changes', () =>
      enqueueMutation(async () => {
        const res = await requestRevisionMutation<{
          readonly item: ScannedItem;
          readonly report?: SubtitleSyncReport | null;
          readonly state: OrganizerStatePayload;
        }>(
          `/api/queue/items/${encodeURIComponent(itemId)}/subtitle-sync/${endpointSuffix}`,
          () => ({
            method: 'POST',
            body: JSON.stringify({ revision: revision.value, ...payload })
          })
        );
        applyServerState(res.state, { allowRevisionRollback: false });
        return res.report ?? null;
      })
    );
  }

  function setItemSubtitleSyncIgnored(
    itemId: ItemId,
    ignored: boolean
  ): Promise<SubtitleSyncReport | null> {
    return setItemSubtitleSyncFlag(itemId, 'ignore', { ignored });
  }

  function setItemSubtitleSyncManualVerified(
    itemId: ItemId,
    manualVerified: boolean
  ): Promise<SubtitleSyncReport | null> {
    return setItemSubtitleSyncFlag(itemId, 'manual-verified', { manualVerified });
  }

  async function deleteItemSubtitleShadow(itemId: ItemId): Promise<void> {
    await runItemSubtitleSyncMutation(
      itemId,
      `/api/queue/items/${encodeURIComponent(itemId)}/subtitle-sync/subtitle`,
      'DELETE',
      () => ({})
    );
  }

  async function runBulkSubtitleSyncMutation(
    itemIds: readonly ItemId[],
    endpoint: string,
    labelVerb: string
  ): Promise<void> {
    if (itemIds.length === 0) {
      return;
    }
    const queuedMap: Partial<Record<ItemId, SubtitleSyncBusyState>> = {
      ...subtitleSyncBusyById.value
    };
    for (const id of itemIds) {
      queuedMap[id] = 'queued';
    }
    subtitleSyncBusyById.value = queuedMap;
    try {
      await enqueueMutation(async () => {
        const runningMap: Partial<Record<ItemId, SubtitleSyncBusyState>> = {
          ...subtitleSyncBusyById.value
        };
        for (const id of itemIds) {
          runningMap[id] = 'running';
        }
        subtitleSyncBusyById.value = runningMap;
        bulkMutationLabel.value = `${labelVerb} ${String(itemIds.length)} subtitle(s)...`;
        try {
          const res = await requestRevisionMutation<{ readonly state: OrganizerStatePayload }>(
            endpoint,
            () => ({
              method: 'POST',
              body: JSON.stringify({ revision: revision.value, itemIds })
            })
          );
          applyServerState(res.state, { allowRevisionRollback: false });
        } finally {
          bulkMutationLabel.value = null;
        }
      });
    } finally {
      const next = { ...subtitleSyncBusyById.value };
      const nextProg = { ...subtitleSyncProgressById.value };
      for (const id of itemIds) {
        delete next[id];
        delete nextProg[id];
      }
      subtitleSyncBusyById.value = next;
      subtitleSyncProgressById.value = nextProg;
    }
  }

  function bulkRecheckSubtitleSync(itemIds: readonly ItemId[]): Promise<void> {
    return runBulkSubtitleSyncMutation(
      itemIds,
      '/api/queue/subtitle-sync/bulk-recheck',
      'Re-checking'
    );
  }

  function bulkRepairSubtitleSync(itemIds: readonly ItemId[]): Promise<void> {
    return runBulkSubtitleSyncMutation(
      itemIds,
      '/api/queue/subtitle-sync/bulk-repair',
      'Repairing'
    );
  }

  return {
    clientId,
    theme,
    preferredLanguages,
    audioPreferredLanguages,
    connectionStatus,
    serverInitStatus,
    isInitializing,
    ffmpegVersion,
    phase,
    revision,
    lockOwnerClientId,
    mountPaths,
    items,
    activeJob,
    isCancellingAudio,
    isCancellingSubtitles,
    appTimeZone,
    subtitleProviders,
    refreshingSubtitleProviders,
    subtitleSyncBusyById,
    subtitleSyncProgressById,
    unresolvedSubtitleSyncCount,
    bulkMutationLabel,
    showGlobalWaitChrome,
    pendingWaitLabel,
    isWaitingScanStart,
    hasPendingServerAction,
    isActionPending,
    logs,
    preflightConflicts,
    preflightDiskSpace,
    savedConflictResolutions,
    verifierState,
    hasUnresolvedConflicts,
    errorMessage,
    lastJobErrors,
    errorToast,
    isLockedByOther,
    isBusy,
    canProcessQueue,
    toggleTheme,
    setPreferredLanguages,
    setAudioPreferredLanguages,
    forceAudioLanguageOrder,
    fetchState,
    bootstrapConnection,
    connectSse,
    disconnectSse,
    startScan,
    skipScanTask,
    cancelAudioAnalysis,
    cancelSubtitlesDownload,
    refreshSubtitleProviders,
    setSubtitleProviderEnabled,
    setSubtitleProviderOrder,
    scanVerifier,
    fixVerifier,
    patchItem,
    patchItemsBulk,
    applyTracksToSeries,
    applyTracksToItems,
    searchMetadata,
    searchItemSubtitles,
    downloadItemSubtitle,
    runPreflight,
    refreshPreflightSafely,
    setConflictResolutions,
    clearConflictResolutions,
    startJob,
    unlock,
    drainJob,
    fetchEtaSimulation,
    recheckItemSubtitleSync,
    repairItemSubtitleSync,
    findBestItemSubtitle,
    setItemSubtitleSyncIgnored,
    setItemSubtitleSyncManualVerified,
    deleteItemSubtitleShadow,
    bulkRecheckSubtitleSync,
    bulkRepairSubtitleSync,
    clearLogs,
    clearError,
    dismissErrorToast,
    clearVerifierErrors
  };
});
