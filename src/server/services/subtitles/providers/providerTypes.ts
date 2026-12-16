import {
  asIso639_2Code,
  type Iso639_2Code,
  type MediaKind,
  type SubtitleCandidate,
  type SubtitleProviderId,
  type SubtitleVariant
} from '../../../../domain/types.ts';
import {
  ApiRateLimitError,
  formatExternalApiName,
  HTTP_NOT_ACCEPTABLE,
  HTTP_SERVICE_UNAVAILABLE,
  HTTP_TOO_MANY_REQUESTS,
  parseRetryAfterInfo
} from '../../apiRateLimitGuard.ts';
import { detectSpanishVariant } from '../subtitleScorer.ts';

function throwRateLimitFromResponse(response: Response, provider: SubtitleProviderId): never {
  const retryInfo = parseRetryAfterInfo(response);
  const resetSuffix = retryInfo.detail ? ` (reset/retry-after: ${retryInfo.detail})` : '';
  const rawRemaining = response.headers.get('x-ratelimit-remaining');
  const remainingDownloads =
    rawRemaining !== null && Number.isFinite(Number(rawRemaining))
      ? Math.max(0, Math.trunc(Number(rawRemaining)))
      : undefined;
  throw new ApiRateLimitError(
    provider,
    `${formatExternalApiName(provider)} rate/quota limit reached (HTTP ${String(response.status)})${resetSuffix}.`,
    {
      httpStatus: response.status,
      resetTime: retryInfo.detail,
      retryAfterSeconds: retryInfo.retryAfterSeconds,
      resetAtIso: retryInfo.resetAtIso,
      isQuotaExhausted: response.status === HTTP_NOT_ACCEPTABLE,
      remainingDownloads
    }
  );
}

/** Throws `ApiRateLimitError` on 406/429/503 or a descriptive `Error` for other non-2xx quota responses. */
export function throwQuotaResponseError(
  response: Response,
  provider: SubtitleProviderId,
  endpointLabel: string
): never {
  if (
    response.status === HTTP_NOT_ACCEPTABLE ||
    response.status === HTTP_TOO_MANY_REQUESTS ||
    response.status === HTTP_SERVICE_UNAVAILABLE
  ) {
    throwRateLimitFromResponse(response, provider);
  }
  throw new Error(
    `${formatExternalApiName(provider)} ${endpointLabel} failed (HTTP ${String(response.status)})`
  );
}

const SUBTITLE_SEARCH_LANGUAGES = ['spa', 'eng'] as const;
export type SubtitleSearchLanguage = (typeof SUBTITLE_SEARCH_LANGUAGES)[number];

export interface SubtitleSearchQuery {
  readonly mediaKind: MediaKind;
  readonly language?: SubtitleSearchLanguage;
  readonly title: string;
  readonly year?: number;
  readonly imdbId?: string;
  readonly tvdbId?: string;
  readonly seasonNumber?: number;
  readonly episodeNumber?: number;
  readonly episodeTitle?: string;
  readonly videoHash?: string;
  readonly videoSize?: number;
  readonly sourceFileName: string;
}

/** Maps a query's canonical language (`'spa'` or `'eng'`) to a provider-specific code. */
export function resolveProviderLanguageCode(
  query: SubtitleSearchQuery,
  map: Readonly<Record<SubtitleSearchLanguage, string>>
): { readonly targetLang: SubtitleSearchLanguage; readonly providerCode: string } {
  const targetLang: SubtitleSearchLanguage = query.language ?? 'spa';
  return { targetLang, providerCode: map[targetLang] };
}

/** Resolves canonical `Iso639_2Code` and `SubtitleVariant` for a provider candidate. */
export function buildSubtitleCandidateLanguageMeta(
  targetLang: SubtitleSearchLanguage,
  hint: string
): { readonly language: Iso639_2Code; readonly variant: SubtitleVariant } {
  return {
    language: asIso639_2Code(targetLang),
    variant: targetLang === 'spa' ? detectSpanishVariant(hint) : 'neutral'
  };
}

/** Returns `false` when a provider candidate's explicit season or episode contradicts the requested TV episode. */
export function matchesRequestedTvEpisode(
  query: SubtitleSearchQuery,
  candidateSeason?: number,
  candidateEpisode?: number
): boolean {
  if (query.mediaKind !== 'tv' || query.episodeNumber === undefined) {
    return true;
  }
  if (
    typeof candidateSeason === 'number' &&
    Number.isFinite(candidateSeason) &&
    candidateSeason > 0 &&
    query.seasonNumber !== undefined &&
    candidateSeason !== query.seasonNumber
  ) {
    return false;
  }
  if (
    typeof candidateEpisode === 'number' &&
    Number.isFinite(candidateEpisode) &&
    candidateEpisode > 0 &&
    candidateEpisode !== query.episodeNumber
  ) {
    return false;
  }
  return true;
}

export type FetchLike = typeof fetch;

export type SubtitleRawCandidate = Omit<SubtitleCandidate, 'score'>;

const SUBTITLE_USER_AGENT = 'plex-video-organizer/1.0';
export const SUBTITLE_REQUEST_TIMEOUT_MS = 10_000;

/** Builds a Web `Headers` object for subtitle provider HTTP calls. */
export function createSubtitleHeaders(
  accept = 'application/json',
  userAgent = SUBTITLE_USER_AGENT
): Headers {
  return new Headers({
    Accept: accept,
    'User-Agent': userAgent
  });
}

/** Fetches `url` with default subtitle headers and timeout, throwing `ApiRateLimitError` on 406/429 or returning `null` on other non-2xx responses. */
export async function fetchSubtitleOk(
  fetchFn: FetchLike,
  url: string,
  provider: SubtitleProviderId,
  init: RequestInit = {}
): Promise<Response | null> {
  const response = await fetchFn(url, {
    ...init,
    headers: init.headers ?? createSubtitleHeaders(),
    signal: init.signal ?? AbortSignal.timeout(SUBTITLE_REQUEST_TIMEOUT_MS)
  });
  if (
    response.status === HTTP_TOO_MANY_REQUESTS ||
    response.status === HTTP_NOT_ACCEPTABLE ||
    response.status === HTTP_SERVICE_UNAVAILABLE
  ) {
    throwRateLimitFromResponse(response, provider);
  }
  return response.ok ? response : null;
}

/** Applies `type`, `season_number`, and `episode_number` URL params for movie/TV subtitle APIs. */
export function applyMediaTypeAndEpisodeParams(
  params: URLSearchParams,
  query: SubtitleSearchQuery,
  tvTypeValue: string
): void {
  if (query.mediaKind === 'tv') {
    params.set('type', tvTypeValue);
    if (query.seasonNumber !== undefined) {
      params.set('season_number', String(query.seasonNumber));
    }
    if (query.episodeNumber !== undefined) {
      params.set('episode_number', String(query.episodeNumber));
    }
    return;
  }
  params.set('type', 'movie');
}
