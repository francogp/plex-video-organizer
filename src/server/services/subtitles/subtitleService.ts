import fs from 'node:fs/promises';
import path from 'node:path';

import { SUBTITLE_PROVIDER_IDS } from '../../../domain/constants.ts';
import {
  asIso639_2Code,
  type ExternalSubtitleFile,
  type ImdbId,
  type Iso639_2Code,
  type LogLevel,
  type ScannedItem,
  type SubtitleCandidate,
  type SubtitleProviderId,
  type SubtitleProviderSearchSummary
} from '../../../domain/types.ts';
import { type AppConfig, resolvePortableInputPath } from '../../config.ts';
import {
  ApiRateLimitError,
  formatExternalApiName,
  HTTP_NOT_ACCEPTABLE,
  HTTP_TOO_MANY_REQUESTS,
  parseRetryAfterInfo
} from '../apiRateLimitGuard.ts';
import { lookupSeriesByTvdbId } from '../metadata/tvdbClient.ts';
import { searchGestdownSubtitles } from './providers/gestdownProvider.ts';
import {
  resolveOpenSubtitlesRestDownloadUrl,
  searchOpenSubtitlesRest
} from './providers/openSubtitlesRestProvider.ts';
import { searchOpenSubtitlesStremio } from './providers/openSubtitlesStremioProvider.ts';
import { searchPodnapisiSubtitles } from './providers/podnapisiProvider.ts';
import {
  createSubtitleHeaders,
  type FetchLike,
  type SubtitleRawCandidate,
  type SubtitleSearchLanguage,
  type SubtitleSearchQuery
} from './providers/providerTypes.ts';
import { searchSubdlSubtitles } from './providers/subdlProvider.ts';
import { searchYifySubtitles } from './providers/yifySubtitlesProvider.ts';
import {
  SubtitleProviderRegistry,
  isSubtitleProviderConfigured
} from './subtitleProviderRegistry.ts';
import { rankSubtitleCandidates } from './subtitleScorer.ts';
import { computeOpenSubtitlesHash } from './videoHash.ts';
import { extractSubtitleFromZip } from './zipExtractor.ts';

const DOWNLOAD_TIMEOUT_MS = 15_000;
const ZIP_SIGNATURE_FIRST_BYTE = 0x50;
const ZIP_SIGNATURE_SECOND_BYTE = 0x4b;

export interface SubtitleServiceDeps {
  readonly fetchFn?: FetchLike;
  readonly computeHash?: typeof computeOpenSubtitlesHash;
  readonly providerRegistry?: SubtitleProviderRegistry;
  readonly includeExhaustedProviders?: boolean;
  readonly onProviderSummaries?: (summaries: readonly SubtitleProviderSearchSummary[]) => void;
  readonly targetDir?: string;
  readonly language?: Iso639_2Code;
}

function buildSearchQuery(
  item: ScannedItem,
  language: SubtitleSearchLanguage,
  videoHash?: string,
  videoSize?: number,
  resolvedImdbId?: ImdbId
): SubtitleSearchQuery {
  const meta = item.selectedMetadata;
  return {
    mediaKind: item.mediaKind,
    language,
    title: meta?.title ?? item.parsedTitle,
    year: meta?.year ?? item.parsedYear,
    imdbId: meta?.imdbId ?? resolvedImdbId,
    tvdbId: meta?.tvdbId,
    seasonNumber: item.episode?.seasonNumber,
    episodeNumber: item.episode?.episodeStart,
    episodeTitle: item.episode?.episodeTitle,
    videoHash,
    videoSize,
    sourceFileName: item.fileName
  };
}

function isZipBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 2 && buf[0] === ZIP_SIGNATURE_FIRST_BYTE && buf[1] === ZIP_SIGNATURE_SECOND_BYTE
  );
}

