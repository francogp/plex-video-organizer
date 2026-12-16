import { computed, ref, watch, type ComputedRef, type Ref } from 'vue';

import { selectActiveSpanishSubtitle } from '../../domain/subtitleSync.ts';
import {
  asVerifierEntryId,
  type AudioNormalizationConfig,
  type ConflictComparison,
  type ConflictDecision,
  type DiskSpaceCheck,
  type EpisodeOrderMode,
  type EtaSimulationSnapshot,
  type ItemId,
  type ItemPatch,
  type MediaKind,
  type MetadataCandidate,
  type OutputCategory,
  type ScannedItem,
  type SubtitleCandidate,
  type SubtitleProviderQuotaInfo,
  type SubtitleProviderSearchSummary,
  type SubtitleSearchResult,
  type SubtitleSyncBusyState,
  type SubtitleSyncReport,
  type TrackSelection,
  type TrackInspectorMode,
  type VerifierEntry,
  type VerifierEntryId,
  type VerifierState
} from '../../domain/types.ts';

export interface WorkflowStorePort {
  readonly items: readonly ScannedItem[];
  readonly preflightConflicts: readonly ConflictComparison[];
  readonly preflightDiskSpace: DiskSpaceCheck | null;
  readonly savedConflictResolutions: Partial<Record<ItemId, ConflictDecision>>;
  readonly hasUnresolvedConflicts: boolean;
  readonly verifierState: VerifierState;
  readonly subtitleProviders?: readonly SubtitleProviderQuotaInfo[];
  readonly subtitleSyncBusyById: Readonly<Partial<Record<ItemId, SubtitleSyncBusyState>>>;
  readonly subtitleSyncProgressById?: Readonly<Partial<Record<ItemId, number>>>;
  patchItem(itemId: ItemId, patch: ItemPatch): Promise<void>;
  patchItemsBulk(itemIds: readonly ItemId[], patch: ItemPatch, label?: string): Promise<void>;
  applyTracksToItems(itemIds: readonly ItemId[], selection: TrackSelection): Promise<void>;
  searchMetadata(params: {
    readonly mediaKind: MediaKind;
    readonly query: string;
    readonly year?: number;
  }): Promise<readonly MetadataCandidate[]>;
  searchItemSubtitles(itemId: ItemId): Promise<SubtitleSearchResult>;
  downloadItemSubtitle(itemId: ItemId, candidate: SubtitleCandidate): Promise<void>;
  recheckItemSubtitleSync(
    itemId: ItemId,
    bypassCache?: boolean
  ): Promise<SubtitleSyncReport | null>;
  repairItemSubtitleSync(itemId: ItemId): Promise<SubtitleSyncReport | null>;
  findBestItemSubtitle(itemId: ItemId): Promise<SubtitleSyncReport | null>;
  setItemSubtitleSyncIgnored(itemId: ItemId, ignored: boolean): Promise<SubtitleSyncReport | null>;
  setItemSubtitleSyncManualVerified(
    itemId: ItemId,
    manualVerified: boolean
  ): Promise<SubtitleSyncReport | null>;
  deleteItemSubtitleShadow(itemId: ItemId): Promise<void>;
  bulkRecheckSubtitleSync(itemIds: readonly ItemId[]): Promise<void>;
  bulkRepairSubtitleSync(itemIds: readonly ItemId[]): Promise<void>;
  runPreflight(): Promise<boolean>;
  refreshPreflightSafely(): Promise<void>;
  setConflictResolutions(resolutions: Partial<Record<ItemId, ConflictDecision>>): Promise<void>;
  startJob(resolutions: Partial<Record<ItemId, ConflictDecision>>): Promise<void>;
  unlock(force: boolean): Promise<void>;
  drainJob(): Promise<void>;
  fetchEtaSimulation(verifierEntryIds?: readonly VerifierEntryId[]): Promise<EtaSimulationSnapshot>;
  fixVerifier(
    entryIds: readonly VerifierEntryId[],
    conflictResolutions: Partial<Record<VerifierEntryId, ConflictDecision>>
  ): Promise<void>;
}

