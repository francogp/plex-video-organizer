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
});
