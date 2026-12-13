import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  asImdbId,
  asIso639_2Code,
  asItemId,
  type ScannedItem,
  type SubtitleCandidate,
  type SubtitleProviderSearchSummary
} from '../../src/domain/types.ts';
import type { AppConfig } from '../../src/server/config.ts';
import { SubtitleProviderRegistry } from '../../src/server/services/subtitles/subtitleProviderRegistry.ts';
import {
  downloadSubtitleCandidateForItem,
  searchSpanishSubtitlesForItem
} from '../../src/server/services/subtitles/subtitleService.ts';

function buildItem(videoPath: string): ScannedItem {
  return {
    id: asItemId('item-1'),
    sourcePath: videoPath,
    relativePath: path.basename(videoPath),
    fileName: path.basename(videoPath),
    mediaKind: 'movie',
    category: 'movies',
    episodeOrder: 'aired',
    parsedTitle: 'Dune',
    parsedYear: 2021,
    selectedMetadata: {
      source: 'imdb',
      title: 'Dune',
      year: 2021,
      imdbId: asImdbId('tt1160419')
    },
    tags: [],
    probe: {
      formatName: 'matroska',
      durationSeconds: 120,
      sizeBytes: 1024,
      bitrateBps: 1_000_000,
      videoStreams: [],
      audioStreams: [],
      subtitleStreams: []
    },
    externalSubtitles: [],
    candidates: [],
    trackSelection: {
      audioTracks: [],
      includedInternalSubtitles: [],
      externalSubtitleOrder: [],
      subtitleMergeMode: 'keep-and-add',
      needsUserPrompt: false
    },
    include: true,
    warnings: []
  };
}