async function resolveSubtitleTargetPath(
  item: ScannedItem,
  config: AppConfig,
  extension: string,
  targetDir?: string,
  language: Iso639_2Code = asIso639_2Code('spa')
): Promise<{ readonly absolutePath: string; readonly relativePath: string }> {
  if (targetDir) {
    await fs.mkdir(targetDir, { recursive: true });
    const tempName = `${item.id}.${String(Temporal.Now.instant().epochMilliseconds)}.${language}${extension}`;
    return {
      absolutePath: path.join(targetDir, tempName),
      relativePath: tempName
    };
  }
  const videoDir = path.dirname(item.sourcePath);
  const videoStem = path.basename(item.fileName, path.extname(item.fileName));
  const preferredFileName = `${videoStem}.${language}${extension}`;
  const preferredPath = path.join(videoDir, preferredFileName);

  try {
    await fs.access(videoDir, fs.constants.W_OK);
    return {
      absolutePath: preferredPath,
      relativePath: path.relative(config.inputDir, preferredPath)
    };
  } catch {
    const fallbackDir = path.join(config.configDir, 'subtitles');
    await fs.mkdir(fallbackDir, { recursive: true });
    const fallbackFileName = `${item.id}.${language}${extension}`;
    const fallbackPath = path.join(fallbackDir, fallbackFileName);
    return {
      absolutePath: fallbackPath,
      relativePath: fallbackFileName
    };
  }
}

/** Searches all configured subtitle providers for `targetLanguage` and returns ranked candidates. */
async function searchSubtitlesForItem(
  item: ScannedItem,
  config: AppConfig,
  targetLanguage: SubtitleSearchLanguage,
  deps: SubtitleServiceDeps = {},
  onLog?: (level: LogLevel, message: string) => void
): Promise<readonly SubtitleCandidate[]> {
  const fetchFn = deps.fetchFn ?? fetch;
  const computeHash = deps.computeHash ?? computeOpenSubtitlesHash;

  let videoHash: string | undefined;
  let videoSize: number | undefined;
  try {
    const readableVideoPath = await resolvePortableInputPath(
      config,
      item.sourcePath,
      item.relativePath
    );
    const hashInfo = await computeHash(readableVideoPath);
    videoHash = hashInfo.videoHash;
    videoSize = hashInfo.videoSize;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onLog?.('warn', `Video hash skipped for ${item.fileName}: ${msg}`);
  }

  let resolvedImdbId: ImdbId | undefined = item.selectedMetadata?.imdbId;
  if (!resolvedImdbId && item.selectedMetadata?.tvdbId && config.tvdbApiKey) {
    try {
      const series = await lookupSeriesByTvdbId(
        item.selectedMetadata.tvdbId,
        config.tvdbApiKey,
        fetchFn
      );
      resolvedImdbId = series?.imdbId;
    } catch {
      // Non-fatal fallback: continue searching with tvdbId/title/hash.
    }
  }

  const query = buildSearchQuery(item, targetLanguage, videoHash, videoSize, resolvedImdbId);
  const registry = deps.providerRegistry;
  const allowExhausted = Boolean(deps.includeExhaustedProviders);
  const summaries = new Map<SubtitleProviderId, SubtitleProviderSearchSummary>();

  const getUnavailableReason = (
    provider: SubtitleProviderId
  ): SubtitleProviderSearchSummary | null => {
    if (provider === 'yify' && query.mediaKind !== 'movie') {
      return { provider, count: 0, outcome: 'unsupported', detail: 'Movies only' };
    }
    if (provider === 'gestdown' && query.mediaKind !== 'tv') {
      return { provider, count: 0, outcome: 'unsupported', detail: 'TV series only' };
    }
    if (!isSubtitleProviderConfigured(provider, config)) {
      return { provider, count: 0, outcome: 'skipped', detail: 'No API key' };
    }
    if (registry && !registry.isProviderSearchable(provider, allowExhausted)) {
      const status = registry.getProviderStatus(provider);
      return { provider, count: 0, outcome: 'skipped', detail: status ?? 'unavailable' };
    }
    return null;
  };

  const runProviderTask = async (
    provider: SubtitleProviderId,
    fn: () => Promise<readonly SubtitleRawCandidate[]>
  ): Promise<readonly SubtitleRawCandidate[]> => {
    const blocked = getUnavailableReason(provider);
    if (blocked) {
      summaries.set(provider, blocked);
      return [];
    }
    try {
      const results = registry
        ? await registry.executeWithPacing(provider, fn, { allowExhausted })
        : await fn();
      summaries.set(provider, { provider, count: results.length, outcome: 'ok' });
      return results;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      summaries.set(provider, { provider, count: 0, outcome: 'error', detail });
      throw err;
    }
  };

  const keylessTasks: (() => Promise<readonly SubtitleRawCandidate[]>)[] = [
    () =>
      runProviderTask('opensubtitles-stremio', () => searchOpenSubtitlesStremio(query, fetchFn)),
    () => runProviderTask('gestdown', () => searchGestdownSubtitles(query, fetchFn)),
    () => runProviderTask('yify', () => searchYifySubtitles(query, fetchFn)),
    () => runProviderTask('podnapisi', () => searchPodnapisiSubtitles(query, fetchFn))
  ];
  const openSubtitlesApiKey = config.openSubtitlesApiKey;
  const subdlApiKey = config.subdlApiKey;
  const keyedTasks: (() => Promise<readonly SubtitleRawCandidate[]>)[] = [
    () =>
      runProviderTask('opensubtitles-rest', () =>
        openSubtitlesApiKey
          ? searchOpenSubtitlesRest(query, openSubtitlesApiKey, fetchFn)
          : Promise.resolve([])
      ),
    () =>
      runProviderTask('subdl', () =>
        subdlApiKey ? searchSubdlSubtitles(query, subdlApiKey, fetchFn) : Promise.resolve([])
      )
  ];

  const combined: SubtitleRawCandidate[] = [];
  let lastRateLimitError: ApiRateLimitError | null = null;
  const collectSettled = async (
    tasks: readonly (() => Promise<readonly SubtitleRawCandidate[]>)[]
  ): Promise<void> => {
    if (tasks.length === 0) {
      return;
    }
    const settled = await Promise.allSettled(tasks.map((run) => run()));
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        combined.push(...outcome.value);
      } else if (outcome.reason instanceof ApiRateLimitError) {
        if (!registry) {
          throw outcome.reason;
        }
        lastRateLimitError = outcome.reason;
      }
    }
  };

  await collectSettled(keylessTasks);
  await collectSettled(keyedTasks);

  const ranked = rankSubtitleCandidates(combined, item.fileName);
  const rankedCounts = new Map<SubtitleProviderId, number>();
  for (const cand of ranked) {
    rankedCounts.set(cand.provider, (rankedCounts.get(cand.provider) ?? 0) + 1);
  }
  const orderedIds = registry?.getProviderOrder() ?? SUBTITLE_PROVIDER_IDS;
  const orderedSummaries = orderedIds.map((id) => {
    const existing = summaries.get(id);
    if (!existing) {
      return { provider: id, count: 0, outcome: 'skipped' as const };
    }
    if (existing.outcome === 'ok') {
      return { ...existing, count: rankedCounts.get(id) ?? 0 };
    }
    return existing;
  });
  deps.onProviderSummaries?.(orderedSummaries);

  if (
    combined.length === 0 &&
    lastRateLimitError &&
    registry &&
    (!registry.hasAnyAvailableProvider() || registry.hasOnlyCoolingDownProviders())
  ) {
    throw lastRateLimitError;
  }

  return ranked;
}

