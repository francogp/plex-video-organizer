import { APP_DEFAULT_TIMEZONE, formatCountdownDuration } from '../../domain/constants.ts';
import type { LogLevel, MetadataProviderId, SubtitleProviderId } from '../../domain/types.ts';

export type ExternalApiProviderId = MetadataProviderId | SubtitleProviderId;

const EXTERNAL_API_DISPLAY_NAMES: Readonly<Record<ExternalApiProviderId, string>> = {
  imdb: 'IMDb API',
  omdb: 'OMDb API',
  tvdb: 'TVDB API',
  tvmaze: 'TVmaze API',
  'opensubtitles-rest': 'OpenSubtitles REST API',
  'opensubtitles-stremio': 'OpenSubtitles Stremio API',
  subdl: 'SubDL API',
  gestdown: 'Gestdown API',
  podnapisi: 'Podnapisi API',
  yify: 'YIFY Subtitles API'
};

/** Returns a human-readable service name for an external subtitle or metadata API provider. */
export function formatExternalApiName(provider: ExternalApiProviderId): string {
  return EXTERNAL_API_DISPLAY_NAMES[provider];
}

export const HTTP_NOT_ACCEPTABLE = 406;
export const HTTP_TOO_MANY_REQUESTS = 429;
export const HTTP_SERVICE_UNAVAILABLE = 503;

const EPOCH_SECONDS_THRESHOLD = 1_000_000_000;
const MS_PER_SECOND = 1000;
const RFC_MONTH_ABBREVS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec'
] as const;
const SPACE_UTC_TIMESTAMP_REGEX = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\s*UTC)?$/i;
const IMF_FIXDATE_REGEX =
  /^(?:[A-Za-z]{3},\s*)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+GMT$/i;

export interface ApiRateLimitErrorOptions {
  readonly httpStatus?: number;
  readonly resetTime?: string;
  readonly retryAfterSeconds?: number;
  readonly resetAtIso?: string;
  readonly isQuotaExhausted?: boolean;
  readonly remainingDownloads?: number;
  readonly allowedDownloads?: number;
}

/** Shared typed error thrown when any external subtitle or metadata API reports quota/rate-limit exhaustion. */
export class ApiRateLimitError extends Error {
  public readonly provider: ExternalApiProviderId;
  public readonly httpStatus?: number;
  public readonly resetTime?: string;
  public readonly retryAfterSeconds?: number;
  public readonly resetAtIso?: string;
  public readonly isQuotaExhausted?: boolean;
  public readonly remainingDownloads?: number;
  public readonly allowedDownloads?: number;

  public constructor(
    provider: ExternalApiProviderId,
    message: string,
    options: ApiRateLimitErrorOptions = {}
  ) {
    super(message);
    this.name = 'ApiRateLimitError';
    this.provider = provider;
    this.httpStatus = options.httpStatus;
    this.resetTime = options.resetTime;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.resetAtIso = options.resetAtIso;
    this.isQuotaExhausted = options.isQuotaExhausted;
    this.remainingDownloads = options.remainingDownloads;
    this.allowedDownloads = options.allowedDownloads;
  }
}

/** Resolves the configured local timezone, falling back to `APP_DEFAULT_TIMEZONE` when unset or UTC. */
export function resolveAppTimeZone(): string {
  const raw = process.env['TZ']?.trim();
  if (raw && raw !== 'UTC' && raw !== 'Etc/UTC') {
    try {
      Temporal.Now.zonedDateTimeISO(raw);
      return raw;
    } catch {
      // Invalid TZ env value: fall back to APP_DEFAULT_TIMEZONE
    }
  }
  return APP_DEFAULT_TIMEZONE;
}

function formatLocalResetTimestamp(instant: Temporal.Instant): string {
  const local = instant.toZonedDateTimeISO(resolveAppTimeZone());
  return `${local.toPlainDate().toString()} ${local.toPlainTime().toString({ smallestUnit: 'second' })}`;
}

function parseInstantFromResetString(raw: string): Temporal.Instant | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const spaceUtcMatch = SPACE_UTC_TIMESTAMP_REGEX.exec(trimmed);
  if (spaceUtcMatch) {
    try {
      return Temporal.Instant.from(`${spaceUtcMatch[1]}T${spaceUtcMatch[2]}Z`);
    } catch {
      return undefined;
    }
  }
  const imfMatch = IMF_FIXDATE_REGEX.exec(trimmed);
  if (imfMatch) {
    const monthIndex = RFC_MONTH_ABBREVS.findIndex(
      (abbrev) => abbrev === imfMatch[2]!.toLowerCase()
    );
    if (monthIndex >= 0) {
      try {
        return Temporal.PlainDateTime.from({
          year: Number(imfMatch[3]),
          month: monthIndex + 1,
          day: Number(imfMatch[1]),
          hour: Number(imfMatch[4]),
          minute: Number(imfMatch[5]),
          second: Number(imfMatch[6])
        })
          .toZonedDateTime('UTC')
          .toInstant();
      } catch {
        return undefined;
      }
    }
  }
  try {
    return Temporal.Instant.from(trimmed);
  } catch {
    return undefined;
  }
}

