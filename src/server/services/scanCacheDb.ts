import crypto from 'node:crypto';
import { promises as fs, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database, type Statement } from 'node:sqlite';

import * as v from 'valibot';

import {
  ETA_MAX_SAMPLES_PER_KEY,
  ETA_ORPHAN_HOST_TTL_MS,
  MAX_SERVER_LOG_ENTRIES,
  SCAN_CACHE_RETENTION_MS,
  isPermissionOrReadOnlyError
} from '../../domain/constants.ts';
import {
  EtaChannelProfileSchema,
  EtaWorkTypeSchema,
  ItemManualOverridePayloadSchema,
  SubtitleProviderIdSchema,
  SubtitleSyncReportSchema,
  asItemId,
  asJobId,
  sanitizeConflictResolutions,
  type AudioLanguageCode,
  type AudioTrackAnalysis,
  type ConflictDecision,
  type EtaChannelProfile,
  type EtaWorkType,
  type ItemId,
  type ItemManualOverridePayload,
  type JobId,
  type LogLevel,
  type MediaProbeSummary,
  type MetadataLanguageCode,
  type ScannedItem,
  type SseLogEvent,
  type SubtitleProviderId,
  type SubtitleSyncReport,
  type TrackSelection
} from '../../domain/types.ts';
import { computeFastFileFingerprint, type FingerprintCache } from './fileFingerprint.ts';
import { isDirUnwritable } from './fileMover.ts';

export interface PersistedPreferences {
  readonly preferredLanguages?: readonly MetadataLanguageCode[];
  readonly audioPreferredLanguages?: readonly AudioLanguageCode[];
  readonly subtitleProviderOrder?: readonly SubtitleProviderId[];
}

const ACTIVE_RUN_KINDS = ['scan', 'job', 'verifier_scan', 'verifier_fix'] as const;
const ActiveRunKindSchema = v.picklist(ACTIVE_RUN_KINDS);
export type ActiveRunKind = v.InferOutput<typeof ActiveRunKindSchema>;

export interface PersistedActiveRun {
  readonly kind: ActiveRunKind;
  readonly jobId?: JobId;
  readonly totalItems: number;
  readonly startedAt: string;
  readonly itemAttempts?: Readonly<Partial<Record<ItemId, number>>>;
}

const NonNegativeIntSchema = v.pipe(v.number(), v.integer(), v.minValue(0));

const ActiveRunSchema = v.object({
  kind: ActiveRunKindSchema,
  jobId: v.optional(v.string()),
  totalItems: NonNegativeIntSchema,
  startedAt: v.string(),
  itemAttempts: v.optional(v.record(v.string(), NonNegativeIntSchema))
});

const APP_DB_FILENAME = 'plex-video-organizer.sqlite';
const PREVIOUS_SCAN_CACHE_DB_FILENAME = 'scan-cache.sqlite';

/** Returns a deterministic per-configDir fallback SQLite path inside `os.tmpdir()`. */
function getFallbackAppDbPath(configDir: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(path.resolve(configDir || 'default'))
    .digest('hex')
    .slice(0, 8);
  return path.join(os.tmpdir(), `plex-video-organizer-${hash}.sqlite`);
}
const LEGACY_PROBE_CACHE_FILENAME = 'probe-cache.json';
const LEGACY_AUDIO_CACHE_FILENAME = 'audio-cache.json';
const LEGACY_QUEUE_FILENAME = 'queue.json';
const LEGACY_METADATA_CACHE_FILENAME = 'metadata-cache.json';
const MIGRATION_INITIAL_SCAN_CACHE = '20261114150000_create_scan_cache_tables';
const MIGRATION_QUEUE_AND_METADATA = '20261114152000_add_queue_and_metadata_tables';

function nowEpochMs(): number {
  return Temporal.Now.instant().epochMilliseconds;
}

export interface ScanCacheFileMeta {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly contentHash?: string;
}

export interface ScanCachePruneResult {
  readonly probeDeleted: number;
  readonly audioDeleted: number;
}

export interface EtaSampleInput {
  readonly hostKey: string;
  readonly workType: EtaWorkType;
  readonly profile: EtaChannelProfile;
  readonly throughput: number;
  readonly workUnits: number;
  readonly durationMs: number;
  readonly createdAt?: number;
}

export interface EtaHostSampleGroup {
  readonly workType: EtaWorkType;
  readonly profile: EtaChannelProfile;
  readonly samples: readonly number[];
}

export interface ItemTrackOverride {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly trackSelection: TrackSelection;
  readonly contentHash?: string;
  readonly updatedAt: number;
}

export interface OverrideContentHashEntry {
  readonly relativePath: string;
  readonly contentHash: string;
}

export type AutoDownloadedSubtitleScope = 'input' | 'config';

/** Cache lookup/persistence key for `subtitle_sync_cache`. */
export interface SubtitleSyncCacheKey {
  readonly subStorageScope: AutoDownloadedSubtitleScope;
  readonly subRelativePath: string;
  readonly subSizeBytes: number;
  readonly subMtimeMs: number;
  readonly videoSizeBytes: number;
  readonly videoMtimeMs: number;
  readonly algoVersion: number;
  readonly subContentHash?: string;
  readonly videoContentHash?: string;
}

export interface AutoDownloadedSubtitleKey {
  readonly storageScope: AutoDownloadedSubtitleScope;
  readonly relativePath: string;
}

export interface AutoDownloadedSubtitleRecord extends AutoDownloadedSubtitleKey {
  readonly itemRelativePath: string;
  readonly provider: SubtitleProviderId;
  readonly subContentHash?: string;
  readonly createdAt: number;
}

/** Builds the canonical composite map key for an `auto_downloaded_subtitles` record. */
export function formatAutoSubtitleCompositeKey(
  storageScope: AutoDownloadedSubtitleScope,
  relativePath: string
): string {
  return `${storageScope}:${relativePath}`;
}

export interface PersistedSubtitleProviderState {
  readonly provider: SubtitleProviderId;
  readonly enabled: boolean;
  readonly remainingDownloads: number | null;
  readonly allowedDownloads: number | null;
  readonly resetAt: string | null;
  readonly lastError: string | null;
  readonly updatedAt: number;
}

export interface ItemManualOverride {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly payload: ItemManualOverridePayload;
  readonly contentHash?: string;
  readonly updatedAt: number;
}

export interface ProbeCacheEntry {
  readonly summary: MediaProbeSummary;
  readonly contentHash: string | null;
}

export interface AudioCacheEntry {
  readonly analyses: readonly AudioTrackAnalysis[];
  readonly contentHash: string | null;
}

export interface SubtitleSyncCacheEntry {
  readonly report: SubtitleSyncReport;
  readonly subContentHash: string | null;
  readonly videoContentHash: string | null;
}

const MIGRATION_ETA_SAMPLES = '20261116195000_add_eta_samples_table';
const MIGRATION_SERVER_LOGS = '20261117201500_add_server_logs_table';
const MIGRATION_ITEM_TRACK_OVERRIDES = '20261210220000_add_item_track_overrides_table';
const MIGRATION_AUTO_DOWNLOADED_SUBTITLES = '20261210230000_add_auto_downloaded_subtitles_table';
const MIGRATION_REFRESH_PROBE_CACHE_BIT_DEPTH =
  '20261212160000_refresh_probe_cache_for_pix_fmt_bit_depth';
const MIGRATION_SUBTITLE_PROVIDER_STATE = '20261213010000_add_subtitle_provider_state_table';
const MIGRATION_SUBTITLE_SYNC_CACHE = '20261213230000_add_subtitle_sync_cache_table';
const MIGRATION_ITEM_MANUAL_OVERRIDES = '20261214223000_add_manual_overrides_column';
const MIGRATION_CONTENT_HASH_SCAN_CACHE = '20270101223500_add_content_hash_scan_cache_indexes';

interface MigrationSpec {
  readonly id: string;
  readonly upSql: string;
}

