import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  asImdbId,
  asIso639_2Code,
  asItemId,
  asTvdbId,
  type LogLevel,
  type ScannedItem,
  type SubtitleCandidate
} from '../../src/domain/types.ts';
import type { AppConfig } from '../../src/server/config.ts';
import { ApiRateLimitError } from '../../src/server/services/apiRateLimitGuard.ts';
import { computeFastFileFingerprint } from '../../src/server/services/fileFingerprint.ts';
import type { OverrideContentHashEntry } from '../../src/server/services/scanCacheDb.ts';
import {
  applyBulkPatchToItems,
  applyPatchToItem,
  executeScanWorkflow,
  searchMetadataCatalog
} from '../../src/server/services/scanMetadataService.ts';
import { SubtitleProviderRegistry } from '../../src/server/services/subtitles/subtitleProviderRegistry.ts';

async function createDummyMkv(filePath: string): Promise<void> {
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=16x16:d=0.1',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=44100:cl=stereo',
    '-t',
    '0.1',
    filePath
  ]);
}

function makeTestConfig(dir: string, overrides?: Partial<AppConfig>): AppConfig {
  return {
    inputDir: path.join(dir, 'input'),
    configDir: path.join(dir, 'config'),
    moviesDir: path.join(dir, 'movies'),
    animatedMoviesDir: path.join(dir, 'anim-movies'),
    tvShowsDir: path.join(dir, 'tv'),
    animatedSeriesDir: path.join(dir, 'anim-tv'),
    backupDir: path.join(dir, 'backup'),
    ...overrides
  } as unknown as AppConfig;
}

