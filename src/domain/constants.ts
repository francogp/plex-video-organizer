/** Supported media kinds governing Plex naming templates. */
export const MEDIA_KINDS = ['movie', 'tv'] as const;

/** Supported output library categories mapped to container mounts. */
export const OUTPUT_CATEGORIES = [
  'movies',
  'tv-shows',
  'animated-movies',
  'animated-series'
] as const;

/** Server-owned state machine phases. */
export const JOB_PHASES = [
  'IDLE',
  'SCANNING',
  'READY',
  'PREFLIGHT_BLOCKED',
  'PROCESSING',
  'ERROR'
] as const;

/** Server startup initialization readiness states. */
export const SERVER_INIT_STATUSES = ['initializing', 'ready'] as const;
export const CONNECTION_STATUSES = ['connecting', 'ready'] as const;
export const JOB_RETRY_ATTEMPTS = [1, 2, 3] as const;
export const MAX_JOB_RETRY_ATTEMPTS = JOB_RETRY_ATTEMPTS.length;

/** Pre-flight conflict resolution decisions. */
export const CONFLICT_DECISIONS = ['overwrite', 'ignore'] as const;

/** Footer action modes for ConflictResolutionModal. */
export const CONFLICT_MODAL_MODES = ['confirm', 'save-and-confirm', 'save-only'] as const;

/** Subtitle merge strategies during MKV remuxing. */
export const SUBTITLE_MERGE_MODES = ['keep-and-add', 'replace', 'selected-only'] as const;

/** Supported TVDB episode ordering modes. */
export const EPISODE_ORDER_MODES = ['aired', 'dvd', 'absolute'] as const;

/** Active sub-stage labels emitted during scanning, remuxing, verification, moving, and cleanup. */
export const JOB_STAGE_KINDS = ['scanning', 'remuxing', 'verifying', 'moving', 'cleanup'] as const;

/** Canonical badge keys for active job progress groups. */
export const JOB_STAGE_BADGE_KEYS = [
  'probe',
  'meta',
  'subs',
  'sync',
  'audio',
  'remux',
  'verify',
  'move',
  'cleanup',
  'verifier'
] as const;

/** Canonical short uppercase badge labels for each job progress group. */
export const JOB_STAGE_BADGE_LABELS: Readonly<
  Record<(typeof JOB_STAGE_BADGE_KEYS)[number], string>
> = {
  probe: 'PROBE',
  meta: 'META',
  subs: 'SUBS',
  sync: 'SYNC',
  audio: 'AUDIO',
  remux: 'REMUX',
  verify: 'VERIFY',
  move: 'MOVE',
  cleanup: 'CLEANUP',
  verifier: 'VERIFIER'
};

/** Default coalesce interval (ms) for active progress emitter updates. */
export const PROGRESS_COALESCE_MS = 200;

/** Default local timezone SSoT when server TZ is unset or UTC. */
export const APP_DEFAULT_TIMEZONE = 'America/Argentina/Buenos_Aires';

/** Maximum Retry-After seconds treated as a short transient burst cooldown. */
export const SUBTITLE_SHORT_BURST_MAX_SECONDS = 15;

export const SUBTITLE_PROVIDER_IDS = [
  'opensubtitles-rest',
  'subdl',
  'opensubtitles-stremio',
  'yify',
  'gestdown',
  'podnapisi'
] as const;

export const SUBTITLE_PROVIDER_STATUSES = [
  'ready',
  'cooldown',
  'exhausted',
  'disabled',
  'unconfigured'
] as const;

export const SUBTITLE_PROVIDER_AUTH_MODES = ['keyless', 'keyed'] as const;

export const SUBTITLE_COOLDOWN_KINDS = ['burst', 'quota'] as const;

export const SUBTITLE_PROVIDER_SEARCH_OUTCOMES = ['ok', 'skipped', 'unsupported', 'error'] as const;

const SECONDS_PER_MINUTE_FMT = 60;
const SECONDS_PER_HOUR_FMT = 3600;
const PAD_TWO_FMT = 2;

/** Formats a remaining-seconds duration into `Xh YYm ZZs`, `Xm YYs`, or `Xs`. */
export function formatCountdownDuration(
  totalSeconds: number,
  options: { readonly padMinutesSeconds?: boolean; readonly omitZeroSegments?: boolean } = {}
): string {
  const padMinutesSeconds = options.padMinutesSeconds ?? false;
  const omitZeroSegments = options.omitZeroSegments ?? false;
  const clamped = Math.max(0, Math.ceil(totalSeconds));
  const hours = Math.floor(clamped / SECONDS_PER_HOUR_FMT);
  const minutes = Math.floor((clamped % SECONDS_PER_HOUR_FMT) / SECONDS_PER_MINUTE_FMT);
  const seconds = clamped % SECONDS_PER_MINUTE_FMT;
  const minStr = padMinutesSeconds ? String(minutes).padStart(PAD_TWO_FMT, '0') : String(minutes);
  const secStr = padMinutesSeconds ? String(seconds).padStart(PAD_TWO_FMT, '0') : String(seconds);
  if (omitZeroSegments) {
    const parts: string[] = [];
    if (hours > 0) {
      parts.push(`${String(hours)}h`);
    }
    if (minutes > 0) {
      parts.push(`${minStr}m`);
    }
    if (seconds > 0 || parts.length === 0) {
      parts.push(`${secStr}s`);
    }
    return parts.join(' ');
  }
  if (hours > 0) {
    return `${String(hours)}h ${minStr}m ${secStr}s`;
  }
  if (minutes > 0) {
    return `${minStr}m ${secStr}s`;
  }
  return `${secStr}s`;
}