const MIGRATIONS: readonly MigrationSpec[] = [
  {
    id: MIGRATION_INITIAL_SCAN_CACHE,
    upSql: `
      CREATE TABLE IF NOT EXISTS probe_cache (
        cache_key TEXT PRIMARY KEY,
        relative_path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_probe_cache_last_seen ON probe_cache(last_seen_at);

      CREATE TABLE IF NOT EXISTS audio_cache (
        cache_key TEXT PRIMARY KEY,
        relative_path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_audio_cache_last_seen ON audio_cache(last_seen_at);
    `
  },
  {
    id: MIGRATION_QUEUE_AND_METADATA,
    upSql: `
      CREATE TABLE IF NOT EXISTS queue_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL,
        items_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS metadata_cache (
        bucket TEXT NOT NULL,
        cache_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (bucket, cache_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_metadata_cache_expires_at ON metadata_cache(expires_at);
    `
  },
  {
    id: MIGRATION_ETA_SAMPLES,
    upSql: `
      CREATE TABLE IF NOT EXISTS eta_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        host_key TEXT NOT NULL,
        work_type TEXT NOT NULL,
        profile TEXT NOT NULL,
        throughput REAL NOT NULL CHECK (throughput > 0),
        work_units REAL NOT NULL CHECK (work_units > 0),
        duration_ms INTEGER NOT NULL CHECK (duration_ms > 0),
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_eta_samples_lookup
        ON eta_samples(host_key, work_type, profile, id DESC);
    `
  },
  {
    id: MIGRATION_SERVER_LOGS,
    upSql: `
      CREATE TABLE IF NOT EXISTS server_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        timestamp TEXT NOT NULL
      ) STRICT;
    `
  },
  {
    id: MIGRATION_ITEM_TRACK_OVERRIDES,
    upSql: `
      CREATE TABLE IF NOT EXISTS item_track_overrides (
        relative_path TEXT PRIMARY KEY,
        size_bytes INTEGER NOT NULL,
        track_selection_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_item_track_overrides_updated_at
        ON item_track_overrides(updated_at);
    `
  },
  {
    id: MIGRATION_AUTO_DOWNLOADED_SUBTITLES,
    upSql: `
      CREATE TABLE IF NOT EXISTS auto_downloaded_subtitles (
        storage_scope TEXT NOT NULL CHECK (storage_scope IN ('input', 'config')),
        relative_path TEXT NOT NULL,
        item_relative_path TEXT NOT NULL,
        provider TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (storage_scope, relative_path)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_auto_downloaded_subtitles_item
        ON auto_downloaded_subtitles(item_relative_path);
    `
  },
  {
    id: MIGRATION_REFRESH_PROBE_CACHE_BIT_DEPTH,
    upSql: `
      DELETE FROM probe_cache
      WHERE payload_json NOT LIKE '%"bitDepth":%'
        AND (
          payload_json LIKE '%"codecName":"hevc"%'
          OR payload_json LIKE '%"codecName":"av1"%'
          OR payload_json LIKE '%"codecName":"vp9"%'
        );
    `
  },
  {
    id: MIGRATION_SUBTITLE_PROVIDER_STATE,
    upSql: `
      CREATE TABLE IF NOT EXISTS subtitle_provider_state (
        provider TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        remaining_downloads INTEGER,
        allowed_downloads INTEGER,
        reset_at TEXT,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `
  },
  {
    id: MIGRATION_SUBTITLE_SYNC_CACHE,
    upSql: `
      CREATE TABLE IF NOT EXISTS subtitle_sync_cache (
        sub_storage_scope TEXT NOT NULL CHECK (sub_storage_scope IN ('input','config')),
        sub_relative_path TEXT NOT NULL,
        sub_size_bytes INTEGER NOT NULL,
        sub_mtime_ms INTEGER NOT NULL,
        video_size_bytes INTEGER NOT NULL,
        video_mtime_ms INTEGER NOT NULL,
        algo_version INTEGER NOT NULL,
        report_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (
          sub_storage_scope,
          sub_relative_path,
          sub_size_bytes,
          sub_mtime_ms,
          video_size_bytes,
          video_mtime_ms,
          algo_version
        )
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_subtitle_sync_cache_updated_at
        ON subtitle_sync_cache(updated_at);
    `
  },
  {
    id: MIGRATION_ITEM_MANUAL_OVERRIDES,
    upSql: `
      ALTER TABLE item_track_overrides ADD COLUMN manual_overrides_json TEXT;
    `
  },
  {
    id: MIGRATION_CONTENT_HASH_SCAN_CACHE,
    upSql: `
      ALTER TABLE probe_cache ADD COLUMN content_hash TEXT;
      CREATE INDEX IF NOT EXISTS idx_probe_cache_content
        ON probe_cache(content_hash, size_bytes, last_seen_at DESC)
        WHERE content_hash IS NOT NULL;

      ALTER TABLE audio_cache ADD COLUMN content_hash TEXT;
      CREATE INDEX IF NOT EXISTS idx_audio_cache_content
        ON audio_cache(content_hash, size_bytes, last_seen_at DESC)
        WHERE content_hash IS NOT NULL;

      ALTER TABLE item_track_overrides ADD COLUMN content_hash TEXT;
      CREATE INDEX IF NOT EXISTS idx_item_track_overrides_content
        ON item_track_overrides(content_hash, size_bytes, updated_at DESC)
        WHERE content_hash IS NOT NULL;

      ALTER TABLE subtitle_sync_cache ADD COLUMN sub_content_hash TEXT;
      ALTER TABLE subtitle_sync_cache ADD COLUMN video_content_hash TEXT;
      CREATE INDEX IF NOT EXISTS idx_subtitle_sync_cache_content
        ON subtitle_sync_cache(sub_content_hash, video_content_hash, algo_version, updated_at DESC)
        WHERE sub_content_hash IS NOT NULL AND video_content_hash IS NOT NULL;

      ALTER TABLE auto_downloaded_subtitles ADD COLUMN sub_content_hash TEXT;
      CREATE INDEX IF NOT EXISTS idx_auto_downloaded_subtitles_content
        ON auto_downloaded_subtitles(sub_content_hash)
        WHERE sub_content_hash IS NOT NULL;
    `
  }
];

function parseStatKeyMeta(key: string): ScanCacheFileMeta {
  const parts = key.split('::');
  if (parts.length >= 3) {
    const mtimeMs = Number(parts.at(-1));
    const sizeBytes = Number(parts.at(-2));
    const relativePath = parts.slice(0, -2).join('::');
    if (Number.isFinite(sizeBytes) && Number.isFinite(mtimeMs)) {
      return {
        relativePath,
        sizeBytes: Math.trunc(sizeBytes),
        mtimeMs: Math.trunc(mtimeMs)
      };
    }
  }
  return { relativePath: key, sizeBytes: 0, mtimeMs: 0 };
}

async function readLegacyEntries<T>(filePath: string): Promise<readonly (readonly [string, T])[]> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const valid: [string, T][] = [];
    for (const entry of parsed) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[1] !== undefined) {
        valid.push([entry[0], entry[1] as T]);
      }
    }
    return valid;
  } catch {
    return [];
  }
}

export class ScanCacheDb {
  public readonly dbPath: string;
  readonly #db: Database;
  readonly #getProbeStmt: Statement;
  readonly #getProbeByContentStmt: Statement;
  readonly #backfillProbeContentHashStmt: Statement;
  readonly #touchProbeStmt: Statement;
  readonly #upsertProbeStmt: Statement;
  readonly #getAudioStmt: Statement;
  readonly #getAudioByContentStmt: Statement;
  readonly #backfillAudioContentHashStmt: Statement;
  readonly #touchAudioStmt: Statement;
  readonly #upsertAudioStmt: Statement;
  readonly #pruneProbeStmt: Statement;
  readonly #pruneAudioStmt: Statement;
  readonly #pruneMetadataStmt: Statement;
  readonly #getQueueStateStmt: Statement;
  readonly #saveQueueStateStmt: Statement;
  readonly #getValidMetadataStmt: Statement;
  readonly #upsertMetadataStmt: Statement;
  readonly #clearMetadataStmt: Statement;
  readonly #getDbVersionStmt: Statement;
  readonly #getPreferencesStmt: Statement;
  readonly #upsertPreferencesStmt: Statement;
  readonly #getConflictResolutionsStmt: Statement;
  readonly #upsertConflictResolutionsStmt: Statement;
  readonly #getActiveRunStmt: Statement;
  readonly #upsertActiveRunStmt: Statement;
  readonly #deleteActiveRunStmt: Statement;
  readonly #insertServerLogStmt: Statement;
  readonly #pruneServerLogsStmt: Statement;
  readonly #loadServerLogsStmt: Statement;
  readonly #clearServerLogsStmt: Statement;
  readonly #getAllTrackOverridesStmt: Statement;
  readonly #upsertTrackOverrideStmt: Statement;
  readonly #touchTrackOverrideStmt: Statement;
  readonly #deleteTrackOverrideStmt: Statement;
  readonly #pruneTrackOverridesStmt: Statement;
  readonly #getAllManualOverridesStmt: Statement;
  readonly #upsertManualOverrideStmt: Statement;
  readonly #clearManualOverrideStmt: Statement;
  readonly #pruneEmptyManualOverrideStmt: Statement;
  readonly #backfillOverrideContentHashStmt: Statement;
  readonly #getSubtitleSyncCacheStmt: Statement;
  readonly #getSubtitleSyncCacheByContentStmt: Statement;
  readonly #backfillSubtitleSyncHashesStmt: Statement;
  readonly #upsertSubtitleSyncCacheStmt: Statement;
  readonly #deleteSubtitleSyncCacheStmt: Statement;
  readonly #pruneSubtitleSyncCacheStmt: Statement;
  readonly #getSystemConfigStmt: Statement;
  readonly #upsertSystemConfigStmt: Statement;
  readonly #getAllAutoSubtitlesStmt: Statement;
  readonly #hasAutoSubtitleByContentStmt: Statement;
  readonly #upsertAutoSubtitleStmt: Statement;
  readonly #deleteAutoSubtitleByKeyStmt: Statement;
  readonly #deleteAutoSubtitlesByItemStmt: Statement;
  readonly #getAllSubtitleProvidersStmt: Statement;
  readonly #upsertSubtitleProviderStmt: Statement;
  #closed = false;

