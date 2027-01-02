import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'node:sqlite';

import { describe, expect, it, vi } from 'vite-plus/test';

import { SCAN_CACHE_RETENTION_MS } from '../../src/domain/constants.ts';
import {
  asIso639_2Code,
  asItemId,
  asJobId,
  type AudioTrackAnalysis,
  type MediaProbeSummary
} from '../../src/domain/types.ts';
import { computeFastFileFingerprint } from '../../src/server/services/fileFingerprint.ts';
import { openScanCacheDb } from '../../src/server/services/scanCacheDb.ts';
import {
  enrichItemsWithAudioAnalysis,
  scanInputDirectory
} from '../../src/server/services/scanner.ts';

const SAMPLE_PROBE: MediaProbeSummary = {
  formatName: 'matroska',
  durationSeconds: 120,
  sizeBytes: 1024,
  bitrateBps: 500_000,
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

const SAMPLE_AUDIO: readonly AudioTrackAnalysis[] = [
  {
    streamOrder: 0,
    meanVolumeDb: -18.5,
    maxVolumeDb: -2.0,
    recommendedGainDb: 2.5,
    suggestion: 'ok'
  }
];

describe('scanCacheDb (node:sqlite)', () => {
  it('initializes versioned STRICT tables in-memory, supports upsert/touch, and prunes expired rows', async () => {
    const db = await openScanCacheDb('', ':memory:');
    try {
      expect(db.getDbVersion()).toBe('20270101223500_add_content_hash_scan_cache_indexes');

      const t0 = 1_700_000_000_000;
      db.setProbe(
        'Movie.mkv::1024::1000',
        { relativePath: 'Movie.mkv', sizeBytes: 1024, mtimeMs: 1000 },
        SAMPLE_PROBE,
        t0
      );
      db.setAudio(
        'Movie.mkv::1024::1000',
        { relativePath: 'Movie.mkv', sizeBytes: 1024, mtimeMs: 1000 },
        SAMPLE_AUDIO,
        t0
      );

      // Touching only probe at t0 + 10 days refreshes its last_seen_at; audio stays at t0
      const t10Days = t0 + 10 * 24 * 60 * 60 * 1000;
      expect(db.getProbe('Movie.mkv::1024::1000', t10Days)?.durationSeconds).toBe(120);

      // At t0 + 15 days (> 14 days), stale audio is pruned while recently-seen probe survives
      const t15Days = t0 + SCAN_CACHE_RETENTION_MS + 24 * 60 * 60 * 1000;
      const pruned = db.pruneExpired(SCAN_CACHE_RETENTION_MS, t15Days);
      expect(pruned).toEqual({ probeDeleted: 0, audioDeleted: 1 });
      expect(db.getProbe('Movie.mkv::1024::1000', t15Days)).toBeDefined();
      expect(db.getAudio('Movie.mkv::1024::1000', t15Days)).toBeUndefined();

      db.upsertItemTrackOverrides(
        [
          {
            relativePath: 'Show/ep1.mp4',
            sizeBytes: 2048,
            trackSelection: {
              audioTracks: [
                {
                  streamOrder: 0,
                  include: true,
                  language: 'spa' as ReturnType<
                    typeof import('../../src/domain/types.ts').asIso639_2Code
                  >,
                  isDefault: true
                }
              ],
              subtitleMergeMode: 'keep-and-add',
              includedInternalSubtitles: [],
              externalSubtitleOrder: [],
              needsUserPrompt: false,
              audioFilterCustomized: true
            }
          }
        ],
        t0
      );
      expect(db.getAllItemTrackOverrides().get('Show/ep1.mp4')?.sizeBytes).toBe(2048);
      db.touchItemTrackOverrides(['Show/ep1.mp4'], t10Days);
      db.pruneExpired(SCAN_CACHE_RETENTION_MS, t15Days);
      expect(db.getAllItemTrackOverrides().has('Show/ep1.mp4')).toBe(true);
      db.deleteItemTrackOverrides(['Show/ep1.mp4']);
      expect(db.getAllItemTrackOverrides().has('Show/ep1.mp4')).toBe(false);

      // Manual overrides: standalone insert (without track selection), co-existence, touch, and delete
      db.upsertItemManualOverrides(
        [
          {
            relativePath: 'Anime/Gasaraki - 01.mkv',
            sizeBytes: 4096,
            payload: {
              mediaKind: 'tv',
              category: 'animated-series',
              edition: null,
              episodeOrder: 'absolute',
              include: false,
              userOverrides: { mediaKind: true, category: true }
            }
          }
        ],
        t0
      );
      expect(db.getAllItemTrackOverrides().has('Anime/Gasaraki - 01.mkv')).toBe(false);
      const loadedManual = db.getAllItemManualOverrides().get('Anime/Gasaraki - 01.mkv');
      expect(loadedManual?.sizeBytes).toBe(4096);
      expect(loadedManual?.payload.category).toBe('animated-series');
      expect(loadedManual?.payload.edition).toBeNull();
      expect(loadedManual?.payload.userOverrides?.category).toBe(true);

      db.touchItemManualOverrides(['Anime/Gasaraki - 01.mkv'], t10Days);
      db.pruneExpired(SCAN_CACHE_RETENTION_MS, t15Days);
      expect(db.getAllItemManualOverrides().has('Anime/Gasaraki - 01.mkv')).toBe(true);
      db.deleteItemManualOverrides(['Anime/Gasaraki - 01.mkv']);
      expect(db.getAllItemManualOverrides().has('Anime/Gasaraki - 01.mkv')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('migrates legacy probe-cache.json and audio-cache.json on first open', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sqlite-migrate-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'probe-cache.json'),
        JSON.stringify([['Old.mkv::500::123', SAMPLE_PROBE]]),
        'utf8'
      );
      await fs.writeFile(
        path.join(tmpDir, 'audio-cache.json'),
        JSON.stringify([['Old.mkv::500::123', SAMPLE_AUDIO]]),
        'utf8'
      );

      const db = await openScanCacheDb(tmpDir);
      try {
        expect(db.getProbe('Old.mkv::500::123')).toEqual(SAMPLE_PROBE);
        expect(db.getAudio('Old.mkv::500::123')).toEqual(SAMPLE_AUDIO);
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves completed audio analyses in SQLite when a scan is cancelled mid-way', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sqlite-cancel-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    try {
      await fs.mkdir(inputDir, { recursive: true });
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(path.join(inputDir, 'A (2020).mkv'), 'a');
      await fs.writeFile(path.join(inputDir, 'B (2021).mkv'), 'b');

      const items = await scanInputDirectory(inputDir, async () => SAMPLE_PROBE, undefined, {
        configDir
      });
      expect(items).toHaveLength(2);

      let cancelled = false;
      const firstRunAnalyzed: string[] = [];
      await enrichItemsWithAudioAnalysis(
        items,
        configDir,
        async (filePath, streamOrder) => {
          firstRunAnalyzed.push(path.basename(filePath));
          cancelled = true;
          return {
            streamOrder,
            meanVolumeDb: -16,
            maxVolumeDb: -1,
            recommendedGainDb: 0,
            suggestion: 'ok'
          };
        },
        {
          shouldCancel: () => cancelled
        }
      );
      expect(firstRunAnalyzed.length).toBeGreaterThanOrEqual(1);

      const secondRunAnalyzed: string[] = [];
      let reportedStats: { cacheHits: number; analyzed: number; pruned: number } | undefined;
      await enrichItemsWithAudioAnalysis(
        items,
        configDir,
        async (filePath, streamOrder) => {
          secondRunAnalyzed.push(path.basename(filePath));
          return {
            streamOrder,
            meanVolumeDb: -16,
            maxVolumeDb: -1,
            recommendedGainDb: 0,
            suggestion: 'ok'
          };
        },
        {
          onStats: (stats) => {
            reportedStats = stats;
          }
        }
      );

      // Every file completed before cancellation must be reused from SQLite without re-running FFmpeg
      for (const alreadyAnalyzed of firstRunAnalyzed) {
        expect(secondRunAnalyzed).not.toContain(alreadyAnalyzed);
      }
      expect(reportedStats?.cacheHits).toBe(firstRunAnalyzed.length);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-migrates legacy queue.json, metadata-cache.json, and scan-cache.sqlite and supports queue/metadata CRUD', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-appdb-mig-'));
    try {
      const { Database } = await import('node:sqlite');
      const prevSqlite = new Database(path.join(tmpDir, 'scan-cache.sqlite'));
      prevSqlite.exec(`
        CREATE TABLE probe_cache (
          cache_key TEXT PRIMARY KEY,
          relative_path TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          mtime_ms INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL
        );
        CREATE TABLE audio_cache (
          cache_key TEXT PRIMARY KEY,
          relative_path TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          mtime_ms INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL
        );
      `);
      prevSqlite
        .prepare('INSERT INTO probe_cache VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('Old.mkv::10::20', 'Old.mkv', 10, 20, JSON.stringify(SAMPLE_PROBE), 100, 200);
      prevSqlite
        .prepare('INSERT INTO audio_cache VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('Old.mkv::10::20', 'Old.mkv', 10, 20, JSON.stringify(SAMPLE_AUDIO), 100, 200);
      prevSqlite.close();

      await fs.writeFile(
        path.join(tmpDir, 'queue.json'),
        JSON.stringify({ revision: 7, items: [] }),
        'utf8'
      );
      const futureExp = Temporal.Now.instant().epochMilliseconds + 60_000;
      await fs.writeFile(
        path.join(tmpDir, 'metadata-cache.json'),
        JSON.stringify({
          version: 2,
          movieSearch: [['matrix', { value: [], expiresAt: futureExp }]],
          movieById: [],
          tvSearch: [],
          seriesById: [],
          episodeMaps: []
        }),
        'utf8'
      );

      const db = await openScanCacheDb(tmpDir);
      try {
        expect(db.getProbe('Old.mkv::10::20')).toEqual(SAMPLE_PROBE);
        expect(db.getAudio('Old.mkv::10::20')).toEqual(SAMPLE_AUDIO);
        expect(db.getQueueState()).toEqual({ revision: 7, items: [] });
        expect(db.getAllValidMetadata()).toHaveLength(1);

        db.saveQueueState(8, []);
        expect(db.getQueueState()?.revision).toBe(8);

        db.setMetadata('movieById', 'tt0133093', '{"title":"The Matrix"}', futureExp);
        expect(db.getAllValidMetadata()).toHaveLength(2);
        db.clearMetadata();
        expect(db.getAllValidMetadata()).toHaveLength(0);

        db.saveConflictResolutions({
          [asItemId('item-1')]: 'overwrite',
          [asItemId('item-2')]: 'ignore'
        });
        expect(db.getConflictResolutions()).toEqual({
          'item-1': 'overwrite',
          'item-2': 'ignore'
        });
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists server logs in SQLite, caps at 500 entries, and clears cleanly', async () => {
    const db = await openScanCacheDb('', ':memory:');
    try {
      for (let i = 1; i <= 505; i += 1) {
        db.appendLog({
          level: i % 10 === 0 ? 'error' : 'info',
          message: `log-${String(i)}`,
          timestamp: `2026-11-17T20:00:${String(i % 60).padStart(2, '0')}Z`
        });
      }

      const loaded = db.loadRecentLogs();
      expect(loaded).toHaveLength(500);
      expect(loaded[0]?.message).toBe('log-6');
      expect(loaded[499]?.message).toBe('log-505');

      db.clearLogs();
      expect(db.loadRecentLogs()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('returns typed ETA sample groups and ignores retired or unknown work types from legacy SQLite rows', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-eta-legacy-'));
    const dbPath = path.join(tmpDir, 'plex-video-organizer.sqlite');
    const db = await openScanCacheDb(tmpDir);
    try {
      db.recordEtaSamplesBatch([
        {
          hostKey: 'env:nas',
          workType: 'finalize_io',
          profile: 'default',
          throughput: 40_000_000,
          workUnits: 40_000_000,
          durationMs: 1000
        }
      ]);
      db.close();

      const { Database } = await import('node:sqlite');
      const raw = new Database(dbPath);
      raw
        .prepare(
          'INSERT INTO eta_samples (host_key, work_type, profile, throughput, work_units, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run('env:nas', 'move_exdev', 'default', 25_000_000, 25_000_000, 1000, 1_700_000_000_000);
      raw.close();

      const reopened = await openScanCacheDb(tmpDir);
      try {
        expect(reopened.getAllEtaSamplesForHost('env:nas')).toEqual([
          { workType: 'finalize_io', profile: 'default', samples: [40_000_000] }
        ]);
      } finally {
        reopened.close();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists, reads, validates, and clears active_run state in system_config', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-active-run-'));
    const db = await openScanCacheDb(tmpDir);
    try {
      expect(db.getActiveRun()).toBeNull();
      db.saveActiveRun({
        kind: 'job',
        jobId: asJobId('abc12345'),
        totalItems: 3,
        startedAt: '2026-12-03T01:00:00Z',
        itemAttempts: {
          [asItemId('item-1')]: 2
        }
      });
      expect(db.getActiveRun()).toEqual({
        kind: 'job',
        jobId: asJobId('abc12345'),
        totalItems: 3,
        startedAt: '2026-12-03T01:00:00Z',
        itemAttempts: {
          [asItemId('item-1')]: 2
        }
      });

      const rawDb = new Database(path.join(tmpDir, 'plex-video-organizer.sqlite'));
      try {
        rawDb
          .prepare("INSERT OR REPLACE INTO system_config (key, value) VALUES ('active_run', ?)")
          .run(
            JSON.stringify({
              kind: 'job',
              jobId: 'abc12345',
              totalItems: 3,
              startedAt: '2026-12-03T01:00:00Z',
              itemAttempts: { 'item-1': 2, '': 1 }
            })
          );
        expect(db.getActiveRun()?.itemAttempts).toEqual({ [asItemId('item-1')]: 2 });

        rawDb
          .prepare("INSERT OR REPLACE INTO system_config (key, value) VALUES ('active_run', ?)")
          .run('{corrupt-json');
      } finally {
        rawDb.close();
      }
      expect(db.getActiveRun()).toBeNull();

      db.clearActiveRun();
      expect(db.getActiveRun()).toBeNull();

      db.upsertAutoDownloadedSubtitle({
        storageScope: 'input',
        relativePath: 'Show/Season 01/Show - s01e01.spa.srt',
        itemRelativePath: 'Show/Season 01/Show - s01e01.mkv',
        provider: 'gestdown'
      });
      db.upsertAutoDownloadedSubtitle({
        storageScope: 'config',
        relativePath: 'item-2.spa.srt',
        itemRelativePath: 'Movie.mkv',
        provider: 'yify'
      });
      expect(db.getAllAutoDownloadedSubtitles().size).toBe(2);

      // pruneExpired must NOT remove active auto-downloaded subtitle provenance records
      db.pruneExpired(0, Temporal.Now.instant().epochMilliseconds + 10_000_000);
      expect(db.getAllAutoDownloadedSubtitles().size).toBe(2);

      db.deleteAutoDownloadedSubtitlesByKeys([
        { storageScope: 'config', relativePath: 'item-2.spa.srt' }
      ]);
      expect(db.getAllAutoDownloadedSubtitles().size).toBe(1);

      db.deleteAutoDownloadedSubtitlesByItems(['Show/Season 01/Show - s01e01.mkv']);
      expect(db.getAllAutoDownloadedSubtitles().size).toBe(0);
    } finally {
      db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('migrates legacy schema forward-only, supports content-hash Tier 2 hits, COALESCE, sizeBytes > 0 guard, and hash sync flags', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-scan-cache-hash-'));
    try {
      const dbFile = path.join(tmpDir, 'legacy.sqlite');
      // Create legacy DB stopped right before 20270101223500_add_content_hash_scan_cache_indexes
      const legacy = new Database(dbFile);
      legacy.exec(`
        CREATE TABLE _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
        CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE probe_cache (cache_key TEXT PRIMARY KEY, relative_path TEXT NOT NULL, size_bytes INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL) STRICT;
        CREATE TABLE audio_cache (cache_key TEXT PRIMARY KEY, relative_path TEXT NOT NULL, size_bytes INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL) STRICT;
        CREATE TABLE item_track_overrides (relative_path TEXT PRIMARY KEY, size_bytes INTEGER NOT NULL, track_selection_json TEXT NOT NULL, manual_overrides_json TEXT, updated_at INTEGER NOT NULL) STRICT;
        CREATE TABLE subtitle_sync_cache (sub_storage_scope TEXT NOT NULL CHECK (sub_storage_scope IN ('input','config')), sub_relative_path TEXT NOT NULL, sub_size_bytes INTEGER NOT NULL, sub_mtime_ms INTEGER NOT NULL, video_size_bytes INTEGER NOT NULL, video_mtime_ms INTEGER NOT NULL, algo_version INTEGER NOT NULL, report_json TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (sub_storage_scope, sub_relative_path, sub_size_bytes, sub_mtime_ms, video_size_bytes, video_mtime_ms, algo_version)) STRICT;
        CREATE TABLE auto_downloaded_subtitles (storage_scope TEXT NOT NULL CHECK (storage_scope IN ('input','config')), relative_path TEXT NOT NULL, item_relative_path TEXT NOT NULL, provider TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (storage_scope, relative_path)) STRICT;
        CREATE TABLE queue_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, items_json TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT;
        CREATE TABLE metadata_cache (bucket TEXT NOT NULL, cache_key TEXT NOT NULL, payload_json TEXT NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (bucket, cache_key)) STRICT;
        CREATE TABLE eta_samples (id INTEGER PRIMARY KEY AUTOINCREMENT, host_key TEXT NOT NULL, work_type TEXT NOT NULL, profile TEXT NOT NULL, throughput REAL NOT NULL CHECK (throughput > 0), work_units REAL NOT NULL CHECK (work_units > 0), duration_ms INTEGER NOT NULL CHECK (duration_ms > 0), created_at INTEGER NOT NULL) STRICT;
        CREATE TABLE server_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, level TEXT NOT NULL, message TEXT NOT NULL, timestamp TEXT NOT NULL) STRICT;
        CREATE TABLE subtitle_provider_state (provider TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, remaining_downloads INTEGER, allowed_downloads INTEGER, reset_at TEXT, last_error TEXT, updated_at INTEGER NOT NULL) STRICT;
      `);
      const insertMig = legacy.prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, 1)');
      for (const id of [
        '20261114150000_create_scan_cache_tables',
        '20261114152000_add_queue_and_metadata_tables',
        '20261116195000_add_eta_samples_table',
        '20261117201500_add_server_logs_table',
        '20261210220000_add_item_track_overrides_table',
        '20261210230000_add_auto_downloaded_subtitles_table',
        '20261212160000_refresh_probe_cache_for_pix_fmt_bit_depth',
        '20261213010000_add_subtitle_provider_state_table',
        '20261213230000_add_subtitle_sync_cache_table',
        '20261214223000_add_manual_overrides_column'
      ]) {
        insertMig.run(id);
      }
      legacy
        .prepare('INSERT INTO probe_cache VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          'old/A.mkv::1024::1000',
          'old/A.mkv',
          1024,
          1000,
          JSON.stringify(SAMPLE_PROBE),
          100,
          100
        );
      legacy.close();

      const db = await openScanCacheDb('', dbFile, undefined, true);
      try {
        expect(db.getDbVersion()).toBe('20270101223500_add_content_hash_scan_cache_indexes');

        // Lazy backfill on legacy row with NULL content_hash
        expect(db.getProbeEntry('old/A.mkv::1024::1000')?.contentHash).toBeNull();
        db.backfillProbeContentHash('old/A.mkv::1024::1000', 'hash-a');
        expect(db.getProbeEntry('old/A.mkv::1024::1000')?.contentHash).toBe('hash-a');

        // COALESCE keeps content_hash when upserting without one
        db.setProbe(
          'old/A.mkv::1024::1000',
          { relativePath: 'old/A.mkv', sizeBytes: 1024, mtimeMs: 1000 },
          SAMPLE_PROBE
        );
        expect(db.getProbeEntry('old/A.mkv::1024::1000')?.contentHash).toBe('hash-a');

        // Tier 2 hit by content_hash + sizeBytes (> 0)
        expect(db.getProbeByContent('hash-a', 1024)?.durationSeconds).toBe(120);
        // Zero-byte guard never matches Tier 2
        db.setProbe(
          'zero.mkv::0::100',
          { relativePath: 'zero.mkv', sizeBytes: 0, mtimeMs: 100, contentHash: 'e3b0c442' },
          SAMPLE_PROBE
        );
        expect(db.getProbeByContent('e3b0c442', 0)).toBeUndefined();

        // Non-destructive re-key retains previous path row in probe_cache & audio_cache
        db.setProbe(
          'moved/A.mkv::1024::1000',
          { relativePath: 'moved/A.mkv', sizeBytes: 1024, mtimeMs: 1000, contentHash: 'hash-a' },
          SAMPLE_PROBE
        );
        expect(db.getProbeEntry('old/A.mkv::1024::1000')?.contentHash).toBe('hash-a');
        expect(db.getProbeEntry('moved/A.mkv::1024::1000')?.contentHash).toBe('hash-a');

        // Audio Tier 2 + backfill + COALESCE + non-destructive re-key + zero-byte guard
        db.setAudio(
          'legacy-audio.mkv::1024::1000',
          { relativePath: 'legacy-audio.mkv', sizeBytes: 1024, mtimeMs: 1000 },
          SAMPLE_AUDIO
        );
        expect(db.getAudioEntry('legacy-audio.mkv::1024::1000')?.contentHash).toBeNull();
        db.backfillAudioContentHash('legacy-audio.mkv::1024::1000', 'hash-audio-legacy');
        expect(db.getAudioEntry('legacy-audio.mkv::1024::1000')?.contentHash).toBe(
          'hash-audio-legacy'
        );
        db.setAudio(
          'old/A.mkv::1024::1000',
          { relativePath: 'old/A.mkv', sizeBytes: 1024, mtimeMs: 1000, contentHash: 'hash-audio' },
          SAMPLE_AUDIO
        );
        expect(db.getAudioByContent('hash-audio', 1024)?.[0]?.meanVolumeDb).toBe(-18.5);
        expect(db.getAudioByContent('hash-audio', 0)).toBeUndefined();
        db.setAudio(
          'moved/A.mkv::1024::1000',
          {
            relativePath: 'moved/A.mkv',
            sizeBytes: 1024,
            mtimeMs: 1000,
            contentHash: 'hash-audio'
          },
          SAMPLE_AUDIO
        );
        expect(db.getAudioEntry('old/A.mkv::1024::1000')?.contentHash).toBe('hash-audio');
        expect(db.getAudioEntry('moved/A.mkv::1024::1000')?.contentHash).toBe('hash-audio');
        db.setAudio(
          'old/A.mkv::1024::1000',
          { relativePath: 'old/A.mkv', sizeBytes: 1024, mtimeMs: 1000 },
          SAMPLE_AUDIO
        );
        expect(db.getAudioEntry('old/A.mkv::1024::1000')?.contentHash).toBe('hash-audio');

        // Subtitle sync cache Tier 2 cross-scope + backfill + COALESCE + zero-byte guard
        const syncKey = {
          subStorageScope: 'input' as const,
          subRelativePath: 'old/A.spa.srt',
          subSizeBytes: 500,
          subMtimeMs: 100,
          videoSizeBytes: 1024,
          videoMtimeMs: 200,
          algoVersion: 6,
          subContentHash: 'sub-h1',
          videoContentHash: 'vid-h1'
        };
        const sampleReport = {
          classification: 'OK' as const,
          confidencePercent: 90,
          meanCorr: 0.9,
          offsetSec: 0,
          scaleFactor: 1,
          maxMidResSec: 0.1,
          referenceSource: 'embedded_text' as const,
          windows: [],
          repaired: false,
          ignoredByUser: false,
          checkedAt: '2027-01-01T00:00:00Z'
        };
        db.setSubtitleSyncCache(syncKey, sampleReport);
        expect(
          db.getSubtitleSyncCacheByContent('sub-h1', 'vid-h1', 6, 500, 1024)?.classification
        ).toBe('OK');
        expect(db.getSubtitleSyncCacheByContent('sub-h1', 'vid-h1', 6, 0, 1024)).toBeNull();
        expect(db.getSubtitleSyncCacheByContent('sub-h1', 'vid-h1', 6, 500, 0)).toBeNull();
        db.setSubtitleSyncCache(
          { ...syncKey, subContentHash: undefined, videoContentHash: undefined },
          sampleReport
        );
        expect(db.getSubtitleSyncCacheEntry(syncKey)?.subContentHash).toBe('sub-h1');
        const legacySyncKey = {
          subStorageScope: 'input' as const,
          subRelativePath: 'legacy/B.spa.srt',
          subSizeBytes: 400,
          subMtimeMs: 10,
          videoSizeBytes: 2048,
          videoMtimeMs: 20,
          algoVersion: 6
        };
        db.setSubtitleSyncCache(legacySyncKey, sampleReport);
        expect(db.getSubtitleSyncCacheEntry(legacySyncKey)?.subContentHash).toBeNull();
        db.backfillSubtitleSyncContentHashes(legacySyncKey, 'sub-legacy', 'vid-legacy');
        expect(db.getSubtitleSyncCacheEntry(legacySyncKey)?.subContentHash).toBe('sub-legacy');
        expect(db.getSubtitleSyncCacheEntry(legacySyncKey)?.videoContentHash).toBe('vid-legacy');

        // Dual write + dual delete for subtitle sync flags (no resurrection + old path deleted + zero-byte guard)
        db.setSubtitleSyncOverride('input', 'old/A.spa.srt', 500, true, 'sub-h1');
        db.setSubtitleSyncManualVerified('input', 'old/A.spa.srt', 500, true, 'sub-h1');
        db.setSubtitleSyncOverride('input', 'zero/Z.spa.srt', 0, true, 'e3b0c442');
        db.setSubtitleSyncManualVerified('input', 'zero/Z.spa.srt', 0, true, 'e3b0c442');
        expect(db.getSubtitleSyncOverride('input', 'moved/Z.spa.srt', 0, 'e3b0c442')).toBe(false);
        expect(db.getSubtitleSyncManualVerified('input', 'moved/Z.spa.srt', 0, 'e3b0c442')).toBe(
          false
        );
        expect(db.getSubtitleSyncOverride('input', 'moved/A.spa.srt', 500, 'sub-h1')).toBe(true);
        expect(db.getSubtitleSyncManualVerified('input', 'moved/A.spa.srt', 500, 'sub-h1')).toBe(
          true
        );
        db.deleteSubtitleSyncOverride('input', 'old/A.spa.srt', 'sub-h1', 500);
        db.deleteSubtitleSyncManualVerified('input', 'old/A.spa.srt', 'sub-h1', 500);
        expect(db.getSubtitleSyncOverride('input', 'old/A.spa.srt', 500)).toBe(false);
        expect(db.getSubtitleSyncOverride('input', 'moved/A.spa.srt', 500, 'sub-h1')).toBe(false);
        expect(db.getSubtitleSyncManualVerified('input', 'old/A.spa.srt', 500)).toBe(false);
        expect(db.getSubtitleSyncManualVerified('input', 'moved/A.spa.srt', 500, 'sub-h1')).toBe(
          false
        );

        // setSubtitleSyncManualVerified(..., false, subHash) & setSubtitleSyncOverride(..., false, subHash) clear hash keys without resurrection
        db.setSubtitleSyncManualVerified('input', 'moved/A.spa.srt', 500, true, 'sub-h2');
        db.setSubtitleSyncManualVerified('input', 'moved/A.spa.srt', 500, false, 'sub-h2');
        expect(db.getSubtitleSyncManualVerified('input', 'other/A.spa.srt', 500, 'sub-h2')).toBe(
          false
        );
        db.setSubtitleSyncOverride('input', 'moved/A.spa.srt', 500, true, 'sub-h3');
        db.setSubtitleSyncOverride('input', 'moved/A.spa.srt', 500, false, 'sub-h3');
        expect(db.getSubtitleSyncOverride('input', 'other/A.spa.srt', 500, 'sub-h3')).toBe(false);

        // Auto-downloaded subtitle sub_content_hash roundtrip + batch + index lookup + COALESCE
        db.upsertAutoDownloadedSubtitles([
          {
            storageScope: 'input',
            relativePath: 'old/A.spa.srt',
            itemRelativePath: 'old/A.mkv',
            provider: 'gestdown',
            subContentHash: 'sub-h1'
          },
          {
            storageScope: 'input',
            relativePath: 'old/B.spa.srt',
            itemRelativePath: 'old/B.mkv',
            provider: 'yify',
            subContentHash: 'sub-h2'
          }
        ]);
        db.upsertAutoDownloadedSubtitle({
          storageScope: 'input',
          relativePath: 'old/A.spa.srt',
          itemRelativePath: 'old/A.mkv',
          provider: 'gestdown'
        });
        expect(db.getAllAutoDownloadedSubtitles().get('input:old/A.spa.srt')?.subContentHash).toBe(
          'sub-h1'
        );
        expect(db.hasAutoDownloadedSubtitleByContentHash('sub-h1')).toBe(true);
        expect(db.hasAutoDownloadedSubtitleByContentHash('sub-h2')).toBe(true);
        expect(db.hasAutoDownloadedSubtitleByContentHash('missing-hash')).toBe(false);
        expect(db.hasAutoDownloadedSubtitleByContentHash('')).toBe(false);

        // Item track & manual override content_hash roundtrip + backfill + batch backfill + COALESCE
        db.upsertItemTrackOverrides([
          {
            relativePath: 'old/A.mkv',
            sizeBytes: 1024,
            trackSelection: {
              audioTracks: [],
              subtitleMergeMode: 'keep-and-add',
              includedInternalSubtitles: [],
              externalSubtitleOrder: [],
              needsUserPrompt: false
            },
            contentHash: 'hash-item'
          },
          {
            relativePath: 'legacy/C.mkv',
            sizeBytes: 1024,
            trackSelection: {
              audioTracks: [],
              subtitleMergeMode: 'keep-and-add',
              includedInternalSubtitles: [],
              externalSubtitleOrder: [],
              needsUserPrompt: false
            }
          },
          {
            relativePath: 'legacy/D.mkv',
            sizeBytes: 1024,
            trackSelection: {
              audioTracks: [],
              subtitleMergeMode: 'keep-and-add',
              includedInternalSubtitles: [],
              externalSubtitleOrder: [],
              needsUserPrompt: false
            }
          }
        ]);
        db.backfillItemOverrideContentHashes([
          { relativePath: 'legacy/C.mkv', contentHash: 'hash-legacy-c' },
          { relativePath: 'legacy/D.mkv', contentHash: 'hash-legacy-d' }
        ]);
        db.upsertItemManualOverrides([
          {
            relativePath: 'old/A.mkv',
            sizeBytes: 1024,
            payload: { include: false }
          }
        ]);
        expect(db.getAllItemTrackOverrides().get('old/A.mkv')?.contentHash).toBe('hash-item');
        expect(db.getAllItemTrackOverrides().get('legacy/C.mkv')?.contentHash).toBe(
          'hash-legacy-c'
        );
        expect(db.getAllItemTrackOverrides().get('legacy/D.mkv')?.contentHash).toBe(
          'hash-legacy-d'
        );
        expect(db.getAllItemManualOverrides().get('old/A.mkv')?.contentHash).toBe('hash-item');
      } finally {
        db.close();
        expect(db.hasAutoDownloadedSubtitleByContentHash('sub-h1')).toBe(false);
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('computeFastFileFingerprint handles small files, large >256KiB files, and short reads', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-fp-'));
    try {
      const smallPath = path.join(tmpDir, 'small.srt');
      await fs.writeFile(smallPath, '1\n00:00:01,000 --> 00:00:02,000\nHola\n');
      const smallFp1 = await computeFastFileFingerprint(smallPath);
      expect(smallFp1?.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(smallFp1?.sizeBytes).toBeGreaterThan(0);

      const bigPath = path.join(tmpDir, 'big.mkv');
      const bigBuf = Buffer.alloc(300 * 1024, 0x41);
      bigBuf.writeUInt32LE(0x12345678, 150 * 1024);
      await fs.writeFile(bigPath, bigBuf);
      const bigFp1 = await computeFastFileFingerprint(bigPath);
      expect(bigFp1?.contentHash).toMatch(/^[0-9a-f]{64}$/);

      // Mutating middle chunk must alter large-file fingerprint
      bigBuf.writeUInt32LE(0x87654321, 150 * 1024);
      await fs.writeFile(bigPath, bigBuf);
      const bigFp2 = await computeFastFileFingerprint(bigPath);
      expect(bigFp2?.contentHash).not.toBe(bigFp1?.contentHash);

      // Verify short reads return identical fingerprint via readExact loop
      const origOpen = fs.open;
      const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (p, flags) => {
        const handle = await origOpen(p, flags);
        const origRead = handle.read.bind(handle);
        handle.read = ((
          buffer: Buffer,
          offset?: number,
          length?: number,
          position?: number | null
        ) => {
          const cappedLen = Math.min(length ?? buffer.length, 7);
          return origRead(buffer, offset, cappedLen, position);
        }) as typeof handle.read;
        return handle;
      });
      try {
        const shortReadFp = await computeFastFileFingerprint(smallPath);
        expect(shortReadFp?.contentHash).toBe(smallFp1?.contentHash);
      } finally {
        openSpy.mockRestore();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
