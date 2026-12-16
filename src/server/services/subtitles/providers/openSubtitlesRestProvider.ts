import { setTimeout as delay } from 'node:timers/promises';

import {
  parseExternalResetInfo,
  parseRetryAfterInfo,
  HTTP_NOT_ACCEPTABLE,
  HTTP_TOO_MANY_REQUESTS
} from '../../apiRateLimitGuard.ts';
import {
  SUBTITLE_REQUEST_TIMEOUT_MS,
  applyMediaTypeAndEpisodeParams,
  buildSubtitleCandidateLanguageMeta,
  createSubtitleHeaders,
  fetchSubtitleOk,
  resolveProviderLanguageCode,
  throwQuotaResponseError,
  type FetchLike,
  type SubtitleRawCandidate,
  type SubtitleSearchLanguage,
  type SubtitleSearchQuery
} from './providerTypes.ts';

const OS_API_BASE_URL = 'https://api.opensubtitles.com/api/v1';
const OS_USER_AGENT = 'plex-video-organizer v1.0';
const HTTP_UNAUTHORIZED = 401;
const MAX_ERROR_SNIPPET_LENGTH = 200;
const LOGIN_MIN_INTERVAL_MS = 1100;

interface CachedAuthSession {
  readonly token: string;
  readonly baseUrl?: string;
}

const authSessionCache = new Map<string, CachedAuthSession>();
const inFlightLoginByKey = new Map<string, Promise<CachedAuthSession | null>>();
let lastLoginRequestAtMs = 0;

export interface OpenSubtitlesUserQuota {
  readonly allowedDownloads: number;
  readonly downloadsCount: number;
  readonly remainingDownloads: number;
  readonly resetTimeUtc?: string;
}

export interface OpenSubtitlesCredentials {
  readonly username?: string;
  readonly password?: string;
}

interface OpenSubtitlesLoginResponse {
  readonly token?: string;
  readonly base_url?: string;
}

interface OpenSubtitlesFeatureDetails {
  readonly title?: string;
  readonly movie_name?: string;
  readonly parent_title?: string;
}

interface OpenSubtitlesApiItem {
  readonly id?: string;
  readonly attributes?: {
    readonly language?: string;
    readonly release?: string;
    readonly download_count?: number;
    readonly moviehash_match?: boolean;
    readonly feature_details?: OpenSubtitlesFeatureDetails;
    readonly files?: readonly { readonly file_id?: number; readonly file_name?: string }[];
  };
}

interface OpenSubtitlesApiResponse {
  readonly data?: readonly OpenSubtitlesApiItem[];
}

interface OpenSubtitlesDownloadResponse {
  readonly link?: string;
  readonly message?: string;
  readonly remaining?: number;
  readonly requests?: number;
  readonly reset_time?: string;
  readonly reset_time_utc?: string;
}

interface OpenSubtitlesUserInfoResponse {
  readonly data?: {
    readonly allowed_downloads?: number;
    readonly downloads_count?: number;
    readonly remaining_downloads?: number;
    readonly reset_time_utc?: string;
  };
}

export type OpenSubtitlesDownloadUrlResult =
  | {
      readonly kind: 'resolved';
      readonly url: string;
      readonly remainingDownloads?: number;
      readonly resetAtIso?: string;
    }
  | {
      readonly kind: 'error';
      readonly reason: string;
      readonly httpStatus?: number;
      readonly quotaExhausted?: boolean;
      readonly resetTime?: string;
      readonly retryAfterSeconds?: number;
      readonly resetAtIso?: string;
      readonly remainingDownloads?: number;
    };

function normalizeMatchText(value: string): string {
  return value
    .normalize('NFD')
    .replaceAll(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, ' ')
    .trim();
}