export interface SubtitlePickerViewState {
  readonly itemId: ItemId;
  readonly loading: boolean;
  readonly downloadingId: string | null;
  readonly error: string | null;
  readonly candidates: readonly SubtitleCandidate[];
  readonly providerSummaries?: readonly SubtitleProviderSearchSummary[];
}

export interface OrganizerWorkflow {
  readonly inspectingItem: ComputedRef<ScannedItem | null>;
  readonly inspectingMode: Ref<TrackInspectorMode>;
  readonly searchingItem: Ref<ScannedItem | null>;
  readonly bulkSearchingItems: Ref<readonly ScannedItem[] | null>;
  readonly bulkTrackItems: Ref<readonly ScannedItem[] | null>;
  readonly selectedVerifierIds: Ref<readonly VerifierEntryId[]>;
  readonly recalculateVerifierTags: Ref<boolean>;
  readonly previewingSubtitleItem: Ref<ScannedItem | null>;
  readonly subtitlePicker: Ref<SubtitlePickerViewState | null>;
  readonly subtitlePickerItem: ComputedRef<ScannedItem | null>;
  readonly conflictsOpen: Ref<boolean>;
  readonly confirmUnlockOpen: Ref<boolean>;
  readonly isCancellingJob: Ref<boolean>;
  readonly isDrainingJob: Ref<boolean>;
  readonly organizerModalConflicts: ComputedRef<readonly ConflictComparison[]>;
  readonly isSingleOrganizerConflict: ComputedRef<boolean>;
  readonly includedQueueCount: ComputedRef<number>;
  readonly verifierConflictResolutions: Ref<Partial<Record<VerifierEntryId, ConflictDecision>>>;
  readonly verifierConflictsOpen: Ref<boolean>;
  readonly verifierFixAfterResolve: Ref<boolean>;
  readonly verifierConflictComparisons: ComputedRef<readonly ConflictComparison<VerifierEntryId>[]>;
  readonly etaSimulationOpen: Ref<boolean>;
  readonly etaSimulationData: Ref<EtaSimulationSnapshot | null>;
  readonly etaSimulationLoading: Ref<boolean>;
  readonly etaSimulationError: Ref<string | null>;
  readonly isSavingTracks: Ref<boolean>;
  readonly isApplyingMetadata: Ref<boolean>;
  readonly isSavingConflicts: Ref<boolean>;
  readonly hasOpenModal: ComputedRef<boolean>;
  openEtaSimulation(verifierEntryIds?: readonly VerifierEntryId[]): Promise<void>;
  refreshEtaSimulation(): Promise<void>;
  closeEtaSimulation(): void;
  handleSearchSubtitles(item: ScannedItem): Promise<void>;
  handleDownloadSubtitle(item: ScannedItem, candidate: SubtitleCandidate): Promise<void>;
  closeSubtitlePicker(): void;
  closeSearchModal(): void;
  closeTrackModal(): void;
  closePreviewModal(): void;
  openSingleMetadataSearch(item: ScannedItem): void;
  openSingleTrackInspector(item: ScannedItem, mode?: TrackInspectorMode): void;
  closeOrganizerConflicts(): void;
  closeVerifierConflicts(): void;
  handleTestSubtitleInPlayer(item: ScannedItem): void;
  handleProcess(): Promise<void>;
  handleOpenOrganizerConflictModal(itemId: ItemId): void;
  handleSaveOrganizerConflicts(
    resolutions: Partial<Record<ItemId, ConflictDecision>>
  ): Promise<void>;
  handleResolveAllConflicts(decision: ConflictDecision): void;
  patchItemAndRefresh(itemId: ItemId, patch: ItemPatch): Promise<void>;
  handleConfirmConflicts(resolutions: Partial<Record<ItemId, ConflictDecision>>): Promise<void>;
  handleSaveTracks(
    selection: TrackSelection,
    syncFlags?: { readonly ignoreSyncWarning?: boolean; readonly manualVerified?: boolean }
  ): Promise<void>;
  handleOpenBulkTracks(items: readonly ScannedItem[]): void;
  handleOpenBulkMetadata(items: readonly ScannedItem[]): void;
  handleBulkInclude(itemIds: readonly ItemId[], include: boolean): Promise<void>;
  handleBulkMediaKind(itemIds: readonly ItemId[], mediaKind: MediaKind): Promise<void>;
  handleBulkCategory(itemIds: readonly ItemId[], category: OutputCategory): Promise<void>;
  handleBulkAudioNormalization(
    itemIds: readonly ItemId[],
    mode: AudioNormalizationConfig['mode']
  ): Promise<void>;
  handleApplyMetadata(
    candidate: MetadataCandidate,
    episodeOrder: EpisodeOrderMode,
    candidates?: readonly MetadataCandidate[]
  ): Promise<void>;
  handleCacheMetadataCandidates(candidates: readonly MetadataCandidate[]): Promise<void>;
  handleCancelJob(): Promise<void>;
  handleDrainJob(): Promise<void>;
  handleForceUnlock(): Promise<void>;
  handleResolveVerifierConflict(entry: VerifierEntry): void;
  handleFixVerifierSelected(): Promise<void>;
  handleSaveVerifierConflicts(
    resolutions: Partial<Record<VerifierEntryId, ConflictDecision>>
  ): Promise<void>;
  handleConfirmVerifierConflicts(
    resolutions: Partial<Record<VerifierEntryId, ConflictDecision>>
  ): Promise<void>;
}