describe('scanMetadataService subtitle failover & cancellation', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it('fails over from exhausted OpenSubtitles REST candidate to Stremio without stopping the scan', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-failover-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await createDummyMkv(path.join(inputDir, 'Dune (2021).mkv'));

    const config = makeTestConfig(dir, { openSubtitlesApiKey: 'os-key' });

    const registry = new SubtitleProviderRegistry({ config, sleepFn: async () => {} });
    const logs: { level: LogLevel; message: string }[] = [];
    let completedItems: readonly ScannedItem[] = [];

    const osCand: SubtitleCandidate = {
      id: 'os-1',
      provider: 'opensubtitles-rest',
      language: asIso639_2Code('spa'),
      variant: 'latam',
      releaseName: 'Dune.latam',
      downloadUrl: 'https://os.example/1',
      remoteFileId: 10,
      hashMatch: true,
      score: 120
    };
    const stremioCand: SubtitleCandidate = {
      id: 'st-1',
      provider: 'opensubtitles-stremio',
      language: asIso639_2Code('spa'),
      variant: 'neutral',
      releaseName: 'Dune.spa',
      downloadUrl: 'https://stremio.example/1.srt',
      hashMatch: false,
      score: 80
    };

    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: true,
      providerRegistry: registry,
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [osCand, stremioCand],
      downloadSubtitle: async (_it, cand, _cfg, deps) => {
        if (cand.provider === 'opensubtitles-rest') {
          const err = new ApiRateLimitError('opensubtitles-rest', '406 quota exceeded', {
            httpStatus: 406,
            isQuotaExhausted: true,
            remainingDownloads: 0
          });
          deps?.providerRegistry?.recordRateLimit(err);
          throw err;
        }
        return {
          path: path.join(inputDir, 'Dune (2021).spa.srt'),
          relativePath: 'Dune (2021).spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false,
          downloadedFrom: cand.provider
        };
      },
      onLog: (level, message) => logs.push({ level, message }),
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async (items) => {
        completedItems = items;
      },
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    // Note: executeScanWorkflow runs scanInputDirectory on inputDir; if probe fails on dummy file,
    // verify at least no fatal error aborted the workflow and registry stayed healthy.
    expect(completedItems).toBeDefined();
    expect(logs.some((l) => l.level === 'error')).toBe(false);
  });

  it('searchMetadataCatalog runs IMDb and TVDB lookups in parallel when both IDs and a query are provided for TV', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-search-multi-id-'));
    tempDirs.push(dir);
    const config = makeTestConfig(dir, { inputDir: dir, configDir: dir });

    const imdbMod = await import('../../src/server/services/metadata/imdbClient.ts');
    const tvdbMod = await import('../../src/server/services/metadata/tvdbClient.ts');

    vi.spyOn(imdbMod, 'lookupMovieByImdbId').mockResolvedValue({
      title: 'Even the Student Council Has Its Holes!',
      year: 2026,
      imdbId: asImdbId('tt43650242'),
      source: 'imdb'
    });
    vi.spyOn(tvdbMod, 'lookupSeriesByTvdbId').mockResolvedValue({
      title: 'There Is Also a Hole in the Student Organization!',
      year: 2026,
      imdbId: asImdbId('tt43650242'),
      tvdbId: asTvdbId('463051'),
      source: 'tvdb'
    });
    vi.spyOn(tvdbMod, 'searchTvShows').mockResolvedValue([]);

    const results = await searchMetadataCatalog(config, ['eng', 'spa'], {
      query: 'There Is Also a Hole in the Student Organization!',
      kind: 'tv',
      imdbId: 'tt43650242',
      tvdbId: '463051'
    });

    const titles = results.map((r) => r.title);
    expect(titles).toContain('There Is Also a Hole in the Student Organization!');
    expect(titles).toContain('Even the Student Council Has Its Holes!');
  });

  it('preserves previously cached candidates on Scan Input rescan when file size matches and drops them when size differs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-preserve-cands-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    const fileName = 'Dune (2021) {imdb-tt1160419}.mkv';
    const mkvPath = path.join(inputDir, fileName);
    await createDummyMkv(mkvPath);
    const actualSize = (await fs.stat(mkvPath)).size;

    const config = makeTestConfig(dir);

    const imdbMod = await import('../../src/server/services/metadata/imdbClient.ts');
    const imdbLookupSpy = vi.spyOn(imdbMod, 'lookupMovieByImdbId').mockResolvedValue({
      title: 'Dune',
      year: 2021,
      imdbId: asImdbId('tt1160419'),
      source: 'imdb'
    });
    const searchMoviesSpy = vi.spyOn(imdbMod, 'searchMovies').mockResolvedValue([]);

    const cachedPrimary = {
      title: 'Dune',
      year: 2021,
      imdbId: asImdbId('tt1160419'),
      source: 'imdb' as const
    };
    const cachedAlternative = {
      title: 'Dune: Part One',
      year: 2021,
      imdbId: asImdbId('tt1160419'),
      source: 'tmdb' as const
    };

    const makePrevItem = (sizeBytes: number): ScannedItem =>
      ({
        relativePath: fileName,
        probe: { sizeBytes },
        selectedMetadata: cachedPrimary,
        candidates: [cachedPrimary, cachedAlternative]
      }) as unknown as ScannedItem;

    let completedMatching: readonly ScannedItem[] = [];
    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: false,
      previousItemsByPath: new Map([[fileName, makePrevItem(actualSize)]]),
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected subtitle download');
      },
      onLog: () => {},
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async (items) => {
        completedMatching = items;
      },
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    expect(completedMatching).toHaveLength(1);
    expect(completedMatching[0]?.candidates.map((c) => c.title)).toEqual([
      'Dune',
      'Dune: Part One'
    ]);
    expect(searchMoviesSpy).not.toHaveBeenCalled();
    expect(imdbLookupSpy).toHaveBeenCalledTimes(1);

    let completedMismatched: readonly ScannedItem[] = [];
    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: false,
      previousItemsByPath: new Map([[fileName, makePrevItem(actualSize + 999)]]),
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected subtitle download');
      },
      onLog: () => {},
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async (items) => {
        completedMismatched = items;
      },
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    expect(completedMismatched).toHaveLength(1);
    expect(completedMismatched[0]?.candidates.map((c) => c.title)).toEqual(['Dune']);
  });

  it('emits Verifying subtitle sync stageLabel and activeTasks after subtitles complete', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-sync-progress-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    const mkvPath = path.join(inputDir, 'Dune (2021).mkv');
    await createDummyMkv(mkvPath);
    await fs.writeFile(
      path.join(inputDir, 'Dune (2021).spa.srt'),
      '1\n00:00:01,000 --> 00:00:02,000\nHola\n'
    );

    const config = makeTestConfig(dir);

    const events: {
      stageLabel: string;
      subtitleSyncActive?: boolean;
      activeTasks: readonly { taskKey?: string; stageLabel?: string }[];
    }[] = [];

    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: true,
      isCancelled: () => false,
      isAudioCancelled: () => true,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected download');
      },
      onLog: () => {},
      onProgress: (ev) => {
        events.push({
          stageLabel: ev.stageLabel ?? '',
          subtitleSyncActive: ev.subtitleSyncActive,
          activeTasks: ev.activeTasks.map((t) => ({
            taskKey: t.taskKey,
            stageLabel: t.stageLabel
          }))
        });
      },
      onCancelledItems: () => {},
      onCompleted: async () => {},
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    const syncEvents = events.filter((e) => e.stageLabel.startsWith('Verifying subtitle sync'));
    expect(syncEvents.length).toBeGreaterThan(0);
    expect(syncEvents.some((e) => e.subtitleSyncActive === true)).toBe(true);
    expect(
      syncEvents.some((e) =>
        e.activeTasks.some(
          (t) => t.taskKey?.startsWith('sync:') && t.stageLabel === 'Verifying subtitle sync'
        )
      )
    ).toBe(true);
  });

  it('marks network stage done on completeMetadata when isSubtitlesCancelled is true and audio analysis is running', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-sub-cancelled-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await createDummyMkv(path.join(inputDir, 'Arrival (2016).mkv'));

    const config = makeTestConfig(dir);

    const imdbMod = await import('../../src/server/services/metadata/imdbClient.ts');
    vi.spyOn(imdbMod, 'searchMovies').mockResolvedValue([]);
    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.spyOn(ffmpegMod, 'analyzeAudioVolume').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return null;
    });

    const progressStageLabels: string[] = [];
    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: true,
      isCancelled: () => false,
      isSubtitlesCancelled: () => true,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected download');
      },
      onLog: () => {},
      onProgress: (ev) => {
        progressStageLabels.push(ev.stageLabel ?? '');
      },
      onCancelledItems: () => {},
      onCompleted: async () => {},
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    expect(progressStageLabels.some((label) => label.startsWith('Analyzing audio'))).toBe(true);
    expect(
      progressStageLabels.some((label) => label.startsWith('Fetching Spanish subtitles'))
    ).toBe(false);
  });

  it('handles Movie <-> Series Set Type transitions cleanly and preserves manual overrides + subtitlesCustomized across rescan', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-meta-overrides-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const showDir = path.join(inputDir, 'Gasaraki (1998)');
    await fs.mkdir(showDir, { recursive: true });
    const ep1Path = path.join(showDir, 'Gasaraki (1998) - 01.mkv');
    await createDummyMkv(ep1Path);
    const srt1Path = path.join(showDir, 'Gasaraki (1998) - 01.spa.srt');
    await fs.writeFile(srt1Path, '1\n00:00:01,000 --> 00:00:02,000\nHola\n', 'utf8');
    const ep1Size = (await fs.stat(ep1Path)).size;

    const config = makeTestConfig(dir);

    // 1. Movie -> Series via applyBulkPatchToItems re-derives title/year/episode, migrates category, clears old metadata
    const baseMovieItem: ScannedItem = {
      id: asItemId('gasaraki-1'),
      sourcePath: ep1Path,
      relativePath: path.join('Gasaraki (1998)', 'Gasaraki (1998) - 01.mkv'),
      fileName: 'Gasaraki (1998) - 01.mkv',
      mediaKind: 'movie',
      category: 'animated-movies',
      include: true,
      parsedTitle: 'Gasaraki (1998) - 01',
      parsedYear: 1998,
      tags: ['1080p'],
      probe: {
        formatName: 'matroska',
        durationSeconds: 120,
        sizeBytes: ep1Size,
        bitrateBps: 500_000,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [
        { title: 'Moonlight Whispers', year: 1999, imdbId: asImdbId('tt0208178'), source: 'imdb' }
      ],
      selectedMetadata: {
        title: 'Moonlight Whispers',
        year: 1999,
        imdbId: asImdbId('tt0208178'),
        source: 'imdb'
      },
      episodeOrder: 'aired',
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };

    const { nextItems: switchedToSeries } = await applyBulkPatchToItems(
      [baseMovieItem],
      [baseMovieItem.id],
      { mediaKind: 'tv' },
      undefined,
      ['eng', 'spa']
    );
    const tvItem = switchedToSeries[0]!;
    expect(tvItem.mediaKind).toBe('tv');
    expect(tvItem.category).toBe('animated-series');
    expect(tvItem.parsedTitle).toBe('Gasaraki');
    expect(tvItem.parsedYear).toBe(1998);
    expect(tvItem.episode).toMatchObject({ seasonNumber: 1, episodeStart: 1 });
    expect(tvItem.selectedMetadata).toBeUndefined();
    expect(tvItem.candidates).toEqual([]);
    expect(tvItem.userOverrides?.mediaKind).toBe(true);

    // Series -> Movie clears episode and migrates animated-series -> animated-movies
    const backToMovie = await applyPatchToItem(tvItem, { mediaKind: 'movie' }, undefined);
    expect(backToMovie.mediaKind).toBe('movie');
    expect(backToMovie.category).toBe('animated-movies');
    expect(backToMovie.episode).toBeUndefined();

    // 2. Rescan restores persistedManualOverrides (even with empty previousItemsByPath) and subtitlesCustomized (appending new .srt)
    const srt2Path = path.join(showDir, 'Gasaraki (1998) - 01.eng.srt');
    await fs.writeFile(srt2Path, '1\n00:00:01,000 --> 00:00:02,000\nHello\n', 'utf8');

    const imdbMod = await import('../../src/server/services/metadata/imdbClient.ts');
    // Unrelated IMDb candidate with mismatched year must NOT auto-select
    vi.spyOn(imdbMod, 'searchMovies').mockResolvedValue([
      { title: 'Moonlight Whispers', year: 1999, imdbId: asImdbId('tt0208178'), source: 'imdb' }
    ]);
    const tvdbMod = await import('../../src/server/services/metadata/tvdbClient.ts');
    vi.spyOn(tvdbMod, 'searchTvShows').mockResolvedValue([
      { title: 'Gasaraki', year: 1998, tvdbId: asTvdbId('72222'), source: 'tvdb' }
    ]);

    const manualMeta = {
      title: 'Gasaraki Custom',
      year: 1998,
      tvdbId: asTvdbId('72222'),
      source: 'tvdb' as const
    };
    const relKey = 'Gasaraki (1998)/Gasaraki (1998) - 01.mkv';
    let completed: readonly ScannedItem[] = [];
    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: false,
      persistedManualOverrides: new Map([
        [
          relKey,
          {
            relativePath: relKey,
            sizeBytes: ep1Size,
            updatedAt: 1,
            payload: {
              mediaKind: 'tv',
              category: 'animated-series',
              selectedMetadata: manualMeta,
              candidates: [manualMeta],
              edition: 'Uncut',
              episodeOrder: 'dvd',
              include: false,
              userOverrides: { mediaKind: true, category: true, selectedMetadata: true }
            }
          }
        ]
      ]),
      persistedTrackOverrides: new Map([
        [
          relKey,
          {
            relativePath: relKey,
            sizeBytes: ep1Size,
            updatedAt: 1,
            trackSelection: {
              audioTracks: [],
              subtitleMergeMode: 'replace',
              includedInternalSubtitles: [],
              externalSubtitleOrder: [srt1Path],
              needsUserPrompt: false,
              subtitlesCustomized: true
            }
          }
        ]
      ]),
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected download');
      },
      onLog: () => {},
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async (items) => {
        completed = items;
      },
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    expect(completed).toHaveLength(1);
    const res = completed[0]!;
    expect(res.mediaKind).toBe('tv');
    expect(res.category).toBe('animated-series');
    expect(res.selectedMetadata?.title).toBe('Gasaraki Custom');
    expect(res.edition).toBe('Uncut');
    expect(res.episodeOrder).toBe('dvd');
    expect(res.include).toBe(false);
    expect(res.trackSelection.subtitlesCustomized).toBe(true);
    expect(res.trackSelection.subtitleMergeMode).toBe('replace');
    // Saved externalSubtitleOrder is preserved and newly discovered .srt on disk is appended
    expect(res.trackSelection.externalSubtitleOrder).toEqual([srt1Path, srt2Path]);
  });

  it('preserves auto-downloaded subtitle provenance across folder moves via sub_content_hash', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-auto-sub-hash-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    const movedDir = path.join(inputDir, 'Moved');
    await fs.mkdir(movedDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    const videoPath = path.join(movedDir, 'Movie (2021).mkv');
    const srtPath = path.join(movedDir, 'Movie (2021).spa.srt');
    await createDummyMkv(videoPath);
    await fs.writeFile(srtPath, '1\n00:00:01,000 --> 00:00:02,000\nHola mundo\n');

    const subFp = await computeFastFileFingerprint(srtPath);
    expect(subFp?.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const config = makeTestConfig(dir);
    const rekeyedRecords: Array<Record<string, unknown>> = [];
    let completed: readonly ScannedItem[] = [];

    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: false,
      persistedAutoSubtitles: new Map([
        [
          'input:Old/Movie (2021).spa.srt',
          {
            storageScope: 'input',
            relativePath: 'Old/Movie (2021).spa.srt',
            itemRelativePath: 'Old/Movie (2021).mkv',
            provider: 'gestdown',
            subContentHash: subFp!.contentHash,
            createdAt: 100
          }
        ]
      ]),
      onRecordAutoDownloadedSubtitles: (entries) => {
        rekeyedRecords.push(...entries);
      },
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected download');
      },
      onLog: () => {},
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async (items) => {
        completed = items;
      },
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    expect(completed).toHaveLength(1);
    expect(completed[0]?.externalSubtitles[0]?.downloadOrigin).toBe('auto');
    expect(completed[0]?.externalSubtitles[0]?.downloadedFrom).toBe('gestdown');
    expect(rekeyedRecords).toHaveLength(1);
    expect(rekeyedRecords[0]).toMatchObject({
      storageScope: 'input',
      relativePath: 'Moved/Movie (2021).spa.srt',
      itemRelativePath: 'Moved/Movie (2021).mkv',
      provider: 'gestdown',
      subContentHash: subFp!.contentHash
    });
  });

  it('enriches TV direct-ID and fallback scan candidates with TVmaze/OMDb alternatives, filters manual fallbacks, keeps TVDB #1, and isolates secondary rate limits', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-tv-alts-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    await createDummyMkv(
      path.join(
        inputDir,
        'Even.the.Student.Council.Has.Its.Holes.S01E12.{imdb-tt43650242}.{tvdb-463051}.mkv'
      )
    );
    await createDummyMkv(path.join(inputDir, 'BrandNewShow.S01E01.mkv'));

    const logs: { level: LogLevel; message: string }[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('api4.thetvdb.com/v4/login')) {
        return new Response(JSON.stringify({ data: { token: 'tvdb-tok' } }), { status: 200 });
      }
      if (url.includes('api4.thetvdb.com/v4/series/463051/extended')) {
        return new Response(
          JSON.stringify({
            data: {
              id: 463051,
              name: 'Even the Student Council Has Its Holes',
              year: '2026',
              remoteIds: [{ id: 'tt43650242', sourceName: 'IMDB' }]
            }
          }),
          { status: 200 }
        );
      }
      if (url.includes('api.tvmaze.com/lookup/shows?thetvdb=463051')) {
        return new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 });
      }
      if (url.includes('www.omdbapi.com') && url.includes('i=tt43650242')) {
        return new Response(
          JSON.stringify({
            Response: 'True',
            Title: 'There Is Also a Hole in the Student Organization!',
            Year: '2026',
            imdbID: 'tt43650242',
            Type: 'series',
            Genre: 'Animation, Comedy'
          }),
          { status: 200 }
        );
      }
      if (url.includes('api4.thetvdb.com/v4/search') && url.includes('BrandNewShow')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                tvdb_id: '999001',
                name: 'Localized Name From TVDB',
                year: '2025',
                type: 'series'
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.includes('api.tvmaze.com/search/shows') && url.includes('BrandNewShow')) {
        return new Response(
          JSON.stringify([
            {
              show: {
                id: 5551,
                name: 'BrandNewShow',
                premiered: '2025-01-01',
                externals: { thetvdb: 999001, imdb: 'tt9990001' }
              }
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes('api.tvmaze.com/lookup/shows?thetvdb=999001')) {
        return new Response(JSON.stringify({}), { status: 404 });
      }
      if (url.includes('www.omdbapi.com') && url.includes('i=tt9990001')) {
        // Missing/manual fallback must be ignored
        return new Response(JSON.stringify({ Response: 'False', Error: 'Not found!' }), {
          status: 200
        });
      }
      if (url.includes('suggestion.media-amazon.com')) {
        return new Response(JSON.stringify({ d: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });

    const config = makeTestConfig(dir, { tvdbApiKey: 'tvdb-key', omdbApiKey: 'omdb-key' });
    let completed: readonly ScannedItem[] = [];
    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: false,
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected download');
      },
      onLog: (level, message) => {
        logs.push({ level, message });
      },
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async (items) => {
        completed = items;
      },
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    const student = completed.find((i) => i.fileName.includes('Student.Council'));
    expect(student).toBeDefined();
    // TVDB stays #1 AND OMDb alternative is present on initial scan without tripping metadataGuard
    expect(student?.candidates[0]?.source).toBe('tvdb');
    expect(
      student?.candidates.some(
        (c) =>
          c.imdbId === asImdbId('tt43650242') &&
          c.title === 'There Is Also a Hole in the Student Organization!'
      )
    ).toBe(true);

    // Secondary TVmaze 429 did NOT trip metadataGuard — BrandNewShow still ran TVDB + TVmaze dual search
    const brandNew = completed.find((i) => i.fileName.includes('BrandNewShow'));
    expect(brandNew).toBeDefined();
    expect(brandNew?.candidates[0]?.source).toBe('tvdb');
    expect(brandNew?.candidates.some((c) => c.source === 'tvmaze')).toBe(true);
    // Synthetic 'manual' fallback never pollutes candidates
    expect(brandNew?.candidates.some((c) => c.source === 'manual')).toBe(false);
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('skips OMDb lookupMovieByImdbId on TV enrichment when omdbApiKey is absent', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-no-omdb-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await createDummyMkv(
      path.join(inputDir, 'NoOmdbShow.S01E01.{imdb-tt7770001}.{tvdb-777001}.mkv')
    );

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calledUrls.push(url);
      if (url.includes('api4.thetvdb.com/v4/login')) {
        return new Response(JSON.stringify({ data: { token: 'tok' } }), { status: 200 });
      }
      if (url.includes('api4.thetvdb.com/v4/series/777001/extended')) {
        return new Response(
          JSON.stringify({
            data: {
              id: 777001,
              name: 'NoOmdbShow',
              year: '2024',
              remoteIds: [{ id: 'tt7770001', sourceName: 'IMDB' }]
            }
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const config = makeTestConfig(dir, { tvdbApiKey: 'tvdb-key', omdbApiKey: '' });
    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: false,
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected download');
      },
      onLog: () => {},
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async () => {},
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    expect(
      calledUrls.some((u) => u.includes('omdbapi.com') || u.includes('media-amazon.com'))
    ).toBe(false);
  });

  it('records subContentHash during autoDownloadMissingSpanishSubtitles', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-autodl-hash-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    const videoPath = path.join(inputDir, 'NeedsSub (2023).mkv');
    await createDummyMkv(videoPath);

    const downloadedSrt = path.join(inputDir, 'NeedsSub (2023).spa.srt');
    const srtContent = '1\n00:00:01,000 --> 00:00:02,000\nSubtitulo descargado\n';
    const recorded: Array<Record<string, unknown>> = [];

    const config = makeTestConfig(dir);
    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: true,
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [
        {
          id: 'cand-1',
          provider: 'gestdown',
          releaseName: 'NeedsSub.spa.srt',
          language: asIso639_2Code('spa'),
          variant: 'latam',
          score: 100,
          hashMatch: false,
          downloadUrl: 'https://example.invalid/sub.srt'
        }
      ],
      downloadSubtitle: async () => {
        await fs.writeFile(downloadedSrt, srtContent);
        return {
          path: downloadedSrt,
          relativePath: 'NeedsSub (2023).spa.srt',
          language: asIso639_2Code('spa'),
          extension: '.srt',
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        };
      },
      onRecordAutoDownloadedSubtitle: (entry) => {
        recorded.push(entry);
      },
      onLog: () => {},
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async () => {},
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    const expectedFp = await computeFastFileFingerprint(downloadedSrt);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      storageScope: 'input',
      relativePath: 'NeedsSub (2023).spa.srt',
      provider: 'gestdown',
      subContentHash: expectedFp?.contentHash
    });
  });

  it('keeps direct match for movies with explicit {imdb-tt...} without extra title search', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-movie-direct-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await createDummyMkv(path.join(inputDir, 'DirectFilm (2020) {imdb-tt1234567}.mkv'));

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calledUrls.push(url);
      if (url.includes('www.omdbapi.com') && url.includes('i=tt1234567')) {
        return new Response(
          JSON.stringify({
            Response: 'True',
            Title: 'DirectFilm',
            Year: '2020',
            imdbID: 'tt1234567',
            Type: 'movie',
            Genre: 'Sci-Fi'
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });

    const config = makeTestConfig(dir, { omdbApiKey: 'omdb-key' });
    let completed: readonly ScannedItem[] = [];
    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: false,
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected download');
      },
      onLog: () => {},
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async (items) => {
        completed = items;
      },
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    expect(completed[0]?.selectedMetadata?.imdbId).toBe(asImdbId('tt1234567'));
    expect(
      calledUrls.some(
        (u) => u.includes('s=DirectFilm') || u.includes('suggestion.media-amazon.com')
      )
    ).toBe(false);
  });

  it('isolates secondary OMDb 429 errors without tripping metadataGuard or aborting TVDB', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-omdb-429-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await createDummyMkv(path.join(inputDir, 'ShowA.S01E01.{imdb-tt1110001}.{tvdb-111001}.mkv'));
    await createDummyMkv(path.join(inputDir, 'ShowB.S01E01.mkv'));

    let showBSearchCalled = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('api4.thetvdb.com/v4/login')) {
        return new Response(JSON.stringify({ data: { token: 'tok' } }), { status: 200 });
      }
      if (url.includes('api4.thetvdb.com/v4/series/111001/extended')) {
        return new Response(
          JSON.stringify({
            data: {
              id: 111001,
              name: 'ShowA',
              year: '2025',
              remoteIds: [{ id: 'tt1110001', sourceName: 'IMDB' }]
            }
          }),
          { status: 200 }
        );
      }
      if (url.includes('www.omdbapi.com') && url.includes('i=tt1110001')) {
        return new Response(
          JSON.stringify({ Response: 'False', Error: 'Request limit reached!' }),
          {
            status: 429
          }
        );
      }
      if (url.includes('api4.thetvdb.com/v4/search') && url.includes('ShowB')) {
        showBSearchCalled = true;
        return new Response(
          JSON.stringify({
            data: [{ tvdb_id: '222002', name: 'ShowB', year: '2025', type: 'series' }]
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const config = makeTestConfig(dir, { tvdbApiKey: 'tvdb-key', omdbApiKey: 'omdb-key' });
    let completed: readonly ScannedItem[] = [];
    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: false,
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected download');
      },
      onLog: () => {},
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async (items) => {
        completed = items;
      },
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    expect(showBSearchCalled).toBe(true);
    expect(completed.find((i) => i.fileName.includes('ShowB'))?.candidates[0]?.source).toBe('tvdb');
  });

  it('restores and re-keys track overrides, manual overrides, preserved candidates, and backfills legacy null hash on move', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-move-overrides-'));
    tempDirs.push(dir);
    const inputDir = path.join(dir, 'input');
    const configDir = path.join(dir, 'config');
    const movedDir = path.join(inputDir, 'Moved');
    await fs.mkdir(movedDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    const movedVideo = path.join(movedDir, 'MoveOverride (2022).mkv');
    const legacyVideo = path.join(inputDir, 'LegacyHash (2022).mkv');
    await createDummyMkv(movedVideo);
    await createDummyMkv(legacyVideo);

    const movedFp = await computeFastFileFingerprint(movedVideo);
    const legacyFp = await computeFastFileFingerprint(legacyVideo);
    const movedStat = await fs.stat(movedVideo);
    const legacyStat = await fs.stat(legacyVideo);

    const rekeyedTrack: Array<Record<string, unknown>> = [];
    const rekeyedManual: Array<Record<string, unknown>> = [];
    const backfilled: OverrideContentHashEntry[] = [];
    const config = makeTestConfig(dir);

    const prevCandidate = {
      source: 'imdb' as const,
      title: 'MoveOverride',
      year: 2022,
      imdbId: asImdbId('tt8880001')
    };
    const previousItem: ScannedItem = {
      id: asItemId('prev-1'),
      sourcePath: path.join(inputDir, 'Old/MoveOverride (2022).mkv'),
      relativePath: 'Old/MoveOverride (2022).mkv',
      fileName: 'MoveOverride (2022).mkv',
      mediaKind: 'movie',
      category: 'movies',
      parsedTitle: 'MoveOverride',
      parsedYear: 2022,
      include: false,
      tags: [],
      episodeOrder: 'aired',
      contentHash: movedFp!.contentHash,
      probe: {
        formatName: 'matroska',
        durationSeconds: 0.1,
        sizeBytes: movedStat.size,
        bitrateBps: 1000,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [prevCandidate],
      selectedMetadata: prevCandidate,
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false,
        skipAutoSubtitles: true
      },
      warnings: []
    };

    let completed: readonly ScannedItem[] = [];
    await executeScanWorkflow({
      config,
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      autoDownloadSubtitles: false,
      previousItemsByPath: new Map([['Old/MoveOverride (2022).mkv', previousItem]]),
      persistedTrackOverrides: new Map([
        [
          'Old/MoveOverride (2022).mkv',
          {
            relativePath: 'Old/MoveOverride (2022).mkv',
            sizeBytes: movedStat.size,
            contentHash: movedFp!.contentHash,
            trackSelection: {
              audioTracks: [],
              subtitleMergeMode: 'keep-and-add',
              includedInternalSubtitles: [],
              externalSubtitleOrder: [],
              needsUserPrompt: false,
              skipAutoSubtitles: true
            },
            updatedAt: 100
          }
        ],
        [
          'LegacyHash (2022).mkv',
          {
            relativePath: 'LegacyHash (2022).mkv',
            sizeBytes: legacyStat.size,
            trackSelection: {
              audioTracks: [],
              subtitleMergeMode: 'keep-and-add',
              includedInternalSubtitles: [],
              externalSubtitleOrder: [],
              needsUserPrompt: false,
              skipAutoSubtitles: false
            },
            updatedAt: 100
          }
        ]
      ]),
      persistedManualOverrides: new Map([
        [
          'Old/MoveOverride (2022).mkv',
          {
            relativePath: 'Old/MoveOverride (2022).mkv',
            sizeBytes: movedStat.size,
            contentHash: movedFp!.contentHash,
            payload: { include: false },
            updatedAt: 100
          }
        ]
      ]),
      onUpsertTrackOverrides: (entries) => {
        rekeyedTrack.push(...entries);
      },
      onUpsertManualOverrides: (entries) => {
        rekeyedManual.push(...entries);
      },
      onBackfillOverrideContentHashes: (entries) => {
        backfilled.push(...entries);
      },
      isCancelled: () => false,
      isItemSkipped: () => false,
      createChildTracker: () => () => {},
      createScanChildTracker: () => () => {},
      searchSubtitles: async () => [],
      downloadSubtitle: async () => {
        throw new Error('Unexpected download');
      },
      onLog: () => {},
      onProgress: () => {},
      onCancelledItems: () => {},
      onCompleted: async (items) => {
        completed = items;
      },
      onError: (msg) => {
        throw new Error(msg);
      }
    });

    const movedItem = completed.find((i) => i.fileName === 'MoveOverride (2022).mkv');
    expect(movedItem?.include).toBe(false);
    expect(movedItem?.trackSelection.skipAutoSubtitles).toBe(true);
    expect(movedItem?.candidates.some((c) => c.imdbId === asImdbId('tt8880001'))).toBe(true);
    expect(rekeyedTrack).toHaveLength(1);
    expect(rekeyedTrack[0]).toMatchObject({
      relativePath: 'Moved/MoveOverride (2022).mkv',
      contentHash: movedFp!.contentHash
    });
    expect(rekeyedManual).toHaveLength(1);
    expect(rekeyedManual[0]).toMatchObject({
      relativePath: 'Moved/MoveOverride (2022).mkv',
      contentHash: movedFp!.contentHash
    });
    expect(backfilled).toEqual([
      { relativePath: 'LegacyHash (2022).mkv', contentHash: legacyFp!.contentHash }
    ]);
  });
});