function matchesMovieTitle(item: OpenSubtitlesApiItem, movieTitle: string): boolean {
  const normalizedTarget = normalizeMatchText(movieTitle);
  if (!normalizedTarget) {
    return true;
  }
  const attrs = item.attributes;
  const combined = normalizeMatchText(
    [attrs?.feature_details?.title, attrs?.feature_details?.movie_name, attrs?.release]
      .filter(Boolean)
      .join(' ')
  );
  return combined.includes(normalizedTarget);
}

function matchesShowAndEpisodeTitle(
  item: OpenSubtitlesApiItem,
  showTitle: string,
  episodeTitle: string
): boolean {
  const normalizedShow = normalizeMatchText(showTitle);
  const normalizedEpisode = normalizeMatchText(episodeTitle);
  if (!normalizedShow || !normalizedEpisode) {
    return false;
  }
  const attrs = item.attributes;
  const combined = normalizeMatchText(
    [
      attrs?.feature_details?.parent_title,
      attrs?.feature_details?.movie_name,
      attrs?.feature_details?.title,
      attrs?.release
    ]
      .filter(Boolean)
      .join(' ')
  );
  return combined.includes(normalizedShow) && combined.includes(normalizedEpisode);
}

function mapOpenSubtitlesItems(
  items: readonly OpenSubtitlesApiItem[],
  fallbackTitle: string,
  targetLang: SubtitleSearchLanguage = 'spa'
): SubtitleRawCandidate[] {
  const results: SubtitleRawCandidate[] = [];
  for (const item of items) {
    const attrs = item.attributes;
    const firstFile = attrs?.files?.[0];
    if (!attrs || !firstFile?.file_id) {
      continue;
    }
    const releaseName = attrs.release ?? firstFile.file_name ?? fallbackTitle;
    const langHint = attrs.language === 'ea' ? 'latam' : (attrs.language ?? '');
    results.push({
      id: item.id ?? String(firstFile.file_id),
      provider: 'opensubtitles-rest',
      ...buildSubtitleCandidateLanguageMeta(targetLang, `${langHint} ${releaseName}`),
      releaseName,
      downloadUrl: `${OS_API_BASE_URL}/download?file_id=${String(firstFile.file_id)}`,
      remoteFileId: firstFile.file_id,
      hashMatch: Boolean(attrs.moviehash_match),
      downloadCount: attrs.download_count,
      isArchive: false
    });
  }
  return results;
}

async function fetchOpenSubtitlesData(
  params: URLSearchParams,
  apiKey: string,
  fetchFn: FetchLike
): Promise<readonly OpenSubtitlesApiItem[]> {
  const response = await fetchSubtitleOk(
    fetchFn,
    `${OS_API_BASE_URL}/subtitles?${params.toString()}`,
    'opensubtitles-rest',
    { headers: createOpenSubtitlesHeaders(apiKey) }
  );
  if (!response) {
    return [];
  }
  const payload = (await response.json()) as OpenSubtitlesApiResponse;
  return payload.data ?? [];
}