/**
 * Encapsulates modal state, bulk actions, subtitle picker, and verifier conflict workflows for App.vue.
 */
export function useOrganizerWorkflow(store: WorkflowStorePort): OrganizerWorkflow {
  const inspectingItemSnapshot = ref<ScannedItem | null>(null);
  const inspectingItem = computed<ScannedItem | null>(() => {
    const snap = inspectingItemSnapshot.value;
    if (!snap) {
      return null;
    }
    return store.items.find((entry) => entry.id === snap.id) ?? snap;
  });
  const inspectingMode = ref<TrackInspectorMode>('all');
  const searchingItem = ref<ScannedItem | null>(null);
  const bulkSearchingItems = ref<readonly ScannedItem[] | null>(null);
  const bulkTrackItems = ref<readonly ScannedItem[] | null>(null);
  const selectedVerifierIds = ref<readonly VerifierEntryId[]>([]);
  const recalculateVerifierTags = ref(false);
  const previewingSubtitleItem = ref<ScannedItem | null>(null);
  const subtitlePicker = ref<SubtitlePickerViewState | null>(null);
  const conflictsOpen = ref(false);
  const confirmUnlockOpen = ref(false);
  const isCancellingJob = ref(false);
  const etaSimulationOpen = ref(false);
  const etaSimulationData = ref<EtaSimulationSnapshot | null>(null);
  const etaSimulationLoading = ref(false);
  const etaSimulationError = ref<string | null>(null);
  const isSavingTracks = ref(false);
  const isApplyingMetadata = ref(false);
  const isSavingConflicts = ref(false);

  const hasOpenModal = computed((): boolean =>
    Boolean(
      inspectingItem.value ||
      searchingItem.value ||
      conflictsOpen.value ||
      verifierConflictsOpen.value ||
      previewingSubtitleItem.value ||
      subtitlePickerItem.value ||
      etaSimulationOpen.value
    )
  );
  const isDrainingJob = ref(false);
  const organizerModalConflictItemId = ref<ItemId | null>(null);
  const verifierConflictResolutions = ref<Partial<Record<VerifierEntryId, ConflictDecision>>>({});
  const verifierConflictsOpen = ref(false);
  const verifierConflictEntries = ref<readonly VerifierEntry[]>([]);
  const verifierFixAfterResolve = ref(false);

  const subtitlePickerItem = computed<ScannedItem | null>(() => {
    const itemId = subtitlePicker.value?.itemId;
    if (!itemId) {
      return null;
    }
    return store.items.find((entry) => entry.id === itemId) ?? null;
  });

  const organizerModalConflicts = computed(() =>
    organizerModalConflictItemId.value
      ? store.preflightConflicts.filter((c) => c.itemId === organizerModalConflictItemId.value)
      : store.preflightConflicts
  );

  const isSingleOrganizerConflict = computed(() => organizerModalConflictItemId.value !== null);

  const includedQueueCount = computed(() => {
    let count = 0;
    for (const item of store.items) {
      if (item.include) {
        count += 1;
      }
    }
    return count;
  });

  const verifierConflictComparisons = computed<readonly ConflictComparison<VerifierEntryId>[]>(() =>
    verifierConflictEntries.value
      .map((e) => e.collisionComparison)
      .filter((c): c is ConflictComparison<VerifierEntryId> => c !== undefined)
  );

  function verifierConflictSignature(entry: VerifierEntry): string {
    return `${entry.expectedRootName}|${entry.collisionComparison?.existingPath ?? ''}|${entry.collisionComparison?.destinationPath ?? ''}`;
  }

  watch(
    () => store.verifierState.entries,
    (entries): void => {
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      const prevEntryById = new Map(verifierConflictEntries.value.map((e) => [e.id, e]));
      const nextResolutions: Partial<Record<VerifierEntryId, ConflictDecision>> = {};
      for (const [rawId, decision] of Object.entries(verifierConflictResolutions.value)) {
        const entryId = asVerifierEntryId(rawId);
        const currentEntry = byId.get(entryId);
        const prevEntry = prevEntryById.get(entryId);
        if (
          currentEntry &&
          decision &&
          (!prevEntry ||
            verifierConflictSignature(prevEntry) === verifierConflictSignature(currentEntry))
        ) {
          nextResolutions[entryId] = decision;
        }
      }
      verifierConflictResolutions.value = nextResolutions;

      const nextConflictEntries = verifierConflictEntries.value
        .map((prevEntry) => {
          const currentEntry = byId.get(prevEntry.id);
          if (
            currentEntry &&
            currentEntry.collisionComparison &&
            verifierConflictSignature(prevEntry) === verifierConflictSignature(currentEntry)
          ) {
            return currentEntry;
          }
          return null;
        })
        .filter((e): e is VerifierEntry => e !== null);
      verifierConflictEntries.value = nextConflictEntries;
      if (nextConflictEntries.length === 0) {
        verifierConflictsOpen.value = false;
        verifierFixAfterResolve.value = false;
      }
    }
  );

  async function handleSearchSubtitles(item: ScannedItem): Promise<void> {
    subtitlePicker.value = {
      itemId: item.id,
      loading: true,
      downloadingId: null,
      error: null,
      candidates: [],
      providerSummaries: []
    };
    try {
      const result = await store.searchItemSubtitles(item.id);
      if (subtitlePicker.value?.itemId !== item.id) {
        return;
      }
      subtitlePicker.value = {
        itemId: item.id,
        loading: false,
        downloadingId: null,
        error: null,
        candidates: result.candidates,
        providerSummaries: result.providerSummaries
      };
    } catch (err) {
      if (subtitlePicker.value?.itemId !== item.id) {
        return;
      }
      subtitlePicker.value = {
        itemId: item.id,
        loading: false,
        downloadingId: null,
        error: err instanceof Error ? err.message : String(err),
        candidates: []
      };
    }
  }

  async function handleDownloadSubtitle(
    item: ScannedItem,
    candidate: SubtitleCandidate
  ): Promise<void> {
    if (subtitlePicker.value) {
      subtitlePicker.value = {
        ...subtitlePicker.value,
        downloadingId: candidate.id,
        error: null
      };
    }
    try {
      await store.downloadItemSubtitle(item.id, candidate);
      subtitlePicker.value = null;
    } catch (err) {
      if (subtitlePicker.value?.itemId === item.id) {
        subtitlePicker.value = {
          ...subtitlePicker.value,
          downloadingId: null,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }
  }

  function closeSubtitlePicker(): void {
    subtitlePicker.value = null;
  }

  function closeSearchModal(): void {
    searchingItem.value = null;
    bulkSearchingItems.value = null;
  }

  function closeTrackModal(): void {
    inspectingItemSnapshot.value = null;
    bulkTrackItems.value = null;
  }

  function closePreviewModal(): void {
    previewingSubtitleItem.value = null;
  }

  function openSingleMetadataSearch(item: ScannedItem): void {
    bulkSearchingItems.value = null;
    searchingItem.value = item;
  }

  function openSingleTrackInspector(item: ScannedItem, mode: TrackInspectorMode = 'all'): void {
    bulkTrackItems.value = null;
    inspectingMode.value = mode;
    inspectingItemSnapshot.value = item;
  }

  function closeOrganizerConflicts(): void {
    conflictsOpen.value = false;
    organizerModalConflictItemId.value = null;
  }

  function closeVerifierConflicts(): void {
    verifierConflictsOpen.value = false;
    verifierFixAfterResolve.value = false;
  }

  function handleTestSubtitleInPlayer(item: ScannedItem): void {
    previewingSubtitleItem.value = item;
  }

  async function handleProcess(): Promise<void> {
    organizerModalConflictItemId.value = null;
    const ok = await store.runPreflight();
    if (ok || !store.hasUnresolvedConflicts) {
      await store.startJob(store.savedConflictResolutions);
    }
  }

  function handleOpenOrganizerConflictModal(itemId: ItemId): void {
    organizerModalConflictItemId.value = itemId;
    conflictsOpen.value = true;
  }

  async function saveAndCloseOrganizerConflicts(
    resolutions: Partial<Record<ItemId, ConflictDecision>>
  ): Promise<void> {
    await store.setConflictResolutions({
      ...store.savedConflictResolutions,
      ...resolutions
    });
    conflictsOpen.value = false;
    organizerModalConflictItemId.value = null;
  }

  async function handleSaveOrganizerConflicts(
    resolutions: Partial<Record<ItemId, ConflictDecision>>
  ): Promise<void> {
    isSavingConflicts.value = true;
    try {
      await saveAndCloseOrganizerConflicts(resolutions);
    } finally {
      isSavingConflicts.value = false;
    }
  }

  function handleResolveAllConflicts(decision: ConflictDecision): void {
    const next: Partial<Record<ItemId, ConflictDecision>> = {};
    for (const conflict of store.preflightConflicts) {
      next[conflict.itemId] = decision;
    }
    void store.setConflictResolutions(next);
  }

  async function patchItemAndRefresh(itemId: ItemId, patch: ItemPatch): Promise<void> {
    await store.patchItem(itemId, patch);
    await store.refreshPreflightSafely();
  }

  async function handleConfirmConflicts(
    resolutions: Partial<Record<ItemId, ConflictDecision>>
  ): Promise<void> {
    isSavingConflicts.value = true;
    try {
      await saveAndCloseOrganizerConflicts(resolutions);
      await store.startJob(store.savedConflictResolutions);
    } finally {
      isSavingConflicts.value = false;
    }
  }

  async function handleSaveTracks(
    selection: TrackSelection,
    syncFlags?: {
      readonly ignoreSyncWarning?: boolean;
      readonly manualVerified?: boolean;
    }
  ): Promise<void> {
    isSavingTracks.value = true;
    try {
      if (bulkTrackItems.value && bulkTrackItems.value.length > 0) {
        const ids = bulkTrackItems.value.map((item) => item.id);
        await store.applyTracksToItems(ids, selection);
        bulkTrackItems.value = null;
        inspectingItemSnapshot.value = null;
        await store.refreshPreflightSafely();
        return;
      }
      const target = inspectingItem.value;
      if (!target) {
        return;
      }
      if (JSON.stringify(selection) !== JSON.stringify(target.trackSelection)) {
        await store.patchItem(target.id, { trackSelection: selection });
      }
      const activeSyncReport = selectActiveSpanishSubtitle(target.externalSubtitles)?.syncReport;
      const currentIgnored = Boolean(activeSyncReport?.ignoredByUser);
      if (
        syncFlags?.ignoreSyncWarning !== undefined &&
        syncFlags.ignoreSyncWarning !== currentIgnored
      ) {
        await store.setItemSubtitleSyncIgnored(target.id, syncFlags.ignoreSyncWarning);
      }
      const currentManualVerified = Boolean(activeSyncReport?.manualVerified);
      if (
        syncFlags?.manualVerified !== undefined &&
        syncFlags.manualVerified !== currentManualVerified
      ) {
        await store.setItemSubtitleSyncManualVerified(target.id, syncFlags.manualVerified);
      }
      inspectingItemSnapshot.value = null;
      await store.refreshPreflightSafely();
    } finally {
      isSavingTracks.value = false;
    }
  }

  function handleOpenBulkTracks(items: readonly ScannedItem[]): void {
    if (items.length === 0) {
      return;
    }
    bulkTrackItems.value = items;
    inspectingMode.value = 'all';
    inspectingItemSnapshot.value = items[0] ?? null;
  }

  function handleOpenBulkMetadata(items: readonly ScannedItem[]): void {
    if (items.length === 0) {
      return;
    }
    bulkSearchingItems.value = items;
    searchingItem.value = items[0] ?? null;
  }

  async function handleBulkInclude(itemIds: readonly ItemId[], include: boolean): Promise<void> {
    await store.patchItemsBulk(itemIds, { include });
    await store.refreshPreflightSafely();
  }

  async function handleBulkMediaKind(
    itemIds: readonly ItemId[],
    mediaKind: MediaKind
  ): Promise<void> {
    await store.patchItemsBulk(itemIds, { mediaKind });
    await store.refreshPreflightSafely();
  }

  async function handleBulkCategory(
    itemIds: readonly ItemId[],
    category: OutputCategory
  ): Promise<void> {
    await store.patchItemsBulk(itemIds, { category });
    await store.refreshPreflightSafely();
  }

  async function handleBulkAudioNormalization(
    itemIds: readonly ItemId[],
    mode: AudioNormalizationConfig['mode']
  ): Promise<void> {
    await store.patchItemsBulk(itemIds, {
      audioNormalization: { mode, codec: 'auto', downmixStereo: false }
    });
  }

  async function handleCacheMetadataCandidates(
    candidates: readonly MetadataCandidate[]
  ): Promise<void> {
    if (bulkSearchingItems.value || !searchingItem.value || candidates.length === 0) {
      return;
    }
    await store.patchItem(searchingItem.value.id, { candidates });
  }

  async function handleApplyMetadata(
    candidate: MetadataCandidate,
    episodeOrder: EpisodeOrderMode,
    candidates?: readonly MetadataCandidate[]
  ): Promise<void> {
    isApplyingMetadata.value = true;
    try {
      const metadataPatch: ItemPatch =
        candidates && candidates.length > 0
          ? { selectedMetadata: candidate, candidates, episodeOrder }
          : { selectedMetadata: candidate, episodeOrder };
      const bulkTargets = bulkSearchingItems.value;
      if (bulkTargets && bulkTargets.length > 0) {
        await store.patchItemsBulk(
          bulkTargets.map((item) => item.id),
          metadataPatch,
          'Applying metadata'
        );
        bulkSearchingItems.value = null;
        searchingItem.value = null;
        await store.refreshPreflightSafely();
        return;
      }
      const target = searchingItem.value;
      if (!target) {
        return;
      }
      await store.patchItem(target.id, metadataPatch);
      searchingItem.value = null;
      await store.refreshPreflightSafely();
    } finally {
      isApplyingMetadata.value = false;
    }
  }

  async function handleCancelJob(): Promise<void> {
    if (isCancellingJob.value) {
      return;
    }
    isCancellingJob.value = true;
    try {
      await store.unlock(false);
    } finally {
      isCancellingJob.value = false;
    }
  }

  async function handleDrainJob(): Promise<void> {
    if (isDrainingJob.value || isCancellingJob.value) {
      return;
    }
    isDrainingJob.value = true;
    try {
      await store.drainJob();
    } finally {
      isDrainingJob.value = false;
    }
  }

  async function handleForceUnlock(): Promise<void> {
    confirmUnlockOpen.value = false;
    await store.unlock(true);
  }

  function handleResolveVerifierConflict(entry: VerifierEntry): void {
    if (!entry.collisionComparison) {
      return;
    }
    verifierConflictEntries.value = [entry];
    verifierFixAfterResolve.value = false;
    verifierConflictsOpen.value = true;
  }

  async function handleFixVerifierSelected(): Promise<void> {
    const selectedSet = new Set(selectedVerifierIds.value);
    const unresolvedCollisions = store.verifierState.entries.filter(
      (entry) =>
        selectedSet.has(entry.id) &&
        entry.issues.includes('DESTINATION_COLLISION') &&
        entry.collisionComparison !== undefined &&
        verifierConflictResolutions.value[entry.id] === undefined
    );
    if (unresolvedCollisions.length > 0) {
      verifierConflictEntries.value = unresolvedCollisions;
      verifierFixAfterResolve.value = true;
      verifierConflictsOpen.value = true;
      return;
    }
    await store.fixVerifier(selectedVerifierIds.value, verifierConflictResolutions.value);
  }

  function applyVerifierConflictMap(
    resolutions: Partial<Record<VerifierEntryId, ConflictDecision>>
  ): void {
    verifierConflictResolutions.value = {
      ...verifierConflictResolutions.value,
      ...resolutions
    };
  }

  async function handleSaveVerifierConflicts(
    resolutions: Partial<Record<VerifierEntryId, ConflictDecision>>
  ): Promise<void> {
    applyVerifierConflictMap(resolutions);
    verifierConflictsOpen.value = false;
    verifierFixAfterResolve.value = false;
  }

  async function handleConfirmVerifierConflicts(
    resolutions: Partial<Record<VerifierEntryId, ConflictDecision>>
  ): Promise<void> {
    isSavingConflicts.value = true;
    try {
      applyVerifierConflictMap(resolutions);
      const shouldFix = verifierFixAfterResolve.value;
      if (shouldFix) {
        await store.fixVerifier(selectedVerifierIds.value, verifierConflictResolutions.value);
      }
      verifierConflictsOpen.value = false;
      verifierFixAfterResolve.value = false;
    } finally {
      isSavingConflicts.value = false;
    }
  }

  let etaSimulationVerifierIds: readonly VerifierEntryId[] | undefined;

  async function refreshEtaSimulation(): Promise<void> {
    etaSimulationLoading.value = true;
    etaSimulationError.value = null;
    try {
      etaSimulationData.value = await store.fetchEtaSimulation(etaSimulationVerifierIds);
    } catch (err) {
      etaSimulationError.value = err instanceof Error ? err.message : String(err);
    } finally {
      etaSimulationLoading.value = false;
    }
  }

  async function openEtaSimulation(verifierEntryIds?: readonly VerifierEntryId[]): Promise<void> {
    etaSimulationVerifierIds = verifierEntryIds;
    etaSimulationOpen.value = true;
    await refreshEtaSimulation();
  }

  function closeEtaSimulation(): void {
    etaSimulationOpen.value = false;
  }

  return {
    inspectingItem,
    inspectingMode,
    searchingItem,
    bulkSearchingItems,
    bulkTrackItems,
    selectedVerifierIds,
    recalculateVerifierTags,
    previewingSubtitleItem,
    subtitlePicker,
    subtitlePickerItem,
    conflictsOpen,
    confirmUnlockOpen,
    isCancellingJob,
    isDrainingJob,
    organizerModalConflicts,
    isSingleOrganizerConflict,
    includedQueueCount,
    verifierConflictResolutions,
    verifierConflictsOpen,
    verifierFixAfterResolve,
    verifierConflictComparisons,
    etaSimulationOpen,
    etaSimulationData,
    etaSimulationLoading,
    etaSimulationError,
    isSavingTracks,
    isApplyingMetadata,
    isSavingConflicts,
    hasOpenModal,
    openEtaSimulation,
    refreshEtaSimulation,
    closeEtaSimulation,
    handleSearchSubtitles,
    handleDownloadSubtitle,
    closeSubtitlePicker,
    closeSearchModal,
    closeTrackModal,
    closePreviewModal,
    openSingleMetadataSearch,
    openSingleTrackInspector,
    closeOrganizerConflicts,
    closeVerifierConflicts,
    handleTestSubtitleInPlayer,
    handleProcess,
    handleOpenOrganizerConflictModal,
    handleSaveOrganizerConflicts,
    handleResolveAllConflicts,
    patchItemAndRefresh,
    handleConfirmConflicts,
    handleSaveTracks,
    handleOpenBulkTracks,
    handleOpenBulkMetadata,
    handleBulkInclude,
    handleBulkMediaKind,
    handleBulkCategory,
    handleBulkAudioNormalization,
    handleApplyMetadata,
    handleCacheMetadataCandidates,
    handleCancelJob,
    handleDrainJob,
    handleForceUnlock,
    handleResolveVerifierConflict,
    handleFixVerifierSelected,
    handleSaveVerifierConflicts,
    handleConfirmVerifierConflicts
  };
}
