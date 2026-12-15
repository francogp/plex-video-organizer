import { describe, expect, it, vi } from 'vite-plus/test';
// @vitest-environment happy-dom
import { nextTick, reactive } from 'vue';

import {
  useOrganizerWorkflow,
  type WorkflowStorePort
} from '../../src/client/composables/useOrganizerWorkflow.ts';
import {
  asImdbId,
  asIso639_2Code,
  asItemId,
  asVerifierEntryId,
  type ConflictComparison,
  type EtaSimulationSnapshot,
  type ScannedItem,
  type SubtitleCandidate,
  type VerifierEntry,
  type VerifierEntryId
} from '../../src/domain/types.ts';

function makeItem(id: string, overrides: Partial<ScannedItem> = {}): ScannedItem {
  return {
    id: asItemId(id),
    sourcePath: `/input/${id}.mkv`,
    relativePath: `${id}.mkv`,
    fileName: `${id}.mkv`,
    mediaKind: 'movie',
    category: 'movies',
    include: true,
    parsedTitle: id,
    parsedYear: 2024,
    tags: [],
    probe: {
      formatName: 'matroska',
      durationSeconds: 120,
      sizeBytes: 1000,
      bitrateBps: 1000,
      videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }],
      audioStreams: [
        {
          index: 1,
          streamOrder: 0,
          codecName: 'aac',
          language: asIso639_2Code('eng'),
          channels: 2,
          isDefault: true
        }
      ],
      subtitleStreams: []
    },
    externalSubtitles: [],
    candidates: [],
    episodeOrder: 'aired',
    trackSelection: {
      audioTracks: [
        { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true }
      ],
      subtitleMergeMode: 'keep-and-add',
      includedInternalSubtitles: [],
      externalSubtitleOrder: [],
      needsUserPrompt: false
    },
    warnings: [],
    ...overrides
  };
}

function createStubStore(items: ScannedItem[] = [makeItem('m1')]): {
  readonly store: WorkflowStorePort;
  readonly state: {
    items: ScannedItem[];
    preflightConflicts: ConflictComparison[];
    hasUnresolvedConflicts: boolean;
    verifierEntries: VerifierEntry[];
  };
} {
  const state = reactive({
    items,
    preflightConflicts: [] as ConflictComparison[],
    savedConflictResolutions: {},
    hasUnresolvedConflicts: false,
    verifierEntries: [] as VerifierEntry[]
  });

  const etaSnapshot: EtaSimulationSnapshot = {
    mode: 'preview',
    hostKey: 'hw:test',
    workerCount: 2,
    generatedAtMs: 1_700_000_000_000,
    etaSeconds: 45,
    etaState: 'estimated',
    weightedFraction: 0.5,
    fallbackShare: 0,
    slots: [],
    rates: []
  };

  const store: WorkflowStorePort = {
    get items() {
      return state.items;
    },
    get preflightConflicts() {
      return state.preflightConflicts;
    },
    preflightDiskSpace: null,
    get savedConflictResolutions() {
      return state.savedConflictResolutions;
    },
    get hasUnresolvedConflicts() {
      return state.hasUnresolvedConflicts;
    },
    get verifierState() {
      return {
        scanning: false,
        fixing: false,
        summary: null,
        entries: state.verifierEntries
      };
    },
    patchItem: vi.fn(async () => undefined),
    patchItemsBulk: vi.fn(async () => undefined),
    applyTracksToItems: vi.fn(async () => undefined),
    searchMetadata: vi.fn(async () => []),
    subtitleSyncBusyById: {},
    searchItemSubtitles: vi.fn(async () => ({ candidates: [], providerSummaries: [] })),
    downloadItemSubtitle: vi.fn(async () => undefined),
    recheckItemSubtitleSync: vi.fn(async () => null),
    repairItemSubtitleSync: vi.fn(async () => null),
    findBestItemSubtitle: vi.fn(async () => null),
    setItemSubtitleSyncIgnored: vi.fn(async () => null),
    setItemSubtitleSyncManualVerified: vi.fn(async () => null),
    deleteItemSubtitleShadow: vi.fn(async () => undefined),
    bulkRecheckSubtitleSync: vi.fn(async () => undefined),
    bulkRepairSubtitleSync: vi.fn(async () => undefined),
    runPreflight: vi.fn(async () => !state.hasUnresolvedConflicts),
    refreshPreflightSafely: vi.fn(async () => undefined),
    setConflictResolutions: vi.fn(async (resolutions) => {
      state.savedConflictResolutions = resolutions;
    }),
    startJob: vi.fn(async () => undefined),
    unlock: vi.fn(async () => undefined),
    drainJob: vi.fn(async () => undefined),
    fetchEtaSimulation: vi.fn(async () => etaSnapshot),
    fixVerifier: vi.fn(async () => undefined)
  };

  return { store, state };
}

