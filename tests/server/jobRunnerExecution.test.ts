import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  asClientId,
  asImdbId,
  asIso639_2Code,
  asItemId,
  asJobId,
  asTvdbId,
  type MediaProbeSummary,
  type ScannedItem,
  type SseProgressEvent
} from '../../src/domain/types.ts';
import { loadConfig } from '../../src/server/config.ts';
import {
  buildIdleEtaSimulationSnapshot,
  executeMoveJob
} from '../../src/server/services/jobExecutionService.ts';

const MOCK_PROBE: MediaProbeSummary = {
  formatName: 'matroska',
  durationSeconds: 120,
  sizeBytes: 1_000_000,
  bitrateBps: 2_000_000,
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
};

vi.mock('../../src/server/services/media/ffmpegRunner.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/server/services/media/ffmpegRunner.ts')>();
  return {
    ...actual,
    probeMedia: vi.fn(async () => MOCK_PROBE),
    analyzeAudioVolume: vi.fn(async () => ({
      streamOrder: 0,
      meanVolumeDb: -24,
      maxVolumeDb: -5,
      suggestion: 'loudnorm',
      recommendedGainDb: 4
    })),
    measureLoudnormPass1: vi.fn(
      async (
        _path: string,
        _stream: number,
        _downmix: boolean,
        _dur?: number,
        onProgress?: (update: { readonly percent: number; readonly etaSeconds?: number }) => void
      ) => {
        onProgress?.({ percent: 50, etaSeconds: 10 });
        return {
          inputI: '-24.0',
          inputTp: '-5.0',
          inputLra: '8.0',
          inputThresh: '-34.0',
          targetOffset: '0.5'
        };
      }
    ),
    runFfmpegRemux: vi.fn(
      async (
        args: readonly string[],
        _dur: number,
        onProgress: (percent: number, etaSeconds?: number) => void
      ) => {
        const outPath = args.at(-1)!;
        await fs.writeFile(outPath, 'remuxed-mkv');
        onProgress(50, 5);
        onProgress(100, 0);
      }
    )
  };
});

vi.mock('../../src/server/services/metadata/imdbClient.ts', () => ({
  searchMovies: vi.fn(async (query?: string, year?: number) => [
    { title: query || 'Arrival', year: year ?? 2016, imdbId: 'tt2543164', source: 'imdb' }
  ]),
  lookupMovieByImdbId: vi.fn(async () => ({
    title: 'Arrival',
    year: 2016,
    imdbId: 'tt2543164',
    source: 'omdb'
  }))
}));

vi.mock('../../src/server/services/metadata/tvdbClient.ts', () => ({
  searchTvShows: vi.fn(async () => [
    { title: 'Dark', year: 2017, tvdbId: '334824', source: 'tvdb' }
  ]),
  lookupSeriesByTvdbId: vi.fn(async () => undefined),
  lookupSeriesByImdbId: vi.fn(async () => undefined),
  lookupSeriesByTvmazeId: vi.fn(async () => undefined),
  fetchEpisodeTitleMap: vi.fn(async () => new Map([['1:1', 'Secrets']]))
}));

import { JobRunner } from '../../src/server/services/jobRunner.ts';