/** Searches Spanish subtitles via the official OpenSubtitles REST v1 API when an API key is set. */
export async function searchOpenSubtitlesRest(
  query: SubtitleSearchQuery,
  apiKey: string | undefined,
  fetchFn: FetchLike = fetch
): Promise<readonly SubtitleRawCandidate[]> {
  if (!apiKey) {
    return [];
  }

  const { targetLang, providerCode: osLanguages } = resolveProviderLanguageCode(query, {
    spa: 'es,ea',
    eng: 'en'
  });
  const params = new URLSearchParams({
    languages: osLanguages
  });
  if (query.videoHash) {
    params.set('moviehash', query.videoHash);
  }
  if (query.imdbId) {
    params.set(
      query.mediaKind === 'tv' ? 'parent_imdb_id' : 'imdb_id',
      query.imdbId.replace(/^tt/i, '')
    );
  } else if (query.title) {
    params.set('query', query.title);
  }
  applyMediaTypeAndEpisodeParams(params, query, 'episode');

  const primaryItems = await fetchOpenSubtitlesData(params, apiKey, fetchFn);
  const primaryResults = mapOpenSubtitlesItems(primaryItems, query.title, targetLang);
  if (primaryResults.length > 0) {
    return primaryResults;
  }

  if (query.mediaKind === 'movie') {
    const trimmedTitle = query.title.trim();
    if (!query.imdbId || !trimmedTitle) {
      return primaryResults;
    }
    const movieFallbackParams = new URLSearchParams({
      languages: osLanguages,
      type: 'movie',
      query: trimmedTitle
    });
    if (query.videoHash) {
      movieFallbackParams.set('moviehash', query.videoHash);
    }
    const movieFallbackItems = await fetchOpenSubtitlesData(movieFallbackParams, apiKey, fetchFn);
    return mapOpenSubtitlesItems(
      movieFallbackItems.filter((item) => matchesMovieTitle(item, trimmedTitle)),
      query.title,
      targetLang
    );
  }

  const trimmedEpisodeTitle = query.episodeTitle?.trim();
  if (!trimmedEpisodeTitle) {
    return primaryResults;
  }

  // Fallback for Season 00 specials or spin-off numbering divergences (e.g. Spartacus: Gods of the Arena)
  const fallbackParams = new URLSearchParams({
    languages: 'es,ea',
    type: 'episode',
    query: trimmedEpisodeTitle
  });
  if (query.videoHash) {
    fallbackParams.set('moviehash', query.videoHash);
  }
  const fallbackItems = await fetchOpenSubtitlesData(fallbackParams, apiKey, fetchFn);
  const matchingItems = fallbackItems.filter((item) =>
    matchesShowAndEpisodeTitle(item, query.title, trimmedEpisodeTitle)
  );
  return mapOpenSubtitlesItems(matchingItems, query.title);
}

function createOpenSubtitlesHeaders(apiKey: string, includeContentType = false): Headers {
  const headers = createSubtitleHeaders('application/json', OS_USER_AGENT);
  headers.set('Api-Key', apiKey);
  if (includeContentType) {
    headers.set('Content-Type', 'application/json');
  }
  return headers;
}

async function performSingleFlightLogin(
  cacheKey: string,
  apiKey: string,
  credentials: OpenSubtitlesCredentials,
  fetchFn: FetchLike
): Promise<CachedAuthSession | null> {
  const existingInFlight = inFlightLoginByKey.get(cacheKey);
  if (existingInFlight) {
    return await existingInFlight;
  }
  const loginPromise = (async (): Promise<CachedAuthSession | null> => {
    const elapsed = Temporal.Now.instant().epochMilliseconds - lastLoginRequestAtMs;
    if (elapsed < LOGIN_MIN_INTERVAL_MS) {
      await delay(LOGIN_MIN_INTERVAL_MS - elapsed);
    }
    lastLoginRequestAtMs = Temporal.Now.instant().epochMilliseconds;
    const loginHeaders = createOpenSubtitlesHeaders(apiKey, true);
    const response = await fetchSubtitleOk(
      fetchFn,
      `${OS_API_BASE_URL}/login`,
      'opensubtitles-rest',
      {
        method: 'POST',
        headers: loginHeaders,
        body: JSON.stringify({
          username: credentials.username,
          password: credentials.password
        })
      }
    );
    if (!response) {
      return null;
    }
    const payload = (await response.json()) as OpenSubtitlesLoginResponse;
    if (!payload.token) {
      return null;
    }
    const session: CachedAuthSession = {
      token: payload.token,
      baseUrl: payload.base_url?.trim() || undefined
    };
    authSessionCache.set(cacheKey, session);
    return session;
  })().finally(() => {
    inFlightLoginByKey.delete(cacheKey);
  });

  inFlightLoginByKey.set(cacheKey, loginPromise);
  return await loginPromise;
}