export const SUBTITLE_VARIANTS = ['latam', 'spain', 'neutral'] as const;

export const AUTO_SUBTITLE_STATUSES = [
  'idle',
  'searching',
  'downloaded',
  'not_found',
  'failed'
] as const;

/**
 * Maximum safe relative Plex path length (`ShowFolder/Season XX/FileName.mkv`)
 * leaving ~80 characters of headroom before Windows' classic 259-char path limit.
 */
const PLEX_MAX_RELATIVE_PATH_LENGTH = 180;
const MIN_READABLE_EPISODE_TITLE_LENGTH = 12;

const WINDOWS_RESERVED_NAME_REGEX = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const CURLY_APOSTROPHE_REGEX = /[\u2018\u2019\u201A\u201B\u2032\u02BC]/gu;
const CURLY_DOUBLE_QUOTE_REGEX = /[\u201C\u201D\u201E\u201F]/gu;
const FORBIDDEN_FS_CHARS_REGEX = /[\\/:*?"<>|]/g;
const MIN_PRINTABLE_CODE_POINT = 0x20;

/**
 * Sanitizes a Plex folder or filename segment for cross-filesystem compatibility
 * (Linux, macOS, Windows, SMB/NAS) by normalizing curly apostrophes and stripping forbidden symbols.
 */
export function sanitizePlexSegment(raw: string): string {
  const printable = Array.from(raw)
    .filter((ch): boolean => (ch.codePointAt(0) ?? 0) >= MIN_PRINTABLE_CODE_POINT)
    .join('');
  const cleaned = printable
    .replaceAll(CURLY_APOSTROPHE_REGEX, "'")
    .replaceAll(CURLY_DOUBLE_QUOTE_REGEX, '')
    .replaceAll('&', 'and')
    .replaceAll(FORBIDDEN_FS_CHARS_REGEX, '')
    .replaceAll(/\.{2,}/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  if (!cleaned) {
    return '';
  }
  return WINDOWS_RESERVED_NAME_REGEX.test(cleaned) ? `_${cleaned}` : cleaned;
}

/**
 * Fits an optional TV episode title within `maxLength` for the relative output path,
 * trimming cleanly at a word boundary while preserving show title, year, and `sXXeYY`.
 */
export function fitTvEpisodeTitleToBudget(
  baseRelativeLengthWithoutTitle: number,
  episodeTitle: string,
  maxLength = PLEX_MAX_RELATIVE_PATH_LENGTH
): string {
  const cleanTitle = sanitizePlexSegment(episodeTitle);
  if (!cleanTitle) {
    return '';
  }
  const separatorLength = ' - '.length;
  const remaining = maxLength - baseRelativeLengthWithoutTitle - separatorLength;
  if (remaining >= cleanTitle.length) {
    return cleanTitle;
  }
  if (remaining < MIN_READABLE_EPISODE_TITLE_LENGTH) {
    return '';
  }
  const slice = cleanTitle.slice(0, remaining);
  const lastSpace = slice.lastIndexOf(' ');
  const trimmed = (
    lastSpace >= MIN_READABLE_EPISODE_TITLE_LENGTH ? slice.slice(0, lastSpace) : slice
  )
    .replaceAll(/[\s,\-–—.;:]+$/g, '')
    .trim();
  return trimmed.length >= MIN_READABLE_EPISODE_TITLE_LENGTH ? trimmed : '';
}

/** Quick-select ISO-639-2 language presets in UI. */
export const ISO_639_2_PRESETS = [
  'spa',
  'eng',
  'jpn',
  'zho',
  'chi',
  'kor',
  'por',
  'fra',
  'fre',
  'deu',
  'ger',
  'ita',
  'rus',
  'ara',
  'hin',
  'tha',
  'vie',
  'ind',
  'pol',
  'nld',
  'dut',
  'swe',
  'nor',
  'dan',
  'fin',
  'tur',
  'und'
] as const;

/** Human-readable labels for ISO-639-2 preset codes. */
export const ISO_639_2_LABELS: Record<(typeof ISO_639_2_PRESETS)[number], string> = {
  spa: 'Spanish',
  eng: 'English',
  jpn: 'Japanese',
  zho: 'Chinese (zho)',
  chi: 'Chinese (chi)',
  kor: 'Korean',
  por: 'Portuguese',
  fra: 'French (fra)',
  fre: 'French (fre)',
  deu: 'German (deu)',
  ger: 'German (ger)',
  ita: 'Italian',
  rus: 'Russian',
  ara: 'Arabic',
  hin: 'Hindi',
  tha: 'Thai',
  vie: 'Vietnamese',
  ind: 'Indonesian',
  pol: 'Polish',
  nld: 'Dutch (nld)',
  dut: 'Dutch (dut)',
  swe: 'Swedish',
  nor: 'Norwegian',
  dan: 'Danish',
  fin: 'Finnish',
  tur: 'Turkish',
  und: 'Undetermined'
};

/** Standard ISO-639-2/T languages shared by metadata title and audio track preferences. */
const STANDARD_ISO_639_2_LANGUAGES = [
  'eng',
  'spa',
  'zho',
  'jpn',
  'kor',
  'por',
  'fra',
  'deu',
  'ita',
  'rus',
  'ara',
  'hin',
  'tha',
  'vie',
  'ind',
  'pol',
  'nld',
  'swe',
  'nor',
  'dan',
  'fin',
  'tur'
] as const;

type StandardIsoLanguageCode = (typeof STANDARD_ISO_639_2_LANGUAGES)[number];

function buildStandardLanguageLabels(): Readonly<Record<StandardIsoLanguageCode, string>> {
  return Object.fromEntries(
    STANDARD_ISO_639_2_LANGUAGES.map((code) => {
      const base = ISO_639_2_LABELS[code];
      return [code, base.endsWith(`(${code})`) ? base : `${base} (${code})`];
    })
  ) as Readonly<Record<StandardIsoLanguageCode, string>>;
}

const STANDARD_LANGUAGE_LABELS = buildStandardLanguageLabels();

/** Supported metadata title language codes in priority order. */
export const METADATA_LANGUAGE_CODES = [...STANDARD_ISO_639_2_LANGUAGES, 'native'] as const;

/** Human-readable labels for metadata title language codes. */
export const METADATA_LANGUAGE_LABELS: Readonly<
  Record<(typeof METADATA_LANGUAGE_CODES)[number], string>
> = {
  ...STANDARD_LANGUAGE_LABELS,
  native: 'Native'
};

/** Default preferred metadata title language order. */
export const DEFAULT_PREFERRED_LANGUAGES: readonly (typeof METADATA_LANGUAGE_CODES)[number][] = [
  'eng',
  'spa',
  'native'
];

/** Canonical ISO-639-2/T audio language preference codes. */
export const AUDIO_LANGUAGE_CODES = [...STANDARD_ISO_639_2_LANGUAGES, 'und'] as const;

type AudioLanguageCode = (typeof AUDIO_LANGUAGE_CODES)[number];

/** Default preferred audio track language order. */
export const DEFAULT_AUDIO_PREFERRED_LANGUAGES: readonly AudioLanguageCode[] = [
  'spa',
  'eng',
  'zho',
  'jpn',
  'und'
];

/** Human-readable labels with explicit ISO-639-2/T codes for audio language preference chips. */
export const AUDIO_LANGUAGE_LABELS: Readonly<Record<AudioLanguageCode, string>> = {
  ...STANDARD_LANGUAGE_LABELS,
  und: `${ISO_639_2_LABELS.und} (und)`
};

/** Log event severity levels. */
export const LOG_LEVELS = ['info', 'warn', 'error'] as const;

/** Metadata lookup providers and manual/hint sources. */
export const METADATA_CANDIDATE_SOURCES = [
  'imdb',
  'omdb',
  'tvdb',
  'tvmaze',
  'plexmatch',
  'filename',
  'manual'
] as const;

/** Pre-flight conflict classification kinds. */
export const CONFLICT_KINDS = ['existing-file', 'intra-batch'] as const;

/** LAN concurrency/lock error codes. */
export const LOCK_ERROR_CODES = ['LOCK_HELD', 'STALE_REVISION', 'JOB_IN_PROGRESS'] as const;

/** Recognized video container extensions (lowercase, leading dot). */
const VIDEO_EXTENSIONS = [
  '.mkv',
  '.mp4',
  '.avi',
  '.m4v',
  '.mov',
  '.ts',
  '.m2ts',
  '.wmv',
  '.flv',
  '.webm',
  '.mpg',
  '.mpeg',
  '.mpe',
  '.mpv',
  '.m2v',
  '.m2p',
  '.vob',
  '.mts',
  '.trp',
  '.tp',
  '.qt',
  '.asf',
  '.f4v',
  '.ogv',
  '.ogm',
  '.3gp',
  '.3g2',
  '.divx',
  '.rm',
  '.rmvb',
  '.mxf',
  '.wtv',
  '.dvr-ms',
  '.m4p'
] as const;

export type VideoExtension = (typeof VIDEO_EXTENSIONS)[number];
export const VIDEO_EXTENSION_SET: ReadonlySet<VideoExtension> = new Set<VideoExtension>(
  VIDEO_EXTENSIONS
);

/** Type guard narrowing a lowercase extension string to `VideoExtension`. */
export function isVideoExtension(ext: string): ext is VideoExtension {
  return (VIDEO_EXTENSION_SET as ReadonlySet<string>).has(ext);
}

/** Supported external text/bitmap subtitle extensions. */
const SUBTITLE_EXTENSIONS = ['.srt', '.smi', '.ssa', '.ass', '.vtt', '.idx', '.sub'] as const;

export type SubtitleExtension = (typeof SUBTITLE_EXTENSIONS)[number];
export const SUBTITLE_EXTENSION_SET: ReadonlySet<SubtitleExtension> = new Set<SubtitleExtension>(
  SUBTITLE_EXTENSIONS
);

/** Unsupported Plex disk image extensions. */
const DISK_IMAGE_EXTENSIONS = ['.dvdmedia', '.iso', '.img'] as const;

export type DiskImageExtension = (typeof DISK_IMAGE_EXTENSIONS)[number];
export const DISK_IMAGE_EXTENSION_SET: ReadonlySet<DiskImageExtension> =
  new Set<DiskImageExtension>(DISK_IMAGE_EXTENSIONS);

/** Unsupported Plex disk image folder names (lowercase). */
const DISK_IMAGE_FOLDERS = ['video_ts', 'bdmv'] as const;
export type DiskImageFolder = (typeof DISK_IMAGE_FOLDERS)[number];
export const DISK_IMAGE_FOLDER_SET: ReadonlySet<DiskImageFolder> = new Set<DiskImageFolder>(
  DISK_IMAGE_FOLDERS
);

/** Plex official local extra subdirectory names (lowercase). */
const PLEX_EXTRA_FOLDERS = [
  'behind the scenes',
  'deleted scenes',
  'featurettes',
  'interviews',
  'scenes',
  'shorts',
  'trailers',
  'other'
] as const;
export type PlexExtraFolder = (typeof PLEX_EXTRA_FOLDERS)[number];
export const PLEX_EXTRA_FOLDER_SET: ReadonlySet<PlexExtraFolder> = new Set<PlexExtraFolder>(
  PLEX_EXTRA_FOLDERS
);

/** Auxiliary folder tokens excluded by Plex or scanner. */
export const EXCLUDED_FOLDER_TOKENS = ['extras', 'samples', 'bonus', 'bonus disc'] as const;

/** Subtitle sidecar subfolder names recognized by Plex (lowercase). */
const SUBTITLE_FOLDERS = ['subs', 'subtitles'] as const;
export type SubtitleFolder = (typeof SUBTITLE_FOLDERS)[number];
export const SUBTITLE_FOLDER_SET: ReadonlySet<SubtitleFolder> = new Set<SubtitleFolder>(
  SUBTITLE_FOLDERS
);

/** Plex inline extra suffixes (without leading hyphen). */
export const PLEX_INLINE_EXTRA_SUFFIXES = [
  'behindthescenes',
  'deleted',
  'featurette',
  'interview',
  'scene',
  'short',
  'trailer',
  'other'
] as const;

/** Plex sample file threshold: files with "sample" strictly below 300 MB are ignored. */
export const PLEX_SAMPLE_MAX_BYTES = 300 * 1024 * 1024;

/** Plex maximum edition name length inside `{edition-...}`. */
export const PLEX_EDITION_MAX_LENGTH = 32;

/** Maximum split-part index supported by Plex stacking. */
export const PLEX_MAX_SPLIT_PARTS = 8;

/** TVmaze public API rate limit (<= 20 requests per 10 seconds). */
export const TVMAZE_MAX_REQUESTS = 20;
export const TVMAZE_WINDOW_MS = 10_000;

/** Default ports and permissions. */
export const DEFAULT_APP_PORT = 3000;
export const DEFAULT_DEV_CLIENT_PORT = 5173;
export const DEFAULT_PUID = 1000;
export const DEFAULT_PGID = 1000;
export const PERCENT_MAX = 100;

/** Temporary remux suffix before atomic move. */
export const ORGANIZING_TEMP_MARKER = '.organizing.';
export const ORGANIZING_TEMP_SUFFIX = '.tmp.mkv';

/** Deterministic ISO-639-1 / regional / ISO-639-2/B -> ISO-639-2/T normalization map. */
export const LANGUAGE_CODE_MAP = {
  es: 'spa',
  esp: 'spa',
  spa: 'spa',
  'es-419': 'spa',
  'es-es': 'spa',
  'es-mx': 'spa',
  latino: 'spa',
  castellano: 'spa',
  en: 'eng',
  eng: 'eng',
  ing: 'eng',
  'en-us': 'eng',
  'en-gb': 'eng',
  ja: 'jpn',
  jp: 'jpn',
  jpn: 'jpn',
  de: 'deu',
  ger: 'deu',
  deu: 'deu',
  fr: 'fra',
  fre: 'fra',
  fra: 'fra',
  pt: 'por',
  por: 'por',
  'pt-br': 'por',
  'pt-pt': 'por',
  it: 'ita',
  ita: 'ita',
  zh: 'zho',
  chi: 'zho',
  zho: 'zho',
  cmn: 'zho',
  yue: 'zho',
  wuu: 'zho',
  nl: 'nld',
  dut: 'nld',
  nld: 'nld',
  ru: 'rus',
  rus: 'rus',
  ko: 'kor',
  kor: 'kor',
  und: 'und'
} as const;

export type LanguageAlias = keyof typeof LANGUAGE_CODE_MAP;

/** Subtitle text codecs incompatible with MKV copy that convert cleanly to SRT. */
const CONVERTIBLE_TEXT_SUBTITLE_CODECS = [
  'mov_text',
  'tx3g',
  'microdvd',
  'subviewer',
  'subviewer1',
  'sami',
  'mpl2'
] as const;
export type ConvertibleTextSubtitleCodec = (typeof CONVERTIBLE_TEXT_SUBTITLE_CODECS)[number];
export const CONVERTIBLE_TEXT_SUBTITLE_CODEC_SET: ReadonlySet<ConvertibleTextSubtitleCodec> =
  new Set<ConvertibleTextSubtitleCodec>(CONVERTIBLE_TEXT_SUBTITLE_CODECS);

/** Audio codecs that FFmpeg's Matroska muxer cannot stream-copy and must transcode. */
const MATROSKA_INCOMPATIBLE_AUDIO_CODECS = [
  'cook',
  'sipr',
  'atrac3',
  'atrac3p',
  'ra_144',
  'ra_288',
  'ralf'
] as const;
export type MatroskaIncompatibleAudioCodec = (typeof MATROSKA_INCOMPATIBLE_AUDIO_CODECS)[number];
const MATROSKA_INCOMPATIBLE_AUDIO_CODEC_SET: ReadonlySet<MatroskaIncompatibleAudioCodec> = new Set(
  MATROSKA_INCOMPATIBLE_AUDIO_CODECS
);

/** Returns true when `codec` is a RealAudio/Matroska-incompatible codec requiring transcoding. */
export function isMatroskaIncompatibleAudioCodec(
  codec: string
): codec is MatroskaIncompatibleAudioCodec {
  return MATROSKA_INCOMPATIBLE_AUDIO_CODEC_SET.has(codec as MatroskaIncompatibleAudioCodec);
}

/** Legacy video codecs automatically transcoded to H.264 for MKV/Plex Direct Play compatibility. */
const LEGACY_TRANSCODE_VIDEO_CODECS = ['rv10', 'rv20', 'rv30', 'rv40'] as const;
export type LegacyTranscodeVideoCodec = (typeof LEGACY_TRANSCODE_VIDEO_CODECS)[number];
const LEGACY_TRANSCODE_VIDEO_CODEC_SET: ReadonlySet<LegacyTranscodeVideoCodec> = new Set(
  LEGACY_TRANSCODE_VIDEO_CODECS
);

/** Returns true when `codec` is a legacy RealVideo codec requiring H.264 transcoding. */
export function isLegacyTranscodeVideoCodec(codec: string): codec is LegacyTranscodeVideoCodec {
  return LEGACY_TRANSCODE_VIDEO_CODEC_SET.has(codec as LegacyTranscodeVideoCodec);
}

/** Resolution normalization map (lowercased input -> Plex bracket tag). */
export const RESOLUTION_TAG_MAP = {
  '480p': '480p',
  '720p': '720p',
  '1080p': '1080p',
  '1440p': '2k',
  '2k': '2k',
  '2160p': '4k',
  '4k': '4k',
  '4320p': '8k',
  '8k': '8k'
} as const;

export type ResolutionToken = keyof typeof RESOLUTION_TAG_MAP;

/** Supported audio normalization strategies during MKV remuxing. */
export const AUDIO_NORMALIZATION_MODES = ['copy', 'peak', 'loudnorm'] as const;
export type AudioNormalizationMode = (typeof AUDIO_NORMALIZATION_MODES)[number];

/** Target audio encoders when normalization or downmixing re-encodes audio. */
export const AUDIO_OUTPUT_CODECS = ['auto', 'flac', 'ac3', 'aac'] as const;
export type AudioOutputCodec = (typeof AUDIO_OUTPUT_CODECS)[number];

/** Diagnostic audio level recommendation derived from ffmpeg volumedetect. */
const AUDIO_SUGGESTION_KINDS = ['ok', 'peak-gain', 'loudnorm'] as const;
export type AudioSuggestionKind = (typeof AUDIO_SUGGESTION_KINDS)[number];

/** Peak threshold (dBFS) below which fixed peak gain is suggested without compression. */
export const AUDIO_PEAK_SUGGEST_THRESHOLD_DB = -2.0;

/** Mean loudness threshold (dBFS) below which 2-pass EBU R128 loudnorm is suggested. */
export const AUDIO_MEAN_QUIET_THRESHOLD_DB = -22.0;

/** Safe peak ceiling (dBFS) used when computing recommended peak gain to avoid clipping. */
export const AUDIO_SAFE_PEAK_CEILING_DB = -1.0;

/** Maximum concurrent ffmpeg volumedetect processes during input scan. */
export const AUDIO_SCAN_CONCURRENCY = 3;
export const PROCESS_JOB_CONCURRENCY = 2;

/** EBU R128 loudnorm target parameters for 2-pass normalization. */
export const AUDIO_LOUDNORM_TARGET_I = -16;
export const AUDIO_LOUDNORM_TARGET_TP = -1.5;
export const AUDIO_LOUDNORM_TARGET_LRA = 11;

/** Retention window (7 days in ms) for processed originals stored in backupDir. */
export const BACKUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Retention window (14 days in ms) for SQLite probe/audio scan cache entries since last_seen_at. */
export const SCAN_CACHE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** Metadata provider rate limiting, retry, and persistent cache settings. */
export const IMDB_MIN_INTERVAL_MS = 400;
export const TVDB_MIN_INTERVAL_MS = 350;
export const METADATA_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const METADATA_MAX_RETRIES = 2;
export const METADATA_RETRY_BASE_MS = 500;
export const METADATA_RETRY_MAX_MS = 30_000;

const PLEX_DIRECTIVE_FILE_MAP = {
  '.plexignore': true,
  '.plexmatch': true
} as const;

const NAS_AND_OS_SYSTEM_NAME_MAP = {
  '@eadir': true,
  '@recycle': true,
  '@transcode': true,
  '@sharebin': true,
  '#recycle': true,
  '#snapshot': true,
  '$recycle.bin': true,
  'system volume information': true,
  'lost+found': true,
  'thumbs.db': true,
  'ehthumbs.db': true,
  'desktop.ini': true
} as const;

/** Download-client temporary suffixes indicating an active in-progress transfer. */
const ACTIVE_PARTIAL_DOWNLOAD_SUFFIXES = [
  '.!qb',
  '.!ut',
  '.bc!',
  '.part',
  '.partial',
  '.crdownload',
  '.download',
  '.opdownload',
  '.aria2',
  '.filepart'
] as const;

const TRANSIENT_TEMP_SUFFIXES = [
  '.tmp',
  '.temp',
  '.bak',
  '.tmp.mkv',
  '.part.mkv',
  '.partial.mkv'
] as const;

export const CASE_TMP_SUFFIX = '.__vo_case_tmp__';

const INTERNAL_TEMP_MARKERS = [
  ORGANIZING_TEMP_MARKER,
  '.vo-staging.',
  '.vo-case-tmp-',
  CASE_TMP_SUFFIX
] as const;

const PERMISSION_ERROR_CODE_MAP = {
  EACCES: true,
  EPERM: true,
  EROFS: true
} as const;

function hasAnySuffix(lower: string, suffixes: readonly string[]): boolean {
  for (const suffix of suffixes) {
    if (lower.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

function hasAnySubstring(lower: string, markers: readonly string[]): boolean {
  for (const marker of markers) {
    if (lower.includes(marker)) {
      return true;
    }
  }
  return false;
}

/** Returns `true` when `name` ends with a known active download-client partial suffix. */
export function isActivePartialDownloadName(name: string): boolean {
  const lower = name.toLowerCase();
  return hasAnySuffix(lower, ACTIVE_PARTIAL_DOWNLOAD_SUFFIXES);
}

/**
 * Identifies hidden dotfiles/dirs (`.@__thumb`, `.DS_Store`, `._*`), NAS system folders
 * (`@eaDir`, `@Recycle`, `#recycle`), and temporary/partial files while preserving Plex directives.
 */
export function isHiddenOrTempEntryName(name: string): boolean {
  if (!name) {
    return false;
  }
  const lower = name.toLowerCase();
  if (Object.hasOwn(PLEX_DIRECTIVE_FILE_MAP, lower)) {
    return false;
  }
  if (name.startsWith('.') || name.startsWith('~$') || name.endsWith('~')) {
    return true;
  }
  if (Object.hasOwn(NAS_AND_OS_SYSTEM_NAME_MAP, lower)) {
    return true;
  }
  if (hasAnySubstring(lower, INTERNAL_TEMP_MARKERS)) {
    return true;
  }
  return (
    hasAnySuffix(lower, TRANSIENT_TEMP_SUFFIXES) ||
    hasAnySuffix(lower, ACTIVE_PARTIAL_DOWNLOAD_SUFFIXES)
  );
}

/** Checks whether a caught filesystem error indicates permission-denied or read-only storage. */
export function isPermissionOrReadOnlyError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  return typeof err.code === 'string' && Object.hasOwn(PERMISSION_ERROR_CODE_MAP, err.code);
}

/** Canonical library verifier compliance issue codes. */
export const VERIFIER_ISSUE_CODES = [
  'EMPTY_DIRECTORY',
  'DESTINATION_COLLISION',
  'MISSING_YEAR',
  'MISSING_PROVIDER_ID',
  'NON_MKV_CONTAINER',
  'NON_STANDARD_SEASON_DIR',
  'NON_STANDARD_FILENAME',
  'SUBTITLE_STEM_MISMATCH',
  'UNRESOLVED_METADATA'
] as const;

/** Canonical stage-aware ETA operation types across Process, Scan, and Verifier. */
export const ETA_WORK_TYPES = [
  'scan_probe',
  'scan_metadata',
  'scan_subtitles',
  'scan_subtitle_sync',
  'volumedetect',
  'loudnorm_p1',
  'remux_video_transcode',
  'remux_loudnorm',
  'remux_peak_gain',
  'remux_copy',
  'finalize_io',
  'verifier_scan_fs',
  'verifier_scan_probe',
  'verifier_fix'
] as const;

/** Canonical audio channel profile buckets for CPU-bound ETA estimation. */
export const ETA_CHANNEL_PROFILES = ['mono', 'stereo', 'surround', 'default'] as const;

/** Canonical physical measurement units for ETA work types. */
export const ETA_WORK_UNIT_KINDS = ['audio_seconds', 'bytes', 'entries'] as const;

/** Canonical ETA calibration and blending states surfaced to UI consumers. */
export const ETA_STATES = ['calibrating', 'estimated', 'live_blended'] as const;

/** Canonical hierarchical rate resolution provenance for ETA simulation diagnostics. */
export const ETA_RATE_SOURCES = [
  'live_blended',
  'baseline',
  'sibling_profile',
  'related_work_type',
  'cold_default'
] as const;

/** Canonical status of an item inside a simulated execution slot. */
export const ETA_SIMULATED_ITEM_STATUSES = ['active', 'pending'] as const;

/** Canonical execution mode reported in an ETA simulation snapshot. */
export const ETA_SIMULATION_MODES = ['processing', 'scanning', 'preview'] as const;

/** Canonical step identifiers tracked per queue item in ETA simulation. */
export const ETA_STEP_KINDS = ['p1', 'remux', 'finalize'] as const;

/** Canonical execution stages for an active queue item in Blocking-Full DES simulation. */
export const ETA_ACTIVE_STAGES = ['stage1', 'finalize_waiting', 'finalize_active'] as const;

export const ETA_MAX_SAMPLES_PER_KEY = 1000;
export const ETA_ORPHAN_HOST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const ETA_WARMUP_OUT_TIME_SEC = 5;
export const ETA_WARMUP_ELAPSED_SEC = 2;
export const ETA_MIN_SAMPLE_MS = 200;
export const ETA_EMA_ALPHA = 0.3;
export const ETA_BAYESIAN_PRIOR_STRENGTH = 3;
export const ETA_INFLIGHT_LIVE_WEIGHT_MAX = 0.25;
export const ETA_BASELINE_RANK_DECAY = 0.92;
export const ETA_FLUSH_BATCH_SIZE = 10;
export const ETA_SPIKE_CLAMP_FACTOR = 3;
export const ETA_PEAK_FROM_LOUDNORM_FACTOR = 1.5;
export const ETA_REMUX_LOUDNORM_FROM_P1_FACTOR = 1.4;
export const ETA_COPY_FROM_IO_FACTOR = 2;
export const ETA_MULTI_TRACK_CONTENTION_FACTOR = 0.85;
export const ETA_FALLBACK_CALIBRATING_THRESHOLD = 0.5;

const BYTES_PER_MIB = 1024 * 1024;
const DEFAULT_REMUX_COPY_MIB_PER_SEC = 80;
const DEFAULT_FINALIZE_IO_MIB_PER_SEC = 40;

export const ETA_PROFILE_CHANNEL_FACTORS: Readonly<
  Record<(typeof ETA_CHANNEL_PROFILES)[number], number>
> = {
  mono: 4,
  stereo: 2.5,
  surround: 1,
  default: 1
};

export const ETA_DEFAULT_COLD_RATES: Readonly<Record<(typeof ETA_WORK_TYPES)[number], number>> = {
  scan_probe: 3,
  scan_metadata: 4,
  scan_subtitles: 1.5,
  scan_subtitle_sync: 60,
  volumedetect: 30,
  loudnorm_p1: 1,
  remux_video_transcode: 0.5,
  remux_loudnorm: 1.4,
  remux_peak_gain: 2.5,
  remux_copy: DEFAULT_REMUX_COPY_MIB_PER_SEC * BYTES_PER_MIB,
  finalize_io: DEFAULT_FINALIZE_IO_MIB_PER_SEC * BYTES_PER_MIB,
  verifier_scan_fs: 3,
  verifier_scan_probe: 3,
  verifier_fix: 4
};

/** Maximum number of server log entries retained in SQLite and UI state. */
export const MAX_SERVER_LOG_ENTRIES = 500;

/** Canonical human-readable labels for each output library mount category. */
export const OUTPUT_CATEGORY_LABELS: Readonly<Record<(typeof OUTPUT_CATEGORIES)[number], string>> =
  {
    movies: 'Movies',
    'animated-movies': 'Animated Movies',
    'tv-shows': 'Series',
    'animated-series': 'Animated Series'
  };

/** Parses an ISO-8601 instant string to epoch milliseconds using Temporal when available. */
export function parseIsoEpochMs(iso: string): number | null {
  if (!iso) {
    return null;
  }
  if (typeof Temporal !== 'undefined') {
    try {
      return Temporal.Instant.from(iso).epochMilliseconds;
    } catch {
      return null;
    }
  }
  const epochMs = Date.parse(iso);
  return Number.isFinite(epochMs) ? epochMs : null;
}

/** Deterministic subtitle-sync classification outcomes. */
export const SUBTITLE_SYNC_CLASSIFICATIONS = [
  'OK',
  'CONSTANT_OFFSET',
  'LINEAR_SYNC',
  'PIECEWISE_SYNC',
  'LOW_CONFIDENCE'
] as const;

/** Ordered reference sources evaluated by the 4-tier subtitle-sync cascade. */
export const SUBTITLE_SYNC_REFERENCE_SOURCES = [
  'embedded_text',
  'embedded_pgs',
  'direct_audio_fc',
  'external_eng_fallback',
  'none'
] as const;

/** Fixed dialogue-anchored evaluation window slots across a media timeline. */
export const SUBTITLE_SYNC_WINDOW_SLOTS = [
  'w0_start',
  'w1_25',
  'w2_50',
  'w3_75',
  'w4_end'
] as const;

/** Queue table facet filter options for subtitle synchronization state. */
export const SUBTITLE_SYNC_FACET_VALUES = ['all', 'blocked', 'desync', 'ok'] as const;

/** Active section modes for the Track Inspector modal. */
export const TRACK_INSPECTOR_MODES = ['audio', 'subtitles', 'all'] as const;

/** Queue UI per-item subtitle-sync mutation states. */
export const SUBTITLE_SYNC_BUSY_STATES = ['queued', 'running'] as const;

export const SURROUND_MIN_CHANNELS = 3;
export const SUBTITLE_SYNC_ALGO_VERSION = 7;
export const SUBTITLE_SYNC_WINDOW_SEC = 180;
export const SUBTITLE_SYNC_PREROLL_SEC = 10;
export const SUBTITLE_SYNC_MIN_LAG_SEC = -180;
export const SUBTITLE_SYNC_MAX_LAG_SEC = 240;
export const SUBTITLE_SYNC_COARSE_STEP_MS = 100;
export const SUBTITLE_SYNC_FINE_STEP_MS = 20;
export const SUBTITLE_SYNC_MIN_WINDOW_CORR = 0.4;
export const SUBTITLE_SYNC_ANCHOR_CORR = 0.5;
export const MIN_AUDIO_SRT_CORR = 0.45;
export const MIN_STEREO_AUDIO_SRT_CORR = 0.3;
export const STEREO_AUDIO_MIN_WINDOW_CORR = 0.25;
export const STEREO_AUDIO_ANCHOR_CORR = 0.32;
export const STEREO_AUDIO_MIN_CONSENSUS_ANCHORS = 4;
export const STEREO_AUDIO_CONSENSUS_MIN_WINDOW_CORR = 0.13;
export const STEREO_AUDIO_CONSENSUS_MIN_MEAN_CORR = 0.2;
export const STEREO_AUDIO_CONSENSUS_MAX_SPREAD_SEC = 0.6;
export const STEREO_AUDIO_CONSENSUS_MAX_WINDOW_LAG_SEC = 0.65;
export const SUBTITLE_SYNC_OK_MAX_WINDOW_JITTER_SEC = 0.55;
export const TEXT_TAIL_CONSENSUS_MIN_ANCHORS = 4;
export const TEXT_TAIL_CONSENSUS_MIN_STRONG_ANCHORS = 3;
export const TEXT_TAIL_CONSENSUS_MAX_SPREAD_SEC = 0.55;
export const TEXT_TAIL_CONSENSUS_MAX_WINDOW_LAG_SEC = 0.55;
export const SUBTITLE_SYNC_TAIL_REVIEW_WARNING =
  'Tail window (w4_end) diverged or had low correlation while w0–w3 matched. Spot-check the ending manually.';
export const SUBTITLE_SYNC_ENG_FALLBACK_WARNING =
  'Evaluated against an external .eng.srt not verified against audio. Spot-check manually before repairing.';
/** Independent 180 s block size for local adaptive stereo vocal binarization. */
export const VOCAL_LOCAL_BINARIZATION_BLOCK_SEC = 180;
export const VOCAL_LOCAL_NOISE_FLOOR_RATIO = 0.25;
export const VOCAL_BINARIZATION_MODES = ['global', 'local'] as const;
export const SUBTITLE_SYNC_AUTO_REPAIR_AUDIO_MIN_CORR = 0.65;
export const SUBTITLE_SYNC_FIND_BEST_MIN_CORR = 0.6;
export const SUBTITLE_SYNC_OK_MAX_LAG_SEC = 0.35;
export const SUBTITLE_SYNC_CONSTANT_MAX_SPREAD_SEC = 0.45;
export const SUBTITLE_SYNC_LINEAR_MAX_MID_RESIDUAL_SEC = 0.45;
export const SUBTITLE_SYNC_MIN_COVERAGE_RATIO = 0.65;
export const SUBTITLE_SYNC_MIN_WINDOW_CUES = 5;
export const MAX_CANDIDATES_PER_SEARCH = 8;
export const SUBTITLE_SYNC_AUDIO_WEIGHT = 0.8;
export const SUBTITLE_SYNC_ENG_FALLBACK_WEIGHT = 0.7;
export const PAL_TO_NTSC_SCALE = 25 / 23.976;
export const NTSC_TO_PAL_SCALE = 23.976 / 25;
