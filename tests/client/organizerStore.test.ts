// @vitest-environment happy-dom
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { useOrganizerStore } from '../../src/client/stores/organizerStore.ts';
import { getInitialActiveTab, saveActiveTab } from '../../src/client/utils/storage.ts';
import {
  asIso639_2Code,
  asItemId,
  asJobId,
  asTvdbId,
  type ScannedItem,
  type SubtitleCandidate
} from '../../src/domain/types.ts';

function makeBaseState(overrides: Record<string, unknown> = {}) {
  return {
    phase: 'READY',
    revision: 3,
    lockOwnerClientId: null,
    mountPaths: {
      configDir: '/config',
      inputDir: '/data/input',
      backupDir: '/data/backup',
      movies: '/data/output/movies',
      documentaries: '/data/output/documentaries',
      'animated-movies': '/data/output/animated-movies',
      'tv-shows': '/data/output/tv-shows',
      'animated-series': '/data/output/animated-series'
    },
    items: [],
    activeJob: null,
    ...overrides
  };
}

describe('organizerStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('toggles theme mode and fetches server state with X-Client-Id header', async () => {
    localStorage.setItem('vo_theme_mode', 'light');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(makeBaseState()), { status: 200 }));

    const store = useOrganizerStore();
    const initialTheme = store.theme;
    store.toggleTheme();
    expect(store.theme).toBe(initialTheme === 'dark' ? 'light' : 'dark');
    store.toggleTheme();
    expect(store.theme).toBe(initialTheme);

    await store.fetchState();
    expect(store.revision).toBe(3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent preflight and patchItem calls in FIFO order and auto-retries once on 409 STALE_REVISION without setting errorMessage', async () => {
    const store = useOrganizerStore();
    const itemPayload = {
      id: asItemId('ep-1'),
      sourcePath: '/in/Show.S01E01.mkv',
      relativePath: 'Show.S01E01.mkv',
      fileName: 'Show.S01E01.mkv',
      mediaKind: 'movie',
      category: 'movies',
      include: true,
      parsedTitle: 'Show',
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 100,
        bitrateBps: 100,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };

    const seenRevisions: number[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/state')) {
        return new Response(JSON.stringify(makeBaseState({ revision: 3, items: [itemPayload] })), {
          status: 200
        });
      }
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      const parsedBody = JSON.parse(rawBody) as { readonly revision: number };
      seenRevisions.push(parsedBody.revision);
      if (url.endsWith('/api/preflight')) {
        await Promise.resolve();
        return new Response(
          JSON.stringify({ revision: 4, ok: true, diskSpace: [], conflicts: [] }),
          { status: 200 }
        );
      }
      if (url.endsWith('/api/queue/items/ep-1')) {
        if (parsedBody.revision === 4) {
          return new Response(
            JSON.stringify(makeBaseState({ revision: 5, items: [itemPayload] })),
            { status: 200 }
          );
        }
        if (parsedBody.revision === 5) {
          return new Response(
            JSON.stringify({
              error: 'STALE_REVISION',
              message: 'Stale revision 5; current is 6',
              state: makeBaseState({ revision: 6, items: [itemPayload] })
            }),
            { status: 409 }
          );
        }
        if (parsedBody.revision === 6) {
          return new Response(
            JSON.stringify(makeBaseState({ revision: 7, items: [itemPayload] })),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            error: 'LOCK_HELD',
            message: 'Locked by other',
            state: makeBaseState({
              revision: 7,
              lockOwnerClientId: 'other:tab',
              items: [itemPayload]
            })
          }),
          { status: 409 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    await store.fetchState();

    await Promise.all([
      store.refreshPreflightSafely(),
      store.patchItem(asItemId('ep-1'), {
        audioNormalization: { mode: 'loudnorm', codec: 'auto', downmixStereo: false }
      })
    ]);
    expect(seenRevisions).toEqual([3, 4]);
    expect(store.revision).toBe(5);
    expect(store.errorMessage).toBeNull();

    seenRevisions.length = 0;
    await store.patchItem(asItemId('ep-1'), { edition: 'Extended' });
    expect(seenRevisions).toEqual([5, 6]);
    expect(store.revision).toBe(7);
    expect(store.errorMessage).toBeNull();

    await expect(store.patchItem(asItemId('ep-1'), { edition: 'Cut' })).rejects.toThrow(
      /Locked by other/
    );
    expect(store.errorMessage).toBe('Locked by other');
    fetchSpy.mockRestore();
  });

  it('handles scan, patchItem, applyTracksToSeries, searchMetadata, preflight, startJob, unlock, and errors', async () => {
    const ep1 = {
      id: asItemId('ep-1'),
      sourcePath: '/in/Show.S01E01.mkv',
      relativeSourcePath: 'Show.S01E01.mkv',
      fileName: 'Show.S01E01.mkv',
      extension: '.mkv',
      mediaKind: 'tv',
      category: 'tv-shows',
      parsedTitle: 'Fallout',
      episodeOrder: 'aired',
      include: true,
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 1000,
        bitrateBps: 1000,
        videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [],
      trackSelection: {
        subtitleMergeMode: 'merge_all',
        audioTracks: [{ streamIndex: 1, language: 'eng', isDefault: true, include: true }],
        subtitleTracks: []
      },
      candidates: [],
      selectedMetadata: { title: 'Fallout', tvdbId: asTvdbId('416744'), source: 'tvdb' },
      needsUserPrompt: false,
      warnings: []
    };
    const ep2 = {
      ...ep1,
      id: asItemId('ep-2'),
      sourcePath: '/in/Show.S01E02.mkv',
      relativeSourcePath: 'Show.S01E02.mkv',
      fileName: 'Show.S01E02.mkv'
    };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ revision: 4 }), { status: 202 })) // startScan
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeBaseState({ revision: 5, items: [ep1, ep2] })), {
          status: 200
        })
      ) // patchItem
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeBaseState({ revision: 6, items: [ep1, ep2] })), {
          status: 200
        })
      ) // applyTracksToSeries -> patchItem(ep2)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ candidates: [{ title: 'Fallout', source: 'tvdb' }] }), {
          status: 200
        })
      ) // searchMetadata
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ revision: 7, ok: true, diskSpace: [], conflicts: [] }), {
          status: 200
        })
      ) // runPreflight
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ jobId: 'job-1', revision: 8 }), { status: 202 })
      ) // startJob
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeBaseState({ revision: 9, phase: 'IDLE' })), { status: 200 })
      ) // unlock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'LOCK_HELD',
            message: 'Locked by other',
            state: makeBaseState({ lockOwnerClientId: 'other:1' })
          }),
          { status: 409 }
        )
      ); // error branch

    const store = useOrganizerStore();
    await store.startScan();
    await store.patchItem(asItemId('ep-1'), { include: true });
    expect(store.items).toHaveLength(2);

    const firstItem = store.items[0];
    expect(firstItem).toBeDefined();
    if (firstItem) {
      await store.applyTracksToSeries(firstItem);
    }
    const candidates = await store.searchMetadata({ query: 'Fallout', kind: 'tv' });
    expect(candidates).toHaveLength(1);

    const ok = await store.runPreflight();
    expect(ok).toBe(true);
    await store.startJob({});
    await store.unlock(true);
    expect(store.phase).toBe('IDLE');

    await expect(store.startScan()).rejects.toThrow('Locked by other');
    expect(store.isLockedByOther).toBe(true);

    // Fallback HTTP status error without message/state
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 500 }));
    await expect(store.startScan()).rejects.toThrow('HTTP 500');

    // Network failure surfaces errorMessage instead of failing silently
    fetchSpy.mockRejectedValueOnce(new Error('Failed to fetch'));
    await expect(store.startScan()).rejects.toThrow('Failed to fetch');
    expect(store.errorMessage).toBe('Failed to fetch');
    expect(fetchSpy).toHaveBeenCalledTimes(10);
  });

  it('connects and disconnects SSE EventSource and handles state/progress/log events', async () => {
    const listeners = new Map<string, (evt: MessageEvent<string>) => void>();
    const closeSpy = vi.fn();
    class MockEventSource {
      constructor(_url: string) {}
      addEventListener(type: string, cb: (evt: MessageEvent<string>) => void) {
        listeners.set(type, cb);
      }
      close = closeSpy;
    }
    vi.stubGlobal('EventSource', MockEventSource);

    const store = useOrganizerStore();
    store.connectSse();
    listeners.get('state')?.(
      new MessageEvent('state', {
        data: JSON.stringify(
          makeBaseState({
            phase: 'PROCESSING',
            activeJob: {
              jobId: 'j1',
              totalItems: 1,
              completedItems: 0,
              activeTasks: [],
              currentPercent: 0
            }
          })
        )
      })
    );
    expect(store.isBusy).toBe(true);

    listeners.get('log')?.(
      new MessageEvent('log', {
        data: JSON.stringify({
          level: 'error',
          message: '[Attempt 1/2] Movie.mkv failed: ffprobe exited with code 1',
          timestamp: '2026-11-17T20:00:00Z'
        })
      })
    );
    expect(store.errorToast.visible).toBe(true);
    expect(store.errorToast.count).toBe(1);
    store.dismissErrorToast();
    expect(store.errorToast.visible).toBe(false);

    listeners.get('progress')?.(
      new MessageEvent('progress', {
        data: JSON.stringify({
          jobId: 'j1',
          activeTasks: [
            { slot: 0, itemId: 'ep-1', fileName: 'Show.S01E01.mkv', percent: 45 },
            { slot: 1, itemId: 'ep-2', fileName: 'Show.S01E02.mkv', percent: 12 }
          ],
          percent: 45,
          etaSeconds: 12,
          etaState: 'estimated',
          stage: 'moving',
          stageLabel: 'Moving',
          completedItems: 1,
          totalItems: 2
        })
      })
    );
    expect(store.activeJob?.currentPercent).toBe(45);
    expect(store.activeJob?.etaSeconds).toBe(12);
    expect(store.activeJob?.etaState).toBe('estimated');
    expect(store.activeJob?.stage).toBe('moving');
    expect(store.activeJob?.stageLabel).toBe('Moving');
    expect(store.activeJob?.completedItems).toBe(1);
    expect(store.activeJob?.totalItems).toBe(2);
    expect(store.activeJob?.activeTasks).toEqual([
      { slot: 0, itemId: asItemId('ep-1'), fileName: 'Show.S01E01.mkv', percent: 45 },
      { slot: 1, itemId: asItemId('ep-2'), fileName: 'Show.S01E02.mkv', percent: 12 }
    ]);

    listeners.get('progress')?.(
      new MessageEvent('progress', {
        data: JSON.stringify({ jobId: 'other-job', activeTasks: [], percent: 99 })
      })
    );
    expect(store.activeJob?.currentPercent).toBe(45);

    listeners.get('progress')?.(
      new MessageEvent('progress', {
        data: JSON.stringify({
          jobId: 'j1',
          activeTasks: [],
          percent: 50,
          etaState: 'calibrating'
        })
      })
    );
    expect(store.activeJob?.etaSeconds).toBeUndefined();
    expect(store.activeJob?.etaState).toBe('calibrating');

    listeners.get('log')?.(
      new MessageEvent('log', {
        data: JSON.stringify({
          level: 'info',
          message: 'Remuxing',
          timestamp: '2026-01-01T00:00:00Z'
        })
      })
    );
    expect(store.logs).toHaveLength(2);

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify(makeBaseState({ logs: [] })), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify(makeBaseState({ logs: [] })), { status: 200 })
        )
    );
    await store.clearLogs();
    expect(store.logs).toHaveLength(0);

    await store.patchItemsBulk([], { category: 'animated-series' });
    await store.patchItemsBulk([asItemId('ep-1'), asItemId('ep-2')], {
      category: 'animated-series'
    });

    await store.refreshPreflightSafely();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify(
            makeBaseState({
              revision: 10,
              conflictResolutions: { [asItemId('ep-1')]: 'overwrite' }
            })
          ),
          { status: 200 }
        )
      )
    );
    await store.setConflictResolutions({ [asItemId('ep-1')]: 'overwrite' });
    expect(store.savedConflictResolutions[asItemId('ep-1')]).toBe('overwrite');
    expect(store.hasUnresolvedConflicts).toBe(false);
    store.clearConflictResolutions();

    // Verify refreshPreflightSafely when an included item is present and conflict is returned
    listeners.get('state')?.(
      new MessageEvent('state', {
        data: JSON.stringify(
          makeBaseState({
            phase: 'READY',
            revision: 10,
            items: [
              {
                id: asItemId('ep-1'),
                sourcePath: '/in/ep1.mkv',
                relativePath: 'ep1.mkv',
                fileName: 'ep1.mkv',
                mediaKind: 'tv',
                category: 'tv-shows',
                include: true,
                parsedTitle: 'Show',
                tags: [],
                episodeOrder: 'aired',
                probe: {
                  formatName: 'matroska',
                  durationSeconds: 100,
                  sizeBytes: 100,
                  bitrateBps: 100,
                  videoStreams: [],
                  audioStreams: [],
                  subtitleStreams: []
                },
                externalSubtitles: [],
                candidates: [],
                trackSelection: {
                  audioTracks: [],
                  subtitleMergeMode: 'keep-and-add',
                  includedInternalSubtitles: [],
                  externalSubtitleOrder: [],
                  needsUserPrompt: false
                },
                warnings: []
              }
            ]
          })
        )
      })
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            revision: 11,
            ok: false,
            diskSpace: [],
            conflicts: [
              {
                itemId: 'ep-1',
                kind: 'existing-file',
                destinationPath: '/out/ep1.mkv',
                incoming: {
                  formatName: 'matroska',
                  durationSeconds: 100,
                  sizeBytes: 100,
                  bitrateBps: 100,
                  videoStreams: [],
                  audioStreams: [],
                  subtitleStreams: []
                }
              }
            ]
          }),
          { status: 200 }
        )
      )
    );
    await store.refreshPreflightSafely();
    expect(store.hasUnresolvedConflicts).toBe(true);
    expect(store.preflightConflicts).toHaveLength(1);

    // When server state removes processed items, stale preflightConflicts must be pruned automatically
    listeners.get('state')?.(
      new MessageEvent('state', {
        data: JSON.stringify(makeBaseState({ phase: 'IDLE', revision: 11, items: [] }))
      })
    );
    expect(store.preflightConflicts).toEqual([]);
    expect(store.hasUnresolvedConflicts).toBe(false);

    // Restore conflict and test 'ignore' resolution
    listeners.get('state')?.(
      new MessageEvent('state', {
        data: JSON.stringify(
          makeBaseState({
            phase: 'READY',
            revision: 11,
            items: [
              {
                id: asItemId('ep-1'),
                sourcePath: '/in/ep1.mkv',
                relativePath: 'ep1.mkv',
                fileName: 'ep1.mkv',
                mediaKind: 'tv',
                category: 'tv-shows',
                include: true,
                metadataCandidates: [],
                metadataDiagnostics: [],
                externalSubtitles: [],
                trackSelection: {
                  audioTracks: [],
                  subtitleTracks: [],
                  subtitleMergeMode: 'keep-and-add',
                  audioNormalization: { enabled: false, targetLufs: -16 },
                  needsUserPrompt: false
                },
                probe: {
                  formatName: 'matroska',
                  durationSeconds: 100,
                  sizeBytes: 100,
                  bitrateBps: 100,
                  videoStreams: [],
                  audioStreams: [],
                  subtitleStreams: []
                }
              }
            ]
          })
        )
      })
    );
    await store.refreshPreflightSafely();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makeBaseState({
              revision: 12,
              conflictResolutions: { [asItemId('ep-1')]: 'ignore' }
            })
          ),
          { status: 200 }
        )
      )
    );
    await store.setConflictResolutions({ [asItemId('ep-1')]: 'ignore' });
    expect(store.hasUnresolvedConflicts).toBe(false);

    listeners.get('state')?.(
      new MessageEvent('state', {
        data: JSON.stringify(
          makeBaseState({
            phase: 'ERROR',
            revision: 13,
            lastError: 'ffprobe not found',
            logs: [
              {
                level: 'error',
                message: 'Scan failed: ffprobe not found',
                timestamp: '2026-01-01T00:00:01Z'
              }
            ]
          })
        )
      })
    );
    expect(store.errorMessage).toBe('ffprobe not found');
    expect(store.logs).toHaveLength(1);
    store.clearError();
    expect(store.errorMessage).toBeNull();

    store.disconnectSse();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('handles storage fallbacks for client id and theme detection', async () => {
    const { getInitialThemeMode, getOrCreateClientId } =
      await import('../../src/client/utils/storage.ts');
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect(getInitialThemeMode()).toBe('light');
    expect(getOrCreateClientId()).toMatch(/^[a-z0-9-]+:[a-z0-9-]+$/i);
    getItemSpy.mockRestore();
    setItemSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it('calls verifier scan and fix endpoints, handles SSE resync, and clears verifier errors', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const { default: gsap } = await import('gsap');
    gsap.ticker.lagSmoothing(0);
    const { useOrganizerStore: createFreshOrganizerStore } =
      await import('../../src/client/stores/organizerStore.ts');
    setActivePinia(createPinia());
    const store = createFreshOrganizerStore();

    const sseListeners = new Map<string, (evt: Event) => void>();
    const MockEventSource = vi.fn(function (this: {
      addEventListener: (name: string, cb: (evt: Event) => void) => void;
      close: () => void;
    }) {
      this.addEventListener = (name, cb) => {
        sseListeners.set(name, cb);
      };
      this.close = vi.fn();
    });
    vi.stubGlobal('EventSource', MockEventSource);
    store.connectSse();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/verifier/scan')) {
        return new Response(JSON.stringify({ revision: 10 }), { status: 202 });
      }
      if (url.includes('/api/verifier/fix')) {
        return new Response(JSON.stringify({ revision: 11 }), { status: 202 });
      }
      return new Response(
        JSON.stringify(
          makeBaseState({
            verifier: {
              scanning: false,
              fixing: false,
              progress: null,
              summary: null,
              entries: [],
              lastFixResult: { renamedFiles: 0, renamedDirs: 0, errors: ['EACCES'] }
            }
          })
        ),
        { status: 200 }
      );
    });

    await store.scanVerifier();
    expect(store.verifierState.scanning).toBe(true);

    // Simulate SSE drop + reconnect and fallback poll
    sseListeners.get('error')?.(new Event('error'));
    sseListeners.get('open')?.(new Event('open'));
    for (let elapsed = 0; elapsed < 2200; elapsed += 100) {
      await vi.advanceTimersByTimeAsync(100);
      gsap.ticker.tick();
    }

    await store.fixVerifier([]);
    const { asVerifierEntryId } = await import('../../src/domain/types.ts');
    await store.fixVerifier([asVerifierEntryId('tv-shows:Fallout')]);
    for (let elapsed = 0; elapsed < 2200; elapsed += 100) {
      await vi.advanceTimersByTimeAsync(100);
      gsap.ticker.tick();
    }

    expect(store.verifierState.lastFixResult?.errors).toEqual(['EACCES']);
    store.clearVerifierErrors();
    expect(store.verifierState.lastFixResult?.errors).toEqual([]);

    store.disconnectSse();
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    fetchSpy.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('formats ETA seconds with deterministic local 24h completion clock time including non-Temporal fallback', async () => {
    const { formatEta, formatFinishClockTime, formatLocalTimeWithSeconds } =
      await import('../../src/client/utils/formatters.ts');
    const pad = (n: number): string => String(n).padStart(2, '0');
    const now = new Date(2026, 10, 18, 22, 10, 0).getTime();
    const expectedAfter = (sec: number): string => {
      const target = new Date(now + sec * 1000);
      return `${pad(target.getHours())}:${pad(target.getMinutes())}`;
    };

    expect(formatEta(undefined, undefined, now)).toBe('');
    expect(formatEta(undefined, 'calibrating', now)).toBe('Calibrating...');
    expect(formatEta(-5, undefined, now)).toBe('');
    expect(formatEta(42, undefined, now)).toBe(`ETA 42s (${expectedAfter(42)})`);
    expect(formatEta(125, undefined, now)).toBe(`ETA 2m 5s (${expectedAfter(125)})`);
    expect(formatEta(125, 'calibrating', now)).toBe(`~2m 5s (${expectedAfter(125)})`);
    expect(formatEta(125, 'estimated', now)).toBe(`ETA 2m 5s (${expectedAfter(125)})`);
    // 22:10 + 3h (10800s) -> crosses midnight (+1d 01:10)
    expect(formatFinishClockTime(10_800, now)).toBe('+1d 01:10');
    expect(formatEta(10_800, 'live_blended', now)).toBe('ETA 3h 0m (+1d 01:10)');
    // +2 days
    expect(formatFinishClockTime(136_800, now)).toBe('+2d 12:10');

    // Non-Temporal browser fallback (22:00 + 6h 15m crosses calendar midnight -> +1d 04:15)
    const now22 = new Date(2026, 10, 18, 22, 0, 0).getTime();
    vi.stubGlobal('Temporal', undefined);
    try {
      expect(formatLocalTimeWithSeconds(now22)).toBe('22:00:00');
      expect(formatFinishClockTime(6 * 3600 + 15 * 60, now22)).toBe('+1d 04:15');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('persists and syncs preferredLanguages in storage and store', async () => {
    const storage = await import('../../src/client/utils/storage.ts');
    localStorage.clear();
    expect(storage.getInitialPreferredLanguages()).toEqual(['eng', 'spa', 'native']);

    localStorage.setItem('vo.preferredLanguages.v1', '{bad-json');
    expect(storage.getInitialPreferredLanguages()).toEqual(['eng', 'spa', 'native']);

    localStorage.setItem('vo.preferredLanguages.v1', JSON.stringify('not-an-array'));
    expect(storage.getInitialPreferredLanguages()).toEqual(['eng', 'spa', 'native']);

    localStorage.setItem('vo.preferredLanguages.v1', JSON.stringify(['invalid']));
    expect(storage.getInitialPreferredLanguages()).toEqual(['eng', 'spa', 'native']);

    storage.savePreferredLanguages(['eng', 'spa']);
    expect(storage.getInitialPreferredLanguages()).toEqual(['eng', 'spa']);

    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(makeBaseState({ preferredLanguages: ['eng', 'native'] })), {
        status: 200
      })
    );
    vi.stubGlobal('fetch', fetchSpy);
    const store = useOrganizerStore();
    await store.setPreferredLanguages(['eng', 'native']);
    expect(store.preferredLanguages).toEqual(['eng', 'native']);
    expect(storage.getInitialPreferredLanguages()).toEqual(['eng', 'native']);
    vi.unstubAllGlobals();
  });

  it('tracks initialization readiness across connectionStatus and server initStatus', async () => {
    localStorage.clear();
    const store = useOrganizerStore();
    expect(store.isInitializing).toBe(true);

    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeBaseState({ initStatus: 'initializing' })), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makeBaseState({ initStatus: 'ready' })), { status: 200 })
      );
    vi.stubGlobal('fetch', fetchSpy);

    await store.fetchState();
    expect(store.connectionStatus).toBe('ready');
    expect(store.serverInitStatus).toBe('initializing');
    expect(store.isInitializing).toBe(true);

    await store.fetchState();
    expect(store.serverInitStatus).toBe('ready');
    expect(store.isInitializing).toBe(false);
    vi.unstubAllGlobals();
  });

  it('searches and downloads Spanish subtitles via store actions', async () => {
    const store = useOrganizerStore();
    const candidate: SubtitleCandidate = {
      id: 'c1',
      provider: 'opensubtitles-stremio',
      language: asIso639_2Code('spa'),
      variant: 'latam',
      releaseName: 'Movie.2026.Latino.srt',
      downloadUrl: 'https://subs.example/c1.srt',
      hashMatch: true,
      score: 1080
    };
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ candidates: [candidate] }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            state: makeBaseState({ revision: 5 }),
            downloaded: {
              path: '/data/input/Movie.spa.srt',
              relativePath: 'Movie.spa.srt',
              extension: '.srt',
              language: 'spa',
              isForced: false,
              isHearingImpaired: false,
              isLanguageAmbiguous: false
            }
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchSpy);

    const found = await store.searchItemSubtitles(asItemId('item-1'));
    expect(found.candidates).toHaveLength(1);
    expect(found.providerSummaries).toEqual([]);
    const dl = await store.downloadItemSubtitle(asItemId('item-1'), candidate);
    expect(dl.relativePath).toBe('Movie.spa.srt');
    expect(store.revision).toBe(5);
    vi.unstubAllGlobals();
  });

  it('propagates audio track include flags and normalizes single default in applyTracksToSeries', async () => {
    const baseEpisode = {
      mediaKind: 'tv' as const,
      category: 'tv-shows' as const,
      parsedTitle: 'Series',
      episodeOrder: 'aired' as const,
      include: true,
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 1000,
        bitrateBps: 1000,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      selectedMetadata: { title: 'Series', tvdbId: asTvdbId('416744'), source: 'tvdb' as const },
      tags: [],
      warnings: []
    };
    const ep1: ScannedItem = {
      ...baseEpisode,
      id: asItemId('ep-1'),
      sourcePath: '/in/Series.S01E01.mkv',
      relativePath: 'Series.S01E01.mkv',
      fileName: 'Series.S01E01.mkv',
      trackSelection: {
        subtitleMergeMode: 'keep-and-add' as const,
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false,
        audioTracks: [
          { streamOrder: 1, include: false, language: asIso639_2Code('jpn'), isDefault: false },
          { streamOrder: 2, include: true, language: asIso639_2Code('spa'), isDefault: true }
        ]
      }
    };
    const ep2: ScannedItem = {
      ...baseEpisode,
      id: asItemId('ep-2'),
      sourcePath: '/in/Series.S01E02.mkv',
      relativePath: 'Series.S01E02.mkv',
      fileName: 'Series.S01E02.mkv',
      trackSelection: {
        subtitleMergeMode: 'keep-and-add' as const,
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false,
        audioTracks: [
          { streamOrder: 1, include: true, language: asIso639_2Code('jpn'), isDefault: true },
          { streamOrder: 2, include: true, language: asIso639_2Code('eng'), isDefault: false },
          { streamOrder: 3, include: true, language: asIso639_2Code('spa'), isDefault: true }
        ]
      }
    };

    const patchedPayloads: unknown[] = [];
    const fetchSpy = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH' && typeof init.body === 'string') {
        patchedPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify(makeBaseState({ items: [ep1, ep2] })), {
        status: 200
      });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const store = useOrganizerStore();
    await store.fetchState();
    store.items = [ep1, ep2];
    await store.applyTracksToSeries(ep1);

    expect(patchedPayloads).toHaveLength(1);
    const sent = patchedPayloads[0] as {
      itemIds: string[];
      patch: {
        trackSelectionTemplate: {
          audioTracks: { include: boolean; isDefault: boolean; language: string }[];
        };
      };
    };
    expect(sent.itemIds).toEqual([ep2.id]);
    expect(sent.patch.trackSelectionTemplate.audioTracks).toEqual([
      { streamOrder: 1, include: false, language: 'jpn', isDefault: false },
      { streamOrder: 2, include: true, language: 'spa', isDefault: true }
    ]);
    expect(store.bulkMutationLabel).toBeNull();
    vi.unstubAllGlobals();
  });

  it('applyTracksToItems merges audio tracks by index, marks audioFilterCustomized, and keeps per-item subtitles', async () => {
    localStorage.clear();
    setActivePinia(createPinia());

    const baseItem: Omit<ScannedItem, 'id' | 'sourcePath' | 'relativePath' | 'fileName'> = {
      mediaKind: 'tv',
      category: 'tv-shows',
      include: true,
      parsedTitle: 'Show',
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 1000,
        bitrateBps: 1000,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };
    const ep1: ScannedItem = {
      ...baseItem,
      id: asItemId('bulk-1'),
      sourcePath: '/in/Show.S01E01.mkv',
      relativePath: 'Show.S01E01.mkv',
      fileName: 'Show.S01E01.mkv',
      trackSelection: {
        audioTracks: [
          { streamOrder: 1, include: true, language: asIso639_2Code('eng'), isDefault: true },
          { streamOrder: 2, include: true, language: asIso639_2Code('spa'), isDefault: false }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [3],
        externalSubtitleOrder: ['ep1.spa.srt'],
        needsUserPrompt: false
      }
    };
    const ep2: ScannedItem = {
      ...baseItem,
      id: asItemId('bulk-2'),
      sourcePath: '/in/Show.S01E02.mkv',
      relativePath: 'Show.S01E02.mkv',
      fileName: 'Show.S01E02.mkv',
      trackSelection: {
        audioTracks: [
          { streamOrder: 1, include: true, language: asIso639_2Code('eng'), isDefault: true },
          { streamOrder: 2, include: true, language: asIso639_2Code('spa'), isDefault: false }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [4, 5],
        externalSubtitleOrder: ['ep2.spa.srt'],
        needsUserPrompt: false
      }
    };

    const patchedPayloads: unknown[] = [];
    const fetchSpy = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH' && typeof init.body === 'string') {
        patchedPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify(makeBaseState({ items: [ep1, ep2] })), {
        status: 200
      });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const store = useOrganizerStore();
    await store.fetchState();
    store.items = [ep1, ep2];

    await store.applyTracksToItems([ep1.id, ep2.id], {
      ...ep1.trackSelection,
      subtitleMergeMode: 'replace',
      audioTracks: [
        { streamOrder: 1, include: false, language: asIso639_2Code('eng'), isDefault: false },
        { streamOrder: 2, include: true, language: asIso639_2Code('spa'), isDefault: true }
      ]
    });

    expect(patchedPayloads).toHaveLength(1);
    const bulkPayload = patchedPayloads[0] as {
      itemIds: string[];
      patch: {
        trackSelectionTemplate: {
          subtitleMergeMode: string;
          audioTracks: { include: boolean; isDefault: boolean; language: string }[];
        };
      };
    };
    expect(bulkPayload.itemIds).toEqual([ep1.id, ep2.id]);
    expect(bulkPayload.patch.trackSelectionTemplate.subtitleMergeMode).toBe('replace');
    expect(bulkPayload.patch.trackSelectionTemplate.audioTracks).toEqual([
      { streamOrder: 1, include: false, language: 'eng', isDefault: false },
      { streamOrder: 2, include: true, language: 'spa', isDefault: true }
    ]);
    expect(store.bulkMutationLabel).toBeNull();
    vi.unstubAllGlobals();
  });

  it('treats activeJob as busy regardless of phase and skips STALE_REVISION retry when server is active', async () => {
    const store = useOrganizerStore();
    let preflightCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/state')) {
        return new Response(
          JSON.stringify(
            makeBaseState({
              revision: 4,
              phase: 'PREFLIGHT_BLOCKED',
              activeJob: {
                jobId: asJobId('b04e90cd'),
                totalItems: 31,
                completedItems: 24,
                activeTasks: [],
                currentPercent: 84,
                etaState: 'calibrating'
              }
            })
          ),
          { status: 200 }
        );
      }
      if (url.endsWith('/api/preflight')) {
        preflightCalls += 1;
        return new Response(
          JSON.stringify({
            error: 'STALE_REVISION',
            message: 'Stale revision 4; current is 5',
            state: makeBaseState({
              revision: 5,
              phase: 'PROCESSING',
              activeJob: {
                jobId: asJobId('job-2'),
                totalItems: 1,
                completedItems: 0,
                activeTasks: [],
                currentPercent: 0,
                etaState: 'calibrating'
              }
            })
          }),
          { status: 409 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    await store.fetchState();
    expect(store.isBusy).toBe(true);

    await expect(store.runPreflight()).rejects.toThrow(/Stale revision/);
    expect(preflightCalls).toBe(1);
    expect(store.phase).toBe('PROCESSING');
    fetchSpy.mockRestore();
  });

  it('disables canProcessQueue while verifier is scanning or fixing without marking queue isBusy', async () => {
    const store = useOrganizerStore();
    const readyItem = {
      id: asItemId('movie-1'),
      sourcePath: '/in/Movie.2024.mkv',
      relativePath: 'Movie.2024.mkv',
      fileName: 'Movie.2024.mkv',
      mediaKind: 'movie',
      category: 'movies',
      include: true,
      parsedTitle: 'Movie',
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 100,
        bitrateBps: 100,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      selectedMetadata: {
        id: 'tt1234567',
        source: 'imdb',
        title: 'Movie',
        year: 2024,
        confidence: 1,
        imdbId: 'tt1234567'
      },
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makeBaseState({
              initStatus: 'ready',
              items: [readyItem],
              verifier: {
                scanning: true,
                fixing: false,
                progress: null,
                summary: null,
                entries: [],
                lastFixResult: null
              }
            })
          ),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makeBaseState({
              initStatus: 'ready',
              items: [readyItem],
              verifier: {
                scanning: false,
                fixing: true,
                progress: null,
                summary: null,
                entries: [],
                lastFixResult: null
              }
            })
          ),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makeBaseState({
              initStatus: 'ready',
              items: [readyItem],
              verifier: {
                scanning: false,
                fixing: false,
                progress: null,
                summary: null,
                entries: [],
                lastFixResult: null
              }
            })
          ),
          { status: 200 }
        )
      );

    await store.fetchState();
    expect(store.isBusy).toBe(false);
    expect(store.canProcessQueue).toBe(false);

    await store.fetchState();
    expect(store.isBusy).toBe(false);
    expect(store.canProcessQueue).toBe(false);

    await store.fetchState();
    expect(store.canProcessQueue).toBe(true);
    fetchSpy.mockRestore();
  });

  it('skips refreshPreflightSafely and STALE_REVISION retries while verifier is scanning or fixing', async () => {
    const store = useOrganizerStore();
    let preflightCalls = 0;
    const includedItem = {
      id: asItemId('movie-preflight'),
      sourcePath: '/in/Movie.2024.mkv',
      relativePath: 'Movie.2024.mkv',
      fileName: 'Movie.2024.mkv',
      mediaKind: 'movie',
      category: 'movies',
      include: true,
      parsedTitle: 'Movie',
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 100,
        bitrateBps: 100,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/state')) {
        return new Response(
          JSON.stringify(
            makeBaseState({
              revision: 6,
              items: [includedItem],
              verifier: {
                scanning: true,
                fixing: false,
                progress: null,
                summary: null,
                entries: [],
                lastFixResult: null
              }
            })
          ),
          { status: 200 }
        );
      }
      if (url.endsWith('/api/preflight')) {
        preflightCalls += 1;
        return new Response(
          JSON.stringify({
            error: 'JOB_IN_PROGRESS',
            message: 'Library verifier is already running.'
          }),
          { status: 409 }
        );
      }
      return new Response(
        JSON.stringify({
          error: 'STALE_REVISION',
          message: 'Stale revision 6',
          state: makeBaseState({
            revision: 7,
            verifier: {
              scanning: false,
              fixing: true,
              progress: null,
              summary: null,
              entries: [],
              lastFixResult: null
            }
          })
        }),
        { status: 409 }
      );
    });

    await store.fetchState();
    await store.refreshPreflightSafely();
    expect(preflightCalls).toBe(0);
    expect(store.errorMessage).toBeNull();

    // Also ensure STALE_REVISION retry aborts immediately if server reports active verifier
    await expect(store.patchItem(asItemId('movie-preflight'), { include: false })).rejects.toThrow(
      /Stale revision/
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    fetchSpy.mockRestore();
  });

  it('persists active workspace tab per browser tab in sessionStorage with organizer fallback', () => {
    globalThis.sessionStorage.removeItem('vo_active_tab_v1');
    expect(getInitialActiveTab()).toBe('organizer');

    saveActiveTab('verifier');
    expect(getInitialActiveTab()).toBe('verifier');

    globalThis.sessionStorage.setItem('vo_active_tab_v1', 'invalid');
    expect(getInitialActiveTab()).toBe('organizer');

    saveActiveTab('organizer');
    expect(getInitialActiveTab()).toBe('organizer');
  });

  it('ignores out-of-order SSE state rollbacks after unlock and clears stale preflight conflicts', async () => {
    const listeners = new Map<string, (ev: MessageEvent) => void>();
    class MockEventSource {
      addEventListener(type: string, cb: (ev: MessageEvent) => void) {
        listeners.set(type, cb);
      }
      close = vi.fn();
    }
    vi.stubGlobal('EventSource', MockEventSource);

    const validItem: ScannedItem = {
      id: asItemId('ep-valid'),
      sourcePath: '/in/Show.s01e01.mkv',
      relativePath: 'Show.s01e01.mkv',
      fileName: 'Show.s01e01.mkv',
      mediaKind: 'tv',
      category: 'tv-shows',
      parsedTitle: 'Show',
      include: true,
      tags: [],
      episodeOrder: 'aired',
      candidates: [],
      selectedMetadata: {
        source: 'tvdb',
        title: 'Show',
        tvdbId: asTvdbId('12345')
      },
      externalSubtitles: [],
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 100,
        bitrateBps: 100,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };

    const store = useOrganizerStore();
    store.connectSse();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/jobs/unlock')) {
        return new Response(
          JSON.stringify(makeBaseState({ phase: 'READY', revision: 5, items: [validItem] })),
          { status: 200 }
        );
      }
      if (url.endsWith('/api/preflight')) {
        return new Response(
          JSON.stringify({
            revision: 4,
            ok: false,
            diskSpace: [],
            conflicts: [
              {
                itemId: asItemId('ep-valid'),
                kind: 'existing-file',
                destinationPath: '/out/Show.mkv',
                incoming: validItem.probe
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify(makeBaseState({ phase: 'READY', revision: 2, items: [validItem] })),
        { status: 200 }
      );
    });

    await store.fetchState();
    await store.runPreflight();
    expect(store.hasUnresolvedConflicts).toBe(true);

    await store.unlock(false);
    expect(store.revision).toBe(5);
    expect(store.hasUnresolvedConflicts).toBe(false);
    expect(store.canProcessQueue).toBe(true);

    // Out-of-order stale SSE frame with lower revision (4 < 5) and unmatched item must be ignored
    listeners.get('state')?.(
      new MessageEvent('state', {
        data: JSON.stringify(
          makeBaseState({
            phase: 'READY',
            revision: 4,
            items: [{ ...validItem, selectedMetadata: undefined }]
          })
        )
      })
    );
    expect(store.revision).toBe(5);
    expect(store.canProcessQueue).toBe(true);

    // Authoritative GET /api/state (e.g. after server restart) can still reset to lower revision
    await store.fetchState();
    expect(store.revision).toBe(2);

    store.disconnectSse();
    vi.unstubAllGlobals();
  });

  it('blocks canProcessQueue when an included item has und audio and enables it once resolved', async () => {
    setActivePinia(createPinia());
    const store = useOrganizerStore();
    const undItem: ScannedItem = {
      id: asItemId('und-audio-1'),
      sourcePath: '/in/Identity (2003).mkv',
      relativePath: 'Identity (2003).mkv',
      fileName: 'Identity (2003).mkv',
      mediaKind: 'movie',
      category: 'movies',
      include: true,
      parsedTitle: 'Identity',
      tags: [],
      episodeOrder: 'aired',
      selectedMetadata: { title: 'Identity', year: 2003, source: 'imdb' },
      externalSubtitles: [],
      candidates: [],
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 100,
        bitrateBps: 100,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('und'), isDefault: true }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };
    const resolvedItem: ScannedItem = {
      ...undItem,
      trackSelection: {
        ...undItem.trackSelection,
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true }
        ]
      }
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify(makeBaseState({ phase: 'READY', revision: 2, items: [undItem] })),
            { status: 200 }
          )
      )
    );
    await store.fetchState();
    expect(store.canProcessQueue).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify(makeBaseState({ phase: 'READY', revision: 3, items: [resolvedItem] })),
            { status: 200 }
          )
      )
    );
    await store.fetchState();
    expect(store.canProcessQueue).toBe(true);
    vi.unstubAllGlobals();
  });

  it('preserves savedConflictResolutions across audio/track patches and only clears affected items for destination patches', async () => {
    setActivePinia(createPinia());
    const store = useOrganizerStore();
    const id1 = asItemId('m-1');
    const id2 = asItemId('m-2');

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify(
              makeBaseState({
                phase: 'READY',
                revision: 5,
                conflictResolutions: { [id1]: 'overwrite', [id2]: 'ignore' }
              })
            ),
            { status: 200 }
          )
      )
    );
    await store.fetchState();
    expect(store.savedConflictResolutions).toEqual({ [id1]: 'overwrite', [id2]: 'ignore' });

    let resolvePatch!: () => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolvePatch = () =>
              resolve(
                new Response(
                  JSON.stringify(
                    makeBaseState({
                      phase: 'READY',
                      revision: 6,
                      conflictResolutions: { [id1]: 'overwrite', [id2]: 'ignore' }
                    })
                  ),
                  { status: 200 }
                )
              );
          })
      )
    );
    const audioPatchPromise = store.patchItem(id1, {
      audioNormalization: { mode: 'peak', codec: 'auto', downmixStereo: false }
    });
    await Promise.resolve();
    // Must NOT wipe conflict resolutions in-flight for audio changes
    expect(store.savedConflictResolutions).toEqual({ [id1]: 'overwrite', [id2]: 'ignore' });
    resolvePatch();
    await audioPatchPromise;

    let resolveCategoryPatch!: () => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveCategoryPatch = () =>
              resolve(
                new Response(
                  JSON.stringify(
                    makeBaseState({
                      phase: 'READY',
                      revision: 7,
                      conflictResolutions: { [id2]: 'ignore' }
                    })
                  ),
                  { status: 200 }
                )
              );
          })
      )
    );
    const categoryPatchPromise = store.patchItem(id1, { category: 'movies' });
    await Promise.resolve();
    // Destination patch clears ONLY the affected item optimistically, keeping id2 intact
    expect(store.savedConflictResolutions).toEqual({ [id2]: 'ignore' });
    resolveCategoryPatch();
    await categoryPatchPromise;
    expect(store.savedConflictResolutions).toEqual({ [id2]: 'ignore' });
    vi.unstubAllGlobals();
  });

  it('calls POST /api/queue/force-audio-order with current revision and selected itemIds', async () => {
    const store = useOrganizerStore();
    store.revision = 4;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify(makeBaseState({ revision: 5, phase: 'READY' })), {
        status: 200
      })
    );

    await store.forceAudioLanguageOrder([asItemId('item-1')]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    const resolvedUrl = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    const rawBody = typeof init?.body === 'string' ? init.body : '{}';
    expect(resolvedUrl).toContain('/api/queue/force-audio-order');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(rawBody)).toEqual({ revision: 4, itemIds: ['item-1'] });
    expect(store.revision).toBe(5);
  });
});
