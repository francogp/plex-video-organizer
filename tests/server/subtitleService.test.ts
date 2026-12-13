import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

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
import { searchPodnapisiSubtitles } from '../../src/server/services/subtitles/providers/podnapisiProvider.ts';
import { searchSubdlSubtitles } from '../../src/server/services/subtitles/providers/subdlProvider.ts';
import { SubtitleProviderRegistry } from '../../src/server/services/subtitles/subtitleProviderRegistry.ts';
import { rankSubtitleCandidates } from '../../src/server/services/subtitles/subtitleScorer.ts';
import {
  downloadSubtitleCandidateForItem,
  searchSpanishSubtitlesForItem
} from '../../src/server/services/subtitles/subtitleService.ts';
import { extractSubtitleFromZip } from '../../src/server/services/subtitles/zipExtractor.ts';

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

function buildMultiEntryZip(
  entries: readonly { readonly name: string; readonly content: Buffer }[]
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const compressed = deflateRawSync(entry.content);
    const nameBuf = Buffer.from(entry.name, 'utf8');

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.content.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

describe('season-pack and episode-matching guards', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it('extractSubtitleFromZip selects exact episode from a season-pack ZIP and returns null when missing', () => {
    const packZip = buildMultiEntryZip([
      {
        name: 'Stargate.SG-1.S08E01.srt',
        content: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nEp 1')
      },
      {
        name: 'Stargate.SG-1.S08E04.srt',
        content: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nEp 4')
      },
      {
        name: 'Stargate.SG-1.S08E10.srt',
        content: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nEp 10')
      }
    ]);

    const matched = extractSubtitleFromZip(packZip, { seasonNumber: 8, episodeNumber: 4 });
    expect(matched?.fileName).toBe('Stargate.SG-1.S08E04.srt');
    expect(matched?.content.toString('utf8')).toContain('Ep 4');

    const missing = extractSubtitleFromZip(packZip, { seasonNumber: 8, episodeNumber: 9 });
    expect(missing).toBeNull();

    const singleWrong = buildMultiEntryZip([
      {
        name: 'Stargate.SG-1.S08E01.srt',
        content: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nEp 1')
      }
    ]);
    expect(extractSubtitleFromZip(singleWrong, { seasonNumber: 8, episodeNumber: 4 })).toBeNull();
  });

  it('filters mismatched episodes in SubDL and Podnapisi providers while allowing matching episodes and covering packs', async () => {
    const subdlFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          status: true,
          subtitles: [
            { sd_id: 1, release_name: 'Show.S08E01.1080p', url: '/1.zip', season: 8, episode: 1 },
            {
              sd_id: 2,
              release_name: 'Show.S08.Complete',
              url: '/pack.zip',
              season: 8,
              episode_from: 1,
              episode_end: 20,
              full_season: true
            },
            { sd_id: 3, release_name: 'Show.S08E04.1080p', url: '/4.zip', season: 8, episode: 4 }
          ]
        }),
        { status: 200 }
      );
    });

    const subdlResults = await searchSubdlSubtitles(
      {
        title: 'Show',
        mediaKind: 'tv',
        seasonNumber: 8,
        episodeNumber: 4,
        sourceFileName: 'Show.S08E04.mkv'
      },
      'key',
      subdlFetch
    );
    expect(subdlResults.map((r) => r.id)).toEqual(['2', '3']);

    const podFetch = vi.fn(async () => {
      return new Response(
        `<results>
          <subtitle><pid>10</pid><url>/s/10</url><release>Show.S08E01</release><downloads>5</downloads><tvSeason>8</tvSeason><tvEpisode>1</tvEpisode></subtitle>
          <subtitle><pid>11</pid><url>/s/11</url><release>Show.S08E04</release><downloads>5</downloads><tvSeason>8</tvSeason><tvEpisode>4</tvEpisode></subtitle>
        </results>`,
        { status: 200 }
      );
    });

    const podResults = await searchPodnapisiSubtitles(
      {
        title: 'Show',
        mediaKind: 'tv',
        seasonNumber: 8,
        episodeNumber: 4,
        sourceFileName: 'Show.S08E04.mkv'
      },
      podFetch
    );
    expect(podResults.map((r) => r.id)).toEqual(['podnapisi-11']);
  });

  it('rankSubtitleCandidates boosts exact episode match and penalizes mismatched episodes and season packs', () => {
    const ranked = rankSubtitleCandidates(
      [
        {
          id: 'wrong',
          provider: 'subdl',
          language: asIso639_2Code('spa'),
          variant: 'latam',
          releaseName: 'Stargate.SG-1.S08E01.1080p.BluRay.x265',
          downloadUrl: 'https://example.com/wrong.zip',
          hashMatch: false,
          isArchive: true
        },
        {
          id: 'pack',
          provider: 'subdl',
          language: asIso639_2Code('spa'),
          variant: 'latam',
          releaseName: 'Stargate.SG-1.S08.Complete.1080p.BluRay.x265',
          downloadUrl: 'https://example.com/pack.zip',
          hashMatch: false,
          isArchive: true
        },
        {
          id: 'exact',
          provider: 'opensubtitles-stremio',
          language: asIso639_2Code('spa'),
          variant: 'latam',
          releaseName: 'Stargate.SG-1.S08E04.1080p.BluRay.x265',
          downloadUrl: 'https://example.com/exact.srt',
          hashMatch: false,
          isArchive: false
        }
      ],
      'Stargate SG-1 - S08E04 - Zero Hour (1080p x265 EDGE2020).mkv'
    );

    expect(ranked.map((r) => r.id)).toEqual(['exact', 'pack', 'wrong']);
    expect(ranked[0]?.score).toBeGreaterThan(ranked[1]?.score ?? 0);
    expect(ranked[2]?.score).toBeLessThan(0);
  });

  it('downloadSubtitleCandidateForItem extracts only matching episode from season-pack ZIP', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sub-pack-'));
    tempDirs.push(dir);
    const videoPath = path.join(dir, 'Stargate SG-1 - S08E04 - Zero Hour.mkv');
    await fs.writeFile(videoPath, 'video');

    const packZip = buildMultiEntryZip([
      {
        name: 'Stargate.SG-1.S08E01.srt',
        content: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nWrong Ep 1')
      },
      {
        name: 'Stargate.SG-1.S08E04.srt',
        content: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nCorrect Ep 4')
      }
    ]);

    const tvItem: ScannedItem = {
      ...buildItem(videoPath),
      mediaKind: 'tv',
      category: 'tv-shows',
      episode: {
        seasonNumber: 8,
        episodeStart: 4,
        episodeEnd: 4
      }
    };
    const candidate: SubtitleCandidate = {
      id: 'pack-1',
      provider: 'subdl',
      language: asIso639_2Code('spa'),
      variant: 'latam',
      releaseName: 'Stargate.SG-1.S08.Complete',
      downloadUrl: 'https://dl.subdl.com/pack.zip',
      hashMatch: false,
      score: 100,
      isArchive: true
    };
    const config = { inputDir: dir, configDir: dir } as unknown as AppConfig;
    const fetchMock = vi.fn(async () => new Response(new Uint8Array(packZip), { status: 200 }));

    const saved = await downloadSubtitleCandidateForItem(tvItem, candidate, config, {
      fetchFn: fetchMock as unknown as typeof fetch
    });
    const written = await fs.readFile(saved.path, 'utf8');
    expect(written).toContain('Correct Ep 4');
    expect(written).not.toContain('Wrong Ep 1');
  });
});
