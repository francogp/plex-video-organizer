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

const EPOCH_SECONDS_THRESHOLD = 1_000_000_000;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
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
}

/** Shared typed error thrown when any external subtitle or metadata API reports quota/rate-limit exhaustion. */
export class ApiRateLimitError extends Error {
  public readonly provider: ExternalApiProviderId;
  public readonly httpStatus?: number;
  public readonly resetTime?: string;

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
  }
}

function formatLocalResetTimestamp(instant: Temporal.Instant): string {
  const local = instant.toZonedDateTimeISO(Temporal.Now.timeZoneId());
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

function formatInstantWithRemaining(resetInstant: Temporal.Instant): string {
  const remainingSeconds = Math.max(
    0,
    Math.ceil(
      (resetInstant.epochMilliseconds - Temporal.Now.instant().epochMilliseconds) / MS_PER_SECOND
    )
  );
  const localReset = formatLocalResetTimestamp(resetInstant);
  return remainingSeconds > 0
    ? `${formatRelativeDuration(remainingSeconds)} (reset at ${localReset})`
    : `reset at ${localReset}`;
}

/** Formats external API reset fields (relative text and/or UTC timestamp) with a concrete local reset timestamp. */
export function formatExternalResetDetail(
  resetTime?: string,
  resetTimeUtc?: string
): string | undefined {
  const trimmedRelative = resetTime?.trim();
  const trimmedUtc = resetTimeUtc?.trim();
  const parsedUtc = trimmedUtc ? parseInstantFromResetString(trimmedUtc) : undefined;
  if (parsedUtc) {
    const localReset = formatLocalResetTimestamp(parsedUtc);
    return trimmedRelative
      ? `${trimmedRelative} (reset at ${localReset})`
      : formatInstantWithRemaining(parsedUtc);
  }
  return trimmedRelative || trimmedUtc || undefined;
}

function formatRelativeDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.ceil(totalSeconds));
  const hours = Math.floor(clamped / SECONDS_PER_HOUR);
  const minutes = Math.floor((clamped % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  const seconds = clamped % SECONDS_PER_MINUTE;
  const parts: string[] = [];
  if (hours > 0) {
    parts.push(`${String(hours)}h`);
  }
  if (minutes > 0) {
    parts.push(`${String(minutes)}m`);
  }
  if (seconds > 0 || parts.length === 0) {
    parts.push(`${String(seconds)}s`);
  }
  return parts.join(' ');
}

/** Extracts a human-readable retry/cooldown timestamp or delay from standard rate-limit HTTP headers. */
export function extractRetryAfterDetail(response: Response): string | undefined {
  const raw =
    response.headers.get('retry-after')?.trim() ||
    response.headers.get('x-ratelimit-reset')?.trim() ||
    response.headers.get('ratelimit-reset')?.trim();
  if (!raw) {
    return undefined;
  }
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) {
    if (numeric > EPOCH_SECONDS_THRESHOLD) {
      const resetInstant = Temporal.Instant.fromEpochMilliseconds(
        Math.round(numeric * MS_PER_SECOND)
      );
      return formatInstantWithRemaining(resetInstant);
    }
    const waitSeconds = Math.ceil(numeric);
    const resetInstant = Temporal.Now.instant().add({ seconds: waitSeconds });
    return `${formatRelativeDuration(waitSeconds)} (reset at ${formatLocalResetTimestamp(resetInstant)})`;
  }
  const parsed = parseInstantFromResetString(raw);
  return parsed ? formatInstantWithRemaining(parsed) : raw;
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