describe('JobRunner execution pipeline', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('scans movie + TV show, patches metadata, searches, runs preflight, and completes remux+move job', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-exec-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputMovies = path.join(tmpDir, 'movies');
    const outputTv = path.join(tmpDir, 'tv');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(path.join(inputDir, 'Arrival (2016)'), { recursive: true });
    await fs.mkdir(path.join(inputDir, 'Dune (2021)'), { recursive: true });
    await fs.mkdir(path.join(inputDir, 'Dark', 'Season 01'), { recursive: true });
    await fs.mkdir(outputMovies, { recursive: true });
    await fs.mkdir(outputTv, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    await fs.writeFile(path.join(inputDir, 'Arrival (2016)', 'Arrival.2016.mkv'), 'movie-bytes');
    await fs.writeFile(path.join(inputDir, 'Dune (2021)', 'Dune.2021.mkv'), 'dune-bytes');
    await fs.writeFile(
      path.join(inputDir, 'Arrival (2016)', 'Arrival.2016.es.srt'),
      '1\n00:00:01,000 --> 00:00:02,000\nHola\n'
    );
    await fs.writeFile(path.join(inputDir, 'Dark', 'Season 01', 'Dark.S01E01.mkv'), 'tv-bytes');

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputMovies,
      OUTPUT_DOCUMENTARIES_DIR: outputMovies,
      OUTPUT_ANIMATED_MOVIES_DIR: outputMovies,
      OUTPUT_TV_SHOWS_DIR: outputTv,
      OUTPUT_ANIMATED_SERIES_DIR: outputTv
    });

    const runner = new JobRunner(cfg);
    await runner.init();

    const events: string[] = [];
    const progressEvents: SseProgressEvent[] = [];
    const unsub = runner.subscribe({
      send(evt, data) {
        events.push(evt);
        if (evt === 'progress') {
          progressEvents.push(data as SseProgressEvent);
        }
      }
    });

    const clientId = asClientId('exec:1');
    runner.startScan(clientId);

    // Wait for async #executeScan to settle to READY
    for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(runner.getState().phase).toBe('READY');
    expect(runner.getState().items).toHaveLength(3);

    const tvItem = runner.getState().items.find((i) => i.mediaKind === 'tv')!;
    const ignoredItem = runner.getState().items.find((i) => i.fileName.includes('Dune'))!;
    expect(tvItem.episode?.episodeTitle).toBe('Secrets');

    // Search metadata branches
    await expect(
      runner.searchMetadata(clientId, {
        query: 'tt2543164',
        kind: 'movie',
        imdbId: 'tt2543164'
      })
    ).resolves.toHaveLength(1);
    await expect(
      runner.searchMetadata(clientId, { query: 'Arrival', kind: 'movie' })
    ).resolves.toHaveLength(1);
    await expect(
      runner.searchMetadata(clientId, { query: 'Dark', kind: 'tv' })
    ).resolves.toHaveLength(1);

    // Patch TV item order + audio normalization, and exclude ignoredItem (include: false)
    let patched = await runner.patchItem(clientId, runner.getState().revision, ignoredItem.id, {
      include: false
    });
    patched = await runner.patchItem(clientId, patched.revision, tvItem.id, {
      episodeOrder: 'dvd',
      selectedMetadata: tvItem.selectedMetadata,
      audioNormalization: { mode: 'loudnorm', codec: 'auto', downmixStereo: false }
    });
    const arrivalItem = runner.getState().items.find((i) => i.fileName.includes('Arrival'));
    if (arrivalItem && arrivalItem.externalSubtitles.length > 0) {
      const ignoredRes = await runner.setItemSubtitleSyncIgnored(
        clientId,
        patched.revision,
        arrivalItem.id,
        true
      );
      patched = ignoredRes.state;
    }

    // Preflight & startJob
    const report = await runner.preflight(clientId, patched.revision);
    expect(report.ok).toBe(true);

    await runner.startJob(clientId, report.revision, {});
    for (let i = 0; i < 50 && runner.getState().phase !== 'IDLE'; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(runner.getState().phase).toBe('IDLE');
    expect(runner.getState().items.map((i) => i.id)).toEqual([ignoredItem.id]);
    expect(events).toContain('progress');
    expect(events).toContain('log');
    expect(
      progressEvents.some(
        (evt) =>
          (evt.stageLabel?.startsWith('Analyzing audio') ||
            (evt.activeGroups?.some((g) => g.groupId === 'audio') ?? false)) &&
          evt.activeTasks.length > 0 &&
          evt.activeTasks.every((task) => typeof task.slot === 'number' && task.fileName.length > 0)
      )
    ).toBe(true);
    expect(
      progressEvents.some(
        (evt) =>
          evt.stageLabel?.startsWith('Fetching metadata') &&
          evt.activeTasks.length === 1 &&
          evt.activeTasks[0]?.slot === 0
      )
    ).toBe(true);
    expect(
      progressEvents.some(
        (evt) =>
          evt.stageLabel?.startsWith('Loudnorm Pass 1/2') &&
          evt.activeTasks.some(
            (task) => task.fileName.includes('audio #1 (eng)') && task.percent === 50
          )
      )
    ).toBe(true);
    expect(
      progressEvents.some((evt) => evt.stageLabel === 'Cleanup' || evt.stageLabel === 'Cleaning up')
    ).toBe(true);
    expect(
      progressEvents.some((evt) => evt.stageLabel === 'Cleaning up' && evt.activeTasks.length === 1)
    ).toBe(true);

    unsub();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('handles PREFLIGHT_BLOCKED conflicts, unresolved conflict error, overwrite, and remux failure', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-exec-err-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputMovies = path.join(tmpDir, 'movies');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(path.join(inputDir, 'sub1'), { recursive: true });
    await fs.mkdir(path.join(inputDir, 'sub2'), { recursive: true });
    await fs.mkdir(outputMovies, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    await fs.writeFile(path.join(inputDir, 'sub1', 'Arrival (2016).mkv'), 'movie-bytes-1');
    await fs.writeFile(path.join(inputDir, 'sub2', 'Arrival (2016).mkv'), 'movie-bytes-2');

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputMovies,
      OUTPUT_DOCUMENTARIES_DIR: outputMovies,
      OUTPUT_ANIMATED_MOVIES_DIR: outputMovies,
      OUTPUT_TV_SHOWS_DIR: outputMovies,
      OUTPUT_ANIMATED_SERIES_DIR: outputMovies
    });

    const runner = new JobRunner(cfg);
    await runner.init();
    const clientId = asClientId('exec2:1');
    runner.startScan(clientId);
    for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const report = await runner.preflight(clientId, runner.getState().revision);
    expect(report.ok).toBe(false);
    expect(report.conflicts.length).toBeGreaterThanOrEqual(1);
    expect(runner.getState().phase).toBe('PREFLIGHT_BLOCKED');

    // Unresolved conflict throws
    await expect(runner.startJob(clientId, report.revision, {})).rejects.toThrow(
      'Unresolved conflict'
    );

    // Make ffmpeg fail on all 3 attempts to exercise ERROR path
    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.mocked(ffmpegMod.runFfmpegRemux)
      .mockRejectedValueOnce(new Error('ffmpeg crashed'))
      .mockRejectedValueOnce(new Error('ffmpeg crashed again'))
      .mockRejectedValueOnce(new Error('ffmpeg crashed third time'));

    const resolutions: Record<string, 'overwrite' | 'ignore'> = {};
    for (const c of report.conflicts) {
      resolutions[c.itemId] = Object.keys(resolutions).length === 0 ? 'overwrite' : 'ignore';
    }
    await runner.startJob(clientId, report.revision, resolutions);
    for (let i = 0; i < 40 && runner.getState().phase !== 'ERROR'; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(runner.getState().phase).toBe('ERROR');

    await runner.unlock(clientId, false);
    expect(runner.getState().phase).toBe('IDLE');
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('populates queue with completed items when scan is cancelled via unlock', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-cancel-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Movie.One.2020.mkv'), 'a');
    await fs.writeFile(path.join(inputDir, 'Movie.Two.2021.mkv'), 'b');

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    let releaseSecond!: () => void;
    const secondWait = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let callCount = 0;
    vi.mocked(ffmpegMod.analyzeAudioVolume).mockImplementation(async () => {
      callCount += 1;
      if (callCount > 1) {
        await secondWait;
      }
      return {
        streamOrder: 0,
        meanVolumeDb: -20,
        maxVolumeDb: -2,
        suggestion: 'ok',
        recommendedGainDb: 0
      };
    });

    const { JobRunner } = await import('../../src/server/services/jobRunner.ts');
    const runner = new JobRunner(
      loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_DOCUMENTARIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir
      })
    );
    await runner.init();

    const clientId = asClientId('c1:t1');
    runner.startScan(clientId);
    for (
      let i = 0;
      i < 40 &&
      (!(runner.getState().activeJob?.stageLabel?.startsWith('Analyzing audio') ?? false) ||
        (runner.getState().activeJob?.completedItems ?? 0) < 1);
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const unlockPromise = runner.unlock(clientId, false);
    releaseSecond();
    const state = await unlockPromise;

    expect(state.phase).toBe('READY');
    expect(state.items.length).toBeGreaterThanOrEqual(1);
    expect(state.activeJob).toBeNull();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('keeps unprocessed items and removes completed items when processing job is cancelled via unlock', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-job-cancel-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Arrival.2016.mkv'), 'a');
    await fs.writeFile(path.join(inputDir, 'Dark.S01E01.mkv'), 'b');

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.mocked(ffmpegMod.analyzeAudioVolume).mockResolvedValue({
      streamOrder: 0,
      meanVolumeDb: -20,
      maxVolumeDb: -2,
      suggestion: 'ok',
      recommendedGainDb: 0
    });

    let releaseSecondRemux!: () => void;
    const secondRemuxWait = new Promise<void>((resolve) => {
      releaseSecondRemux = resolve;
    });
    let remuxCount = 0;
    vi.mocked(ffmpegMod.runFfmpegRemux).mockImplementation(async (args, _dur, onProgress) => {
      remuxCount += 1;
      const outPath = args.at(-1)!;
      if (remuxCount > 1) {
        await secondRemuxWait;
      }
      await fs.writeFile(outPath, 'remuxed');
      onProgress(100, 0);
    });

    const { JobRunner } = await import('../../src/server/services/jobRunner.ts');
    const runner = new JobRunner(
      loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_DOCUMENTARIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir
      })
    );
    await runner.init();

    const clientId = asClientId('c1:t1');
    runner.startScan(clientId);
    for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(runner.getState().items).toHaveLength(2);

    const preflight = await runner.preflight(clientId, runner.getState().revision);
    await runner.startJob(clientId, preflight.revision, {});

    for (let i = 0; i < 40 && (runner.getState().activeJob?.completedItems ?? 0) < 1; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const unlockPromise = runner.unlock(clientId, false);
    releaseSecondRemux();
    const state = await unlockPromise;

    expect(state.phase).toBe('READY');
    expect(state.items).toHaveLength(1);
    expect(state.activeJob).toBeNull();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('finishes in-flight task and refreshes READY queue with pending items when requestDrain is called', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-job-drain-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Arrival.2016.mkv'), 'a');
    await fs.writeFile(path.join(inputDir, 'Dark.S01E01.mkv'), 'b');
    await fs.writeFile(path.join(inputDir, 'Dark.S01E02.mkv'), 'c');

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.mocked(ffmpegMod.analyzeAudioVolume).mockResolvedValue({
      streamOrder: 0,
      meanVolumeDb: -20,
      maxVolumeDb: -2,
      suggestion: 'ok',
      recommendedGainDb: 0
    });

    let remuxStarted!: () => void;
    const remuxStartedPromise = new Promise<void>((resolve) => {
      remuxStarted = resolve;
    });
    let releaseInFlight!: () => void;
    const inFlightWait = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    vi.mocked(ffmpegMod.runFfmpegRemux).mockImplementation(async (args, _dur, onProgress) => {
      remuxStarted();
      await inFlightWait;
      await fs.writeFile(args.at(-1)!, 'remuxed');
      onProgress(100, 0);
    });

    const { JobRunner } = await import('../../src/server/services/jobRunner.ts');
    const runner = new JobRunner(
      loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_DOCUMENTARIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir
      })
    );
    await runner.init();

    const clientId = asClientId('c1:drain');
    try {
      runner.startScan(clientId);
      for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(runner.getState().items).toHaveLength(3);

      const preflight = await runner.preflight(clientId, runner.getState().revision);
      const resolutions: Record<string, 'overwrite'> = {};
      for (const conflict of preflight.conflicts) {
        resolutions[conflict.itemId] = 'overwrite';
      }
      await runner.startJob(clientId, preflight.revision, resolutions);

      await remuxStartedPromise;

      const drainingState = runner.requestDrain(clientId);
      expect(drainingState.activeJob?.drainRequested).toBe(true);

      releaseInFlight();
      for (let i = 0; i < 60 && runner.getState().phase === 'PROCESSING'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const finalState = runner.getState();
      expect(finalState.phase).toBe('READY');
      expect(finalState.activeJob).toBeNull();
      expect(finalState.items.length).toBeGreaterThan(0);
      expect(finalState.items.length).toBeLessThan(3);
    } finally {
      releaseInFlight();
      await runner.unlock(clientId, true).catch(() => undefined);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-classifies animated metadata to animated libraries and reclassifies when normal metadata is selected', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-animated-cat-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Anime.Show.S01E01.mkv'), 'a');

    const tvdbMod = await import('../../src/server/services/metadata/tvdbClient.ts');
    vi.mocked(tvdbMod.searchTvShows).mockResolvedValueOnce([
      {
        title: 'Anime Show',
        year: 2026,
        tvdbId: asTvdbId('463051'),
        isAnimated: true,
        source: 'tvmaze'
      }
    ]);

    const { JobRunner } = await import('../../src/server/services/jobRunner.ts');
    const runner = new JobRunner(
      loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_DOCUMENTARIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir
      })
    );
    await runner.init();

    const clientId = asClientId('c1:t1');
    runner.startScan(clientId);
    for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const scannedItem = runner.getState().items[0]!;
    expect(scannedItem.category).toBe('animated-series');

    const patchedNormal = await runner.patchItem(
      clientId,
      runner.getState().revision,
      scannedItem.id,
      {
        selectedMetadata: {
          title: 'Live Action Show',
          year: 2026,
          tvdbId: asTvdbId('999'),
          source: 'tvmaze'
        }
      }
    );
    expect(patchedNormal.items[0]?.category).toBe('tv-shows');

    const patchedAnimatedMovie = await runner.patchItem(
      clientId,
      patchedNormal.revision,
      scannedItem.id,
      {
        mediaKind: 'movie',
        selectedMetadata: {
          title: 'Animated Film',
          year: 2025,
          isAnimated: true,
          source: 'omdb'
        }
      }
    );
    expect(patchedAnimatedMovie.items[0]?.category).toBe('animated-movies');
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('emits slot-indexed activeTasks for parallel audio tracks during Loudnorm Pass 1/2', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-loudnorm-slots-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputMovies = path.join(tmpDir, 'movies');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputMovies, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Dual.Audio.2024.mkv'), 'dual-audio-movie');

    const dualProbe: MediaProbeSummary = {
      ...MOCK_PROBE,
      audioStreams: [
        {
          index: 1,
          streamOrder: 0,
          codecName: 'aac',
          language: asIso639_2Code('eng'),
          channels: 2,
          isDefault: true
        },
        {
          index: 2,
          streamOrder: 1,
          codecName: 'aac',
          language: asIso639_2Code('spa'),
          channels: 2,
          isDefault: false
        }
      ]
    };

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.mocked(ffmpegMod.probeMedia).mockResolvedValue(dualProbe);
    const expectedConcurrency = Math.min(2, Math.max(1, os.cpus().length));
    const releases: (() => void)[] = [];
    vi.mocked(ffmpegMod.measureLoudnormPass1).mockImplementation(
      async (_path, _stream, _downmix, _dur, onProgress) => {
        onProgress?.({ percent: 40, etaSeconds: 8 });
        if (expectedConcurrency > 1) {
          await new Promise<void>((resolve) => {
            releases.push(resolve);
            if (releases.length === expectedConcurrency) {
              queueMicrotask(() => {
                for (const release of releases.splice(0)) {
                  release();
                }
              });
            }
          });
        }
        return {
          inputI: '-24.0',
          inputTp: '-5.0',
          inputLra: '8.0',
          inputThresh: '-34.0',
          targetOffset: '0.5'
        };
      }
    );

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputMovies,
      OUTPUT_DOCUMENTARIES_DIR: outputMovies,
      OUTPUT_ANIMATED_MOVIES_DIR: outputMovies,
      OUTPUT_TV_SHOWS_DIR: outputMovies,
      OUTPUT_ANIMATED_SERIES_DIR: outputMovies
    });

    const runner = new JobRunner(cfg);
    await runner.init();
    const progressEvents: SseProgressEvent[] = [];
    const unsub = runner.subscribe({
      send(evt, data) {
        if (evt === 'progress') {
          progressEvents.push(data as SseProgressEvent);
        }
      }
    });

    const clientId = asClientId('loudnorm:1');
    runner.startScan(clientId);
    for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const scannedItem = runner.getState().items[0]!;
    const patched = await runner.patchItem(clientId, runner.getState().revision, scannedItem.id, {
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true },
          { streamOrder: 1, include: true, language: asIso639_2Code('spa'), isDefault: false }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false,
        audioNormalization: { mode: 'loudnorm', codec: 'auto', downmixStereo: false }
      }
    });

    const report = await runner.preflight(clientId, patched.revision);
    await runner.startJob(clientId, report.revision, {});
    for (let i = 0; i < 50 && runner.getState().phase !== 'IDLE'; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const loudnormEvents = progressEvents.filter((e) =>
      e.stageLabel?.startsWith('Loudnorm Pass 1/2')
    );
    expect(loudnormEvents.length).toBeGreaterThan(0);
    const peakEvent = loudnormEvents.find((e) => e.activeTasks.length === expectedConcurrency);
    expect(peakEvent).toBeDefined();
    expect(peakEvent?.activeTasks.some((t) => t.fileName.includes('audio #1 (eng)'))).toBe(true);
    if (expectedConcurrency > 1) {
      expect(peakEvent?.activeTasks.some((t) => t.fileName.includes('audio #2 (spa)'))).toBe(true);
    }

    unsub();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('unifies episodes sharing tvdbId to tvdb title and returns all provider options sorted by media kind', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-unify-tvdb-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Title A.2026.s01e05.mkv'), 'a');
    await fs.writeFile(path.join(inputDir, 'Title B.2026.s01e06.mkv'), 'b');

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.mocked(ffmpegMod.analyzeAudioVolume).mockResolvedValue({
      streamOrder: 0,
      meanVolumeDb: -20,
      maxVolumeDb: -2,
      suggestion: 'ok',
      recommendedGainDb: 0
    });

    const tvdbMod = await import('../../src/server/services/metadata/tvdbClient.ts');
    vi.mocked(tvdbMod.searchTvShows).mockImplementation(async (query) => {
      if (query.toLowerCase().includes('title a')) {
        return [
          {
            title: 'Title B',
            year: 2026,
            tvdbId: asTvdbId('463051'),
            source: 'tvmaze',
            isAnimated: true
          }
        ];
      }
      return [
        {
          title: 'Title A',
          year: 2026,
          tvdbId: asTvdbId('463051'),
          source: 'tvdb'
        }
      ];
    });
    vi.mocked(tvdbMod.lookupSeriesByTvdbId).mockImplementation(async (_id, key) =>
      key
        ? { title: 'Title A', year: 2026, tvdbId: asTvdbId('463051'), source: 'tvdb' }
        : { title: 'Title B', year: 2026, tvdbId: asTvdbId('463051'), source: 'tvmaze' }
    );

    const { JobRunner } = await import('../../src/server/services/jobRunner.ts');
    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputDir,
      OUTPUT_DOCUMENTARIES_DIR: outputDir,
      OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
      OUTPUT_TV_SHOWS_DIR: outputDir,
      OUTPUT_ANIMATED_SERIES_DIR: outputDir,
      TVDB_API_KEY: 'tvdb-key'
    });
    const runner = new JobRunner(cfg);
    await runner.init();

    const clientId = asClientId('c1:unify');
    runner.startScan(clientId);
    for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const items = runner.getState().items;
    expect(items).toHaveLength(2);
    expect(items[0]?.selectedMetadata?.title).toBe('Title A');
    expect(items[1]?.selectedMetadata?.title).toBe('Title A');
    expect(items[0]?.candidates.map((c) => c.title)).toContain('Title B');
    expect(items[1]?.candidates.map((c) => c.title)).toContain('Title B');

    const { searchMetadataCatalog } =
      await import('../../src/server/services/scanMetadataService.ts');
    const catalogResults = await searchMetadataCatalog(cfg, ['eng'], {
      query: 'Title A',
      kind: 'tv',
      tvdbId: '463051'
    });
    expect(catalogResults.map((c) => `${c.source}:${c.title}`)).toEqual([
      'tvdb:Title A',
      'tvmaze:Title B'
    ]);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('preserves user-selected audioNormalization options across rescan', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-rescan-audio-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    const outputDir = path.join(tmpDir, 'output');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Movie (2024).mkv'), 'v');

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputDir,
      OUTPUT_DOCUMENTARIES_DIR: outputDir,
      OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
      OUTPUT_TV_SHOWS_DIR: outputDir,
      OUTPUT_ANIMATED_SERIES_DIR: outputDir
    });

    const runner = new JobRunner(cfg);
    await runner.init();

    const clientId = asClientId('c1:rescan');
    runner.startScan(clientId);
    for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const firstState = runner.getState();
    const firstItem = firstState.items[0]!;
    await runner.patchItem(clientId, firstState.revision, firstItem.id, {
      audioNormalization: { mode: 'loudnorm', codec: 'aac', downmixStereo: true }
    });

    runner.startScan(clientId);
    for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const rescanned = runner.getState().items[0]!;
    expect(rescanned.trackSelection.audioNormalization).toEqual({
      mode: 'loudnorm',
      codec: 'aac',
      downmixStereo: true
    });

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('ranks TV candidates by parsedYear and falls back to file title and word trimming', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-meta-fallback-'));
    try {
      const inputDir = path.join(tmpDir, 'input');
      const configDir = path.join(tmpDir, 'config');
      const outputDir = path.join(tmpDir, 'output');
      await fs.mkdir(path.join(inputDir, 'Foundation.2021.S02'), { recursive: true });
      await fs.mkdir(path.join(inputDir, 'Weird.Pack.Noise'), { recursive: true });
      await fs.mkdir(path.join(inputDir, 'Alpha.Beta.Extra'), { recursive: true });
      await fs.mkdir(configDir, { recursive: true });
      await fs.mkdir(outputDir, { recursive: true });
      await fs.writeFile(
        path.join(inputDir, 'Foundation.2021.S02', 'Foundation.2021.S02E08.mkv'),
        'v'
      );
      await fs.writeFile(path.join(inputDir, 'Weird.Pack.Noise', 'Weird.S01E01.mkv'), 'v');
      await fs.writeFile(
        path.join(inputDir, 'Alpha.Beta.Extra', 'Alpha.Beta.Extra.S01E01.mkv'),
        'v'
      );

      const tvdbMod = await import('../../src/server/services/metadata/tvdbClient.ts');
      vi.mocked(tvdbMod.searchTvShows).mockImplementation(async (query) => {
        if (query === 'Foundation') {
          return [
            { title: 'Foundation', year: 2011, tvdbId: asTvdbId('248041'), source: 'tvdb' },
            { title: 'Foundation', year: 2021, tvdbId: asTvdbId('366972'), source: 'tvdb' }
          ];
        }
        if (query === 'Weird') {
          return [{ title: 'Weird', year: 2024, tvdbId: asTvdbId('999001'), source: 'tvdb' }];
        }
        if (query === 'Alpha Beta') {
          return [{ title: 'Alpha Beta', year: 2025, tvdbId: asTvdbId('999002'), source: 'tvdb' }];
        }
        return [];
      });

      const { JobRunner } = await import('../../src/server/services/jobRunner.ts');

      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_DOCUMENTARIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir,
        TVDB_API_KEY: 'tvdb-key'
      });
      const runner = new JobRunner(cfg);
      await runner.init();

      const clientId = asClientId('c1:fallback');
      runner.startScan(clientId);
      for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const items = runner.getState().items;
      const foundationItem = items.find((item) => item.fileName.includes('Foundation'));
      const weirdItem = items.find((item) => item.fileName.includes('Weird'));
      const alphaItem = items.find((item) => item.fileName.includes('Alpha'));
      expect(foundationItem?.selectedMetadata?.tvdbId).toBe(asTvdbId('366972'));
      expect(foundationItem?.selectedMetadata?.year).toBe(2021);
      expect(weirdItem?.selectedMetadata?.tvdbId).toBe(asTvdbId('999001'));
      expect(alphaItem?.selectedMetadata?.tvdbId).toBe(asTvdbId('999002'));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('continues processing remaining items on error, retries failed item on pass 2, and records attempt 1 error', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-retry-exec-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    try {
      await fs.mkdir(inputDir, { recursive: true });
      await fs.mkdir(outputDir, { recursive: true });
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(path.join(inputDir, 'Alpha.2020.mkv'), 'video-a');
      await fs.writeFile(path.join(inputDir, 'Beta.2021.mkv'), 'video-b');

      const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
      let alphaCalls = 0;
      vi.mocked(ffmpegMod.runFfmpegRemux).mockImplementation(async (args, _dur, onProgress) => {
        const destArg = args.at(-1) ?? '';
        if (destArg.includes('Alpha') && alphaCalls === 0) {
          alphaCalls += 1;
          throw new Error('transient remux failure');
        }
        if (destArg.includes('Alpha')) {
          alphaCalls += 1;
        }
        onProgress?.(100);
        await fs.writeFile(destArg, 'remuxed-mkv');
      });

      const { JobRunner } = await import('../../src/server/services/jobRunner.ts');

      const cfg = loadConfig({
        INPUT_DIR: inputDir,
        CONFIG_DIR: configDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_DOCUMENTARIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir
      });
      const runner = new JobRunner(cfg);
      await runner.init();

      const clientId = asClientId('c1:retry');
      const progressEvents: SseProgressEvent[] = [];
      const unsubscribe = runner.subscribe({
        send(event, data): void {
          if (event === 'progress') {
            progressEvents.push(data as SseProgressEvent);
          }
        }
      });

      runner.startScan(clientId);
      for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const preflight = await runner.preflight(clientId, runner.getState().revision);
      const resolutions: Record<string, 'overwrite'> = {};
      for (const conflict of preflight.conflicts) {
        resolutions[conflict.itemId] = 'overwrite';
      }
      await runner.startJob(clientId, preflight.revision, resolutions);
      for (let i = 0; i < 60 && runner.getState().phase === 'PROCESSING'; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      unsubscribe();

      const cleanupEvents = progressEvents.filter((evt) => evt.stage === 'cleanup');
      expect(cleanupEvents.length).toBeGreaterThan(0);
      for (const evt of cleanupEvents) {
        expect(evt.etaState).toBeDefined();
      }

      const finalState = runner.getState();
      expect(finalState.phase).toBe('IDLE');
      expect(finalState.items).toHaveLength(0);
      expect(finalState.lastJobErrors).toHaveLength(1);
      expect(finalState.lastJobErrors?.[0]?.attempt).toBe(1);
      expect(finalState.lastJobErrors?.[0]?.fileName).toBe('Alpha.2020.mkv');
      expect(
        finalState.logs?.some(
          (entry) => entry.level === 'error' && entry.message.includes('[Attempt 1/3]')
        )
      ).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('annotates presentInLibrary and prioritizes mount-existing candidates during scan and search', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-mount-prio-'));
    const inputDir = path.join(tmpDir, 'input');
    const tvOutDir = path.join(tmpDir, 'tv-out');
    const movieOutDir = path.join(tmpDir, 'movie-out');
    const configDir = path.join(tmpDir, 'config');
    try {
      await fs.mkdir(path.join(inputDir, 'Foundation.S03'), { recursive: true });
      await fs.mkdir(path.join(tvOutDir, 'Foundation (2021) {tvdb-366972}'), { recursive: true });
      await fs.mkdir(movieOutDir, { recursive: true });
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(path.join(inputDir, 'Foundation.S03', 'Foundation.S03E01.mkv'), 'v');

      const tvdbMod = await import('../../src/server/services/metadata/tvdbClient.ts');
      vi.mocked(tvdbMod.searchTvShows).mockResolvedValue([
        { title: 'Foundation', year: 2011, tvdbId: asTvdbId('248041'), source: 'tvdb' },
        { title: 'Foundation', year: 2021, tvdbId: asTvdbId('366972'), source: 'tvdb' }
      ]);

      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: movieOutDir,
        OUTPUT_DOCUMENTARIES_DIR: movieOutDir,
        OUTPUT_ANIMATED_MOVIES_DIR: movieOutDir,
        OUTPUT_TV_SHOWS_DIR: tvOutDir,
        OUTPUT_ANIMATED_SERIES_DIR: tvOutDir,
        TVDB_API_KEY: 'tvdb-key'
      });
      const runner = new JobRunner(cfg);
      await runner.init();

      const clientId = asClientId('c1:mount-prio');
      runner.startScan(clientId);
      for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const scannedItem = runner.getState().items[0];
      expect(scannedItem?.selectedMetadata?.tvdbId).toBe(asTvdbId('366972'));
      expect(scannedItem?.selectedMetadata?.presentInLibrary).toBe('tv-shows');
      expect(scannedItem?.candidates[0]?.tvdbId).toBe(asTvdbId('366972'));
      expect(scannedItem?.candidates[0]?.presentInLibrary).toBe('tv-shows');

      const searched = await runner.searchMetadata(clientId, {
        query: 'Foundation',
        kind: 'tv'
      });
      expect(searched[0]?.tvdbId).toBe(asTvdbId('366972'));
      expect(searched[0]?.presentInLibrary).toBe('tv-shows');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks preflight/TOCTOU mutations with JOB_IN_PROGRESS during active processing and scopes temp files by serverTag', async () => {
    const httpMod = await import('node:http');
    const { createRequestHandler } = await import('../../src/server/routes.ts');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-job-guard-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Arrival.2016.mkv'), 'a');

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.mocked(ffmpegMod.analyzeAudioVolume).mockResolvedValue({
      streamOrder: 0,
      meanVolumeDb: -20,
      maxVolumeDb: -2,
      suggestion: 'ok',
      recommendedGainDb: 0
    });

    let capturedTempDest = '';
    let remuxStarted!: () => void;
    const remuxStartedPromise = new Promise<void>((resolve) => {
      remuxStarted = resolve;
    });
    let releaseRemux!: () => void;
    const remuxWait = new Promise<void>((resolve) => {
      releaseRemux = resolve;
    });
    vi.mocked(ffmpegMod.runFfmpegRemux).mockImplementation(async (args, _dur, onProgress) => {
      capturedTempDest = args.at(-1) ?? '';
      remuxStarted();
      await remuxWait;
      await fs.writeFile(capturedTempDest, 'remuxed');
      onProgress(100, 0);
    });

    const { JobRunner, LockConflictError } = await import('../../src/server/services/jobRunner.ts');
    const runner = new JobRunner(
      loadConfig({
        SERVER_ID: 'NAS',
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_DOCUMENTARIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir
      })
    );
    await runner.init();

    const server = httpMod.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    const clientId = asClientId('c1:guard');
    try {
      const addr = server.address() as { readonly port: number };
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      runner.startScan(clientId);
      for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const preflight = await runner.preflight(clientId, runner.getState().revision);
      const resolutions: Record<string, 'overwrite'> = {};
      for (const conflict of preflight.conflicts) {
        resolutions[conflict.itemId] = 'overwrite';
      }

      // Simulate true TOCTOU overlap: create colliding file so a slow preflight enters
      // probeMedia(), then remove collision so concurrent startJob() enters PROCESSING first.
      const collidingDir = path.join(outputDir, 'Arrival (2016) {imdb-tt2543164}');
      const collidingFile = path.join(collidingDir, 'Arrival (2016) {imdb-tt2543164}.mkv');
      await fs.mkdir(collidingDir, { recursive: true });
      await fs.writeFile(collidingFile, 'existing');
      let releaseSlowProbe!: () => void;
      const slowProbePromise = new Promise<void>((resolve) => {
        releaseSlowProbe = resolve;
      });
      let slowProbeEntered!: () => void;
      const slowProbeEnteredPromise = new Promise<void>((resolve) => {
        slowProbeEntered = resolve;
      });
      vi.mocked(ffmpegMod.probeMedia).mockImplementationOnce(async () => {
        slowProbeEntered();
        await slowProbePromise;
        return MOCK_PROBE;
      });
      const inFlightPreflight = runner.preflight(clientId, preflight.revision);
      await slowProbeEnteredPromise;
      await fs.rm(collidingFile, { force: true });

      await runner.startJob(clientId, preflight.revision, resolutions);
      await remuxStartedPromise;

      releaseSlowProbe();
      await expect(inFlightPreflight).rejects.toMatchObject({ code: 'JOB_IN_PROGRESS' });
      expect(runner.getState().phase).toBe('PROCESSING');

      expect(path.basename(capturedTempDest)).toMatch(/\.organizing\.nas\.[^.]+\.[^.]+\.tmp\.mkv$/);
      expect(runner.getState().lockOwnerClientId).toBe(clientId);

      // HTTP preflight during active job must fail with 409 JOB_IN_PROGRESS and preserve PROCESSING
      const midPreflightRes = await fetch(`${baseUrl}/api/preflight`, {
        method: 'POST',
        headers: { 'X-Client-Id': clientId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: runner.getState().revision })
      });
      expect(midPreflightRes.status).toBe(409);
      const midPreflightJson = (await midPreflightRes.json()) as {
        readonly error?: string;
        readonly state?: { readonly phase: string };
      };
      expect(midPreflightJson.error).toBe('JOB_IN_PROGRESS');
      expect(midPreflightJson.state?.phase).toBe('PROCESSING');

      // Direct LockConflictError guard check
      await expect(runner.preflight(clientId, runner.getState().revision)).rejects.toBeInstanceOf(
        LockConflictError
      );

      // Drain works during PROCESSING
      const drainRes = await fetch(`${baseUrl}/api/jobs/drain`, {
        method: 'POST',
        headers: { 'X-Client-Id': clientId }
      });
      expect(drainRes.status).toBe(200);
      const drainJson = (await drainRes.json()) as {
        readonly activeJob?: { readonly drainRequested?: boolean };
      };
      expect(drainJson.activeJob?.drainRequested).toBe(true);

      releaseRemux();
      for (let i = 0; i < 60 && runner.getState().phase === 'PROCESSING'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
    } finally {
      releaseRemux();
      server.close();
      await runner.unlock(clientId, true).catch(() => undefined);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('tracks live remux and finalize_io step progress in ETA snapshots across retries before markItemCompleted', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-live-step-eta-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Arrival.2016.mkv'), 'video-bytes-payload');

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    const fileMoverMod = await import('../../src/server/services/fileMover.ts');
    vi.mocked(ffmpegMod.analyzeAudioVolume).mockResolvedValue({
      streamOrder: 0,
      meanVolumeDb: -20,
      maxVolumeDb: -2,
      suggestion: 'ok',
      recommendedGainDb: 0
    });

    const runner = new JobRunner(
      loadConfig({
        INPUT_DIR: inputDir,
        CONFIG_DIR: configDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_DOCUMENTARIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir
      })
    );

    let midRemuxSnap: Awaited<ReturnType<JobRunner['getEtaSimulationSnapshot']>> | undefined;
    let midFinalizeSnap: Awaited<ReturnType<JobRunner['getEtaSimulationSnapshot']>> | undefined;
    let remuxCallCount = 0;

    vi.mocked(ffmpegMod.runFfmpegRemux).mockImplementation(async (args, _dur, onProgress) => {
      remuxCallCount += 1;
      const outPath = args.at(-1) ?? '';
      await fs.writeFile(outPath, 'remuxed-mkv');
      if (remuxCallCount === 1) {
        throw new Error('transient attempt 1 failure');
      }
      onProgress(50, 5);
      midRemuxSnap = await runner.getEtaSimulationSnapshot();
      onProgress(100, 0);
    });

    const cleanupSpy = vi
      .spyOn(fileMoverMod, 'backupAndCleanupAfterJob')
      .mockImplementation(async () => {
        midFinalizeSnap = await runner.getEtaSimulationSnapshot();
      });

    try {
      await runner.init();
      const clientId = asClientId('c1:live-step');
      runner.startScan(clientId);
      for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const preflight = await runner.preflight(clientId, runner.getState().revision);
      const resolutions: Record<string, 'overwrite'> = {};
      for (const conflict of preflight.conflicts) {
        resolutions[conflict.itemId] = 'overwrite';
      }
      await runner.startJob(clientId, preflight.revision, resolutions);
      for (let i = 0; i < 60 && runner.getState().phase === 'PROCESSING'; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(remuxCallCount).toBe(2);
      const remuxStep = midRemuxSnap?.slots
        .flatMap((s) => s.items)
        .flatMap((it) => it.steps)
        .find((st) => st.workType === 'remux_copy');
      expect(remuxStep?.completedUnits).toBeGreaterThan(0);
      expect(midRemuxSnap?.weightedFraction).toBeGreaterThan(0);

      const postRemuxStep = midFinalizeSnap?.slots
        .flatMap((s) => s.items)
        .flatMap((it) => it.steps)
        .find((st) => st.workType === 'remux_copy');
      const finalizeStep = midFinalizeSnap?.slots
        .flatMap((s) => s.items)
        .flatMap((it) => it.steps)
        .find((st) => st.workType === 'finalize_io');
      expect(postRemuxStep?.remainingUnits).toBe(0);
      expect(finalizeStep?.completedUnits).toBeGreaterThan(0);
    } finally {
      cleanupSpy.mockRestore();
      await runner.unlock(asClientId('c1:live-step'), true).catch(() => undefined);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-resumes interrupted job from attempt + 1, skips 3/3 without IDLE, and blocks on mountErrors', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-resume-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputMovies = path.join(tmpDir, 'movies');
    const outputTv = path.join(tmpDir, 'tv');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputMovies, { recursive: true });
    await fs.mkdir(outputTv, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Arrival.2016.mkv'), 'movie-bytes');

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputMovies,
      OUTPUT_DOCUMENTARIES_DIR: outputMovies,
      OUTPUT_ANIMATED_MOVIES_DIR: outputMovies,
      OUTPUT_TV_SHOWS_DIR: outputTv,
      OUTPUT_ANIMATED_SERIES_DIR: outputTv,
      ORGANIZER_DRY_RUN: 'false'
    });

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.mocked(ffmpegMod.analyzeAudioVolume).mockResolvedValue({
      streamOrder: 0,
      meanVolumeDb: -20,
      maxVolumeDb: -2,
      suggestion: 'ok',
      recommendedGainDb: 0
    });

    let callCount = 0;
    const runner1 = new JobRunner(cfg);
    await runner1.init();
    const c1 = asClientId('c1:resume');
    runner1.startScan(c1);
    for (let i = 0; i < 40 && runner1.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    let remux2Started!: () => void;
    const remux2StartedPromise = new Promise<void>((resolve) => {
      remux2Started = resolve;
    });
    let releaseRemux2!: () => void;
    const remux2Wait = new Promise<void>((resolve) => {
      releaseRemux2 = resolve;
    });

    vi.mocked(ffmpegMod.runFfmpegRemux).mockImplementation(async (args, _dur, onProgress) => {
      callCount += 1;
      if (callCount === 1) {
        throw new Error('transient remux failure 1');
      }
      if (callCount === 2) {
        remux2Started();
        await remux2Wait;
        throw new Error('interrupted by sigterm');
      }
      const outPath = args.at(-1)!;
      await fs.writeFile(outPath, 'remuxed-after-resume');
      onProgress(100, 0);
    });

    const report1 = await runner1.preflight(c1, runner1.getState().revision);
    expect(report1.ok).toBe(true);
    await runner1.startJob(c1, report1.revision, {});
    await remux2StartedPromise;
    const shutdownPromise = runner1.handleShutdownSignal('SIGTERM');
    releaseRemux2();
    await shutdownPromise;

    // Clean init -> auto-resumes from Attempt 2/3 and completes
    const runner2 = new JobRunner(cfg);
    await runner2.init([]);
    for (let i = 0; i < 60 && runner2.getState().phase === 'PROCESSING'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(callCount).toBe(3);
    expect((runner2.getState().logs ?? []).some((l) => l.message.includes('[Attempt 2/3]'))).toBe(
      true
    );
    expect(runner2.getState().phase).toBe('IDLE');

    // Blocked by mountErrors -> clears active_run and does not auto-resume
    const { openScanCacheDb: openDb1 } = await import('../../src/server/services/scanCacheDb.ts');
    const seedBlockedDb = await openDb1(configDir);
    seedBlockedDb.saveActiveRun({
      kind: 'job',
      totalItems: 1,
      startedAt: '2026-12-05T00:00:00Z'
    });
    seedBlockedDb.close();
    const runnerBlocked = new JobRunner(cfg);
    await runnerBlocked.init(['/output/movies is not mounted']);
    expect(callCount).toBe(3);
    expect(runnerBlocked.getState().phase).toBe('PREFLIGHT_BLOCKED');
    expect((runnerBlocked.getState().logs ?? []).some((l) => l.message.includes('mount'))).toBe(
      true
    );

    // Now test 3/3 pre-exhausted items skip without returning to IDLE
    const tmpDir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-exhausted-'));
    try {
      const in2 = path.join(tmpDir2, 'input');
      const out2 = path.join(tmpDir2, 'movies');
      const tv2 = path.join(tmpDir2, 'tv');
      const cfg2Dir = path.join(tmpDir2, 'config');
      await fs.mkdir(in2, { recursive: true });
      await fs.mkdir(out2, { recursive: true });
      await fs.mkdir(tv2, { recursive: true });
      await fs.mkdir(cfg2Dir, { recursive: true });
      await fs.writeFile(path.join(in2, 'Arrival.2016.mkv'), 'movie-bytes');

      const cfg2 = loadConfig({
        CONFIG_DIR: cfg2Dir,
        INPUT_DIR: in2,
        OUTPUT_MOVIES_DIR: out2,
        OUTPUT_DOCUMENTARIES_DIR: out2,
        OUTPUT_ANIMATED_MOVIES_DIR: out2,
        OUTPUT_TV_SHOWS_DIR: tv2,
        OUTPUT_ANIMATED_SERIES_DIR: tv2,
        ORGANIZER_DRY_RUN: 'false'
      });

      const rSetup = new JobRunner(cfg2);
      await rSetup.init();
      rSetup.startScan(asClientId('c1:ex'));
      for (let i = 0; i < 40 && rSetup.getState().phase !== 'READY'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const itemId = rSetup.getState().items[0]!.id;
      const { openScanCacheDb } = await import('../../src/server/services/scanCacheDb.ts');
      const db = await openScanCacheDb(cfg2Dir);
      db.saveActiveRun({
        kind: 'job',
        totalItems: 1,
        startedAt: '2026-12-05T00:00:00Z',
        itemAttempts: { [itemId]: 3 }
      });
      db.close();

      const rResume = new JobRunner(cfg2);
      await rResume.init([]);
      for (let i = 0; i < 40 && rResume.getState().phase === 'PROCESSING'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(rResume.getState().phase).toBe('ERROR');
      expect(rResume.getState().lastJobErrors ?? []).toHaveLength(1);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
      await fs.rm(tmpDir2, { recursive: true, force: true });
    }
  });

  it('refunds in-flight attempt and preserves active_run on SIGTERM during active ffmpeg job', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sigterm-refund-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputMovies = path.join(tmpDir, 'movies');
    const outputTv = path.join(tmpDir, 'tv');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputMovies, { recursive: true });
    await fs.mkdir(outputTv, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Arrival.2016.mkv'), 'movie-bytes');

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputMovies,
      OUTPUT_DOCUMENTARIES_DIR: outputMovies,
      OUTPUT_ANIMATED_MOVIES_DIR: outputMovies,
      OUTPUT_TV_SHOWS_DIR: outputTv,
      OUTPUT_ANIMATED_SERIES_DIR: outputTv,
      ORGANIZER_DRY_RUN: 'false'
    });

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.mocked(ffmpegMod.analyzeAudioVolume).mockResolvedValue({
      streamOrder: 0,
      meanVolumeDb: -20,
      maxVolumeDb: -2,
      suggestion: 'ok',
      recommendedGainDb: 0
    });

    let remuxStarted!: () => void;
    const remuxStartedPromise = new Promise<void>((resolve) => {
      remuxStarted = resolve;
    });
    let releaseRemux!: () => void;
    const remuxWait = new Promise<void>((resolve) => {
      releaseRemux = resolve;
    });

    vi.mocked(ffmpegMod.runFfmpegRemux).mockImplementation(async () => {
      remuxStarted();
      await remuxWait;
      throw new Error('aborted by signal');
    });

    const runner = new JobRunner(cfg);
    await runner.init();
    const clientId = asClientId('c1:sigterm');
    runner.startScan(clientId);
    for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const itemId = runner.getState().items[0]!.id;

    const reportSig = await runner.preflight(clientId, runner.getState().revision);
    expect(reportSig.ok).toBe(true);
    await runner.startJob(clientId, reportSig.revision, {});
    await remuxStartedPromise;

    await runner.handleShutdownSignal('SIGTERM');
    releaseRemux();
    await new Promise((r) => setTimeout(r, 40));

    const { openScanCacheDb } = await import('../../src/server/services/scanCacheDb.ts');
    const db = await openScanCacheDb(configDir);
    try {
      const persisted = db.getActiveRun();
      expect(persisted).not.toBeNull();
      expect(persisted?.kind).toBe('job');
      expect(persisted?.itemAttempts?.[itemId]).toBe(0);
    } finally {
      db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('retains activeTasks item during enqueueItemFinalization with indeterminate moving stage', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-finalize-task-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputMovies = path.join(tmpDir, 'movies');
    const outputTv = path.join(tmpDir, 'tv');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputMovies, { recursive: true });
    await fs.mkdir(outputTv, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Arrival.2016.mkv'), 'movie-bytes');

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputMovies,
      OUTPUT_DOCUMENTARIES_DIR: outputMovies,
      OUTPUT_ANIMATED_MOVIES_DIR: outputMovies,
      OUTPUT_TV_SHOWS_DIR: outputTv,
      OUTPUT_ANIMATED_SERIES_DIR: outputTv,
      ORGANIZER_DRY_RUN: 'false'
    });

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.mocked(ffmpegMod.analyzeAudioVolume).mockResolvedValue({
      streamOrder: 0,
      meanVolumeDb: -20,
      maxVolumeDb: -2,
      suggestion: 'ok',
      recommendedGainDb: 0
    });
    vi.mocked(ffmpegMod.runFfmpegRemux).mockImplementation(async (args, _dur, onProgress) => {
      await fs.writeFile(args.at(-1)!, 'remuxed');
      onProgress(100, 0);
    });

    const progressEvents: SseProgressEvent[] = [];
    const runner = new JobRunner(cfg);
    await runner.init();
    const unsubscribe = runner.subscribe({
      send(evt, data) {
        if (evt === 'progress') {
          progressEvents.push(data as SseProgressEvent);
        }
      }
    });
    const clientId = asClientId('c1:finalize');
    runner.startScan(clientId);
    for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    try {
      const reportFin = await runner.preflight(clientId, runner.getState().revision);
      expect(reportFin.ok).toBe(true);
      await runner.startJob(clientId, reportFin.revision, {});
      for (let i = 0; i < 60 && runner.getState().phase === 'PROCESSING'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const movingEvent = progressEvents.find(
        (evt) => evt.stageLabel === 'Moving' && evt.activeTasks.length > 0
      );
      expect(movingEvent).toBeDefined();
      expect(movingEvent?.activeTasks[0]?.fileName).toContain('· Moving');
      expect(movingEvent?.activeTasks[0]?.percent).toBeUndefined();
      expect(runner.getState().phase).toBe('IDLE');
    } finally {
      unsubscribe();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('ranks movie and tv metadata candidates by (yearTier, titleTier, mountTier) before presentInLibrary', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-rank-order-'));
    const inputDir = path.join(tmpDir, 'input');
    const movieOutDir = path.join(tmpDir, 'movies');
    const tvOutDir = path.join(tmpDir, 'tv');
    const configDir = path.join(tmpDir, 'config');
    try {
      await fs.mkdir(path.join(movieOutDir, 'Blade Runner 2049 (2017) {imdb-tt1856101}'), {
        recursive: true
      });
      await fs.mkdir(path.join(movieOutDir, 'Dune (1984) {imdb-tt0087182}'), {
        recursive: true
      });
      await fs.mkdir(path.join(tvOutDir, 'The Office (US) (2005) {tvdb-73244}'), {
        recursive: true
      });
      await fs.mkdir(path.join(inputDir, 'The Office', 'Season 01'), { recursive: true });
      await fs.mkdir(configDir, { recursive: true });

      await fs.writeFile(path.join(inputDir, 'Blade.Runner.1982.mkv'), 'br1982');
      await fs.writeFile(path.join(inputDir, 'Dune.Part.Two.2024.mkv'), 'dune2');
      await fs.writeFile(path.join(inputDir, '千と千尋の神隠し.2001.mkv'), 'spirited');
      await fs.writeFile(
        path.join(inputDir, 'The Office', 'Season 01', 'The.Office.S01E01.mkv'),
        'office'
      );

      const imdbMod = await import('../../src/server/services/metadata/imdbClient.ts');
      vi.mocked(imdbMod.searchMovies).mockImplementation(async (query) => {
        if (query.includes('Dune')) {
          return [
            { title: 'Dune', year: 1984, imdbId: asImdbId('tt0087182'), source: 'imdb' },
            { title: 'Dune: Part Two', year: 2024, imdbId: asImdbId('tt15239678'), source: 'imdb' }
          ];
        }
        if (query.includes('Blade Runner')) {
          return [
            {
              title: 'Blade Runner 2049',
              year: 2017,
              imdbId: asImdbId('tt1856101'),
              source: 'imdb'
            },
            { title: 'Blade Runner', year: 1982, imdbId: asImdbId('tt0083658'), source: 'imdb' }
          ];
        }
        return [
          {
            title: 'Spirited Away Documentary',
            year: 2002,
            imdbId: asImdbId('tt0000001'),
            source: 'imdb'
          },
          {
            title: '千と千尋の神隠し',
            year: 2001,
            imdbId: asImdbId('tt0245429'),
            source: 'imdb'
          }
        ];
      });

      const tvdbMod = await import('../../src/server/services/metadata/tvdbClient.ts');
      vi.mocked(tvdbMod.searchTvShows).mockResolvedValue([
        { title: 'The Office (US)', year: 2005, tvdbId: asTvdbId('73244'), source: 'tvdb' },
        { title: 'The Office', year: 2001, tvdbId: asTvdbId('78107'), source: 'tvdb' }
      ]);

      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: movieOutDir,
        OUTPUT_DOCUMENTARIES_DIR: movieOutDir,
        OUTPUT_ANIMATED_MOVIES_DIR: movieOutDir,
        OUTPUT_TV_SHOWS_DIR: tvOutDir,
        OUTPUT_ANIMATED_SERIES_DIR: tvOutDir,
        TVDB_API_KEY: 'tvdb-key'
      });

      const runner = new JobRunner(cfg);
      await runner.init();
      runner.startScan(asClientId('c1:rank'));
      for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const items = runner.getState().items;
      const br1982 = items.find((item) => item.fileName.includes('1982'));
      const dune2 = items.find((item) => item.fileName.includes('Dune'));
      const nonLatin = items.find((item) => item.fileName.includes('2001'));
      const office = items.find((item) => item.fileName.includes('Office'));

      expect(br1982?.selectedMetadata?.imdbId).toBe('tt0083658');
      expect(dune2?.selectedMetadata?.imdbId).toBe('tt15239678');
      expect(nonLatin?.selectedMetadata?.imdbId).toBe('tt0245429');
      expect(office?.selectedMetadata?.tvdbId).toBe(asTvdbId('78107'));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves {imdb-...} and {tvdb-...} directly by ID without text search and falls back on {tmdb-...} or miss', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-exec-direct-id-'));
    try {
      const inputDir = path.join(tmpDir, 'input');
      const movieOutDir = path.join(tmpDir, 'movies');
      const animatedMoviesDir = path.join(tmpDir, 'animated-movies');
      const tvOutDir = path.join(tmpDir, 'tv');
      const animatedSeriesDir = path.join(tmpDir, 'animated-series');
      const configDir = path.join(tmpDir, 'config');
      await Promise.all([
        fs.mkdir(inputDir, { recursive: true }),
        fs.mkdir(movieOutDir, { recursive: true }),
        fs.mkdir(animatedMoviesDir, { recursive: true }),
        fs.mkdir(tvOutDir, { recursive: true }),
        fs.mkdir(animatedSeriesDir, { recursive: true }),
        fs.mkdir(configDir, { recursive: true })
      ]);

      await fs.writeFile(
        path.join(inputDir, 'Evangelion Shin Gekijōban Kyu (2012) {imdb-tt0860907}.mp4'),
        'v'
      );
      await fs.writeFile(path.join(inputDir, 'Gekijouban Miss (2013) {imdb-tt0000404}.mp4'), 'v');
      await fs.writeFile(path.join(inputDir, 'Tmdb Only (2020) {tmdb-12345}.mp4'), 'v');
      const tvDir = path.join(inputDir, 'Gantz (2004) {imdb-tt0434665}', 'Season 01');
      await fs.mkdir(tvDir, { recursive: true });
      await fs.writeFile(path.join(tvDir, 'Gantz - s01e01.avi'), 'v');

      const imdbMod = await import('../../src/server/services/metadata/imdbClient.ts');
      const tvdbMod = await import('../../src/server/services/metadata/tvdbClient.ts');
      const prevLookupMovie = vi.mocked(imdbMod.lookupMovieByImdbId).getMockImplementation();
      const prevSearchMovies = vi.mocked(imdbMod.searchMovies).getMockImplementation();
      const prevLookupSeriesImdb = vi.mocked(tvdbMod.lookupSeriesByImdbId).getMockImplementation();
      const prevSearchTv = vi.mocked(tvdbMod.searchTvShows).getMockImplementation();

      try {
        vi.mocked(imdbMod.lookupMovieByImdbId).mockImplementation(async (id) => {
          if (id === 'tt0860907') {
            return {
              title: 'Evangelion: 3.0 You Can (Not) Redo',
              year: 2012,
              imdbId: asImdbId('tt0860907'),
              isAnimated: true,
              source: 'omdb'
            };
          }
          return {
            title: id,
            imdbId: asImdbId(id),
            source: 'manual'
          };
        });
        vi.mocked(imdbMod.searchMovies).mockImplementation(async (query) => {
          if (query.toLowerCase().includes('tmdb only')) {
            return [{ title: 'Tmdb Only Official', year: 2020, source: 'imdb' }];
          }
          return [];
        });
        vi.mocked(tvdbMod.lookupSeriesByImdbId).mockResolvedValue({
          title: 'Gantz',
          year: 2004,
          imdbId: asImdbId('tt0434665'),
          tvdbId: asTvdbId('78916'),
          isAnimated: true,
          source: 'tvmaze'
        });
        vi.mocked(tvdbMod.searchTvShows).mockResolvedValue([]);

        const cfg = loadConfig({
          CONFIG_DIR: configDir,
          INPUT_DIR: inputDir,
          OUTPUT_MOVIES_DIR: movieOutDir,
          OUTPUT_DOCUMENTARIES_DIR: movieOutDir,
          OUTPUT_ANIMATED_MOVIES_DIR: animatedMoviesDir,
          OUTPUT_TV_SHOWS_DIR: tvOutDir,
          OUTPUT_ANIMATED_SERIES_DIR: animatedSeriesDir,
          OMDB_API_KEY: 'omdb-key',
          TVDB_API_KEY: 'tvdb-key'
        });

        const runner = new JobRunner(cfg);
        await runner.init();
        runner.startScan(asClientId('c1:direct'));
        await vi.waitFor(() => {
          expect(runner.getState().phase).toBe('READY');
        });

        const items = runner.getState().items;
        const eva = items.find((item) => item.fileName.includes('Evangelion'));
        const miss = items.find((item) => item.fileName.includes('Miss'));
        const tmdbOnly = items.find((item) => item.fileName.includes('Tmdb Only'));
        const gantz = items.find((item) => item.fileName.includes('Gantz'));

        // Direct ID match replaces seed and skips text search
        expect(eva?.selectedMetadata?.title).toBe('Evangelion: 3.0 You Can (Not) Redo');
        expect(eva?.selectedMetadata?.source).toBe('omdb');
        expect(eva?.category).toBe('animated-movies');
        expect(vi.mocked(imdbMod.searchMovies)).not.toHaveBeenCalledWith(
          expect.stringContaining('Evangelion'),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything()
        );

        // Failed direct lookup ('manual' placeholder) does not stay selected as 'tt0000404'
        expect(miss?.selectedMetadata).toBeUndefined();

        // {tmdb-...}-only falls back to text search while preserving tmdbId
        expect(tmdbOnly?.selectedMetadata?.title).toBe('Tmdb Only Official');
        expect(tmdbOnly?.selectedMetadata?.tmdbId).toBe('12345');

        // TV show with {imdb-...} resolves via lookupSeriesByImdbId without text search
        expect(gantz?.selectedMetadata?.title).toBe('Gantz');
        expect(gantz?.selectedMetadata?.tvdbId).toBe(asTvdbId('78916'));
        expect(gantz?.category).toBe('animated-series');
        expect(vi.mocked(tvdbMod.searchTvShows)).not.toHaveBeenCalled();
      } finally {
        vi.mocked(imdbMod.lookupMovieByImdbId).mockImplementation(
          prevLookupMovie ??
            (async () => ({
              title: 'Arrival',
              year: 2016,
              imdbId: asImdbId('tt2543164'),
              source: 'omdb'
            }))
        );
        vi.mocked(imdbMod.searchMovies).mockImplementation(
          prevSearchMovies ??
            (async () => [
              { title: 'Arrival', year: 2016, imdbId: asImdbId('tt2543164'), source: 'imdb' }
            ])
        );
        vi.mocked(tvdbMod.lookupSeriesByImdbId).mockImplementation(
          prevLookupSeriesImdb ?? (async () => undefined)
        );
        vi.mocked(tvdbMod.searchTvShows).mockImplementation(
          prevSearchTv ??
            (async () => [
              { title: 'Dark', year: 2017, tvdbId: asTvdbId('334824'), source: 'tvdb' }
            ])
        );
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs audio analysis in parallel with metadata->subtitles and cancelAudioAnalysis preserves all items without WARN noise', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-exec-parallel-cancel-'));
    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    const prevAnalyzeAudio = vi.mocked(ffmpegMod.analyzeAudioVolume).getMockImplementation();
    const imdbMod = await import('../../src/server/services/metadata/imdbClient.ts');
    const prevSearchMovies = vi.mocked(imdbMod.searchMovies).getMockImplementation();

    try {
      const inputDir = path.join(tmpDir, 'input');
      const movieOutDir = path.join(tmpDir, 'movies');
      const tvOutDir = path.join(tmpDir, 'tv');
      const configDir = path.join(tmpDir, 'config');
      await Promise.all([
        fs.mkdir(inputDir, { recursive: true }),
        fs.mkdir(movieOutDir, { recursive: true }),
        fs.mkdir(tvOutDir, { recursive: true }),
        fs.mkdir(configDir, { recursive: true })
      ]);

      await fs.writeFile(path.join(inputDir, 'Arrival (2016).mp4'), 'v1');
      await fs.writeFile(path.join(inputDir, 'Arrival Two (2016).mp4'), 'v2');

      let releaseAudio!: () => void;
      const audioGate = new Promise<void>((resolve) => {
        releaseAudio = resolve;
      });
      let releaseMetadata!: () => void;
      const metadataGate = new Promise<void>((resolve) => {
        releaseMetadata = resolve;
      });
      let audioStarted = 0;
      let searchMoviesStarted = 0;
      let rejectCancelledAudio = true;

      vi.mocked(ffmpegMod.analyzeAudioVolume).mockImplementation(async () => {
        audioStarted += 1;
        await audioGate;
        if (rejectCancelledAudio) {
          throw new Error('ffmpeg exited with code null');
        }
        return {
          streamOrder: 0,
          meanVolumeDb: -16,
          maxVolumeDb: -2,
          recommendedGainDb: 0,
          suggestion: 'loudnorm'
        };
      });

      vi.mocked(imdbMod.searchMovies).mockImplementation(async () => {
        searchMoviesStarted += 1;
        await metadataGate;
        return [{ title: 'Arrival', year: 2016, imdbId: asImdbId('tt2543164'), source: 'imdb' }];
      });

      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: movieOutDir,
        OUTPUT_DOCUMENTARIES_DIR: movieOutDir,
        OUTPUT_ANIMATED_MOVIES_DIR: movieOutDir,
        OUTPUT_TV_SHOWS_DIR: tvOutDir,
        OUTPUT_ANIMATED_SERIES_DIR: tvOutDir
      });

      const runner = new JobRunner(cfg);
      await runner.init();
      const progressEvents: {
        readonly audioAnalysisActive?: boolean;
        readonly hasSecondary: boolean;
      }[] = [];
      runner.subscribe({
        send: (event, data) => {
          if (event === 'progress') {
            const p = data as {
              readonly audioAnalysisActive?: boolean;
              readonly activeGroups?: readonly { readonly groupId: string }[];
            };
            progressEvents.push({
              audioAnalysisActive: p.audioAnalysisActive,
              hasSecondary: p.activeGroups?.some((g) => g.groupId === 'audio') ?? false
            });
          }
        }
      });

      runner.startScan(asClientId('c1:parallel'));
      await vi.waitFor(() => {
        expect(audioStarted).toBeGreaterThan(0);
        expect(searchMoviesStarted).toBeGreaterThan(0);
      });

      const cancelRes = runner.cancelAudioAnalysis(asClientId('c1:parallel'));
      expect(cancelRes.revision).toBeGreaterThan(0);
      // Idempotent second call when audio is already cancelled
      expect(runner.cancelAudioAnalysis(asClientId('c1:parallel')).revision).toBe(
        cancelRes.revision
      );
      const etaSnap = await runner.getEtaSimulationSnapshot();
      expect(
        etaSnap.slots
          .flatMap((s) => s.items.flatMap((i) => i.steps))
          .filter((st) => st.workType === 'volumedetect')
      ).toHaveLength(0);
      releaseMetadata();
      releaseAudio();

      await vi.waitFor(() => {
        expect(runner.getState().phase).toBe('READY');
      });

      const state = runner.getState();
      expect(state.items).toHaveLength(2);
      expect(progressEvents.some((e) => e.hasSecondary)).toBe(true);
      expect(state.items.every((item) => item.selectedMetadata?.title === 'Arrival')).toBe(true);
      expect(state.items.every((item) => item.probe.audioAnalysis === undefined)).toBe(true);
      expect((state.logs ?? []).some((l) => l.message.includes('Audio analysis skipped for'))).toBe(
        false
      );
      expect(
        (state.logs ?? []).some((l) =>
          l.message.includes('Audio analysis cancelled by c1:parallel.')
        )
      ).toBe(true);
      expect(progressEvents.some((e) => e.audioAnalysisActive === true)).toBe(true);

      // Next scan must retry audio analysis for items whose previous audio analysis was cancelled
      rejectCancelledAudio = false;
      let secondScanAudioCalls = 0;
      vi.mocked(ffmpegMod.analyzeAudioVolume).mockImplementation(async () => {
        secondScanAudioCalls += 1;
        return {
          streamOrder: 0,
          meanVolumeDb: -20,
          maxVolumeDb: -2,
          recommendedGainDb: 4,
          suggestion: 'loudnorm'
        };
      });

      runner.startScan(asClientId('c1:parallel'));
      await vi.waitFor(() => {
        expect(runner.getState().phase).toBe('READY');
      });

      const secondState = runner.getState();
      expect(secondScanAudioCalls).toBe(2);
      expect(
        secondState.items.every((item) => item.probe.audioAnalysis?.[0]?.meanVolumeDb === -20)
      ).toBe(true);
    } finally {
      if (prevSearchMovies) {
        vi.mocked(imdbMod.searchMovies).mockImplementation(prevSearchMovies);
      }
      if (prevAnalyzeAudio) {
        vi.mocked(ffmpegMod.analyzeAudioVolume).mockImplementation(prevAnalyzeAudio);
      }
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('persists bulk trackSelectionTemplate overrides across reload+rescan and skips Spanish subtitle download when audio is spa', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-exec-track-persist-'));
    const subsMod = await import('../../src/server/services/subtitles/subtitleService.ts');
    const searchSubsSpy = vi.spyOn(subsMod, 'searchSpanishSubtitlesForItem').mockResolvedValue([]);

    try {
      const inputDir = path.join(tmpDir, 'input');
      const movieOutDir = path.join(tmpDir, 'movies');
      const tvOutDir = path.join(tmpDir, 'tv');
      const configDir = path.join(tmpDir, 'config');
      await Promise.all([
        fs.mkdir(inputDir, { recursive: true }),
        fs.mkdir(movieOutDir, { recursive: true }),
        fs.mkdir(tvOutDir, { recursive: true }),
        fs.mkdir(configDir, { recursive: true })
      ]);

      await fs.writeFile(path.join(inputDir, 'Show - s01e01.mp4'), 'ep1');
      await fs.writeFile(path.join(inputDir, 'Show - s01e02.mp4'), 'ep2');

      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: movieOutDir,
        OUTPUT_DOCUMENTARIES_DIR: movieOutDir,
        OUTPUT_ANIMATED_MOVIES_DIR: movieOutDir,
        OUTPUT_TV_SHOWS_DIR: tvOutDir,
        OUTPUT_ANIMATED_SERIES_DIR: tvOutDir,
        AUTO_DOWNLOAD_SUBTITLES: 'true'
      });

      const runner1 = new JobRunner(cfg);
      await runner1.init();
      const clientId = asClientId('c1:persist-tracks');
      runner1.startScan(clientId);
      await vi.waitFor(() => {
        expect(runner1.getState().phase).toBe('READY');
      });

      const initialItems = runner1.getState().items;
      expect(initialItems).toHaveLength(2);
      const rev = runner1.getState().revision;

      await runner1.patchItemsBulk(
        clientId,
        rev,
        initialItems.map((i) => i.id),
        {
          trackSelectionTemplate: {
            audioTracks: [
              { streamOrder: 0, include: true, language: asIso639_2Code('spa'), isDefault: true }
            ],
            subtitleMergeMode: 'keep-and-add',
            includedInternalSubtitles: [],
            externalSubtitleOrder: [],
            needsUserPrompt: false,
            audioFilterCustomized: true
          }
        }
      );

      // Simulate server restart / page reload with fresh JobRunner + rescan
      searchSubsSpy.mockClear();
      const runner2 = new JobRunner(cfg);
      await runner2.init();
      runner2.startScan(asClientId('c2:rescan'));
      await vi.waitFor(() => {
        expect(runner2.getState().phase).toBe('READY');
      });

      const rescanned = runner2.getState().items;
      expect(rescanned).toHaveLength(2);
      expect(
        rescanned.every((i) => i.trackSelection.audioTracks[0]?.language === asIso639_2Code('spa'))
      ).toBe(true);
      expect(rescanned.every((i) => i.trackSelection.audioFilterCustomized === true)).toBe(true);
      expect(rescanned.every((i) => i.tags.includes('Spanish Audio'))).toBe(true);
      expect(searchSubsSpy).not.toHaveBeenCalled();
    } finally {
      searchSubsSpy.mockRestore();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('persists skipAutoSubtitles across rescans and deletes only auto-downloaded subtitles (never user or manual)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-skip-subs-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    const showDir = path.join(inputDir, 'Gantz (2004)', 'Season 01');
    await fs.mkdir(showDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    const autoFile = path.join(showDir, 'Gantz (2004) - s01e01.mkv');
    const userFile = path.join(showDir, 'Gantz (2004) - s01e02.mkv');
    const manualFile = path.join(showDir, 'Gantz (2004) - s01e03.mkv');
    const spaAudioFile = path.join(showDir, 'Gantz (2004) - s01e04.mkv');
    const userSrtPath = path.join(showDir, 'Gantz (2004) - s01e02.spa.srt');
    await fs.writeFile(autoFile, 'v1');
    await fs.writeFile(userFile, 'v2');
    await fs.writeFile(manualFile, 'v3');
    await fs.writeFile(spaAudioFile, 'v4');
    await fs.writeFile(userSrtPath, '1\n00:00:00,000 --> 00:00:01,000\nUser sub\n');

    const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
    vi.mocked(ffmpegMod.probeMedia).mockResolvedValue(MOCK_PROBE);
    const searchSubsSpy = vi.fn(async () => [
      {
        id: 'cand-1',
        provider: 'gestdown' as const,
        language: asIso639_2Code('spa'),
        variant: 'neutral' as const,
        releaseName: 'Gantz.WEB',
        downloadUrl: 'https://example.com/sub.srt',
        hashMatch: true,
        score: 900
      }
    ]);
    const downloadSubSpy = vi.fn(async (item: { fileName: string; sourcePath: string }) => {
      const stem = path.basename(item.fileName, path.extname(item.fileName));
      const targetPath = path.join(path.dirname(item.sourcePath), `${stem}.spa.srt`);
      await fs.writeFile(targetPath, '1\n00:00:00,000 --> 00:00:01,000\nApp sub\n');
      return {
        path: targetPath,
        relativePath: path.relative(inputDir, targetPath),
        extension: '.srt',
        language: asIso639_2Code('spa'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false,
        downloadedFrom: 'gestdown' as const
      };
    });

    const { JobRunner } = await import('../../src/server/services/jobRunner.ts');
    try {
      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir
      });

      const runner1 = new JobRunner(cfg, {
        autoDownloadSubtitles: true,
        searchSubtitles: searchSubsSpy,
        downloadSubtitle: downloadSubSpy
      });
      await runner1.init();
      const clientId = asClientId('c1:skip-subs');
      runner1.startScan(clientId);
      await vi.waitFor(() => {
        expect(runner1.getState().phase).toBe('READY');
      });

      const findByName = (items: readonly { fileName: string }[], name: string) =>
        items.find(
          (i) => i.fileName === name
        )! as (typeof runner1.getState)['arguments'] extends never
          ? never
          : ReturnType<typeof runner1.getState>['items'][number];

      const items1 = runner1.getState().items;
      const itemAuto = findByName(items1, 'Gantz (2004) - s01e01.mkv');
      const itemUser = findByName(items1, 'Gantz (2004) - s01e02.mkv');
      const itemManual = findByName(items1, 'Gantz (2004) - s01e03.mkv');
      const itemSpaAudio = findByName(items1, 'Gantz (2004) - s01e04.mkv');

      const autoSrtPath = path.join(showDir, 'Gantz (2004) - s01e01.spa.srt');
      const spaAudioSrtPath = path.join(showDir, 'Gantz (2004) - s01e04.spa.srt');
      expect(searchSubsSpy).toHaveBeenCalled();
      expect(downloadSubSpy).toHaveBeenCalled();
      await expect(fs.access(autoSrtPath)).resolves.toBeUndefined();
      await expect(fs.access(spaAudioSrtPath)).resolves.toBeUndefined();

      // Re-download s01e03 manually via downloadItemSubtitle so its provenance becomes 'manual'
      await runner1.downloadItemSubtitle(clientId, runner1.getState().revision, itemManual.id);
      const manualSrtPath = path.join(showDir, 'Gantz (2004) - s01e03.spa.srt');
      await expect(fs.access(manualSrtPath)).resolves.toBeUndefined();

      // Enable skipAutoSubtitles on s01e01 (auto), s01e02 (user), and s01e03 (manual)
      await runner1.patchItemsBulk(
        clientId,
        runner1.getState().revision,
        [itemAuto.id, itemUser.id, itemManual.id],
        {
          trackSelectionTemplate: {
            ...itemAuto.trackSelection,
            skipAutoSubtitles: true
          }
        }
      );

      // Switch s01e04 audio to Spanish ('spa') -> should also delete its auto-downloaded .spa.srt
      await runner1.patchItem(clientId, runner1.getState().revision, itemSpaAudio.id, {
        trackSelection: {
          ...itemSpaAudio.trackSelection,
          audioFilterCustomized: true,
          audioTracks: [
            { streamOrder: 0, include: true, language: asIso639_2Code('spa'), isDefault: true }
          ]
        }
      });

      // Auto-downloaded subtitles for s01e01 and s01e04 must be deleted from disk
      await expect(fs.access(autoSrtPath)).rejects.toThrow(/ENOENT/i);
      await expect(fs.access(spaAudioSrtPath)).rejects.toThrow(/ENOENT/i);
      // User-created (s01e02) and manually picked (s01e03) subtitles must remain on disk
      await expect(fs.access(userSrtPath)).resolves.toBeUndefined();
      await expect(fs.access(manualSrtPath)).resolves.toBeUndefined();

      // Restart and rescan -> skipAutoSubtitles must persist and not re-download s01e01 or s01e04
      searchSubsSpy.mockClear();
      downloadSubSpy.mockClear();
      const runner2 = new JobRunner(cfg, {
        autoDownloadSubtitles: true,
        searchSubtitles: searchSubsSpy,
        downloadSubtitle: downloadSubSpy
      });
      await runner2.init();
      runner2.startScan(asClientId('c2:skip-rescan'));
      await vi.waitFor(() => {
        expect(runner2.getState().phase).toBe('READY');
      });

      const rescannedAuto = findByName(runner2.getState().items, 'Gantz (2004) - s01e01.mkv');
      expect(rescannedAuto.trackSelection.skipAutoSubtitles).toBe(true);
      expect(searchSubsSpy).not.toHaveBeenCalled();
      expect(downloadSubSpy).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('classifies legacy RealMedia ETA work types in resolveRemuxSpec and logs Transcoding stage in executeMoveJob', async () => {
    const baseItem: ScannedItem = {
      id: asItemId('rmvb-eta-1'),
      sourcePath: '/input/Spartacus.s01e02.rmvb',
      relativePath: 'Spartacus.s01e02.rmvb',
      fileName: 'Spartacus.s01e02.rmvb',
      mediaKind: 'tv',
      category: 'tv-shows',
      include: true,
      parsedTitle: 'Spartacus',
      tags: [],
      probe: {
        formatName: 'rm',
        durationSeconds: 3000,
        sizeBytes: 200_000_000,
        bitrateBps: 500_000,
        videoStreams: [{ index: 1, codecName: 'rv40', width: 624, height: 352 }],
        audioStreams: [
          {
            index: 0,
            streamOrder: 0,
            codecName: 'cook',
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
      warnings: []
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-rmvb-exec-'));
    try {
      const inputDir = path.join(tmpDir, 'input');
      const tvDir = path.join(tmpDir, 'tv');
      const backupDir = path.join(tmpDir, 'backup');
      const configDir = path.join(tmpDir, 'config');
      await fs.mkdir(inputDir, { recursive: true });
      await fs.mkdir(tvDir, { recursive: true });
      await fs.mkdir(backupDir, { recursive: true });
      await fs.mkdir(configDir, { recursive: true });

      const peakRmvbItem: ScannedItem = {
        ...baseItem,
        id: asItemId('rmvb-eta-2'),
        trackSelection: {
          ...baseItem.trackSelection,
          audioNormalization: { mode: 'peak', codec: 'auto', downmixStereo: false }
        }
      };
      const audioOnlyCookItem: ScannedItem = {
        ...baseItem,
        id: asItemId('rmvb-eta-3'),
        probe: {
          ...baseItem.probe,
          videoStreams: [{ index: 1, codecName: 'h264', width: 1920, height: 1080 }]
        }
      };
      const modernCopyItem: ScannedItem = {
        ...baseItem,
        id: asItemId('rmvb-eta-4'),
        probe: {
          ...baseItem.probe,
          videoStreams: [{ index: 1, codecName: 'h264', width: 1920, height: 1080 }],
          audioStreams: [
            {
              index: 0,
              streamOrder: 0,
              codecName: 'aac',
              language: asIso639_2Code('eng'),
              channels: 2,
              isDefault: true
            }
          ]
        }
      };

      const simSnap = await buildIdleEtaSimulationSnapshot({
        configDir,
        items: [baseItem, peakRmvbItem, audioOnlyCookItem, modernCopyItem],
        conflictResolutions: {}
      });
      const stepTypesByItemId = new Map(
        simSnap.slots
          .flatMap((slot) => slot.items)
          .map((simItem) => [simItem.itemId, simItem.steps.map((s) => s.workType)])
      );
      expect(stepTypesByItemId.get(baseItem.id)).toContain('remux_video_transcode');
      expect(stepTypesByItemId.get(peakRmvbItem.id)).toContain('remux_video_transcode');
      expect(stepTypesByItemId.get(audioOnlyCookItem.id)).toContain('remux_peak_gain');
      expect(stepTypesByItemId.get(modernCopyItem.id)).toContain('remux_copy');

      const srcPath = path.join(inputDir, 'Spartacus.s01e02.rmvb');
      await fs.writeFile(srcPath, 'rmvb-data');

      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        BACKUP_DIR: backupDir,
        MOVIES_DIR: path.join(tmpDir, 'movies'),
        ANIMATED_MOVIES_DIR: path.join(tmpDir, 'amovies'),
        TV_SHOWS_DIR: tvDir,
        ANIMATED_SERIES_DIR: path.join(tmpDir, 'aseries')
      });

      const logs: string[] = [];
      const stages: string[] = [];
      const destPath = path.join(tvDir, 'Spartacus (2010)', 'Season 01', 'Spartacus.mkv');
      let completedCount = 0;

      await executeMoveJob({
        config: cfg,
        jobId: asJobId('job-rmvb'),
        toProcess: [{ ...baseItem, sourcePath: srcPath }],
        projectedByItemId: { [baseItem.id]: destPath },
        conflictResolutions: {},
        existingCollisionByItemId: {},
        isCancelled: () => false,
        createChildTracker: () => () => undefined,
        onLog: (_level, msg) => logs.push(msg),
        onProgress: (ev) => {
          if (ev.stageLabel) {
            stages.push(ev.stageLabel);
          }
        },
        onFinalizeMovedItems: async () => undefined,
        onComplete: async (movedCount) => {
          completedCount = movedCount;
        },
        onError: async (msg) => {
          throw new Error(msg);
        }
      });

      expect(completedCount).toBe(1);
      expect(stages).toContain('Transcoding');
      expect(
        logs.some((l) =>
          l.includes(
            'Transcoding legacy codecs (rv40 -> h264, cook -> aac) for Spartacus.s01e02.rmvb'
          )
        )
      ).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('requires real on-disk title match for presentInLibrary, prefers library title+API across scan/unification/manual search, and caches secondary TVmaze fallback', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-real-lib-title-'));
    const inputDir = path.join(tmpDir, 'input');
    const movieOutDir = path.join(tmpDir, 'movies');
    const tvOutDir = path.join(tmpDir, 'tv');
    const animTvOutDir = path.join(tmpDir, 'animated-tv');
    const configDir = path.join(tmpDir, 'config');
    const tvdbMod = await import('../../src/server/services/metadata/tvdbClient.ts');
    const prevSearchTvShows = vi.mocked(tvdbMod.searchTvShows).getMockImplementation();
    const prevLookupByTvdb = vi.mocked(tvdbMod.lookupSeriesByTvdbId).getMockImplementation();

    try {
      await fs.mkdir(
        path.join(animTvOutDir, 'Even the Student Council Has Its Holes! (2026) {tvdb-463051}'),
        { recursive: true }
      );
      await fs.mkdir(inputDir, { recursive: true });
      await fs.mkdir(movieOutDir, { recursive: true });
      await fs.mkdir(tvOutDir, { recursive: true });
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(
        path.join(inputDir, 'There.Is.Also.a.Hole.in.the.Student.Organization.S01E08.mkv'),
        'ep8'
      );
      await fs.writeFile(
        path.join(inputDir, 'There.Is.Also.a.Hole.in.the.Student.Organization.S01E09.mkv'),
        'ep9'
      );

      let secondaryLookupCount = 0;
      vi.mocked(tvdbMod.searchTvShows).mockImplementation(async (_query, apiKey) => {
        if (apiKey) {
          return [
            {
              title: 'There Is Also a Hole in the Student Organization!',
              year: 2026,
              imdbId: asImdbId('tt43650242'),
              tvdbId: asTvdbId('463051'),
              isAnimated: true,
              source: 'tvdb'
            }
          ];
        }
        return [
          {
            title: 'Even the Student Council Has Its Holes!',
            year: 2026,
            imdbId: asImdbId('tt43650242'),
            tvdbId: asTvdbId('463051'),
            isAnimated: true,
            source: 'tvmaze'
          }
        ];
      });
      vi.mocked(tvdbMod.lookupSeriesByTvdbId).mockImplementation(async (tvdbId, apiKey) => {
        if (!apiKey) {
          secondaryLookupCount += 1;
          return {
            title: 'Even the Student Council Has Its Holes!',
            year: 2026,
            imdbId: asImdbId('tt43650242'),
            tvdbId,
            isAnimated: true,
            source: 'tvmaze'
          };
        }
        return {
          title: 'There Is Also a Hole in the Student Organization!',
          year: 2026,
          imdbId: asImdbId('tt43650242'),
          tvdbId,
          isAnimated: true,
          source: 'tvdb'
        };
      });

      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: movieOutDir,
        OUTPUT_DOCUMENTARIES_DIR: movieOutDir,
        OUTPUT_ANIMATED_MOVIES_DIR: movieOutDir,
        OUTPUT_TV_SHOWS_DIR: tvOutDir,
        OUTPUT_ANIMATED_SERIES_DIR: animTvOutDir,
        TVDB_API_KEY: 'tvdb-key'
      });

      const runner = new JobRunner(cfg);
      await runner.init();
      const clientId = asClientId('c1:real-lib-title');
      runner.startScan(clientId);
      for (let i = 0; i < 40 && runner.getState().phase !== 'READY'; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // Dual TVDB + TVmaze fallback search already returns the TVmaze title upfront, avoiding an extra lookupSeriesByTvdbId call.
      expect(secondaryLookupCount).toBe(0);
      const scannedItems = runner.getState().items;
      expect(scannedItems).toHaveLength(2);
      for (const item of scannedItems) {
        expect(item.selectedMetadata?.title).toBe('Even the Student Council Has Its Holes!');
        expect(item.selectedMetadata?.presentInLibrary).toBe('animated-series');
        expect(item.category).toBe('animated-series');
        const alt = item.candidates.find(
          (c) => c.title === 'There Is Also a Hole in the Student Organization!'
        );
        expect(alt?.presentInLibrary).toBeUndefined();
      }

      // Also verify manual search + provider priority when both TVDB and TVmaze carry the library title
      vi.mocked(tvdbMod.searchTvShows).mockImplementation(async (_query, apiKey) => {
        if (apiKey) {
          return [
            {
              title: 'There Is Also a Hole in the Student Organization!',
              year: 2026,
              imdbId: asImdbId('tt43650242'),
              tvdbId: asTvdbId('463051'),
              source: 'tvdb'
            },
            {
              title: 'Even the Student Council Has Its Holes!',
              year: 2026,
              tvdbId: asTvdbId('463051'),
              source: 'tvdb'
            }
          ];
        }
        return [
          {
            title: 'Even the Student Council Has Its Holes!',
            year: 2026,
            imdbId: asImdbId('tt43650242'),
            tvdbId: asTvdbId('463051'),
            source: 'tvmaze'
          }
        ];
      });

      const searched = await runner.searchMetadata(clientId, {
        query: 'There Is Also a Hole in the Student Organization',
        kind: 'tv'
      });
      expect(searched[0]?.title).toBe('Even the Student Council Has Its Holes!');
      expect(searched[0]?.source).toBe('tvdb');
      expect(searched[0]?.imdbId).toBe('tt43650242');
      expect(searched[0]?.tvdbId).toBe('463051');
      expect(searched[0]?.presentInLibrary).toBe('animated-series');
      expect(searched[1]?.title).toBe('There Is Also a Hole in the Student Organization!');
      expect(searched[1]?.presentInLibrary).toBeUndefined();
    } finally {
      if (prevSearchTvShows) {
        vi.mocked(tvdbMod.searchTvShows).mockImplementation(prevSearchTvShows);
      }
      if (prevLookupByTvdb) {
        vi.mocked(tvdbMod.lookupSeriesByTvdbId).mockImplementation(prevLookupByTvdb);
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('prefers on-disk movie title+API when present, falls back to IMDb for movies / TVDB for TV when absent, and strips stale badges on rehydration without overwriting manual selection', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-movie-fallback-'));
    const inputDir = path.join(tmpDir, 'input');
    const movieOutDir = path.join(tmpDir, 'movies');
    const tvOutDir = path.join(tmpDir, 'tv');
    const configDir = path.join(tmpDir, 'config');
    const imdbMod = await import('../../src/server/services/metadata/imdbClient.ts');
    const tvdbMod = await import('../../src/server/services/metadata/tvdbClient.ts');
    const { annotateQueueItemsWithMounts } =
      await import('../../src/server/services/scanMetadataService.ts');
    const prevSearchMovies = vi.mocked(imdbMod.searchMovies).getMockImplementation();
    const prevSearchTvShows = vi.mocked(tvdbMod.searchTvShows).getMockImplementation();

    try {
      await fs.mkdir(path.join(movieOutDir, 'La La Land (2016) {imdb-tt3783958}'), {
        recursive: true
      });
      await fs.mkdir(inputDir, { recursive: true });
      await fs.mkdir(tvOutDir, { recursive: true });
      await fs.mkdir(configDir, { recursive: true });

      vi.mocked(imdbMod.searchMovies).mockImplementation(async (query) => {
        if (query.includes('La La')) {
          return [
            {
              title: 'La La Land Musical',
              year: 2016,
              imdbId: asImdbId('tt3783958'),
              source: 'tvdb'
            },
            {
              title: 'La La Land',
              year: 2016,
              imdbId: asImdbId('tt3783958'),
              source: 'omdb'
            },
            {
              title: 'La La Land',
              year: 2016,
              imdbId: asImdbId('tt3783958'),
              source: 'imdb'
            }
          ];
        }
        return [
          {
            title: 'Brand New Movie',
            year: 2025,
            imdbId: asImdbId('tt9999999'),
            source: 'omdb'
          },
          {
            title: 'Brand New Movie',
            year: 2025,
            imdbId: asImdbId('tt9999999'),
            source: 'imdb'
          }
        ];
      });
      vi.mocked(tvdbMod.searchTvShows).mockImplementation(async (_query, apiKey) => {
        if (apiKey) {
          return [
            {
              title: 'Brand New Show',
              year: 2025,
              tvdbId: asTvdbId('888888'),
              source: 'tvdb'
            }
          ];
        }
        return [
          {
            title: 'Brand New Show',
            year: 2025,
            tvdbId: asTvdbId('888888'),
            source: 'tvmaze'
          }
        ];
      });

      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: movieOutDir,
        OUTPUT_DOCUMENTARIES_DIR: movieOutDir,
        OUTPUT_ANIMATED_MOVIES_DIR: movieOutDir,
        OUTPUT_TV_SHOWS_DIR: tvOutDir,
        OUTPUT_ANIMATED_SERIES_DIR: tvOutDir,
        TVDB_API_KEY: 'tvdb-key'
      });

      const runner = new JobRunner(cfg);
      await runner.init();
      const clientId = asClientId('c1:movie-fallback');

      const movieInLib = await runner.searchMetadata(clientId, { query: 'La La', kind: 'movie' });
      expect(movieInLib[0]?.title).toBe('La La Land');
      expect(movieInLib[0]?.source).toBe('imdb');
      expect(movieInLib[0]?.presentInLibrary).toBe('movies');
      expect(movieInLib[2]?.title).toBe('La La Land Musical');
      expect(movieInLib[2]?.presentInLibrary).toBeUndefined();

      const movieAbsent = await runner.searchMetadata(clientId, {
        query: 'Brand New Movie',
        kind: 'movie'
      });
      expect(movieAbsent[0]?.source).toBe('imdb');
      expect(movieAbsent[0]?.presentInLibrary).toBeUndefined();

      const tvAbsent = await runner.searchMetadata(clientId, {
        query: 'Brand New Show',
        kind: 'tv'
      });
      expect(tvAbsent[0]?.source).toBe('tvdb');
      expect(tvAbsent[0]?.presentInLibrary).toBeUndefined();

      const staleSelected: ScannedItem['selectedMetadata'] = {
        title: 'La La Land Musical',
        year: 2016,
        imdbId: asImdbId('tt3783958'),
        source: 'tvdb',
        presentInLibrary: 'movies'
      };
      const rehydrated = await annotateQueueItemsWithMounts(
        [
          {
            id: asItemId('rehydrate-1'),
            sourcePath: path.join(inputDir, 'La.La.Land.mkv'),
            relativePath: 'La.La.Land.mkv',
            fileName: 'La.La.Land.mkv',
            mediaKind: 'movie',
            category: 'movies',
            parsedTitle: 'La La Land',
            parsedYear: 2016,
            episodeOrder: 'aired',
            include: true,
            tags: [],
            probe: {
              durationSeconds: 120,
              videoStreams: [],
              audioStreams: [],
              subtitleStreams: [],
              sizeBytes: 1024,
              formatName: 'matroska',
              bitrateBps: 1000
            },
            externalSubtitles: [],
            trackSelection: {
              audioTracks: [],
              subtitleMergeMode: 'keep-and-add',
              includedInternalSubtitles: [],
              externalSubtitleOrder: [],
              needsUserPrompt: false
            },
            candidates: [...movieInLib],
            selectedMetadata: staleSelected,
            warnings: []
          }
        ],
        cfg
      );
      expect(rehydrated[0]?.selectedMetadata?.title).toBe('La La Land Musical');
      expect(rehydrated[0]?.selectedMetadata?.presentInLibrary).toBeUndefined();
      expect(rehydrated[0]?.candidates[0]?.title).toBe('La La Land');
      expect(rehydrated[0]?.candidates[0]?.presentInLibrary).toBe('movies');
    } finally {
      if (prevSearchMovies) {
        vi.mocked(imdbMod.searchMovies).mockImplementation(prevSearchMovies);
      }
      if (prevSearchTvShows) {
        vi.mocked(tvdbMod.searchTvShows).mockImplementation(prevSearchTvShows);
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('throws SubtitleSyncValidationError (HTTP 422) on recheckItemSubtitleSync when item has no active Spanish subtitle', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-recheck-nosub-'));
    try {
      const inputDir = path.join(tmpDir, 'input');
      const outputDir = path.join(tmpDir, 'output');
      const configDir = path.join(tmpDir, 'config');
      await fs.mkdir(inputDir, { recursive: true });
      await fs.mkdir(outputDir, { recursive: true });
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(path.join(inputDir, 'Anime.S01E09.mkv'), 'video');

      const ffmpegMod = await import('../../src/server/services/media/ffmpegRunner.ts');
      vi.mocked(ffmpegMod.probeMedia).mockResolvedValue(MOCK_PROBE);
      const { JobRunner } = await import('../../src/server/services/jobRunner.ts');
      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir
      });
      const runner = new JobRunner(cfg);
      await runner.init();

      const clientId = asClientId('c1:recheck-nosub');
      runner.startScan(clientId);
      await vi.waitFor(() => {
        expect(runner.getState().phase).toBe('READY');
      });

      const item = runner.getState().items[0];
      expect(item).toBeDefined();
      const { SubtitleSyncValidationError } =
        await import('../../src/server/services/subtitles/subtitleSyncService.ts');
      await expect(
        runner.recheckItemSubtitleSync(clientId, runner.getState().revision, item!.id)
      ).rejects.toBeInstanceOf(SubtitleSyncValidationError);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