async function getOrCreateAuthSession(
  apiKey: string,
  credentials: OpenSubtitlesCredentials | undefined,
  fetchFn: FetchLike,
  forceRefresh = false
): Promise<CachedAuthSession | null> {
  if (!credentials?.username || !credentials.password) {
    return null;
  }
  const cacheKey = `${apiKey}:${credentials.username}`;
  if (!forceRefresh) {
    const cached = authSessionCache.get(cacheKey);
    if (cached) {
      return cached;
    }
  } else {
    authSessionCache.delete(cacheKey);
  }
  return await performSingleFlightLogin(cacheKey, apiKey, credentials, fetchFn);
}

/** Queries OpenSubtitles REST `/api/v1/infos/user` for live daily download quota. */
export async function fetchOpenSubtitlesUserQuota(
  apiKey: string | undefined,
  credentials?: OpenSubtitlesCredentials,
  fetchFn: FetchLike = fetch
): Promise<OpenSubtitlesUserQuota | null> {
  if (!apiKey) {
    return null;
  }
  let session = await getOrCreateAuthSession(apiKey, credentials, fetchFn);
  const queryInfo = async (activeSession: CachedAuthSession | null): Promise<Response> => {
    const baseUrl = activeSession?.baseUrl
      ? `https://${activeSession.baseUrl}/api/v1`
      : OS_API_BASE_URL;
    const headers = createOpenSubtitlesHeaders(apiKey);
    if (activeSession?.token) {
      headers.set('Authorization', `Bearer ${activeSession.token}`);
    }
    return await fetchFn(`${baseUrl}/infos/user`, {
      headers,
      signal: AbortSignal.timeout(SUBTITLE_REQUEST_TIMEOUT_MS)
    });
  };

  let response = await queryInfo(session);
  if (response.status === HTTP_UNAUTHORIZED && session) {
    session = await getOrCreateAuthSession(apiKey, credentials, fetchFn, true);
    if (session) {
      response = await queryInfo(session);
    }
  }
  if (!response.ok) {
    throwQuotaResponseError(response, 'opensubtitles-rest', '/infos/user');
  }
  const payload = (await response.json()) as OpenSubtitlesUserInfoResponse;
  const data = payload.data;
  if (!data || typeof data.allowed_downloads !== 'number') {
    return null;
  }
  const downloadsCount = typeof data.downloads_count === 'number' ? data.downloads_count : 0;
  const remainingDownloads =
    typeof data.remaining_downloads === 'number'
      ? Math.max(0, data.remaining_downloads)
      : Math.max(0, data.allowed_downloads - downloadsCount);
  return {
    allowedDownloads: data.allowed_downloads,
    downloadsCount,
    remainingDownloads,
    resetTimeUtc: data.reset_time_utc
  };
}

async function postDownloadRequest(
  apiKey: string,
  fileId: number,
  session: CachedAuthSession | null,
  fetchFn: FetchLike
): Promise<Response> {
  const baseUrl = session?.baseUrl ? `https://${session.baseUrl}/api/v1` : OS_API_BASE_URL;
  const headers = createOpenSubtitlesHeaders(apiKey, true);
  if (session?.token) {
    headers.set('Authorization', `Bearer ${session.token}`);
  }
  return await fetchFn(`${baseUrl}/download`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ file_id: fileId }),
    signal: AbortSignal.timeout(SUBTITLE_REQUEST_TIMEOUT_MS)
  });
}

function parseDownloadPayload(bodyText: string): OpenSubtitlesDownloadResponse | undefined {
  const trimmed = bodyText.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as OpenSubtitlesDownloadResponse;
  } catch {
    return undefined;
  }
}

