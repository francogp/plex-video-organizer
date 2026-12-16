import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { SUBTITLE_SYNC_ALGO_VERSION } from '../../src/domain/constants.ts';
import { parseSrtDialogCues } from '../../src/domain/subtitleSync.ts';
import {
  asIso639_2Code,
  asItemId,
  type ScannedItem,
  type SubtitleCandidate
} from '../../src/domain/types.ts';
import type { AppConfig } from '../../src/server/config.ts';
import { ApiRateLimitError } from '../../src/server/services/apiRateLimitGuard.ts';
import { openScanCacheDb, type ScanCacheDb } from '../../src/server/services/scanCacheDb.ts';

const mockExtractEmbeddedTextSubtitle = vi.fn();
const mockExtractPgsFramecrcWindows = vi.fn();
const mockExtractPgsFramecrcFull = vi.fn();
const mockExtractVocalEnergyEnvelope = vi.fn();
const mockSearchSpanishSubtitlesForItem = vi.fn();
const mockSearchEnglishSubtitlesForItem = vi.fn();
const mockDownloadSubtitleCandidateForItem = vi.fn();

vi.mock('../../src/server/services/media/ffmpegRunner.ts', () => ({
  extractEmbeddedTextSubtitle: (...args: unknown[]) => mockExtractEmbeddedTextSubtitle(...args),
  extractPgsFramecrcWindows: (...args: unknown[]) => mockExtractPgsFramecrcWindows(...args),
  extractPgsFramecrcFull: (...args: unknown[]) => mockExtractPgsFramecrcFull(...args),
  extractVocalEnergyEnvelope: (...args: unknown[]) => mockExtractVocalEnergyEnvelope(...args)
}));

vi.mock('../../src/server/services/subtitles/subtitleService.ts', () => ({
  searchSpanishSubtitlesForItem: (...args: unknown[]) => mockSearchSpanishSubtitlesForItem(...args),
  searchEnglishSubtitlesForItem: (...args: unknown[]) => mockSearchEnglishSubtitlesForItem(...args),
  downloadSubtitleCandidateForItem: (...args: unknown[]) =>
    mockDownloadSubtitleCandidateForItem(...args)
}));

const {
  deleteItemSubtitleShadow,
  findBestSubtitleCandidateForItem,
  purgeExpiredBackups,
  repairItemSubtitleSync,
  resolveSubtitleSyncEtaProfile,
  verifyItemSubtitleSync
} = await import('../../src/server/services/subtitles/subtitleSyncService.ts');