/** Downloads a subtitle candidate to disk and returns the registered `ExternalSubtitleFile`. */
export async function downloadSubtitleCandidateForItem(
  item: ScannedItem,
  candidate: SubtitleCandidate,
  config: AppConfig,
  deps: SubtitleServiceDeps = {}
): Promise<ExternalSubtitleFile> {
  const fetchFn = deps.fetchFn ?? fetch;
  const registry = deps.providerRegistry;

  const fetchSubtitlePayload = async (): Promise<{
    readonly rawBuffer: Buffer;
    readonly remainingDownloads?: number;
    readonly resetAtIso?: string;
  }> => {
    const resolved = await resolveOpenSubtitlesRestDownloadUrl(
      candidate.downloadUrl,
      config.openSubtitlesApiKey,
      fetchFn,
      {
        username: config.openSubtitlesUsername,
        password: config.openSubtitlesPassword
      },
      candidate.remoteFileId
    );
    if (resolved.kind !== 'resolved') {
      if (resolved.quotaExhausted) {
        throw new ApiRateLimitError(candidate.provider, resolved.reason, {
          httpStatus: resolved.httpStatus,
          resetTime: resolved.resetTime,
          retryAfterSeconds: resolved.retryAfterSeconds,
          resetAtIso: resolved.resetAtIso,
          isQuotaExhausted:
            resolved.httpStatus === HTTP_NOT_ACCEPTABLE || resolved.remainingDownloads === 0,
          remainingDownloads: resolved.remainingDownloads
        });
      }
      throw new Error(resolved.reason);
    }

    const response = await fetchFn(resolved.url, {
      headers: createSubtitleHeaders('*/*'),
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
    });
    if (!response.ok) {
      if (response.status === HTTP_TOO_MANY_REQUESTS) {
        const retryInfo = parseRetryAfterInfo(response);
        const retrySuffix = retryInfo.detail ? ` (retry-after: ${retryInfo.detail})` : '';
        throw new ApiRateLimitError(
          candidate.provider,
          `${formatExternalApiName(candidate.provider)} download rate limited (HTTP 429)${retrySuffix}.`,
          {
            httpStatus: response.status,
            resetTime: retryInfo.detail,
            retryAfterSeconds: retryInfo.retryAfterSeconds,
            resetAtIso: retryInfo.resetAtIso
          }
        );
      }
      throw new Error(
        `Subtitle download failed (${String(response.status)}) from ${candidate.provider}`
      );
    }
    return {
      rawBuffer: Buffer.from(await response.arrayBuffer()),
      remainingDownloads: resolved.remainingDownloads,
      resetAtIso: resolved.resetAtIso
    };
  };

  const { rawBuffer, remainingDownloads, resetAtIso } = registry
    ? await registry.executeWithPacing(candidate.provider, fetchSubtitlePayload)
    : await fetchSubtitlePayload();

  let subtitleBuffer: Buffer = rawBuffer;
  let extension = '.srt';

  if (candidate.isArchive || isZipBuffer(rawBuffer)) {
    const episodeMatch =
      item.mediaKind === 'tv' && item.episode
        ? { seasonNumber: item.episode.seasonNumber, episodeNumber: item.episode.episodeStart }
        : undefined;
    const extracted = extractSubtitleFromZip(rawBuffer, episodeMatch);
    if (!extracted) {
      throw new Error(`Archive from ${candidate.provider} did not contain an .srt or .vtt file.`);
    }
    subtitleBuffer = extracted.content;
    extension = path.extname(extracted.fileName).toLowerCase() === '.vtt' ? '.vtt' : '.srt';
  }

  const text = subtitleBuffer.toString('utf8').trim();
  if (text.length === 0) {
    throw new Error(`Downloaded subtitle from ${candidate.provider} is empty.`);
  }

  const targetLanguage = deps.language ?? candidate.language ?? asIso639_2Code('spa');
  const target = await resolveSubtitleTargetPath(
    item,
    config,
    extension,
    deps.targetDir,
    targetLanguage
  );
  await fs.writeFile(target.absolutePath, subtitleBuffer);
  registry?.recordDownloadSuccess(candidate.provider, {
    remainingDownloads,
    resetAtIso
  });

  return {
    path: target.absolutePath,
    relativePath: target.relativePath,
    extension,
    language: targetLanguage,
    isForced: false,
    isHearingImpaired: false,
    isLanguageAmbiguous: false,
    downloadedFrom: candidate.provider
  };
}

/** Searches all configured Spanish subtitle providers and returns ranked candidates. */
export function searchSpanishSubtitlesForItem(
  item: ScannedItem,
  config: AppConfig,
  deps: SubtitleServiceDeps = {},
  onLog?: (level: LogLevel, message: string) => void
): Promise<readonly SubtitleCandidate[]> {
  return searchSubtitlesForItem(item, config, 'spa', deps, onLog);
}

/** Searches all configured English subtitle providers and returns ranked candidates. */
export function searchEnglishSubtitlesForItem(
  item: ScannedItem,
  config: AppConfig,
  deps: SubtitleServiceDeps = {},
  onLog?: (level: LogLevel, message: string) => void
): Promise<readonly SubtitleCandidate[]> {
  return searchSubtitlesForItem(item, config, 'eng', deps, onLog);
}