function formatOpenSubtitlesDownloadError(
  status: number,
  bodyText: string,
  parsed?: OpenSubtitlesDownloadResponse,
  headerResetTime?: string
): string {
  const trimmed = bodyText.trim();
  const reset =
    parseExternalResetInfo(parsed?.reset_time, parsed?.reset_time_utc).detail ?? headerResetTime;
  if (trimmed) {
    if (parsed) {
      const details: string[] = [];
      if (typeof parsed.remaining === 'number') {
        details.push(`remaining: ${String(parsed.remaining)}`);
      }
      if (reset) {
        details.push(`reset: ${reset}`);
      }
      const msg = parsed.message?.trim();
      if (msg) {
        const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';
        return `OpenSubtitles REST download failed (HTTP ${String(status)}): ${msg}${suffix}`;
      }
    }
    const snippet =
      trimmed.length > MAX_ERROR_SNIPPET_LENGTH
        ? `${trimmed.slice(0, MAX_ERROR_SNIPPET_LENGTH)}...`
        : trimmed;
    const resetSuffix = reset ? ` (reset: ${reset})` : '';
    return `OpenSubtitles REST download failed (HTTP ${String(status)}): ${snippet}${resetSuffix}`;
  }
  const resetSuffix = reset ? ` (reset: ${reset})` : '';
  return `OpenSubtitles REST download failed (HTTP ${String(status)})${resetSuffix}.`;
}

/** Resolves a temporary download URL from an OpenSubtitles REST `remoteFileId` when present. */
export async function resolveOpenSubtitlesRestDownloadUrl(
  downloadUrl: string,
  apiKey: string | undefined,
  fetchFn: FetchLike = fetch,
  credentials?: OpenSubtitlesCredentials,
  remoteFileId?: number
): Promise<OpenSubtitlesDownloadUrlResult> {
  if (remoteFileId === undefined) {
    return { kind: 'resolved', url: downloadUrl };
  }
  if (!apiKey) {
    return { kind: 'error', reason: 'OPENSUBTITLES_API_KEY is not configured.' };
  }
  if (!Number.isInteger(remoteFileId) || remoteFileId <= 0) {
    return { kind: 'error', reason: 'Invalid OpenSubtitles remote file_id.' };
  }

  let session = await getOrCreateAuthSession(apiKey, credentials, fetchFn);
  let response = await postDownloadRequest(apiKey, remoteFileId, session, fetchFn);
  if (response.status === HTTP_UNAUTHORIZED && session) {
    session = await getOrCreateAuthSession(apiKey, credentials, fetchFn, true);
    if (session) {
      response = await postDownloadRequest(apiKey, remoteFileId, session, fetchFn);
    }
  }
  const bodyText = await response.text();
  const parsed = parseDownloadPayload(bodyText);
  const headerInfo = parseRetryAfterInfo(response);
  const parsedReset = parseExternalResetInfo(parsed?.reset_time, parsed?.reset_time_utc);
  const resetTime = parsedReset.detail ?? headerInfo.detail;
  const resetAtIso = parsedReset.resetAtIso ?? headerInfo.resetAtIso;
  const retryAfterSeconds = parsedReset.retryAfterSeconds ?? headerInfo.retryAfterSeconds;
  const remainingDownloads =
    typeof parsed?.remaining === 'number' ? Math.max(0, parsed.remaining) : undefined;

  if (!response.ok) {
    const reason = formatOpenSubtitlesDownloadError(
      response.status,
      bodyText,
      parsed,
      headerInfo.detail
    );
    const quotaExhausted =
      response.status === HTTP_NOT_ACCEPTABLE ||
      response.status === HTTP_TOO_MANY_REQUESTS ||
      parsed?.remaining === 0;
    return {
      kind: 'error',
      httpStatus: response.status,
      ...(quotaExhausted
        ? {
            quotaExhausted: true,
            resetTime,
            retryAfterSeconds,
            resetAtIso,
            remainingDownloads
          }
        : {}),
      reason
    };
  }
  if (parsed?.link) {
    return {
      kind: 'resolved',
      url: parsed.link,
      ...(remainingDownloads !== undefined ? { remainingDownloads } : {}),
      ...(resetAtIso ? { resetAtIso } : {})
    };
  }
  return {
    kind: 'error',
    httpStatus: response.status,
    reason: formatOpenSubtitlesDownloadError(response.status, bodyText, parsed)
  };
}