function buildDialogueSrt(count: number, offsetSec = 0): string {
  const lines: string[] = [];
  let cursor = 20;
  for (let i = 0; i < count; i++) {
    const gap = 4 + ((i * 7 + (i % 5) * 3) % 19);
    const dur = 1.4 + ((i * 3) % 5) * 0.4;
    const start = Math.max(0, cursor + offsetSec);
    const end = start + dur;
    const fmt = (s: number): string => {
      const ms = Math.round((s % 1) * 1000);
      const tot = Math.floor(s);
      const sec = tot % 60;
      const min = Math.floor(tot / 60) % 60;
      const hr = Math.floor(tot / 3600);
      return `${String(hr).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
    };
    lines.push(`${String(i + 1)}\n${fmt(start)} --> ${fmt(end)}\nLine ${String(i + 1)}`);
    cursor += dur + gap;
  }
  return lines.join('\n\n');
}

describe('subtitleSyncService', () => {
  let tmpDir: string;
  let inputDir: string;
  let configDir: string;
  let config: AppConfig;
  let db: ScanCacheDb;
  let videoPath: string;
  let spaPath: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sync-svc-'));
    inputDir = path.join(tmpDir, 'input');
    configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    videoPath = path.join(inputDir, 'Movie (2020).mkv');
    spaPath = path.join(inputDir, 'Movie (2020).spa.srt');
    await fs.writeFile(videoPath, 'video-bytes');
    await fs.writeFile(spaPath, buildDialogueSrt(220, -4.5));

    config = {
      inputDir,
      configDir,
      moviesDir: path.join(tmpDir, 'movies'),
      tvShowsDir: path.join(tmpDir, 'tv'),
      animatedMoviesDir: path.join(tmpDir, 'am'),
      animatedSeriesDir: path.join(tmpDir, 'as'),
      backupDir: path.join(tmpDir, 'backup'),
      port: 3000,
      host: '127.0.0.1',
      openSubtitlesApiKey: 'test-key'
    } as unknown as AppConfig;

    db = await openScanCacheDb(configDir, undefined, undefined, true);
  });

  afterEach(async () => {
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeItem(overrides: Partial<ScannedItem> = {}): ScannedItem {
    return {
      id: asItemId('item-1'),
      sourcePath: videoPath,
      relativePath: 'Movie (2020).mkv',
      fileName: 'Movie (2020).mkv',
      mediaKind: 'movie',
      parsedTitle: 'Movie',
      parsedYear: 2020,
      episodeOrder: 'aired',
      category: 'movies',
      include: true,
      tags: [],
      warnings: [],
      candidates: [],
      probe: {
        formatName: 'matroska',
        durationSeconds: 3600,
        sizeBytes: 11,
        bitrateBps: 1000,
        videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }],
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'ac3',
            language: asIso639_2Code('eng'),
            channels: 6,
            isDefault: true
          }
        ],
        subtitleStreams: [
          {
            index: 2,
            streamOrder: 0,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            isForced: false,
            isHearingImpaired: false
          }
        ]
      },
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [spaPath],
        needsUserPrompt: false,
        audioNormalization: { mode: 'copy', codec: 'auto', downmixStereo: false }
      },
      externalSubtitles: [
        {
          path: spaPath,
          relativePath: 'Movie (2020).spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false,
          downloadOrigin: 'auto'
        }
      ],
      ...overrides
    };
  }

  it(
    'verifies via Tier 1 embedded_text, auto-repairs auto downloads with backup, and caches in SQLite',
    { timeout: 15000 },
    async () => {
      mockExtractEmbeddedTextSubtitle.mockResolvedValue(buildDialogueSrt(220, 0));
      const item = makeItem();

      const res = await verifyItemSubtitleSync(item, config, db, { autoRepair: true });
      expect(res.report?.referenceSource).toBe('embedded_text');
      expect(res.report?.classification).toBe('OK');
      expect(res.report?.repaired).toBe(true);

      // Second call hits SQLite cache without invoking FFmpeg again.
      mockExtractEmbeddedTextSubtitle.mockClear();
      db.setSubtitleSyncOverride(
        'input',
        'Movie (2020).spa.srt',
        (await fs.stat(spaPath)).size,
        true
      );
      const cached = await verifyItemSubtitleSync(res.item, config, db);
      expect(mockExtractEmbeddedTextSubtitle).not.toHaveBeenCalled();
      expect(cached.report?.ignoredByUser).toBe(true);
      expect(SUBTITLE_SYNC_ALGO_VERSION).toBe(5);
    }
  );

  it('escalates to Tier 4 external .eng.srt when Tier 1/2 absent and Tier 3 audio is inconclusive', async () => {
    const engPath = path.join(inputDir, 'Movie (2020).eng.srt');
    await fs.writeFile(engPath, buildDialogueSrt(220, 0));
    await fs.writeFile(spaPath, buildDialogueSrt(220, 0));
    mockExtractVocalEnergyEnvelope.mockResolvedValue(new Float32Array(0));

    const item = makeItem({
      probe: {
        ...makeItem().probe,
        subtitleStreams: []
      },
      externalSubtitles: [
        ...makeItem().externalSubtitles,
        {
          path: engPath,
          relativePath: 'Movie (2020).eng.srt',
          extension: '.srt',
          language: asIso639_2Code('eng'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        }
      ]
    });

    const res = await verifyItemSubtitleSync(item, config, db);
    expect(res.report?.referenceSource).toBe('external_eng_fallback');
    expect(res.report?.classification).toBe('OK');
    expect(res.report?.confidencePercent).toBeLessThanOrEqual(70);
  });

  it(
    'supports manual repair and deleteItemSubtitleShadow cleanup',
    { timeout: 15000 },
    async () => {
      mockExtractEmbeddedTextSubtitle.mockResolvedValue(buildDialogueSrt(220, 0));
      const item = makeItem({
        externalSubtitles: [
          {
            ...makeItem().externalSubtitles[0]!,
            downloadOrigin: 'manual'
          }
        ]
      });

      const repaired = await repairItemSubtitleSync(item, config, db);
      expect(repaired.report?.repaired).toBe(true);
      expect(repaired.report?.classification).toBe('OK');
      expect(Math.abs(repaired.report?.offsetSec ?? 99)).toBeLessThanOrEqual(0.35);

      const rechecked = await verifyItemSubtitleSync(repaired.item, config, db, {
        bypassCache: true
      });
      expect(rechecked.report?.classification).toBe('OK');

      const afterDelete = await deleteItemSubtitleShadow(repaired.item, config, db);
      expect(afterDelete.externalSubtitles).toHaveLength(0);
      await expect(fs.stat(spaPath)).rejects.toThrow('ENOENT');
      await expect(purgeExpiredBackups(configDir, -1000)).resolves.toBe(0);
    }
  );

  it('rejects repair without modifying file if post-repair alignment would degrade to LOW_CONFIDENCE', async () => {
    const refCues = buildDialogueSrt(220, 0);
    mockExtractEmbeddedTextSubtitle.mockResolvedValue(refCues);
    const brokenSrt = '1\n00:00:05,000 --> 00:00:07,000\nOnly one line\n';
    await fs.writeFile(spaPath, brokenSrt, 'utf8');
    await expect(repairItemSubtitleSync(makeItem(), config, db)).rejects.toThrow(
      'Subtitle sync report is not repairable.'
    );
    await expect(fs.readFile(spaPath, 'utf8')).resolves.toBe(brokenSrt);
  });

  it('prioritizes keyless providers before slicing MAX_CANDIDATES_PER_SEARCH and survives ApiRateLimitError', async () => {
    mockExtractEmbeddedTextSubtitle.mockResolvedValue(buildDialogueSrt(220, 0));
    const keyedCand: SubtitleCandidate = {
      id: 'k-1',
      provider: 'opensubtitles-rest',
      releaseName: 'keyed.srt',
      language: asIso639_2Code('spa'),
      variant: 'neutral',
      score: 100,
      downloadUrl: 'https://example.com/keyed.srt',
      isArchive: false,
      hashMatch: false
    };
    const keylessBad: SubtitleCandidate = {
      id: 'y-1',
      provider: 'yify',
      releaseName: 'yify-bad.srt',
      language: asIso639_2Code('spa'),
      variant: 'neutral',
      score: 50,
      downloadUrl: 'https://example.com/yify-bad.srt',
      isArchive: false,
      hashMatch: false
    };
    const keylessGood: SubtitleCandidate = {
      id: 'p-1',
      provider: 'podnapisi',
      releaseName: 'podnapisi-good.srt',
      language: asIso639_2Code('spa'),
      variant: 'neutral',
      score: 40,
      downloadUrl: 'https://example.com/podnapisi-good.srt',
      isArchive: false,
      hashMatch: false
    };

    mockSearchSpanishSubtitlesForItem.mockResolvedValue([keyedCand, keylessBad, keylessGood]);
    const callOrder: string[] = [];
    mockDownloadSubtitleCandidateForItem.mockImplementation(
      async (
        _item: ScannedItem,
        cand: SubtitleCandidate,
        _cfg: AppConfig,
        deps: { targetDir?: string }
      ) => {
        callOrder.push(cand.provider);
        if (cand.provider === 'yify') {
          throw new ApiRateLimitError('yify', 'rate limited');
        }
        const outPath = path.join(deps.targetDir ?? tmpDir, `${cand.id}.spa.srt`);
        await fs.writeFile(outPath, buildDialogueSrt(220, 0));
        return {
          path: outPath,
          relativePath: path.basename(outPath),
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false,
          downloadedFrom: cand.provider
        };
      }
    );

    const res = await findBestSubtitleCandidateForItem(makeItem(), config, db);
    expect(callOrder).toEqual(['yify', 'podnapisi']);
    expect(res.report?.classification).toBe('OK');
  });

  it('evaluates Tier 2 embedded_pgs and Tier 3 direct_audio_fc', { timeout: 15000 }, async () => {
    const pgsLines: string[] = ['#tb 0: 1/1000'];
    let pgsCursor = 20;
    for (let i = 0; i < 220; i++) {
      const gap = 4 + ((i * 7 + (i % 5) * 3) % 19);
      const dur = 1.4 + ((i * 3) % 5) * 0.4;
      const startMs = Math.round(pgsCursor * 1000);
      const endMs = Math.round((pgsCursor + dur) * 1000);
      pgsLines.push(
        `0, ${String(startMs)}, ${String(startMs)}, 0, 2000, 0x11111111`,
        `0, ${String(endMs)}, ${String(endMs)}, 0, 20, 0x00000000`
      );
      pgsCursor += dur + gap;
    }
    mockExtractPgsFramecrcWindows.mockResolvedValue(pgsLines.join('\n'));
    await fs.writeFile(spaPath, buildDialogueSrt(220, 0));

    const pgsItem = makeItem({
      probe: {
        ...makeItem().probe,
        subtitleStreams: [
          {
            index: 2,
            streamOrder: 0,
            codecName: 'hdmv_pgs_subtitle',
            language: asIso639_2Code('eng'),
            isForced: false,
            isHearingImpaired: false
          }
        ]
      }
    });
    const pgsRes = await verifyItemSubtitleSync(pgsItem, config, db, { bypassCache: true });
    expect(pgsRes.report?.referenceSource).toBe('embedded_pgs');

    const engPgsOverAraTextItem = makeItem({
      probe: {
        ...makeItem().probe,
        subtitleStreams: [
          {
            index: 2,
            streamOrder: 0,
            codecName: 'hdmv_pgs_subtitle',
            language: asIso639_2Code('eng'),
            isForced: false,
            isHearingImpaired: false
          },
          {
            index: 3,
            streamOrder: 1,
            codecName: 'subrip',
            language: asIso639_2Code('ara'),
            isForced: false,
            isHearingImpaired: false
          }
        ]
      }
    });
    const prefRes = await verifyItemSubtitleSync(engPgsOverAraTextItem, config, db, {
      bypassCache: true
    });
    expect(prefRes.report?.referenceSource).toBe('embedded_pgs');

    // Tier 3 direct_audio_fc with empty subtitleStreams
    const timeline = new Float32Array(3600 * 10);
    let cursor = 20;
    for (let i = 0; i < 220; i++) {
      const gap = 4 + ((i * 7 + (i % 5) * 3) % 19);
      const dur = 1.4 + ((i * 3) % 5) * 0.4;
      const startBin = Math.floor(cursor * 10);
      const endBin = Math.floor((cursor + dur) * 10);
      for (let b = startBin; b <= endBin && b < timeline.length; b++) {
        timeline[b] = 0.8;
      }
      cursor += dur + gap;
    }
    mockExtractVocalEnergyEnvelope.mockResolvedValue(timeline);
    const audioItem = makeItem({
      probe: {
        ...makeItem().probe,
        subtitleStreams: []
      }
    });
    const audioRes = await verifyItemSubtitleSync(audioItem, config, db, { bypassCache: true });
    expect(audioRes.report?.referenceSource).toBe('direct_audio_fc');
    expect(audioRes.report?.classification).toBe('OK');
  });

  it('excludes Signs & Songs tracks and selects forced full-dialogue track on inverted anime MKVs', async () => {
    await fs.writeFile(spaPath, buildDialogueSrt(220, 0));
    mockExtractEmbeddedTextSubtitle.mockImplementation(async (_filePath, streamIdx) => {
      if (streamIdx === 3) {
        return buildDialogueSrt(220, 0);
      }
      return '';
    });

    const animeItem = makeItem({
      probe: {
        ...makeItem().probe,
        subtitleStreams: [
          {
            index: 3,
            streamOrder: 0,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            title: 'English Subs',
            isForced: true,
            isHearingImpaired: false
          },
          {
            index: 4,
            streamOrder: 1,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            title: 'Signs & Songs',
            isForced: false,
            isHearingImpaired: false
          }
        ]
      }
    });

    const res = await verifyItemSubtitleSync(animeItem, config, db, { bypassCache: true });
    expect(mockExtractEmbeddedTextSubtitle).toHaveBeenCalledTimes(1);
    expect(mockExtractEmbeddedTextSubtitle.mock.calls[0]?.[1]).toBe(3);
    expect(res.report?.referenceSource).toBe('embedded_text');
    expect(res.report?.classification).toBe('OK');
  });

  it('rejects sparse genuine forced track in Stage 2 and falls back to Tier 3 direct_audio_fc', async () => {
    await fs.writeFile(spaPath, buildDialogueSrt(220, 0));
    mockExtractEmbeddedTextSubtitle.mockResolvedValue(buildDialogueSrt(8, 0));

    const timeline = new Float32Array(3600 * 10);
    let cursor = 20;
    for (let i = 0; i < 220; i++) {
      const gap = 4 + ((i * 7 + (i % 5) * 3) % 19);
      const dur = 1.4 + ((i * 3) % 5) * 0.4;
      const startBin = Math.floor(cursor * 10);
      const endBin = Math.floor((cursor + dur) * 10);
      for (let b = startBin; b <= endBin && b < timeline.length; b++) {
        timeline[b] = 0.8;
      }
      cursor += dur + gap;
    }
    mockExtractVocalEnergyEnvelope.mockResolvedValue(timeline);

    const forcedOnlyItem = makeItem({
      probe: {
        ...makeItem().probe,
        subtitleStreams: [
          {
            index: 2,
            streamOrder: 0,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            title: 'English (Forced)',
            isForced: true,
            isHearingImpaired: false
          }
        ]
      }
    });

    const res = await verifyItemSubtitleSync(forcedOnlyItem, config, db, { bypassCache: true });
    expect(res.report?.referenceSource).toBe('direct_audio_fc');
    expect(res.report?.classification).toBe('OK');
  });

  it('rejects sparse untitled non-forced track in Stage 2 and continues to forced full-dialogue track', async () => {
    await fs.writeFile(spaPath, buildDialogueSrt(220, 0));
    mockExtractEmbeddedTextSubtitle.mockImplementation(async (_filePath, streamIdx) => {
      if (streamIdx === 4) {
        return buildDialogueSrt(8, 0);
      }
      if (streamIdx === 3) {
        return buildDialogueSrt(220, 0);
      }
      return '';
    });

    const untitledSparseItem = makeItem({
      probe: {
        ...makeItem().probe,
        subtitleStreams: [
          {
            index: 3,
            streamOrder: 0,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            title: 'English Subs',
            isForced: true,
            isHearingImpaired: false
          },
          {
            index: 4,
            streamOrder: 1,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            isForced: false,
            isHearingImpaired: false
          }
        ]
      }
    });

    const res = await verifyItemSubtitleSync(untitledSparseItem, config, db, {
      bypassCache: true
    });
    expect(mockExtractEmbeddedTextSubtitle.mock.calls.map((c) => c[1])).toContain(4);
    expect(mockExtractEmbeddedTextSubtitle.mock.calls.map((c) => c[1])).toContain(3);
    expect(res.report?.referenceSource).toBe('embedded_text');
    expect(res.report?.classification).toBe('OK');
  });

  it('skips FFmpeg when manualVerified or ignoredByUser is persisted even without cache, and clears manualVerified on bypassCache when reference is found', async () => {
    await fs.writeFile(spaPath, buildDialogueSrt(220, 0));
    const stat = await fs.stat(spaPath);
    db.setSubtitleSyncManualVerified('input', 'Movie (2020).spa.srt', stat.size, true);

    mockExtractEmbeddedTextSubtitle.mockClear();
    mockExtractVocalEnergyEnvelope.mockClear();

    const skipped = await verifyItemSubtitleSync(makeItem(), config, db);
    expect(mockExtractEmbeddedTextSubtitle).not.toHaveBeenCalled();
    expect(mockExtractVocalEnergyEnvelope).not.toHaveBeenCalled();
    expect(skipped.report?.manualVerified).toBe(true);
    expect(skipped.report?.referenceSource).toBe('none');
    expect(typeof skipped.report?.firstVoiceSubSec).toBe('number');

    mockExtractEmbeddedTextSubtitle.mockResolvedValueOnce(buildDialogueSrt(220, 0));
    const rechecked = await verifyItemSubtitleSync(makeItem(), config, db, { bypassCache: true });
    expect(rechecked.report?.referenceSource).toBe('embedded_text');
    expect(rechecked.report?.manualVerified).toBe(false);
    expect(db.getSubtitleSyncManualVerified('input', 'Movie (2020).spa.srt', stat.size)).toBe(
      false
    );
  });

  function makeStereoAudioOnlyItem(
    extraSubtitles: ScannedItem['externalSubtitles'] = []
  ): ScannedItem {
    return makeItem({
      probe: {
        ...makeItem().probe,
        durationSeconds: 185,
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
      externalSubtitles: [...makeItem().externalSubtitles, ...extraSubtitles]
    });
  }

  it(
    'preserves Tier 3 direct_audio_fc diagnostic windows on LOW_CONFIDENCE when no Tier 4 .eng.srt exists',
    { timeout: 15000 },
    async () => {
      await fs.writeFile(spaPath, buildDialogueSrt(16, 0));
      const noisyRms = new Float32Array(50);
      noisyRms.fill(0.05);
      mockExtractVocalEnergyEnvelope.mockResolvedValue(noisyRms);

      const baseStereo = makeStereoAudioOnlyItem();
      const stereoItem: ScannedItem = {
        ...baseStereo,
        probe: { ...baseStereo.probe, durationSeconds: 300 }
      };
      const res = await verifyItemSubtitleSync(stereoItem, config, db);
      expect(res.report?.classification).toBe('LOW_CONFIDENCE');
      expect(res.report?.referenceSource).toBe('direct_audio_fc');
      expect(res.report?.windows).toHaveLength(5);
    }
  );

  it(
    'prioritizes Tier 4 external_eng_fallback when Tier 3 direct_audio_fc returns LOW_CONFIDENCE',
    { timeout: 15000 },
    async () => {
      await fs.writeFile(spaPath, buildDialogueSrt(8, 0));
      mockExtractVocalEnergyEnvelope.mockResolvedValue(new Float32Array(0));

      const engPath = path.join(inputDir, 'Movie (2020).eng.srt');
      await fs.writeFile(engPath, buildDialogueSrt(8, 0));
      const baseStereoWithEng = makeStereoAudioOnlyItem([
        {
          path: engPath,
          relativePath: 'Movie (2020).eng.srt',
          extension: '.srt',
          language: asIso639_2Code('eng'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        }
      ]);
      const stereoWithEng: ScannedItem = {
        ...baseStereoWithEng,
        probe: { ...baseStereoWithEng.probe, durationSeconds: 300 }
      };
      const resTier4 = await verifyItemSubtitleSync(stereoWithEng, config, db);
      expect(resTier4.report?.referenceSource).toBe('external_eng_fallback');
      expect(resTier4.report?.classification).toBe('OK');
    }
  );

  it(
    'auto-repairs stereo 2.0 direct_audio_fc CONSTANT_OFFSET without post-repair rejection at 5.1 thresholds',
    { timeout: 15000 },
    async () => {
      const refSrt = buildDialogueSrt(16, 30);
      await fs.writeFile(spaPath, buildDialogueSrt(16, 18));
      const cues = parseSrtDialogCues(refSrt);
      const rms = new Float32Array(2200);
      for (const cue of cues) {
        const s = Math.floor(cue.startSec * 10);
        const e = Math.floor(cue.endSec * 10);
        for (let i = s; i <= e && i < rms.length; i++) {
          rms[i] = 1.0;
        }
      }
      for (let i = 0; i < rms.length; i++) {
        if ((rms[i] ?? 0) === 0) {
          rms[i] = i % 2 === 0 ? 1.0 : 0.05;
        }
      }
      mockExtractVocalEnergyEnvelope.mockResolvedValue(rms);

      const stereoItem = makeStereoAudioOnlyItem();
      const res = await repairItemSubtitleSync(stereoItem, config, db);
      expect(res.report?.referenceSource).toBe('direct_audio_fc');
      expect(res.report?.classification).toBe('OK');
      expect(res.report?.repaired).toBe(true);
      expect(res.report?.meanCorr).toBeGreaterThanOrEqual(0.3);
      expect(res.report?.meanCorr).toBeLessThan(0.45);
    }
  );

  it('resolves ETA profile as default for text/PGS references and channel profile for audio Tier 3', () => {
    const textItem: ScannedItem = {
      ...makeStereoAudioOnlyItem(),
      probe: {
        ...makeStereoAudioOnlyItem().probe,
        subtitleStreams: [
          {
            index: 2,
            streamOrder: 0,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            isForced: false,
            isHearingImpaired: false
          }
        ]
      }
    };
    expect(resolveSubtitleSyncEtaProfile(textItem)).toBe('default');

    const stereoItem = makeStereoAudioOnlyItem();
    expect(resolveSubtitleSyncEtaProfile(stereoItem)).toBe('stereo');

    const surroundItem: ScannedItem = {
      ...stereoItem,
      probe: {
        ...stereoItem.probe,
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'ac3',
            channels: 6,
            language: asIso639_2Code('eng'),
            isDefault: true
          }
        ]
      }
    };
    expect(resolveSubtitleSyncEtaProfile(surroundItem)).toBe('surround');
  });

  it(
    'emits weighted Stage 1 (0..0.2) and Stage 2 (0.2..1) onProgress updates during Tier 3 audio verification',
    { timeout: 15000 },
    async () => {
      const refSrt = buildDialogueSrt(16, 0);
      await fs.writeFile(spaPath, buildDialogueSrt(16, 6));
      const cues = parseSrtDialogCues(refSrt);
      const rms = new Float32Array(2200);
      for (const cue of cues) {
        const s = Math.floor(cue.startSec * 10);
        const e = Math.floor(cue.endSec * 10);
        for (let i = s; i <= e && i < rms.length; i++) {
          rms[i] = 1.0;
        }
      }
      let callIndex = 0;
      mockExtractVocalEnergyEnvelope.mockImplementation(
        async (
          _mediaPath: string,
          _streamIdx: number,
          _channels: number,
          _windows: unknown,
          _registerChild: unknown,
          options?: { onProgress?: (u: { percent: number; outTimeSec?: number }) => void }
        ) => {
          callIndex += 1;
          options?.onProgress?.({ percent: 50, outTimeSec: 50 });
          options?.onProgress?.({ percent: 100, outTimeSec: 100 });
          return callIndex === 1 ? new Float32Array(2200) : rms;
        }
      );

      const reportedPercents: number[] = [];
      const baseStereo = makeStereoAudioOnlyItem();
      const stereoItem: ScannedItem = {
        ...baseStereo,
        probe: { ...baseStereo.probe, durationSeconds: 300 }
      };
      await verifyItemSubtitleSync(stereoItem, config, db, {
        onProgress: (u) => reportedPercents.push(u.percent)
      });

      expect(reportedPercents.some((p) => p > 0 && p <= 20)).toBe(true);
      expect(reportedPercents.some((p) => p > 20 && p <= 100)).toBe(true);
    }
  );

  it(
    'downloads persistent .eng.srt on Tier 3 LOW_CONFIDENCE when an exact hashMatch candidate exists',
    { timeout: 15000 },
    async () => {
      const spaSrt = buildDialogueSrt(8, 0);
      await fs.writeFile(spaPath, spaSrt);
      const engPath = path.join(tmpDir, 'Movie (2020).eng.srt');
      await fs.writeFile(engPath, spaSrt);

      mockExtractVocalEnergyEnvelope.mockResolvedValue(new Float32Array(0));
      mockSearchEnglishSubtitlesForItem.mockResolvedValue([
        {
          id: 'eng-non-hash',
          provider: 'yify',
          language: asIso639_2Code('eng'),
          variant: 'neutral',
          releaseName: 'Movie.2020.YIFY',
          downloadUrl: 'https://example.test/non-hash.zip',
          hashMatch: false,
          score: 50,
          isArchive: true
        },
        {
          id: 'eng-hash',
          provider: 'opensubtitles-stremio',
          language: asIso639_2Code('eng'),
          variant: 'neutral',
          releaseName: 'Movie.2020.ExactHash',
          downloadUrl: 'https://example.test/hash.srt',
          hashMatch: true,
          score: 100,
          isArchive: false
        }
      ]);
      mockDownloadSubtitleCandidateForItem.mockResolvedValue({
        path: engPath,
        relativePath: 'Movie (2020).eng.srt',
        extension: '.srt',
        language: asIso639_2Code('eng'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false,
        downloadedFrom: 'opensubtitles-stremio'
      });

      const baseStereo = makeStereoAudioOnlyItem();
      const stereoItem: ScannedItem = {
        ...baseStereo,
        probe: { ...baseStereo.probe, durationSeconds: 300 }
      };
      const res = await verifyItemSubtitleSync(stereoItem, config, db);

      expect(mockDownloadSubtitleCandidateForItem).toHaveBeenCalledTimes(1);
      expect(mockDownloadSubtitleCandidateForItem).toHaveBeenCalledWith(
        stereoItem,
        expect.objectContaining({ id: 'eng-hash', hashMatch: true }),
        config,
        expect.objectContaining({ language: asIso639_2Code('eng') })
      );
      expect(res.report?.referenceSource).toBe('external_eng_fallback');
      expect(res.report?.classification).toBe('OK');
      expect(
        res.item.externalSubtitles.some(
          (s) => s.language === asIso639_2Code('eng') && s.path === engPath
        )
      ).toBe(true);
    }
  );

  it(
    'skips online English fallback downloads when no candidate has hashMatch=true',
    { timeout: 15000 },
    async () => {
      await fs.writeFile(spaPath, buildDialogueSrt(8, 0));
      mockExtractVocalEnergyEnvelope.mockResolvedValue(new Float32Array(0));
      mockDownloadSubtitleCandidateForItem.mockClear();
      mockSearchEnglishSubtitlesForItem.mockResolvedValue([
        {
          id: 'eng-non-hash',
          provider: 'podnapisi',
          language: asIso639_2Code('eng'),
          variant: 'neutral',
          releaseName: 'Movie.2020.OtherCut',
          downloadUrl: 'https://example.test/other.zip',
          hashMatch: false,
          score: 80,
          isArchive: true
        }
      ]);

      const baseStereo = makeStereoAudioOnlyItem();
      const stereoItem: ScannedItem = {
        ...baseStereo,
        probe: { ...baseStereo.probe, durationSeconds: 300 }
      };
      const res = await verifyItemSubtitleSync(stereoItem, config, db);

      expect(mockDownloadSubtitleCandidateForItem).not.toHaveBeenCalled();
      expect(res.report?.classification).toBe('LOW_CONFIDENCE');
    }
  );
});
