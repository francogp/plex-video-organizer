import {
  buildSubtitleCandidateLanguageMeta,
  createSubtitleHeaders,
  fetchSubtitleOk,
  matchesRequestedTvEpisode,
  resolveProviderLanguageCode,
  type FetchLike,
  type SubtitleRawCandidate,
  type SubtitleSearchQuery
} from './providerTypes.ts';

const PODNAPISI_BASE_URL = 'https://www.podnapisi.net';
const MAX_PODNAPISI_RESULTS = 8;

const PODNAPISI_ITEM_REGEX = /<subtitle>([\s\S]*?)<\/subtitle>/gi;

function extractXmlTag(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}>([^<]*)<\\/${tag}>`, 'i'));
  return m?.[1]?.trim() ?? '';
}

function matchesPodnapisiEpisode(block: string, query: SubtitleSearchQuery): boolean {
  const tvSeason = Number(extractXmlTag(block, 'tvSeason'));
  const tvEpisode = Number(extractXmlTag(block, 'tvEpisode'));
  return matchesRequestedTvEpisode(query, tvSeason, tvEpisode);
}

function buildPodnapisiSearchParams(query: SubtitleSearchQuery): URLSearchParams {
  const { providerCode } = resolveProviderLanguageCode(query, { spa: 'es', eng: 'en' });
  const params = new URLSearchParams({
    sXML: '1',
    sL: providerCode,
    sK: query.title
  });
  if (query.year) {
    params.set('sY', String(query.year));
  }
  if (query.mediaKind === 'tv') {
    if (query.seasonNumber !== undefined) {
      params.set('sTS', String(query.seasonNumber));
    }
    if (query.episodeNumber !== undefined) {
      params.set('sTE', String(query.episodeNumber));
    }
  }
  return params;
}

/** Searches Spanish subtitles via the free keyless Podnapisi XML endpoint. */
export async function searchPodnapisiSubtitles(
  query: SubtitleSearchQuery,
  fetchFn: FetchLike = fetch
): Promise<readonly SubtitleRawCandidate[]> {
  if (!query.title) {
    return [];
  }

  const params = buildPodnapisiSearchParams(query);
  const response = await fetchSubtitleOk(
    fetchFn,
    `${PODNAPISI_BASE_URL}/subtitles/search/old?${params.toString()}`,
    'podnapisi',
    { headers: createSubtitleHeaders('application/xml') }
  );
  if (!response) {
    return [];
  }

  const xml = await response.text();
  const results: SubtitleRawCandidate[] = [];
  PODNAPISI_ITEM_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null = PODNAPISI_ITEM_REGEX.exec(xml);
  while (match && results.length < MAX_PODNAPISI_RESULTS) {
    const block = match[1] ?? '';
    const pid = extractXmlTag(block, 'pid');
    const rawUrl = extractXmlTag(block, 'url');
    const releaseName = extractXmlTag(block, 'release') || query.title;
    const downloads = Number(extractXmlTag(block, 'downloads') || 0);
    if (pid && rawUrl && matchesPodnapisiEpisode(block, query)) {
      const normalizedUrl = rawUrl.startsWith('http') ? rawUrl : `${PODNAPISI_BASE_URL}${rawUrl}`;
      const downloadUrl = normalizedUrl.endsWith('/download')
        ? normalizedUrl
        : `${normalizedUrl.replace(/\/$/, '')}/download`;
      const { targetLang } = resolveProviderLanguageCode(query, { spa: 'es', eng: 'en' });
      results.push({
        id: `podnapisi-${pid}`,
        provider: 'podnapisi',
        ...buildSubtitleCandidateLanguageMeta(targetLang, releaseName),
        releaseName,
        downloadUrl,
        hashMatch: false,
        downloadCount: Number.isFinite(downloads) ? downloads : undefined,
        isArchive: true
      });
    }
    match = PODNAPISI_ITEM_REGEX.exec(xml);
  }

  return results;
}