export interface ParsedResetInfo {
  readonly detail?: string;
  readonly retryAfterSeconds?: number;
  readonly resetAtIso?: string;
}

function computeDeltaSeconds(resetInstant: Temporal.Instant): number {
  return Math.max(
    0,
    Math.ceil(
      (resetInstant.epochMilliseconds - Temporal.Now.instant().epochMilliseconds) / MS_PER_SECOND
    )
  );
}

function formatInstantWithRemaining(resetInstant: Temporal.Instant): string {
  const remainingSeconds = computeDeltaSeconds(resetInstant);
  const localReset = formatLocalResetTimestamp(resetInstant);
  return remainingSeconds > 0
    ? `${formatRelativeDuration(remainingSeconds)} (reset at ${localReset})`
    : `reset at ${localReset}`;
}

/** Parses external API reset fields into human-readable detail, delta seconds, and ISO UTC instant. */
export function parseExternalResetInfo(resetTime?: string, resetTimeUtc?: string): ParsedResetInfo {
  const trimmedRelative = resetTime?.trim();
  const trimmedUtc = resetTimeUtc?.trim();
  const parsedUtc = trimmedUtc ? parseInstantFromResetString(trimmedUtc) : undefined;
  if (parsedUtc) {
    const localReset = formatLocalResetTimestamp(parsedUtc);
    return {
      detail: trimmedRelative
        ? `${trimmedRelative} (reset at ${localReset})`
        : formatInstantWithRemaining(parsedUtc),
      retryAfterSeconds: computeDeltaSeconds(parsedUtc),
      resetAtIso: parsedUtc.toString()
    };
  }
  const fallback = trimmedRelative || trimmedUtc || undefined;
  return fallback ? { detail: fallback } : {};
}

function formatRelativeDuration(totalSeconds: number): string {
  return formatCountdownDuration(totalSeconds, {
    padMinutesSeconds: false,
    omitZeroSegments: true
  });
}

/** Parses `retry-after` / `x-ratelimit-reset` headers into detail, delta seconds, and ISO UTC instant. */
export function parseRetryAfterInfo(response: Response): ParsedResetInfo {
  const raw =
    response.headers.get('retry-after')?.trim() ||
    response.headers.get('x-ratelimit-reset')?.trim() ||
    response.headers.get('ratelimit-reset')?.trim();
  if (!raw) {
    return {};
  }
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) {
    if (numeric > EPOCH_SECONDS_THRESHOLD) {
      const resetInstant = Temporal.Instant.fromEpochMilliseconds(
        Math.round(numeric * MS_PER_SECOND)
      );
      return {
        detail: formatInstantWithRemaining(resetInstant),
        retryAfterSeconds: computeDeltaSeconds(resetInstant),
        resetAtIso: resetInstant.toString()
      };
    }
    const waitSeconds = Math.ceil(numeric);
    const resetInstant = Temporal.Now.instant().add({ seconds: waitSeconds });
    return {
      detail: `${formatRelativeDuration(waitSeconds)} (reset at ${formatLocalResetTimestamp(resetInstant)})`,
      retryAfterSeconds: waitSeconds,
      resetAtIso: resetInstant.toString()
    };
  }
  const parsed = parseInstantFromResetString(raw);
  if (parsed) {
    return {
      detail: formatInstantWithRemaining(parsed),
      retryAfterSeconds: computeDeltaSeconds(parsed),
      resetAtIso: parsed.toString()
    };
  }
  return { detail: raw };
}

/** Extracts a human-readable retry/cooldown timestamp or delay from standard rate-limit HTTP headers. */
export function extractRetryAfterDetail(response: Response): string | undefined {
  return parseRetryAfterInfo(response).detail;
}

export interface ApiRateLimitGuard {
  readonly isAborted: () => boolean;
  readonly trip: (provider: ExternalApiProviderId, message: string) => void;
}

/** Creates a per-scan circuit breaker that emits a single UI error toast and stops further loop requests. */
export function createApiRateLimitGuard(
  onLog: (level: LogLevel, message: string) => void,
  scopeLabel: string
): ApiRateLimitGuard {
  let aborted = false;
  const notifiedProviders = new Set<ExternalApiProviderId>();

  return {
    isAborted: (): boolean => aborted,
    trip: (provider: ExternalApiProviderId, message: string): void => {
      aborted = true;
      if (notifiedProviders.has(provider)) {
        return;
      }
      notifiedProviders.add(provider);
      onLog(
        'error',
        `[API Limit: ${formatExternalApiName(provider)}] ${message} Stopping remaining ${scopeLabel} requests for this scan.`
      );
    }
  };
}