describe('useOrganizerWorkflow', () => {
  it('manages ETA simulation modal lifecycle and error state', async () => {
    const { store } = createStubStore();
    const wf = useOrganizerWorkflow(store);

    await wf.openEtaSimulation();
    expect(wf.etaSimulationOpen.value).toBe(true);
    expect(wf.etaSimulationData.value?.etaSeconds).toBe(45);
    expect(wf.etaSimulationError.value).toBeNull();

    vi.mocked(store.fetchEtaSimulation).mockRejectedValueOnce(new Error('network down'));
    await wf.refreshEtaSimulation();
    expect(wf.etaSimulationError.value).toBe('network down');

    wf.closeEtaSimulation();
    expect(wf.etaSimulationOpen.value).toBe(false);
  });

  it('handles subtitle picker search, download, error state, and player preview', async () => {
    const item = makeItem('m1');
    const { store } = createStubStore([item]);
    const wf = useOrganizerWorkflow(store);

    const sub: SubtitleCandidate = {
      id: 'sub-1',
      provider: 'opensubtitles-rest',
      language: asIso639_2Code('spa'),
      variant: 'latam',
      releaseName: 'Movie.2024.1080p',
      downloadUrl: 'https://example.com/sub.srt',
      score: 95,
      hashMatch: true,
      downloadCount: 100
    };
    vi.mocked(store.searchItemSubtitles).mockResolvedValueOnce({
      candidates: [sub],
      providerSummaries: [{ provider: 'opensubtitles-rest', count: 1, outcome: 'ok' }]
    });

    await wf.handleSearchSubtitles(item);
    expect(wf.subtitlePicker.value?.candidates).toEqual([sub]);
    expect(wf.subtitlePicker.value?.providerSummaries).toHaveLength(1);
    expect(wf.subtitlePickerItem.value?.id).toBe(item.id);

    vi.mocked(store.downloadItemSubtitle).mockRejectedValueOnce(new Error('download failed'));
    await wf.handleDownloadSubtitle(item, sub);
    expect(wf.subtitlePicker.value?.error).toBe('download failed');

    await wf.handleDownloadSubtitle(item, sub);
    expect(wf.subtitlePicker.value).toBeNull();

    wf.handleTestSubtitleInPlayer(item);
    expect(wf.previewingSubtitleItem.value?.id).toBe(item.id);
    wf.closePreviewModal();
    expect(wf.previewingSubtitleItem.value).toBeNull();
  });

  it('handles preflight conflict modal, bulk resolution, confirm, and job cancellation/drain', async () => {
    const item = makeItem('m1');
    const { store, state } = createStubStore([item]);
    const conflict: ConflictComparison = {
      itemId: item.id,
      kind: 'existing-file',
      destinationPath: '/movies/m1.mkv',
      incoming: item.probe
    };
    state.preflightConflicts = [conflict];
    state.hasUnresolvedConflicts = true;

    const wf = useOrganizerWorkflow(store);
    await wf.handleProcess();
    expect(store.runPreflight).toHaveBeenCalledTimes(1);
    expect(store.startJob).not.toHaveBeenCalled();

    wf.handleOpenOrganizerConflictModal(item.id);
    expect(wf.conflictsOpen.value).toBe(true);
    expect(wf.isSingleOrganizerConflict.value).toBe(true);
    expect(wf.organizerModalConflicts.value).toHaveLength(1);

    await wf.handleSaveOrganizerConflicts({ [item.id]: 'overwrite' });
    expect(store.setConflictResolutions).toHaveBeenCalledWith({ [item.id]: 'overwrite' });

    await wf.handleConfirmConflicts({ [item.id]: 'overwrite' });
    expect(store.startJob).toHaveBeenCalledWith({ [item.id]: 'overwrite' });
    expect(wf.conflictsOpen.value).toBe(false);

    await wf.handleResolveAllConflicts('ignore');
    expect(store.setConflictResolutions).toHaveBeenCalledWith({ [item.id]: 'ignore' });

    await wf.patchItemAndRefresh(item.id, { include: false });
    expect(store.patchItem).toHaveBeenCalledWith(item.id, { include: false });

    await wf.handleCancelJob();
    await wf.handleDrainJob();
    await wf.handleForceUnlock();
    expect(store.unlock).toHaveBeenCalledWith(false);
    expect(store.drainJob).toHaveBeenCalledTimes(1);
    expect(store.unlock).toHaveBeenCalledWith(true);
  });

  it('handles single and bulk track, metadata, and category mutations', async () => {
    const item1 = makeItem('tv1', { mediaKind: 'tv', category: 'tv-shows' });
    const item2 = makeItem('tv2', { mediaKind: 'tv', category: 'tv-shows' });
    const { store } = createStubStore([item1, item2]);
    const wf = useOrganizerWorkflow(store);

    wf.openSingleTrackInspector(item1);
    const updatedSelection = {
      ...item1.trackSelection,
      subtitleMergeMode: 'selected-only' as const
    };
    await wf.handleSaveTracks(updatedSelection);
    expect(store.patchItem).toHaveBeenCalledWith(item1.id, {
      trackSelection: updatedSelection
    });

    // Dirty-check: toggling only manualVerified skips patchItem
    vi.mocked(store.patchItem).mockClear();
    wf.openSingleTrackInspector(item1);
    await wf.handleSaveTracks(item1.trackSelection, { manualVerified: true });
    expect(store.patchItem).not.toHaveBeenCalled();
    expect(store.setItemSubtitleSyncManualVerified).toHaveBeenCalledWith(item1.id, true);

    wf.handleOpenBulkTracks([item1, item2]);
    await wf.handleSaveTracks(item1.trackSelection);
    expect(store.applyTracksToItems).toHaveBeenCalledWith(
      [item1.id, item2.id],
      item1.trackSelection
    );

    const cand = {
      title: 'Show',
      year: 2024,
      imdbId: asImdbId('tt1234567'),
      source: 'imdb' as const
    };
    wf.openSingleMetadataSearch(item1);
    await wf.handleApplyMetadata(cand, 'dvd', [cand]);
    expect(store.patchItem).toHaveBeenCalledWith(item1.id, {
      selectedMetadata: cand,
      episodeOrder: 'dvd',
      candidates: [cand]
    });

    wf.handleOpenBulkMetadata([item1, item2]);
    await wf.handleApplyMetadata(cand, 'aired', [cand]);
    expect(store.patchItemsBulk).toHaveBeenCalledWith(
      [item1.id, item2.id],
      {
        selectedMetadata: cand,
        episodeOrder: 'aired',
        candidates: [cand]
      },
      'Applying metadata'
    );

    await wf.handleBulkInclude([item1.id], false);
    await wf.handleBulkMediaKind([item1.id], 'movie');
    await wf.handleBulkCategory([item1.id], 'movies');
    await wf.handleBulkAudioNormalization([item1.id], 'loudnorm');
    expect(store.patchItemsBulk).toHaveBeenCalledTimes(5);
  });

  it('handles verifier conflict resolution and fix dispatch', async () => {
    const vId: VerifierEntryId = asVerifierEntryId('movies:Broken');
    const entry: VerifierEntry = {
      id: vId,
      category: 'movies',
      mediaKind: 'movie',
      currentRootName: 'Broken',
      expectedRootName: 'Broken (2024)',
      issues: ['DESTINATION_COLLISION'],
      steps: [],
      collisionComparison: {
        itemId: vId,
        kind: 'existing-file',
        destinationPath: '/movies/Broken (2024)',
        incoming: makeItem('broken').probe
      }
    };
    const { store, state } = createStubStore();
    state.verifierEntries = [entry];

    const wf = useOrganizerWorkflow(store);
    wf.selectedVerifierIds.value = [vId];

    await wf.handleFixVerifierSelected();
    expect(wf.verifierConflictsOpen.value).toBe(true);
    expect(wf.verifierFixAfterResolve.value).toBe(true);

    await wf.handleConfirmVerifierConflicts({ [vId]: 'overwrite' });
    expect(store.fixVerifier).toHaveBeenCalledWith([vId], { [vId]: 'overwrite' });

    wf.handleResolveVerifierConflict(entry);
    expect(wf.verifierConflictComparisons.value).toHaveLength(1);

    wf.handleSaveVerifierConflicts({ [vId]: 'ignore' });
    expect(wf.verifierConflictsOpen.value).toBe(false);

    await wf.handleFixVerifierSelected();
    expect(store.fixVerifier).toHaveBeenCalledWith([vId], { [vId]: 'ignore' });

    // SSE update with same conflict signature must preserve verifierConflictResolutions & open modal
    wf.handleResolveVerifierConflict(entry);
    expect(wf.verifierConflictsOpen.value).toBe(true);
    state.verifierEntries = [{ ...entry }];
    await nextTick();
    expect(wf.verifierConflictResolutions.value[vId]).toBe('ignore');
    expect(wf.verifierConflictsOpen.value).toBe(true);

    // SSE update removing the entry closes the modal and prunes the resolution
    state.verifierEntries = [];
    await nextTick();
    expect(wf.verifierConflictResolutions.value[vId]).toBeUndefined();
    expect(wf.verifierConflictsOpen.value).toBe(false);
  });
});