describe('subtitleService with SubtitleProviderRegistry', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it('preserves candidates from other providers when OpenSubtitles REST returns HTTP 406/429 during search', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sub-svc-'));
    tempDirs.push(dir);
    const videoPath = path.join(dir, 'Dune (2021).mkv');
    await fs.writeFile(videoPath, 'video');

    const config = {
      inputDir: dir,
      configDir: dir,
      openSubtitlesApiKey: 'os-key'
    } as unknown as AppConfig;

    const registry = new SubtitleProviderRegistry({ config, sleepFn: async () => {} });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.opensubtitles.com')) {
        return new Response(JSON.stringify({ message: 'quota exceeded' }), { status: 406 });
      }
      if (url.includes('opensubtitles-v3.strem.io')) {
        return new Response(
          JSON.stringify({
            subtitles: [{ id: 'st-1', lang: 'spa', url: 'https://subs.example/dune.srt' }]
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const candidates = await searchSpanishSubtitlesForItem(buildItem(videoPath), config, {
      fetchFn: fetchMock as unknown as typeof fetch,
      computeHash: async () => ({ videoHash: '0000000000000000', videoSize: 1024 }),
      providerRegistry: registry
    });

    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates[0]?.provider).toBe('opensubtitles-stremio');
    expect(registry.getSnapshots().find((s) => s.provider === 'opensubtitles-rest')?.status).toBe(
      'exhausted'
    );
  });

  it('constructs enriched ApiRateLimitError on OpenSubtitles REST 406 download and updates registry', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sub-dl-'));
    tempDirs.push(dir);
    const videoPath = path.join(dir, 'Dune (2021).mkv');
    await fs.writeFile(videoPath, 'video');

    const config = {
      inputDir: dir,
      configDir: dir,
      openSubtitlesApiKey: 'os-key'
    } as unknown as AppConfig;

    const registry = new SubtitleProviderRegistry({ config, sleepFn: async () => {} });
    const futureUtc = '2099-12-13 00:00:00 UTC';
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            message: 'You have downloaded your allowed 100 subtitles for 24h.',
            remaining: 0,
            reset_time_utc: futureUtc
          }),
          { status: 406, headers: { 'content-type': 'application/json' } }
        )
    );

    const candidate: SubtitleCandidate = {
      id: 'os-1',
      provider: 'opensubtitles-rest',
      language: asIso639_2Code('spa'),
      variant: 'neutral',
      releaseName: 'Dune.2021.spa',
      downloadUrl: 'https://api.opensubtitles.com/api/v1/download?file_id=123',
      remoteFileId: 123,
      hashMatch: true,
      score: 100
    };

    await expect(
      downloadSubtitleCandidateForItem(buildItem(videoPath), candidate, config, {
        fetchFn: fetchMock as unknown as typeof fetch,
        providerRegistry: registry
      })
    ).rejects.toThrow(/allowed 100 subtitles/i);

    const osSnap = registry.getSnapshots().find((s) => s.provider === 'opensubtitles-rest');
    expect(osSnap?.status).toBe('exhausted');
    expect(osSnap?.remainingDownloads).toBe(0);
    expect(osSnap?.resetAt).toBe('2099-12-13T00:00:00Z');
  });

  it('treats short HTTP 429 on OpenSubtitles REST /download as burst cooldown rather than exhausted', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sub-429-'));
    tempDirs.push(dir);
    const videoPath = path.join(dir, 'Dune (2021).mkv');
    await fs.writeFile(videoPath, 'video');

    const config = {
      inputDir: dir,
      configDir: dir,
      openSubtitlesApiKey: 'os-key'
    } as unknown as AppConfig;

    const registry = new SubtitleProviderRegistry({ config, sleepFn: async () => {} });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ message: 'Too many requests' }), {
          status: 429,
          headers: { 'retry-after': '2', 'content-type': 'application/json' }
        })
    );

    const candidate: SubtitleCandidate = {
      id: 'os-429',
      provider: 'opensubtitles-rest',
      language: asIso639_2Code('spa'),
      variant: 'neutral',
      releaseName: 'Dune.2021.spa',
      downloadUrl: 'https://api.opensubtitles.com/api/v1/download?file_id=123',
      remoteFileId: 123,
      hashMatch: true,
      score: 100
    };

    await expect(
      downloadSubtitleCandidateForItem(buildItem(videoPath), candidate, config, {
        fetchFn: fetchMock as unknown as typeof fetch,
        providerRegistry: registry
      })
    ).rejects.toThrow(/429/);

    const osSnap = registry.getSnapshots().find((s) => s.provider === 'opensubtitles-rest');
    expect(osSnap?.status).toBe('cooldown');
    expect(osSnap?.cooldownKind).toBe('burst');
  });

  it('throws rate limit error during search when all active providers hit burst cooldown', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sub-allcool-'));
    tempDirs.push(dir);
    const videoPath = path.join(dir, 'Dune (2021).mkv');
    await fs.writeFile(videoPath, 'video');

    const config = { inputDir: dir, configDir: dir } as unknown as AppConfig;
    const registry = new SubtitleProviderRegistry({ config, sleepFn: async () => {} });
    for (const p of ['gestdown', 'yify', 'podnapisi'] as const) {
      registry.setProviderEnabled(p, false);
    }

    const fetchMock = vi.fn(
      async () =>
        new Response('Too Many Requests', {
          status: 429,
          headers: { 'retry-after': '2' }
        })
    );

    await expect(
      searchSpanishSubtitlesForItem(buildItem(videoPath), config, {
        fetchFn: fetchMock as unknown as typeof fetch,
        computeHash: async () => ({ videoHash: '0000000000000000', videoSize: 1024 }),
        providerRegistry: registry
      })
    ).rejects.toThrow(/429/);
  });

  it('includes exhausted providers on manual search and emits per-provider summaries', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sub-manual-'));
    tempDirs.push(dir);
    const videoPath = path.join(dir, 'Show.S01E01.mkv');
    await fs.writeFile(videoPath, 'video');

    const config = {
      inputDir: dir,
      configDir: dir,
      openSubtitlesApiKey: 'os-key'
    } as unknown as AppConfig;

    const registry = new SubtitleProviderRegistry({ config, sleepFn: async () => {} });
    registry.hydrate();
    // Simulate opensubtitles-rest at 0/20 quota
    const tvItem: ScannedItem = {
      ...buildItem(videoPath),
      mediaKind: 'tv',
      category: 'tv-shows',
      episode: { seasonNumber: 1, episodeStart: 1 }
    };
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.opensubtitles.com/api/v1/subtitles')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'os-1',
                attributes: {
                  release: 'Show.S01E01.1080p',
                  language: 'es',
                  files: [{ file_id: 99, file_name: 'Show.S01E01.srt' }],
                  download_count: 50
                }
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ subtitles: [], episodes: [] }), { status: 200 });
    });

    // Exhaust opensubtitles-rest first via 406
    const { ApiRateLimitError } = await import('../../src/server/services/apiRateLimitGuard.ts');
    registry.recordRateLimit(
      new ApiRateLimitError('opensubtitles-rest', 'daily limit', {
        httpStatus: 406,
        isQuotaExhausted: true,
        remainingDownloads: 0,
        resetAtIso: '2099-12-14T00:00:00Z'
      })
    );

    let summaries: readonly SubtitleProviderSearchSummary[] = [];
    const candidates = await searchSpanishSubtitlesForItem(tvItem, config, {
      fetchFn: fetchMock as unknown as typeof fetch,
      computeHash: async () => ({ videoHash: '0000000000000000', videoSize: 1024 }),
      providerRegistry: registry,
      includeExhaustedProviders: true,
      onProviderSummaries: (s) => {
        summaries = s;
      }
    });

    expect(candidates.some((c) => c.provider === 'opensubtitles-rest')).toBe(true);
    expect(summaries.find((s) => s.provider === 'opensubtitles-rest')).toMatchObject({
      provider: 'opensubtitles-rest',
      count: 1,
      outcome: 'ok'
    });
    expect(summaries.find((s) => s.provider === 'yify')).toMatchObject({
      provider: 'yify',
      count: 0,
      outcome: 'unsupported'
    });
    expect(summaries.find((s) => s.provider === 'subdl')).toMatchObject({
      provider: 'subdl',
      count: 0,
      outcome: 'skipped'
    });
  });
});
