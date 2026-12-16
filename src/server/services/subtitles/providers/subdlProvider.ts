import {
  applyMediaTypeAndEpisodeParams,
  buildSubtitleCandidateLanguageMeta,
  fetchSubtitleOk,
  matchesRequestedTvEpisode,
  resolveProviderLanguageCode,
  throwQuotaResponseError,
  type FetchLike,
  type SubtitleRawCandidate,
  type SubtitleSearchQuery
} from './providerTypes.ts';

const SUBDL_API_BASE_URL = 'https://api.subdl.com/api/v1/subtitles';
const SUBDL_ME_API_URL = 'https://api.subdl.com/api/v1/me';
const SUBDL_DOWNLOAD_BASE_URL = 'https://dl.subdl.com';
const SUBDL_QUOTA_TIMEOUT_MS = 10_000;

export interface SubdlUserQuota {
  readonly allowedDownloads: number;
  readonly downloadsCount: number;
  readonly remainingDownloads: number;
  readonly resetAtIso?: string;
}

interface SubdlMeResponse {
  readonly status?: boolean;
  readonly apiAccount?: {
    readonly resetAt?: string;
    readonly downloads?: {
      readonly today?: number;
      readonly limit?: number;
      readonly remaining?: number;
    };
  };
}

/** Queries SubDL `/api/v1/me` for live daily download quota. */
export async function fetchSubdlUserQuota(
  apiKey: string | undefined,
  fetchFn: FetchLike = fetch
): Promise<SubdlUserQuota | null> {
  if (!apiKey) {
    return null;
  }
  const response = await fetchFn(`${SUBDL_ME_API_URL}?api_key=${encodeURIComponent(apiKey)}`, {
    signal: AbortSignal.timeout(SUBDL_QUOTA_TIMEOUT_MS)
  });
  if (!response.ok) {
    throwQuotaResponseError(response, 'subdl', '/me');
  }
  const payload = (await response.json()) as SubdlMeResponse;
  const downloads = payload.apiAccount?.downloads;
  if (!payload.status || typeof downloads?.limit !== 'number') {
    return null;
  }
  const allowedDownloads = Math.max(0, downloads.limit);
  const downloadsCount = typeof downloads.today === 'number' ? Math.max(0, downloads.today) : 0;
  const remainingDownloads =
    typeof downloads.remaining === 'number'
      ? Math.max(0, downloads.remaining)
      : Math.max(0, allowedDownloads - downloadsCount);
  return {
    allowedDownloads,
    downloadsCount,
    remainingDownloads,
    resetAtIso: payload.apiAccount?.resetAt
  };
}

interface SubdlEntry {
  readonly sd_id?: number;
  readonly release_name?: string;
  readonly name?: string;
  readonly lang?: string;
  readonly url?: string;
  readonly season?: number;
  readonly episode?: number;
  readonly episode_from?: number;
  readonly episode_end?: number;
  readonly full_season?: boolean;
}

function matchesSubdlEpisode(sub: SubdlEntry, query: SubtitleSearchQuery): boolean {
  if (!matchesRequestedTvEpisode(query, sub.season, sub.episode)) {
    return false;
  }
  if (
    query.mediaKind === 'tv' &&
    query.episodeNumber !== undefined &&
    typeof sub.episode_from === 'number' &&
    typeof sub.episode_end === 'number' &&
    sub.episode_from > 0 &&
    sub.episode_end >= sub.episode_from &&
    (query.episodeNumber < sub.episode_from || query.episodeNumber > sub.episode_end)
  ) {
    return false;
  }
  return true;
}

interface SubdlResponse {
  readonly status?: boolean;
  readonly subtitles?: readonly SubdlEntry[];
}

async function fetchSubdlCandidates(
  params: URLSearchParams,
  query: SubtitleSearchQuery,
  fetchFn: FetchLike
): Promise<readonly SubtitleRawCandidate[]> {
  const response = await fetchSubtitleOk(
    fetchFn,
    `${SUBDL_API_BASE_URL}?${params.toString()}`,
    'subdl'
  );
  if (!response) {
    return [];
  }

  const payload = (await response.json()) as SubdlResponse;
  if (!payload.status || !Array.isArray(payload.subtitles)) {
    return [];
  }

  const results: SubtitleRawCandidate[] = [];
  for (const sub of payload.subtitles) {
    if (!sub.url || !matchesSubdlEpisode(sub, query)) {
      continue;
    }
    const releaseName = sub.release_name ?? sub.name ?? query.title;
    const downloadUrl = sub.url.startsWith('http')
      ? sub.url
      : `${SUBDL_DOWNLOAD_BASE_URL}${sub.url}`;
    const { targetLang } = resolveProviderLanguageCode(query, { spa: 'es', eng: 'en' });
    results.push({
      id: sub.sd_id ? String(sub.sd_id) : downloadUrl,
      provider: 'subdl',
      ...buildSubtitleCandidateLanguageMeta(targetLang, `${sub.lang ?? ''} ${releaseName}`),
      releaseName,
      downloadUrl,
      hashMatch: false,
      isArchive: true
    });
  }

  return results;
}

function buildSubdlParams(
  apiKey: string,
  query: SubtitleSearchQuery,
  useImdbId: boolean
): URLSearchParams {
  const { providerCode } = resolveProviderLanguageCode(query, { spa: 'ES', eng: 'EN' });
  const params = new URLSearchParams({
    api_key: apiKey,
    languages: providerCode,
    subs_per_page: '10'
  });
  if (useImdbId && query.imdbId) {
    params.set('imdb_id', query.imdbId);
  } else {
    params.set('film_name', query.title.trim());
    if (!useImdbId && !query.imdbId && query.year) {
      params.set('year', String(query.year));
    }
  }
  applyMediaTypeAndEpisodeParams(params, query, 'tv');
  return params;
}

/** Searches Spanish subtitles via SubDL API when `SUBDL_API_KEY` is configured. */
export async function searchSubdlSubtitles(
  query: SubtitleSearchQuery,
  apiKey: string | undefined,
  fetchFn: FetchLike = fetch
): Promise<readonly SubtitleRawCandidate[]> {
  if (!apiKey) {
    return [];
  }

  const primaryResults = await fetchSubdlCandidates(
    buildSubdlParams(apiKey, query, Boolean(query.imdbId)),
    query,
    fetchFn
  );
  if (primaryResults.length > 0 || !query.imdbId) {
    return primaryResults;
  }
  if (!query.title.trim()) {
    return primaryResults;
  }

  return fetchSubdlCandidates(buildSubdlParams(apiKey, query, false), query, fetchFn);
}