  public constructor(db: Database, dbPath = ':memory:') {
    this.dbPath = dbPath;
    this.#db = db;
    this.#configurePragmas();
    this.#applyMigrations();

    this.#getProbeStmt = this.#db.prepare(
      'SELECT payload_json, content_hash FROM probe_cache WHERE cache_key = ?'
    );
    this.#getProbeByContentStmt = this.#db.prepare(
      'SELECT cache_key, payload_json FROM probe_cache WHERE content_hash = ? AND size_bytes = ? ORDER BY last_seen_at DESC LIMIT 1'
    );
    this.#backfillProbeContentHashStmt = this.#db.prepare(
      'UPDATE probe_cache SET content_hash = ? WHERE cache_key = ? AND size_bytes > 0 AND content_hash IS NULL'
    );
    this.#touchProbeStmt = this.#db.prepare(
      'UPDATE probe_cache SET last_seen_at = ? WHERE cache_key = ?'
    );
    this.#upsertProbeStmt = this.#db.prepare(`
      INSERT INTO probe_cache (
        cache_key, relative_path, size_bytes, mtime_ms, payload_json, content_hash, created_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        relative_path = excluded.relative_path,
        size_bytes = excluded.size_bytes,
        mtime_ms = excluded.mtime_ms,
        payload_json = excluded.payload_json,
        content_hash = COALESCE(excluded.content_hash, probe_cache.content_hash),
        last_seen_at = excluded.last_seen_at
    `);

    this.#getAudioStmt = this.#db.prepare(
      'SELECT payload_json, content_hash FROM audio_cache WHERE cache_key = ?'
    );
    this.#getAudioByContentStmt = this.#db.prepare(
      'SELECT cache_key, payload_json FROM audio_cache WHERE content_hash = ? AND size_bytes = ? ORDER BY last_seen_at DESC LIMIT 1'
    );
    this.#backfillAudioContentHashStmt = this.#db.prepare(
      'UPDATE audio_cache SET content_hash = ? WHERE cache_key = ? AND size_bytes > 0 AND content_hash IS NULL'
    );
    this.#touchAudioStmt = this.#db.prepare(
      'UPDATE audio_cache SET last_seen_at = ? WHERE cache_key = ?'
    );
    this.#upsertAudioStmt = this.#db.prepare(`
      INSERT INTO audio_cache (
        cache_key, relative_path, size_bytes, mtime_ms, payload_json, content_hash, created_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        relative_path = excluded.relative_path,
        size_bytes = excluded.size_bytes,
        mtime_ms = excluded.mtime_ms,
        payload_json = excluded.payload_json,
        content_hash = COALESCE(excluded.content_hash, audio_cache.content_hash),
        last_seen_at = excluded.last_seen_at
    `);

    this.#pruneProbeStmt = this.#db.prepare('DELETE FROM probe_cache WHERE last_seen_at < ?');
    this.#pruneAudioStmt = this.#db.prepare('DELETE FROM audio_cache WHERE last_seen_at < ?');
    this.#pruneMetadataStmt = this.#db.prepare('DELETE FROM metadata_cache WHERE expires_at <= ?');
    this.#getQueueStateStmt = this.#db.prepare(
      'SELECT revision, items_json FROM queue_state WHERE id = 1'
    );
    this.#saveQueueStateStmt = this.#db.prepare(`
      INSERT INTO queue_state (id, revision, items_json, updated_at)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        revision = excluded.revision,
        items_json = excluded.items_json,
        updated_at = excluded.updated_at
    `);
    this.#getValidMetadataStmt = this.#db.prepare(
      'SELECT bucket, cache_key, payload_json, expires_at FROM metadata_cache WHERE expires_at > ?'
    );
    this.#upsertMetadataStmt = this.#db.prepare(`
      INSERT INTO metadata_cache (bucket, cache_key, payload_json, expires_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(bucket, cache_key) DO UPDATE SET
        payload_json = excluded.payload_json,
        expires_at = excluded.expires_at,
        updated_at = excluded.updated_at
    `);
    this.#clearMetadataStmt = this.#db.prepare('DELETE FROM metadata_cache');
    this.#getDbVersionStmt = this.#db.prepare(
      "SELECT value FROM system_config WHERE key = 'db_version'"
    );
    this.#getPreferencesStmt = this.#db.prepare(
      "SELECT value FROM system_config WHERE key = 'preferences'"
    );
    this.#upsertPreferencesStmt = this.#db.prepare(`
      INSERT INTO system_config (key, value) VALUES ('preferences', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this.#insertServerLogStmt = this.#db.prepare(
      'INSERT INTO server_logs (level, message, timestamp) VALUES (?, ?, ?)'
    );
    this.#pruneServerLogsStmt = this.#db.prepare(
      'DELETE FROM server_logs WHERE id <= (SELECT id FROM server_logs ORDER BY id DESC LIMIT 1 OFFSET ?)'
    );
    this.#loadServerLogsStmt = this.#db.prepare(
      'SELECT level, message, timestamp FROM server_logs ORDER BY id DESC LIMIT ?'
    );
    this.#clearServerLogsStmt = this.#db.prepare('DELETE FROM server_logs');
    this.#getAllTrackOverridesStmt = this.#db.prepare(
      'SELECT relative_path, size_bytes, track_selection_json, content_hash, updated_at FROM item_track_overrides'
    );
    this.#upsertTrackOverrideStmt = this.#db.prepare(`
      INSERT INTO item_track_overrides (relative_path, size_bytes, track_selection_json, content_hash, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(relative_path) DO UPDATE SET
        size_bytes = excluded.size_bytes,
        track_selection_json = excluded.track_selection_json,
        content_hash = COALESCE(excluded.content_hash, item_track_overrides.content_hash),
        updated_at = excluded.updated_at
    `);
    this.#touchTrackOverrideStmt = this.#db.prepare(
      'UPDATE item_track_overrides SET updated_at = ? WHERE relative_path = ?'
    );
    this.#deleteTrackOverrideStmt = this.#db.prepare(
      'DELETE FROM item_track_overrides WHERE relative_path = ?'
    );
    this.#pruneTrackOverridesStmt = this.#db.prepare(
      'DELETE FROM item_track_overrides WHERE updated_at < ?'
    );
    this.#getAllManualOverridesStmt = this.#db.prepare(
      'SELECT relative_path, size_bytes, manual_overrides_json, content_hash, updated_at FROM item_track_overrides WHERE manual_overrides_json IS NOT NULL'
    );
    this.#upsertManualOverrideStmt = this.#db.prepare(`
      INSERT INTO item_track_overrides (relative_path, size_bytes, track_selection_json, manual_overrides_json, content_hash, updated_at)
      VALUES (?, ?, '', ?, ?, ?)
      ON CONFLICT(relative_path) DO UPDATE SET
        size_bytes = excluded.size_bytes,
        manual_overrides_json = excluded.manual_overrides_json,
        content_hash = COALESCE(excluded.content_hash, item_track_overrides.content_hash),
        updated_at = excluded.updated_at
    `);
    this.#backfillOverrideContentHashStmt = this.#db.prepare(
      'UPDATE item_track_overrides SET content_hash = ? WHERE relative_path = ? AND size_bytes > 0 AND content_hash IS NULL'
    );
    this.#clearManualOverrideStmt = this.#db.prepare(
      'UPDATE item_track_overrides SET manual_overrides_json = NULL WHERE relative_path = ?'
    );
    this.#pruneEmptyManualOverrideStmt = this.#db.prepare(
      "DELETE FROM item_track_overrides WHERE relative_path = ? AND track_selection_json = '' AND manual_overrides_json IS NULL"
    );
    this.#getSubtitleSyncCacheStmt = this.#db.prepare(`
      SELECT report_json, sub_content_hash, video_content_hash FROM subtitle_sync_cache
      WHERE sub_storage_scope = ?
        AND sub_relative_path = ?
        AND sub_size_bytes = ?
        AND sub_mtime_ms = ?
        AND video_size_bytes = ?
        AND video_mtime_ms = ?
        AND algo_version = ?
    `);
    this.#getSubtitleSyncCacheByContentStmt = this.#db.prepare(`
      SELECT report_json FROM subtitle_sync_cache
      WHERE sub_content_hash = ?
        AND video_content_hash = ?
        AND algo_version = ?
        AND sub_size_bytes = ?
        AND video_size_bytes = ?
      ORDER BY updated_at DESC
      LIMIT 1
    `);
    this.#backfillSubtitleSyncHashesStmt = this.#db.prepare(`
      UPDATE subtitle_sync_cache
      SET
        sub_content_hash = COALESCE(sub_content_hash, ?),
        video_content_hash = COALESCE(video_content_hash, ?)
      WHERE sub_storage_scope = ?
        AND sub_relative_path = ?
        AND sub_size_bytes = ?
        AND sub_mtime_ms = ?
        AND video_size_bytes = ?
        AND video_mtime_ms = ?
        AND algo_version = ?
        AND sub_size_bytes > 0
        AND video_size_bytes > 0
    `);
    this.#upsertSubtitleSyncCacheStmt = this.#db.prepare(`
      INSERT INTO subtitle_sync_cache (
        sub_storage_scope, sub_relative_path, sub_size_bytes, sub_mtime_ms,
        video_size_bytes, video_mtime_ms, algo_version, report_json,
        sub_content_hash, video_content_hash, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(
        sub_storage_scope, sub_relative_path, sub_size_bytes, sub_mtime_ms,
        video_size_bytes, video_mtime_ms, algo_version
      ) DO UPDATE SET
        report_json = excluded.report_json,
        sub_content_hash = COALESCE(excluded.sub_content_hash, subtitle_sync_cache.sub_content_hash),
        video_content_hash = COALESCE(excluded.video_content_hash, subtitle_sync_cache.video_content_hash),
        updated_at = excluded.updated_at
    `);
    this.#deleteSubtitleSyncCacheStmt = this.#db.prepare(
      'DELETE FROM subtitle_sync_cache WHERE sub_storage_scope = ? AND sub_relative_path = ?'
    );
    this.#pruneSubtitleSyncCacheStmt = this.#db.prepare(
      'DELETE FROM subtitle_sync_cache WHERE updated_at < ?'
    );
    this.#getSystemConfigStmt = this.#db.prepare('SELECT value FROM system_config WHERE key = ?');
    this.#upsertSystemConfigStmt = this.#db.prepare(`
      INSERT INTO system_config (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this.#getAllAutoSubtitlesStmt = this.#db.prepare(
      'SELECT storage_scope, relative_path, item_relative_path, provider, sub_content_hash, created_at FROM auto_downloaded_subtitles'
    );
    this.#hasAutoSubtitleByContentStmt = this.#db.prepare(
      'SELECT 1 AS found FROM auto_downloaded_subtitles WHERE sub_content_hash = ? LIMIT 1'
    );
    this.#upsertAutoSubtitleStmt = this.#db.prepare(`
      INSERT INTO auto_downloaded_subtitles (storage_scope, relative_path, item_relative_path, provider, sub_content_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(storage_scope, relative_path) DO UPDATE SET
        item_relative_path = excluded.item_relative_path,
        provider = excluded.provider,
        sub_content_hash = COALESCE(excluded.sub_content_hash, auto_downloaded_subtitles.sub_content_hash),
        created_at = excluded.created_at
    `);
    this.#deleteAutoSubtitleByKeyStmt = this.#db.prepare(
      'DELETE FROM auto_downloaded_subtitles WHERE storage_scope = ? AND relative_path = ?'
    );
    this.#deleteAutoSubtitlesByItemStmt = this.#db.prepare(
      'DELETE FROM auto_downloaded_subtitles WHERE item_relative_path = ?'
    );
    this.#getConflictResolutionsStmt = this.#db.prepare(
      "SELECT value FROM system_config WHERE key = 'conflict_resolutions'"
    );
    this.#upsertConflictResolutionsStmt = this.#db.prepare(`
      INSERT INTO system_config (key, value) VALUES ('conflict_resolutions', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this.#getActiveRunStmt = this.#db.prepare(
      "SELECT value FROM system_config WHERE key = 'active_run'"
    );
    this.#upsertActiveRunStmt = this.#db.prepare(`
      INSERT INTO system_config (key, value) VALUES ('active_run', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this.#deleteActiveRunStmt = this.#db.prepare(
      "DELETE FROM system_config WHERE key = 'active_run'"
    );
    this.#getAllSubtitleProvidersStmt = this.#db.prepare(`
      SELECT provider, enabled, remaining_downloads, allowed_downloads, reset_at, last_error, updated_at
      FROM subtitle_provider_state
    `);
    this.#upsertSubtitleProviderStmt = this.#db.prepare(`
      INSERT INTO subtitle_provider_state (
        provider, enabled, remaining_downloads, allowed_downloads, reset_at, last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET
        enabled = excluded.enabled,
        remaining_downloads = excluded.remaining_downloads,
        allowed_downloads = excluded.allowed_downloads,
        reset_at = excluded.reset_at,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `);
  }

  #configurePragmas(): void {
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA foreign_keys = ON;
    `);
  }

  #applyMigrations(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id TEXT PRIMARY KEY,
        applied_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS system_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
    `);

    const isAppliedStmt = this.#db.prepare('SELECT 1 AS ok FROM _migrations WHERE id = ?');
    const recordMigrationStmt = this.#db.prepare(
      'INSERT INTO _migrations (id, applied_at) VALUES (?, ?)'
    );
    const upsertVersionStmt = this.#db.prepare(`
      INSERT INTO system_config (key, value) VALUES ('db_version', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    for (const migration of MIGRATIONS) {
      const existing = isAppliedStmt.get(migration.id);
      if (existing) {
        continue;
      }
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        this.#db.exec(migration.upSql);
        recordMigrationStmt.run(migration.id, nowEpochMs());
        upsertVersionStmt.run(migration.id);
        this.#db.exec('COMMIT');
      } catch (err) {
        this.#db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  public getDbVersion(): string | null {
    const row = this.#getDbVersionStmt.get();
    return row && typeof row.value === 'string' ? row.value : null;
  }

  public getProbeEntry(key: string, nowMs: number = nowEpochMs()): ProbeCacheEntry | undefined {
    if (this.#closed) {
      return undefined;
    }
    const row = this.#getProbeStmt.get(key);
    if (!row || typeof row.payload_json !== 'string') {
      return undefined;
    }
    this.#touchProbeStmt.run(nowMs, key);
    return {
      summary: JSON.parse(row.payload_json) as MediaProbeSummary,
      contentHash: typeof row.content_hash === 'string' ? row.content_hash : null
    };
  }

  public getProbe(key: string, nowMs: number = nowEpochMs()): MediaProbeSummary | undefined {
    return this.getProbeEntry(key, nowMs)?.summary;
  }

  public getProbeByContent(
    contentHash: string,
    sizeBytes: number,
    nowMs: number = nowEpochMs()
  ): MediaProbeSummary | undefined {
    if (this.#closed || !contentHash || sizeBytes <= 0) {
      return undefined;
    }
    const row = this.#getProbeByContentStmt.get(contentHash, Math.trunc(sizeBytes));
    if (!row || typeof row.payload_json !== 'string' || typeof row.cache_key !== 'string') {
      return undefined;
    }
    this.#touchProbeStmt.run(nowMs, row.cache_key);
    return JSON.parse(row.payload_json) as MediaProbeSummary;
  }

  public backfillProbeContentHash(key: string, contentHash: string): void {
    if (this.#closed || !contentHash) {
      return;
    }
    this.#backfillProbeContentHashStmt.run(contentHash, key);
  }

  public setProbe(
    key: string,
    meta: ScanCacheFileMeta,
    summary: MediaProbeSummary,
    nowMs: number = nowEpochMs()
  ): void {
    if (this.#closed) {
      return;
    }
    const sizeBytes = Math.trunc(meta.sizeBytes);
    const contentHash = sizeBytes > 0 && meta.contentHash ? meta.contentHash : null;
    this.#upsertProbeStmt.run(
      key,
      meta.relativePath,
      sizeBytes,
      Math.trunc(meta.mtimeMs),
      JSON.stringify(summary),
      contentHash,
      nowMs,
      nowMs
    );
  }

  public getAudioEntry(key: string, nowMs: number = nowEpochMs()): AudioCacheEntry | undefined {
    if (this.#closed) {
      return undefined;
    }
    const row = this.#getAudioStmt.get(key);
    if (!row || typeof row.payload_json !== 'string') {
      return undefined;
    }
    this.#touchAudioStmt.run(nowMs, key);
    return {
      analyses: JSON.parse(row.payload_json) as readonly AudioTrackAnalysis[],
      contentHash: typeof row.content_hash === 'string' ? row.content_hash : null
    };
  }

  public getAudio(
    key: string,
    nowMs: number = nowEpochMs()
  ): readonly AudioTrackAnalysis[] | undefined {
    return this.getAudioEntry(key, nowMs)?.analyses;
  }

  public getAudioByContent(
    contentHash: string,
    sizeBytes: number,
    nowMs: number = nowEpochMs()
  ): readonly AudioTrackAnalysis[] | undefined {
    if (this.#closed || !contentHash || sizeBytes <= 0) {
      return undefined;
    }
    const row = this.#getAudioByContentStmt.get(contentHash, Math.trunc(sizeBytes));
    if (!row || typeof row.payload_json !== 'string' || typeof row.cache_key !== 'string') {
      return undefined;
    }
    this.#touchAudioStmt.run(nowMs, row.cache_key);
    return JSON.parse(row.payload_json) as readonly AudioTrackAnalysis[];
  }

  public backfillAudioContentHash(key: string, contentHash: string): void {
    if (this.#closed || !contentHash) {
      return;
    }
    this.#backfillAudioContentHashStmt.run(contentHash, key);
  }

  public setAudio(
    key: string,
    meta: ScanCacheFileMeta,
    analyses: readonly AudioTrackAnalysis[],
    nowMs: number = nowEpochMs()
  ): void {
    if (this.#closed) {
      return;
    }
    const sizeBytes = Math.trunc(meta.sizeBytes);
    const contentHash = sizeBytes > 0 && meta.contentHash ? meta.contentHash : null;
    this.#upsertAudioStmt.run(
      key,
      meta.relativePath,
      sizeBytes,
      Math.trunc(meta.mtimeMs),
      JSON.stringify(analyses),
      contentHash,
      nowMs,
      nowMs
    );
  }

  public pruneExpired(
    maxAgeMs: number = SCAN_CACHE_RETENTION_MS,
    nowMs: number = nowEpochMs()
  ): ScanCachePruneResult {
    const cutoff = nowMs - maxAgeMs;
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const probeRes = this.#pruneProbeStmt.run(cutoff);
      const audioRes = this.#pruneAudioStmt.run(cutoff);
      this.#pruneMetadataStmt.run(nowMs);
      this.#pruneTrackOverridesStmt.run(cutoff);
      this.#pruneSubtitleSyncCacheStmt.run(cutoff);
      this.#db.exec('COMMIT');
      return {
        probeDeleted: Number(probeRes.changes),
        audioDeleted: Number(audioRes.changes)
      };
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  public getQueueState(): {
    readonly revision: number;
    readonly items: readonly ScannedItem[];
  } | null {
    const row = this.#getQueueStateStmt.get();
    if (!row || typeof row.revision !== 'number' || typeof row.items_json !== 'string') {
      return null;
    }
    const parsed: unknown = JSON.parse(row.items_json);
    return {
      revision: row.revision,
      items: Array.isArray(parsed) ? (parsed as readonly ScannedItem[]) : []
    };
  }

  public saveQueueState(
    revision: number,
    items: readonly ScannedItem[],
    nowMs: number = nowEpochMs()
  ): void {
    const itemsJson = JSON.stringify(items);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#saveQueueStateStmt.run(Math.trunc(revision), itemsJson, nowMs);
      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  #readSystemConfigObject(stmt: Statement): Record<string, unknown> | null {
    const row = stmt.get();
    if (!row || typeof row.value !== 'string') {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  }

  #writeSystemConfigObject(stmt: Statement, payload: unknown): void {
    const json = JSON.stringify(payload);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      stmt.run(json);
      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  public getPreferences(): PersistedPreferences | null {
    return this.#readSystemConfigObject(this.#getPreferencesStmt);
  }

  public savePreferences(prefs: PersistedPreferences): void {
    this.#writeSystemConfigObject(this.#upsertPreferencesStmt, prefs);
  }

  public getConflictResolutions(): Partial<Record<ItemId, ConflictDecision>> {
    const parsed = this.#readSystemConfigObject(this.#getConflictResolutionsStmt);
    return parsed ? sanitizeConflictResolutions(parsed) : {};
  }

  public saveConflictResolutions(
    resolutions: Readonly<Partial<Record<ItemId, ConflictDecision>>>
  ): void {
    this.#writeSystemConfigObject(this.#upsertConflictResolutionsStmt, resolutions);
  }

  public getActiveRun(): PersistedActiveRun | null {
    const raw = this.#readSystemConfigObject(this.#getActiveRunStmt);
    if (!raw) {
      return null;
    }
    const result = v.safeParse(ActiveRunSchema, raw);
    if (!result.success) {
      return null;
    }
    const parsed = result.output;
    const jobId =
      parsed.jobId && parsed.jobId.trim().length > 0 ? asJobId(parsed.jobId) : undefined;
    let itemAttempts: Partial<Record<ItemId, number>> | undefined;
    if (parsed.itemAttempts) {
      const normalized: Partial<Record<ItemId, number>> = {};
      for (const [rawKey, count] of Object.entries(parsed.itemAttempts)) {
        if (rawKey.trim().length > 0) {
          normalized[asItemId(rawKey)] = count;
        }
      }
      itemAttempts = normalized;
    }
    return {
      kind: parsed.kind,
      ...(jobId ? { jobId } : {}),
      totalItems: parsed.totalItems,
      startedAt: parsed.startedAt,
      ...(itemAttempts ? { itemAttempts } : {})
    };
  }

  public saveActiveRun(run: PersistedActiveRun): void {
    this.#writeSystemConfigObject(this.#upsertActiveRunStmt, run);
  }

  public clearActiveRun(): void {
    this.#deleteActiveRunStmt.run();
  }

  public getAllValidMetadata(nowMs: number = nowEpochMs()): readonly {
    readonly bucket: string;
    readonly cacheKey: string;
    readonly payloadJson: string;
    readonly expiresAt: number;
  }[] {
    const rows = this.#getValidMetadataStmt.all(nowMs);
    const result: {
      readonly bucket: string;
      readonly cacheKey: string;
      readonly payloadJson: string;
      readonly expiresAt: number;
    }[] = [];
    for (const row of rows) {
      if (
        typeof row.bucket === 'string' &&
        typeof row.cache_key === 'string' &&
        typeof row.payload_json === 'string' &&
        typeof row.expires_at === 'number'
      ) {
        result.push({
          bucket: row.bucket,
          cacheKey: row.cache_key,
          payloadJson: row.payload_json,
          expiresAt: row.expires_at
        });
      }
    }
    return result;
  }

  public setMetadata(
    bucket: string,
    cacheKey: string,
    payloadJson: string,
    expiresAt: number,
    nowMs: number = nowEpochMs()
  ): void {
    this.#upsertMetadataStmt.run(bucket, cacheKey, payloadJson, Math.trunc(expiresAt), nowMs);
  }

  public clearMetadata(): void {
    this.#clearMetadataStmt.run();
  }

  public async migrateLegacyJsonIfEmpty(
    configDir: string,
    nowMs: number = nowEpochMs()
  ): Promise<{ readonly importedProbes: number; readonly importedAudios: number }> {
    const probeCountRow = this.#db.prepare('SELECT COUNT(*) AS cnt FROM probe_cache').get();
    const audioCountRow = this.#db.prepare('SELECT COUNT(*) AS cnt FROM audio_cache').get();
    const queueCountRow = this.#db.prepare('SELECT COUNT(*) AS cnt FROM queue_state').get();
    const metaCountRow = this.#db.prepare('SELECT COUNT(*) AS cnt FROM metadata_cache').get();
    const probeEmpty = Number(probeCountRow?.cnt ?? 0) === 0;
    const audioEmpty = Number(audioCountRow?.cnt ?? 0) === 0;
    const queueEmpty = Number(queueCountRow?.cnt ?? 0) === 0;
    const metaEmpty = Number(metaCountRow?.cnt ?? 0) === 0;

    let importedProbes = 0;
    let importedAudios = 0;

    if (probeEmpty || audioEmpty) {
      const legacyProbes = probeEmpty
        ? await readLegacyEntries<MediaProbeSummary>(
            path.join(configDir, LEGACY_PROBE_CACHE_FILENAME)
          )
        : [];
      const legacyAudios = audioEmpty
        ? await readLegacyEntries<readonly AudioTrackAnalysis[]>(
            path.join(configDir, LEGACY_AUDIO_CACHE_FILENAME)
          )
        : [];
      if (legacyProbes.length > 0 || legacyAudios.length > 0) {
        this.#db.exec('BEGIN IMMEDIATE');
        try {
          for (const [key, summary] of legacyProbes) {
            this.setProbe(key, parseStatKeyMeta(key), summary, nowMs);
          }
          for (const [key, analyses] of legacyAudios) {
            this.setAudio(key, parseStatKeyMeta(key), analyses, nowMs);
          }
          this.#db.exec('COMMIT');
          importedProbes += legacyProbes.length;
          importedAudios += legacyAudios.length;
        } catch (err) {
          this.#db.exec('ROLLBACK');
          throw err;
        }
      }
      const prevSqliteCounts = await this.#migratePreviousScanCacheSqlite(
        path.join(configDir, PREVIOUS_SCAN_CACHE_DB_FILENAME),
        {
          needProbe: probeEmpty && importedProbes === 0,
          needAudio: audioEmpty && importedAudios === 0
        }
      );
      importedProbes += prevSqliteCounts.importedProbes;
      importedAudios += prevSqliteCounts.importedAudios;
    }

    if (queueEmpty) {
      await this.#migrateLegacyQueueJson(path.join(configDir, LEGACY_QUEUE_FILENAME), nowMs);
    }
    if (metaEmpty) {
      await this.#migrateLegacyMetadataJson(
        path.join(configDir, LEGACY_METADATA_CACHE_FILENAME),
        nowMs
      );
    }

    return { importedProbes, importedAudios };
  }

  async #migratePreviousScanCacheSqlite(
    prevPath: string,
    options: { readonly needProbe: boolean; readonly needAudio: boolean }
  ): Promise<{ readonly importedProbes: number; readonly importedAudios: number }> {
    const { needProbe, needAudio } = options;
    if (!needProbe && !needAudio) {
      return { importedProbes: 0, importedAudios: 0 };
    }
    try {
      await fs.access(prevPath);
    } catch {
      return { importedProbes: 0, importedAudios: 0 };
    }
    let prevDb: Database | undefined;
    try {
      prevDb = new Database(prevPath, { readOnly: true });
      let importedProbes = 0;
      let importedAudios = 0;
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        if (needProbe) {
          const rows = prevDb
            .prepare(
              'SELECT cache_key, relative_path, size_bytes, mtime_ms, payload_json, created_at, last_seen_at FROM probe_cache'
            )
            .all();
          const insertProbe = this.#db.prepare(`
            INSERT OR IGNORE INTO probe_cache (
              cache_key, relative_path, size_bytes, mtime_ms, payload_json, created_at, last_seen_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `);
          for (const row of rows) {
            insertProbe.run(
              row.cache_key ?? '',
              row.relative_path ?? '',
              row.size_bytes ?? 0,
              row.mtime_ms ?? 0,
              row.payload_json ?? '{}',
              row.created_at ?? 0,
              row.last_seen_at ?? 0
            );
            importedProbes += 1;
          }
        }
        if (needAudio) {
          const rows = prevDb
            .prepare(
              'SELECT cache_key, relative_path, size_bytes, mtime_ms, payload_json, created_at, last_seen_at FROM audio_cache'
            )
            .all();
          const insertAudio = this.#db.prepare(`
            INSERT OR IGNORE INTO audio_cache (
              cache_key, relative_path, size_bytes, mtime_ms, payload_json, created_at, last_seen_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `);
          for (const row of rows) {
            insertAudio.run(
              row.cache_key ?? '',
              row.relative_path ?? '',
              row.size_bytes ?? 0,
              row.mtime_ms ?? 0,
              row.payload_json ?? '[]',
              row.created_at ?? 0,
              row.last_seen_at ?? 0
            );
            importedAudios += 1;
          }
        }
        this.#db.exec('COMMIT');
      } catch (err) {
        this.#db.exec('ROLLBACK');
        throw err;
      }
      return { importedProbes, importedAudios };
    } catch {
      return { importedProbes: 0, importedAudios: 0 };
    } finally {
      prevDb?.close();
    }
  }

  async #migrateLegacyQueueJson(queuePath: string, nowMs: number): Promise<void> {
    try {
      const raw = await fs.readFile(queuePath, 'utf8');
      const parsed = JSON.parse(raw) as {
        readonly revision?: number;
        readonly items?: readonly ScannedItem[];
      };
      if (typeof parsed.revision === 'number' && Array.isArray(parsed.items)) {
        this.saveQueueState(parsed.revision, parsed.items, nowMs);
      }
    } catch {
      // No legacy queue.json or unreadable
    }
  }

  async #migrateLegacyMetadataJson(metaPath: string, nowMs: number): Promise<void> {
    try {
      const raw = await fs.readFile(metaPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 2) {
        return;
      }
      const buckets = [
        'movieSearch',
        'movieById',
        'tvSearch',
        'seriesById',
        'episodeMaps'
      ] as const;
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        for (const bucket of buckets) {
          const entries = parsed[bucket];
          if (Array.isArray(entries)) {
            this.#importMetadataBucketEntries(bucket, entries, nowMs);
          }
        }
        this.#db.exec('COMMIT');
      } catch (err) {
        this.#db.exec('ROLLBACK');
        throw err;
      }
    } catch {
      // No legacy metadata-cache.json or unreadable
    }
  }

  #importMetadataBucketEntries(bucket: string, entries: readonly unknown[], nowMs: number): void {
    for (const pair of entries) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        continue;
      }
      const [key, envelope] = pair as [unknown, unknown];
      if (typeof key !== 'string' || !envelope || typeof envelope !== 'object') {
        continue;
      }
      const candidate = envelope as {
        readonly value?: unknown;
        readonly expiresAt?: unknown;
      };
      if (
        typeof candidate.expiresAt === 'number' &&
        candidate.expiresAt > nowMs &&
        candidate.value !== undefined
      ) {
        this.setMetadata(bucket, key, JSON.stringify(candidate.value), candidate.expiresAt, nowMs);
      }
    }
  }

  public getEtaSamples(
    hostKey: string,
    workType: EtaWorkType,
    profile: EtaChannelProfile,
    limit = ETA_MAX_SAMPLES_PER_KEY
  ): readonly number[] {
    const safeLimit = Math.max(1, Math.min(ETA_MAX_SAMPLES_PER_KEY, Math.floor(limit)));
    const rows = this.#db
      .prepare(
        'SELECT throughput FROM eta_samples WHERE host_key = ? AND work_type = ? AND profile = ? ORDER BY id DESC LIMIT ?'
      )
      .all(hostKey, workType, profile, safeLimit) as Array<{ readonly throughput: number }>;
    return rows.map((row): number => row.throughput);
  }

  /** Preloads up to `limit` newest validated samples per `(work_type, profile)` for one host. */
  public getAllEtaSamplesForHost(
    hostKey: string,
    limitPerKey = ETA_MAX_SAMPLES_PER_KEY
  ): readonly EtaHostSampleGroup[] {
    const safeLimit = Math.max(1, Math.min(ETA_MAX_SAMPLES_PER_KEY, Math.floor(limitPerKey)));
    const rows = this.#db
      .prepare(
        'SELECT work_type, profile, throughput FROM eta_samples WHERE host_key = ? ORDER BY id DESC'
      )
      .all(hostKey) as Array<{
      readonly work_type: string;
      readonly profile: string;
      readonly throughput: number;
    }>;
    const groups: {
      readonly workType: EtaWorkType;
      readonly profile: EtaChannelProfile;
      samples: number[];
    }[] = [];
    const byKey = new Map<
      string,
      { readonly workType: EtaWorkType; readonly profile: EtaChannelProfile; samples: number[] }
    >();
    for (const row of rows) {
      const parsedWork = v.safeParse(EtaWorkTypeSchema, row.work_type);
      const parsedProfile = v.safeParse(EtaChannelProfileSchema, row.profile);
      if (!parsedWork.success || !parsedProfile.success) {
        continue;
      }
      const key = `${parsedWork.output}:${parsedProfile.output}`;
      let group = byKey.get(key);
      if (!group) {
        group = {
          workType: parsedWork.output,
          profile: parsedProfile.output,
          samples: []
        };
        byKey.set(key, group);
        groups.push(group);
      }
      if (group.samples.length < safeLimit) {
        group.samples.push(row.throughput);
      }
    }
    return groups;
  }

  public recordEtaSamplesBatch(
    samples: readonly EtaSampleInput[],
    maxPerKey = ETA_MAX_SAMPLES_PER_KEY,
    orphanTtlMs = ETA_ORPHAN_HOST_TTL_MS,
    nowMs = nowEpochMs()
  ): void {
    const validSamples = samples.filter(
      (sample): boolean =>
        Number.isFinite(sample.throughput) &&
        sample.throughput > 0 &&
        Number.isFinite(sample.workUnits) &&
        sample.workUnits > 0 &&
        Number.isFinite(sample.durationMs) &&
        sample.durationMs >= 1
    );
    if (validSamples.length === 0) {
      return;
    }
    const safeMax = Math.max(1, Math.floor(maxPerKey));
    const offset = safeMax - 1;
    const insertStmt = this.#db.prepare(`
      INSERT INTO eta_samples (
        host_key, work_type, profile, throughput, work_units, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const pruneStmt = this.#db.prepare(`
      DELETE FROM eta_samples
      WHERE host_key = ? AND work_type = ? AND profile = ?
        AND id < (
          SELECT id FROM eta_samples
          WHERE host_key = ? AND work_type = ? AND profile = ?
          ORDER BY id DESC LIMIT 1 OFFSET ?
        )
    `);
    const dirtyKeys = new Map<
      string,
      {
        readonly hostKey: string;
        readonly workType: EtaWorkType;
        readonly profile: EtaChannelProfile;
      }
    >();
    this.#db.exec('BEGIN IMMEDIATE;');
    try {
      for (const sample of validSamples) {
        insertStmt.run(
          sample.hostKey,
          sample.workType,
          sample.profile,
          sample.throughput,
          sample.workUnits,
          Math.max(1, Math.round(sample.durationMs)),
          sample.createdAt ?? nowMs
        );
        const key = `${sample.hostKey}::${sample.workType}::${sample.profile}`;
        if (!dirtyKeys.has(key)) {
          dirtyKeys.set(key, {
            hostKey: sample.hostKey,
            workType: sample.workType,
            profile: sample.profile
          });
        }
      }
      for (const dirty of dirtyKeys.values()) {
        pruneStmt.run(
          dirty.hostKey,
          dirty.workType,
          dirty.profile,
          dirty.hostKey,
          dirty.workType,
          dirty.profile,
          offset
        );
      }
      this.#db
        .prepare('DELETE FROM eta_samples WHERE created_at < ?')
        .run(nowMs - Math.max(1, orphanTtlMs));
      this.#db.exec('COMMIT;');
    } catch (err) {
      this.#db.exec('ROLLBACK;');
      throw err;
    }
  }

  /** Appends a server log entry and prunes older rows beyond `maxEntries`. */
  public appendLog(entry: SseLogEvent, maxEntries = MAX_SERVER_LOG_ENTRIES): void {
    if (this.#closed) {
      return;
    }
    const capped = Math.max(1, Math.trunc(maxEntries));
    this.#insertServerLogStmt.run(entry.level, entry.message, entry.timestamp);
    this.#pruneServerLogsStmt.run(capped);
  }

  /** Loads up to `limit` most recent server log entries in chronological order. */
  public loadRecentLogs(limit = MAX_SERVER_LOG_ENTRIES): SseLogEvent[] {
    if (this.#closed) {
      return [];
    }
    const capped = Math.max(1, Math.trunc(limit));
    const rows = this.#loadServerLogsStmt.all(capped) as Array<{
      readonly level: LogLevel;
      readonly message: string;
      readonly timestamp: string;
    }>;
    return rows.reverse().map((row) => ({
      level: row.level,
      message: row.message,
      timestamp: row.timestamp
    }));
  }

  /** Deletes all persisted server log entries. */
  public clearLogs(): void {
    if (this.#closed) {
      return;
    }
    this.#clearServerLogsStmt.run();
  }

  /** Returns all persisted per-item track selection overrides keyed by POSIX relative path. */
  public getAllItemTrackOverrides(): Map<string, ItemTrackOverride> {
    const out = new Map<string, ItemTrackOverride>();
    if (this.#closed) {
      return out;
    }
    const rows = this.#getAllTrackOverridesStmt.all() as Array<{
      readonly relative_path: string;
      readonly size_bytes: number;
      readonly track_selection_json: string;
      readonly content_hash: string | null;
      readonly updated_at: number;
    }>;
    for (const row of rows) {
      if (!row.track_selection_json) {
        continue;
      }
      try {
        const parsed = JSON.parse(row.track_selection_json) as TrackSelection;
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.audioTracks)) {
          out.set(row.relative_path, {
            relativePath: row.relative_path,
            sizeBytes: row.size_bytes,
            trackSelection: parsed,
            ...(row.content_hash ? { contentHash: row.content_hash } : {}),
            updatedAt: row.updated_at
          });
        }
      } catch {
        // Ignore corrupt override row without breaking scan startup.
      }
    }
    return out;
  }

  #runWriteBatch<T>(items: readonly T[], fn: (item: T) => void): void {
    if (this.#closed || items.length === 0) {
      return;
    }
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        fn(item);
      }
      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Persists per-item track selection overrides inside a single transaction. */
  public upsertItemTrackOverrides(
    entries: readonly Omit<ItemTrackOverride, 'updatedAt'>[],
    nowMs: number = nowEpochMs()
  ): void {
    this.#runWriteBatch(entries, (entry) => {
      const contentHash = entry.sizeBytes > 0 && entry.contentHash ? entry.contentHash : null;
      this.#upsertTrackOverrideStmt.run(
        entry.relativePath,
        entry.sizeBytes,
        JSON.stringify(entry.trackSelection),
        contentHash,
        nowMs
      );
    });
  }

  /** Refreshes updated_at for matched track overrides during rescan so active files are not pruned. */
  public touchItemTrackOverrides(
    relativePaths: readonly string[],
    nowMs: number = nowEpochMs()
  ): void {
    this.#runWriteBatch(relativePaths, (relPath) => {
      this.#touchTrackOverrideStmt.run(nowMs, relPath);
    });
  }

  /** Deletes persisted track overrides when files are moved out of INPUT_DIR or removed. */
  public deleteItemTrackOverrides(relativePaths: readonly string[]): void {
    this.#runWriteBatch(relativePaths, (relPath) => {
      this.#deleteTrackOverrideStmt.run(relPath);
    });
  }

  /** Returns all persisted per-item manual overrides validated by Valibot schema. */
  public getAllItemManualOverrides(): Map<string, ItemManualOverride> {
    const out = new Map<string, ItemManualOverride>();
    if (this.#closed) {
      return out;
    }
    const rows = this.#getAllManualOverridesStmt.all() as Array<{
      readonly relative_path: string;
      readonly size_bytes: number;
      readonly manual_overrides_json: string;
      readonly content_hash: string | null;
      readonly updated_at: number;
    }>;
    for (const row of rows) {
      try {
        const parsedJson: unknown = JSON.parse(row.manual_overrides_json);
        const parsed = v.safeParse(ItemManualOverridePayloadSchema, parsedJson);
        if (parsed.success) {
          out.set(row.relative_path, {
            relativePath: row.relative_path,
            sizeBytes: row.size_bytes,
            payload: parsed.output,
            ...(row.content_hash ? { contentHash: row.content_hash } : {}),
            updatedAt: row.updated_at
          });
        } else {
          console.warn(`Ignoring corrupt manual override row for ${row.relative_path}.`);
        }
      } catch {
        console.warn(`Ignoring unparseable manual override row for ${row.relative_path}.`);
      }
    }
    return out;
  }

  /** Persists per-item manual overrides inside a single transaction, preserving track selections. */
  public upsertItemManualOverrides(
    entries: readonly Omit<ItemManualOverride, 'updatedAt'>[],
    nowMs: number = nowEpochMs()
  ): void {
    this.#runWriteBatch(entries, (entry) => {
      const contentHash = entry.sizeBytes > 0 && entry.contentHash ? entry.contentHash : null;
      this.#upsertManualOverrideStmt.run(
        entry.relativePath,
        entry.sizeBytes,
        JSON.stringify(entry.payload),
        contentHash,
        nowMs
      );
    });
  }

  /** Batch-backfills content_hash on existing override rows where still NULL. */
  public backfillItemOverrideContentHashes(entries: readonly OverrideContentHashEntry[]): void {
    const valid = entries.filter((entry) => Boolean(entry.contentHash));
    if (this.#closed || valid.length === 0) {
      return;
    }
    this.#runWriteBatch(valid, (entry) => {
      this.#backfillOverrideContentHashStmt.run(entry.contentHash, entry.relativePath);
    });
  }

  /** Refreshes updated_at for matched manual overrides during rescan so active files are not pruned. */
  public touchItemManualOverrides(
    relativePaths: readonly string[],
    nowMs: number = nowEpochMs()
  ): void {
    this.touchItemTrackOverrides(relativePaths, nowMs);
  }

  /** Clears manual overrides for the given paths, deleting rows that also lack track overrides. */
  public deleteItemManualOverrides(relativePaths: readonly string[]): void {
    this.#runWriteBatch(relativePaths, (relPath) => {
      this.#clearManualOverrideStmt.run(relPath);
      this.#pruneEmptyManualOverrideStmt.run(relPath);
    });
  }

  /** Reads a cached `SubtitleSyncReport` entry along with its stored content hashes. */
  public getSubtitleSyncCacheEntry(params: SubtitleSyncCacheKey): SubtitleSyncCacheEntry | null {
    if (this.#closed) {
      return null;
    }
    const row = this.#getSubtitleSyncCacheStmt.get(
      params.subStorageScope,
      params.subRelativePath,
      Math.trunc(params.subSizeBytes),
      Math.round(params.subMtimeMs),
      Math.trunc(params.videoSizeBytes),
      Math.round(params.videoMtimeMs),
      Math.trunc(params.algoVersion)
    );
    if (!row || typeof row.report_json !== 'string') {
      return null;
    }
    try {
      const parsed = v.safeParse(SubtitleSyncReportSchema, JSON.parse(row.report_json));
      if (!parsed.success) {
        return null;
      }
      return {
        report: parsed.output,
        subContentHash: typeof row.sub_content_hash === 'string' ? row.sub_content_hash : null,
        videoContentHash: typeof row.video_content_hash === 'string' ? row.video_content_hash : null
      };
    } catch {
      return null;
    }
  }

  /** Reads a cached `SubtitleSyncReport` matching subtitle + video stats and algorithm version. */
  public getSubtitleSyncCache(params: SubtitleSyncCacheKey): SubtitleSyncReport | null {
    return this.getSubtitleSyncCacheEntry(params)?.report ?? null;
  }

  /** Reads a cached `SubtitleSyncReport` across storage scopes matching content hashes and sizes. */
  public getSubtitleSyncCacheByContent(
    subContentHash: string,
    videoContentHash: string,
    algoVersion: number,
    subSizeBytes: number,
    videoSizeBytes: number
  ): SubtitleSyncReport | null {
    if (
      this.#closed ||
      !subContentHash ||
      !videoContentHash ||
      subSizeBytes <= 0 ||
      videoSizeBytes <= 0
    ) {
      return null;
    }
    const row = this.#getSubtitleSyncCacheByContentStmt.get(
      subContentHash,
      videoContentHash,
      Math.trunc(algoVersion),
      Math.trunc(subSizeBytes),
      Math.trunc(videoSizeBytes)
    );
    if (!row || typeof row.report_json !== 'string') {
      return null;
    }
    try {
      const parsed = v.safeParse(SubtitleSyncReportSchema, JSON.parse(row.report_json));
      return parsed.success ? parsed.output : null;
    } catch {
      return null;
    }
  }

  /** Backfills missing content hashes on an existing `subtitle_sync_cache` entry. */
  public backfillSubtitleSyncContentHashes(
    params: SubtitleSyncCacheKey,
    subContentHash: string,
    videoContentHash: string
  ): void {
    if (this.#closed || !subContentHash || !videoContentHash) {
      return;
    }
    this.#backfillSubtitleSyncHashesStmt.run(
      subContentHash,
      videoContentHash,
      params.subStorageScope,
      params.subRelativePath,
      Math.trunc(params.subSizeBytes),
      Math.round(params.subMtimeMs),
      Math.trunc(params.videoSizeBytes),
      Math.round(params.videoMtimeMs),
      Math.trunc(params.algoVersion)
    );
  }

  /** Persists a `SubtitleSyncReport` in `subtitle_sync_cache`. */
  public setSubtitleSyncCache(
    params: SubtitleSyncCacheKey,
    report: SubtitleSyncReport,
    nowMs: number = nowEpochMs()
  ): void {
    if (this.#closed) {
      return;
    }
    const subSize = Math.trunc(params.subSizeBytes);
    const videoSize = Math.trunc(params.videoSizeBytes);
    const subHash = subSize > 0 && params.subContentHash ? params.subContentHash : null;
    const videoHash = videoSize > 0 && params.videoContentHash ? params.videoContentHash : null;
    this.#upsertSubtitleSyncCacheStmt.run(
      params.subStorageScope,
      params.subRelativePath,
      subSize,
      Math.round(params.subMtimeMs),
      videoSize,
      Math.round(params.videoMtimeMs),
      Math.trunc(params.algoVersion),
      JSON.stringify(report),
      subHash,
      videoHash,
      nowMs
    );
  }

  /** Removes cached sync reports for a subtitle path. */
  public deleteSubtitleSyncCache(
    subStorageScope: AutoDownloadedSubtitleScope,
    subRelativePath: string
  ): void {
    if (this.#closed) {
      return;
    }
    this.#deleteSubtitleSyncCacheStmt.run(subStorageScope, subRelativePath);
  }

  #readSubtitleSyncFlagMap(configKey: string): Map<string, boolean> {
    const out = new Map<string, boolean>();
    if (this.#closed) {
      return out;
    }
    const row = this.#getSystemConfigStmt.get(configKey);
    if (!row || typeof row.value !== 'string') {
      return out;
    }
    try {
      const parsed: unknown = JSON.parse(row.value);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return out;
      }
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof val === 'boolean') {
          out.set(key, val);
        }
      }
      return out;
    } catch {
      return out;
    }
  }

  #getSubtitleSyncFlag(
    configKey: string,
    subStorageScope: AutoDownloadedSubtitleScope,
    subRelativePath: string,
    subSizeBytes: number,
    subContentHash?: string
  ): boolean {
    const truncatedSize = Math.trunc(subSizeBytes);
    const key = `${subStorageScope}:${subRelativePath}:${String(truncatedSize)}`;
    const map = this.#readSubtitleSyncFlagMap(configKey);
    if (map.get(key)) {
      return true;
    }
    if (subContentHash && truncatedSize > 0) {
      return Boolean(map.get(`hash:${subContentHash}:${String(truncatedSize)}`));
    }
    return false;
  }

  #setSubtitleSyncFlag(
    configKey: string,
    subStorageScope: AutoDownloadedSubtitleScope,
    subRelativePath: string,
    subSizeBytes: number,
    enabled: boolean,
    subContentHash?: string
  ): void {
    if (this.#closed) {
      return;
    }
    const truncatedSize = Math.trunc(subSizeBytes);
    const key = `${subStorageScope}:${subRelativePath}:${String(truncatedSize)}`;
    const hashKey =
      subContentHash && truncatedSize > 0
        ? `hash:${subContentHash}:${String(truncatedSize)}`
        : null;
    const map = this.#readSubtitleSyncFlagMap(configKey);
    if (enabled) {
      map.set(key, true);
      if (hashKey) {
        map.set(hashKey, true);
      }
    } else {
      map.delete(key);
      if (hashKey) {
        map.delete(hashKey);
      }
    }
    this.#upsertSystemConfigStmt.run(configKey, JSON.stringify(Object.fromEntries(map)));
  }

  #deleteSubtitleSyncFlagByPrefix(
    configKey: string,
    subStorageScope: AutoDownloadedSubtitleScope,
    subRelativePath: string,
    subContentHash?: string,
    subSizeBytes?: number
  ): void {
    if (this.#closed) {
      return;
    }
    const prefix = `${subStorageScope}:${subRelativePath}:`;
    const map = this.#readSubtitleSyncFlagMap(configKey);
    let changed = false;
    for (const k of map.keys()) {
      if (k.startsWith(prefix)) {
        map.delete(k);
        changed = true;
      }
    }
    const truncatedSize = typeof subSizeBytes === 'number' ? Math.trunc(subSizeBytes) : 0;
    if (subContentHash && truncatedSize > 0) {
      const hashKey = `hash:${subContentHash}:${String(truncatedSize)}`;
      if (map.delete(hashKey)) {
        changed = true;
      }
    }
    if (changed) {
      this.#upsertSystemConfigStmt.run(configKey, JSON.stringify(Object.fromEntries(map)));
    }
  }

  /** Reads whether user explicitly ignored sync warnings for a subtitle file across algo upgrades. */
  public getSubtitleSyncOverride(
    subStorageScope: AutoDownloadedSubtitleScope,
    subRelativePath: string,
    subSizeBytes: number,
    subContentHash?: string
  ): boolean {
    return this.#getSubtitleSyncFlag(
      'subtitle_sync_overrides',
      subStorageScope,
      subRelativePath,
      subSizeBytes,
      subContentHash
    );
  }

  /** Persists or clears user ignore override in `system_config` outside `algo_version`. */
  public setSubtitleSyncOverride(
    subStorageScope: AutoDownloadedSubtitleScope,
    subRelativePath: string,
    subSizeBytes: number,
    ignored: boolean,
    subContentHash?: string
  ): void {
    this.#setSubtitleSyncFlag(
      'subtitle_sync_overrides',
      subStorageScope,
      subRelativePath,
      subSizeBytes,
      ignored,
      subContentHash
    );
  }

  /** Deletes any persisted ignore override matching `(subStorageScope, subRelativePath)` and optional hash key. */
  public deleteSubtitleSyncOverride(
    subStorageScope: AutoDownloadedSubtitleScope,
    subRelativePath: string,
    subContentHash?: string,
    subSizeBytes?: number
  ): void {
    this.#deleteSubtitleSyncFlagByPrefix(
      'subtitle_sync_overrides',
      subStorageScope,
      subRelativePath,
      subContentHash,
      subSizeBytes
    );
  }

  /** Reads whether user manually verified an unverifiable (`No ref`) subtitle file. */
  public getSubtitleSyncManualVerified(
    subStorageScope: AutoDownloadedSubtitleScope,
    subRelativePath: string,
    subSizeBytes: number,
    subContentHash?: string
  ): boolean {
    return this.#getSubtitleSyncFlag(
      'subtitle_sync_manual_verified',
      subStorageScope,
      subRelativePath,
      subSizeBytes,
      subContentHash
    );
  }

  /** Persists or clears manual verification in `system_config` outside `algo_version`. */
  public setSubtitleSyncManualVerified(
    subStorageScope: AutoDownloadedSubtitleScope,
    subRelativePath: string,
    subSizeBytes: number,
    manualVerified: boolean,
    subContentHash?: string
  ): void {
    this.#setSubtitleSyncFlag(
      'subtitle_sync_manual_verified',
      subStorageScope,
      subRelativePath,
      subSizeBytes,
      manualVerified,
      subContentHash
    );
  }

  /** Deletes any persisted manual verification matching `(subStorageScope, subRelativePath)` and optional hash key. */
  public deleteSubtitleSyncManualVerified(
    subStorageScope: AutoDownloadedSubtitleScope,
    subRelativePath: string,
    subContentHash?: string,
    subSizeBytes?: number
  ): void {
    this.#deleteSubtitleSyncFlagByPrefix(
      'subtitle_sync_manual_verified',
      subStorageScope,
      subRelativePath,
      subContentHash,
      subSizeBytes
    );
  }

  /** Loads all tracked auto-downloaded subtitles keyed by `storageScope:relativePath`. */
  public getAllAutoDownloadedSubtitles(): Map<string, AutoDownloadedSubtitleRecord> {
    const out = new Map<string, AutoDownloadedSubtitleRecord>();
    if (this.#closed) {
      return out;
    }
    const rows = this.#getAllAutoSubtitlesStmt.all();
    for (const row of rows) {
      const scope = row.storage_scope;
      const relPath = row.relative_path;
      const itemRelPath = row.item_relative_path;
      const provider = row.provider;
      const subContentHash = row.sub_content_hash;
      const createdAt = row.created_at;
      if (
        (scope !== 'input' && scope !== 'config') ||
        typeof relPath !== 'string' ||
        typeof itemRelPath !== 'string' ||
        typeof provider !== 'string' ||
        typeof createdAt !== 'number'
      ) {
        continue;
      }
      out.set(formatAutoSubtitleCompositeKey(scope, relPath), {
        storageScope: scope,
        relativePath: relPath,
        itemRelativePath: itemRelPath,
        provider: provider as SubtitleProviderId,
        ...(typeof subContentHash === 'string' && subContentHash ? { subContentHash } : {}),
        createdAt
      });
    }
    return out;
  }

  /** Returns true if any auto-downloaded subtitle row matches the given SHA-256 content hash via index. */
  public hasAutoDownloadedSubtitleByContentHash(subContentHash: string): boolean {
    if (this.#closed || !subContentHash) {
      return false;
    }
    return this.#hasAutoSubtitleByContentStmt.get(subContentHash) !== undefined;
  }

  /** Records an auto-downloaded subtitle so future cleanup can safely identify app-owned files. */
  public upsertAutoDownloadedSubtitle(
    entry: Omit<AutoDownloadedSubtitleRecord, 'createdAt'>,
    nowMs: number = nowEpochMs()
  ): void {
    this.upsertAutoDownloadedSubtitles([entry], nowMs);
  }

  /** Batch-records auto-downloaded subtitles inside a single write transaction. */
  public upsertAutoDownloadedSubtitles(
    entries: readonly Omit<AutoDownloadedSubtitleRecord, 'createdAt'>[],
    nowMs: number = nowEpochMs()
  ): void {
    if (this.#closed || entries.length === 0) {
      return;
    }
    this.#runWriteBatch(entries, (item) => {
      this.#upsertAutoSubtitleStmt.run(
        item.storageScope,
        item.relativePath,
        item.itemRelativePath,
        item.provider,
        item.subContentHash || null,
        nowMs
      );
    });
  }

  /** Deletes auto-downloaded subtitle provenance records by their portable composite keys. */
  public deleteAutoDownloadedSubtitlesByKeys(keys: readonly AutoDownloadedSubtitleKey[]): void {
    this.#runWriteBatch(keys, (key) => {
      this.#deleteAutoSubtitleByKeyStmt.run(key.storageScope, key.relativePath);
    });
  }

  /** Deletes auto-downloaded subtitle records associated with moved or missing queue items. */
  public deleteAutoDownloadedSubtitlesByItems(itemRelativePaths: readonly string[]): void {
    this.#runWriteBatch(itemRelativePaths, (relPath) => {
      this.#deleteAutoSubtitlesByItemStmt.run(relPath);
    });
  }

  /** Loads all durable subtitle provider quota/enabled states from SQLite. */
  public getAllSubtitleProviderStates(): PersistedSubtitleProviderState[] {
    if (this.#closed) {
      return [];
    }
    const rows = this.#getAllSubtitleProvidersStmt.all() as {
      provider: string;
      enabled: number;
      remaining_downloads: number | null;
      allowed_downloads: number | null;
      reset_at: string | null;
      last_error: string | null;
      updated_at: number;
    }[];
    const results: PersistedSubtitleProviderState[] = [];
    for (const row of rows) {
      const parsed = v.safeParse(SubtitleProviderIdSchema, row.provider);
      if (!parsed.success) {
        continue;
      }
      results.push({
        provider: parsed.output,
        enabled: row.enabled !== 0,
        remainingDownloads: row.remaining_downloads,
        allowedDownloads: row.allowed_downloads,
        resetAt: row.reset_at,
        lastError: row.last_error,
        updatedAt: row.updated_at
      });
    }
    return results;
  }

  /** Persists durable subtitle provider quota/enabled state to SQLite. */
  public upsertSubtitleProviderState(state: PersistedSubtitleProviderState): void {
    if (this.#closed) {
      return;
    }
    this.#upsertSubtitleProviderStmt.run(
      state.provider,
      state.enabled ? 1 : 0,
      state.remainingDownloads,
      state.allowedDownloads,
      state.resetAt,
      state.lastError,
      state.updatedAt
    );
  }

  public close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    try {
      this.#db.exec('PRAGMA optimize;');
    } finally {
      this.#db.close();
    }
  }
}

function isUnwritableDbError(err: unknown): boolean {
  if (isPermissionOrReadOnlyError(err)) {
    return true;
  }
  const code =
    typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
      ? err.code
      : '';
  if (code === 'SQLITE_IOERR' || code === 'EIO') {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('readonly') ||
    msg.includes('unable to open database file') ||
    msg.includes('permission denied') ||
    msg.includes('disk i/o error') ||
    msg.includes('sqlite_ioerr')
  );
}

/** Opens the unified SQLite database in `configDir`, falling back to `os.tmpdir()` when read-only. */
export async function openScanCacheDb(
  configDir: string,
  dbPathOverride?: string,
  onFallbackWarning?: (message: string) => void,
  skipLegacyMigration = false
): Promise<ScanCacheDb> {
  if (dbPathOverride === ':memory:') {
    return new ScanCacheDb(new Database(':memory:'));
  }

  const primaryPath = dbPathOverride ?? path.join(configDir, APP_DB_FILENAME);
  const fallbackPath = getFallbackAppDbPath(configDir);
  let db: ScanCacheDb;
  try {
    if (!dbPathOverride && (await isDirUnwritable(configDir))) {
      throw new Error(`EACCES: directory ${configDir} is not writable`);
    }
    await fs.mkdir(path.dirname(primaryPath), { recursive: true });
    db = new ScanCacheDb(new Database(primaryPath), primaryPath);
  } catch (err) {
    if (!isUnwritableDbError(err)) {
      throw err;
    }
    const uid = process.getuid?.() ?? 'unknown';
    const gid = process.getgid?.() ?? 'unknown';
    const warning = `CONFIG_DIR (${configDir} for uid=${String(uid)} gid=${String(gid)}) is not writable; falling back to ${fallbackPath}.`;
    if (onFallbackWarning) {
      onFallbackWarning(warning);
    } else {
      console.warn(warning);
    }
    db = new ScanCacheDb(new Database(fallbackPath), fallbackPath);
  }

  if (!skipLegacyMigration) {
    await db.migrateLegacyJsonIfEmpty(configDir);
  }
  return db;
}

/** Runs a short-lived synchronous operation against an already-resolved SQLite path and closes immediately. */
export function withAppDbPathSync<T>(dbPath: string, fn: (db: ScanCacheDb) => T): T {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new ScanCacheDb(new Database(dbPath), dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export interface FileStatCacheEntry {
  readonly key: string;
  readonly meta: ScanCacheFileMeta;
}

/** Computes a portable stat-based cache key (`[prefix]relativePosix::sizeBytes::mtimeMs`). */
export async function buildFileStatCacheEntry(
  filePath: string,
  relativePosixPath: string,
  keyPrefix = ''
): Promise<FileStatCacheEntry | null> {
  try {
    const stat = await fs.stat(filePath);
    const sizeBytes = Math.trunc(stat.size);
    const mtimeMs = Math.round(stat.mtimeMs);
    return {
      key: `${keyPrefix}${relativePosixPath}::${String(sizeBytes)}::${String(mtimeMs)}`,
      meta: { relativePath: relativePosixPath, sizeBytes, mtimeMs }
    };
  } catch {
    return null;
  }
}

/** Reads a cached `ffprobe` summary from SQLite (path key then content hash) or probes and persists. */
export async function probeVideoWithCache(
  db: ScanCacheDb | undefined | null,
  filePath: string,
  relativePosixPath: string,
  probeFile: (targetPath: string) => Promise<MediaProbeSummary>,
  keyPrefix = '',
  onCacheResult?: (hit: boolean) => void,
  fingerprintCache?: FingerprintCache,
  onContentHash?: (contentHash: string) => void
): Promise<MediaProbeSummary> {
  const statEntry = db
    ? await buildFileStatCacheEntry(filePath, relativePosixPath, keyPrefix)
    : null;
  if (db && statEntry) {
    const entry = db.getProbeEntry(statEntry.key);
    if (entry) {
      if (entry.contentHash) {
        onContentHash?.(entry.contentHash);
      } else if (statEntry.meta.sizeBytes > 0) {
        const fp = await computeFastFileFingerprint(filePath, fingerprintCache);
        if (fp && fp.sizeBytes > 0) {
          db.backfillProbeContentHash(statEntry.key, fp.contentHash);
          onContentHash?.(fp.contentHash);
        }
      }
      onCacheResult?.(true);
      return entry.summary;
    }
  }
  const fp =
    db && statEntry && statEntry.meta.sizeBytes > 0
      ? await computeFastFileFingerprint(filePath, fingerprintCache)
      : null;
  if (db && statEntry && fp && fp.sizeBytes > 0) {
    const byContent = db.getProbeByContent(fp.contentHash, fp.sizeBytes);
    if (byContent) {
      db.setProbe(statEntry.key, { ...statEntry.meta, contentHash: fp.contentHash }, byContent);
      onContentHash?.(fp.contentHash);
      onCacheResult?.(true);
      return byContent;
    }
  }
  onCacheResult?.(false);
  const fresh = await probeFile(filePath);
  if (db && statEntry) {
    const meta =
      fp && fp.sizeBytes > 0 ? { ...statEntry.meta, contentHash: fp.contentHash } : statEntry.meta;
    db.setProbe(statEntry.key, meta, fresh);
    if (fp && fp.sizeBytes > 0) {
      onContentHash?.(fp.contentHash);
    }
  }
  return fresh;
}
