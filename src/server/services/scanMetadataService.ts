import type { ChildProcess } from 'node:child_process';
import path from 'node:path';

import * as v from 'valibot';

import { runTrackedSlotPool } from '../../domain/concurrency.ts';
import { computeLinearFallbackEta } from '../../domain/eta.ts';
import { mergeDeduplicatedCandidates, parseProviderReference } from '../../domain/plexFormatter.ts';
import { extractPlexTags } from '../../domain/plexTagExtractor.ts';
import { needsSpanishSubtitles } from '../../domain/spanishSubtitlePolicy.ts';
import {
  deduplicateShadowSpanishSubtitles,
  formatConfigSubtitlesPrefix,
  selectActiveSpanishSubtitle
} from '../../domain/subtitleSync.ts';
import { buildMergedTrackSelection } from '../../domain/trackSelection.ts';
import {
  SubtitleProviderIdSchema,
  asJobId,
  asTvdbId,
  type ActiveParallelTask,
  type AudioLanguageCode,
  type EpisodeOrderMode,
  type EtaState,
  type ExternalSubtitleFile,
  type ItemId,
  type ItemPatch,
  type JobId,
  type LogLevel,
  type MediaKind,
  type MetadataCandidate,
  type MetadataDiagnostic,
  type MetadataLanguageCode,
  type MetadataLookupOptions,
  type OutputCategory,
  type ScannedItem,
  type SecondaryJobProgress,
  type SseProgressEvent,
  type SubtitleCandidate,
  type SubtitleProviderId,
  type TvdbId
} from '../../domain/types.ts';
import { buildMountPathsMap, type AppConfig } from '../config.ts';
import {
  ApiRateLimitError,
  createApiRateLimitGuard,
  formatExternalApiName,
  type ApiRateLimitGuard
} from './apiRateLimitGuard.ts';
import type { EtaPredictor } from './etaPredictor.ts';
import {
  MOUNT_TIER_NONE,
  buildAllMountLibraryLookup,
  findCandidateMountMatch,
  findLibraryEntriesByCandidateId,
  isCategoryCompatibleWithMediaKind,
  normalizeTitleForCollision,
  yearsAreCompatible,
  type MountLibraryLookup
} from './libraryCollision.ts';
import { analyzeAudioVolume, probeMedia } from './media/ffmpegRunner.ts';
import { lookupMovieByImdbId, searchMovies } from './metadata/imdbClient.ts';
import {
  fetchEpisodeTitleMap,
  lookupSeriesByImdbId,
  lookupSeriesByTvmazeId,
  lookupSeriesByTvdbId,
  searchTvShows
} from './metadata/tvdbClient.ts';
import {
  formatAutoSubtitleCompositeKey,
  type AutoDownloadedSubtitleKey,
  type AutoDownloadedSubtitleRecord,
  type ItemTrackOverride,
  type ScanCacheDb
} from './scanCacheDb.ts';
import { cleanTitleFromName, enrichItemsWithAudioAnalysis, scanInputDirectory } from './scanner.ts';
import { SubtitleProviderRegistry } from './subtitles/subtitleProviderRegistry.ts';
import {
  downloadSubtitleCandidateForItem,
  searchSpanishSubtitlesForItem
} from './subtitles/subtitleService.ts';
import { verifyItemSubtitleSync } from './subtitles/subtitleSyncService.ts';

const PERCENT_MAX = 100;
const MS_PER_SECOND = 1000;
const SUBTITLE_DOWNLOAD_CONCURRENCY = 3;
const SUBTITLE_SYNC_CONCURRENCY = 2;
const PROGRESS_COALESCE_MS = 75;

const PROVIDER_PRIORITY_TV: Readonly<Record<MetadataCandidate['source'], number>> = {
  tvdb: 0,
  tvmaze: 1,
  imdb: 2,
  omdb: 3,
  plexmatch: 4,
  filename: 4,
  manual: 5
};

const PROVIDER_PRIORITY_MOVIE: Readonly<Record<MetadataCandidate['source'], number>> = {
  imdb: 0,
  omdb: 1,
  tvdb: 2,
  tvmaze: 3,
  plexmatch: 4,
  filename: 4,
  manual: 5
};

function computeYearTier(candidateYear: number | undefined, parsedYear?: number): number {
  if (parsedYear === undefined) {
    return 0;
  }
  if (candidateYear === parsedYear) {
    return 0;
  }
  if (candidateYear !== undefined && Math.abs(candidateYear - parsedYear) <= 1) {
    return 1;
  }
  if (candidateYear === undefined) {
    return 2;
  }
  return 3;
}

function computeTitleTier(candidateTitle: string, normalizedParsedTitle: string): number {
  if (normalizedParsedTitle.length === 0) {
    return 0;
  }
  const candNorm = normalizeTitleForCollision(candidateTitle);
  if (candNorm.length === 0) {
    return 2;
  }
  if (candNorm === normalizedParsedTitle) {
    return 0;
  }
  if (
    candNorm.startsWith(`${normalizedParsedTitle} `) ||
    normalizedParsedTitle.startsWith(`${candNorm} `)
  ) {
    return 1;
  }
  return 2;
}

const YEAR_TIER_FALLBACK_RANK_BASE = 6;
const YEAR_TITLE_SUBTIER_STRIDE = 3;

function computeYearTitleRank(yearTier: number, titleTier: number): number {
  if (yearTier === 0 && titleTier === 0) {
    return 0;
  }
  if (yearTier === 1 && titleTier === 0) {
    return 1;
  }
  if (yearTier === 0) {
    return 1 + titleTier;
  }
  if (yearTier === 1) {
    return YEAR_TITLE_SUBTIER_STRIDE + titleTier;
  }
  return YEAR_TIER_FALLBACK_RANK_BASE + (yearTier - 2) * YEAR_TITLE_SUBTIER_STRIDE + titleTier;
}

function collectCandidateIdKeys(cand: MetadataCandidate): readonly string[] {
  const keys: string[] = [];
  if (cand.tvdbId) {
    keys.push(`tvdb:${cand.tvdbId}`);
  }
  if (cand.imdbId) {
    keys.push(`imdb:${cand.imdbId.toLowerCase()}`);
  }
  if (cand.tmdbId) {
    keys.push(`tmdb:${cand.tmdbId}`);
  }
  return keys;
}

function computeEntityMatchRanks(
  candidates: readonly MetadataCandidate[],
  candidateRanks: readonly number[]
): readonly number[] {
  const candidateCount = candidates.length;
  const parent = Array.from({ length: candidateCount }, (_, idx) => idx);
  const find = (index: number): number => {
    let curr = index;
    while (parent[curr] !== curr) {
      parent[curr] = parent[parent[curr]!]!;
      curr = parent[curr]!;
    }
    return curr;
  };
  const unite = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) {
      parent[rootB] = rootA;
    }
  };

  const indicesByIdKey = new Map<string, number[]>();
  const linkCandidateByKey = (idx: number, idKey: string): void => {
    const existing = indicesByIdKey.get(idKey);
    if (!existing) {
      indicesByIdKey.set(idKey, [idx]);
      return;
    }
    const candYear = candidates[idx]?.year;
    for (const prevIdx of existing) {
      if (yearsAreCompatible(candidates[prevIdx]?.year, candYear)) {
        unite(prevIdx, idx);
      }
    }
    existing.push(idx);
  };

  for (let i = 0; i < candidateCount; i++) {
    for (const idKey of collectCandidateIdKeys(candidates[i]!)) {
      linkCandidateByKey(i, idKey);
    }
  }

  const minRankByRoot = new Map<number, number>();
  for (let i = 0; i < candidateCount; i++) {
    const root = find(i);
    const rank = candidateRanks[i]!;
    const prevMin = minRankByRoot.get(root);
    if (prevMin === undefined || rank < prevMin) {
      minRankByRoot.set(root, rank);
    }
  }

  return Array.from({ length: candidateCount }, (_, i) => minRankByRoot.get(find(i))!);
}

function annotateCandidateWithMount(
  cand: MetadataCandidate,
  mountLookup: MountLibraryLookup,
  mediaKind: MediaKind
): { readonly candidate: MetadataCandidate; readonly mountMatchTier: number } {
  const match = findCandidateMountMatch(cand, mountLookup, mediaKind);
  const mountMatchTier = match?.tier ?? MOUNT_TIER_NONE;
  if (match) {
    const candidate =
      cand.presentInLibrary === match.category
        ? cand
        : { ...cand, presentInLibrary: match.category };
    return { candidate, mountMatchTier };
  }
  if (cand.presentInLibrary === undefined) {
    return { candidate: cand, mountMatchTier };
  }
  const { presentInLibrary: _stale, ...rest } = cand;
  return { candidate: rest, mountMatchTier };
}

interface PrioritizeCandidatesOptions {
  readonly mountLookup: MountLibraryLookup;
  readonly mediaKind: MediaKind;
  readonly parsedTitle?: string;
  readonly parsedYear?: number;
}

function annotateAndPrioritizeCandidates(
  candidates: readonly MetadataCandidate[],
  options: PrioritizeCandidatesOptions
): MetadataCandidate[] {
  if (candidates.length === 0) {
    return [];
  }
  const { mountLookup, mediaKind, parsedTitle, parsedYear } = options;
  const annotated = candidates.map((cand) =>
    annotateCandidateWithMount(cand, mountLookup, mediaKind)
  );
  if (annotated.length === 1) {
    return [annotated[0]!.candidate];
  }

  const normalizedParsedTitle = parsedTitle ? normalizeTitleForCollision(parsedTitle) : '';
  const priorityMap = mediaKind === 'tv' ? PROVIDER_PRIORITY_TV : PROVIDER_PRIORITY_MOVIE;
  const candidateRanks = annotated.map(({ candidate }) =>
    computeYearTitleRank(
      computeYearTier(candidate.year, parsedYear),
      computeTitleTier(candidate.title, normalizedParsedTitle)
    )
  );
  const entityRanks = computeEntityMatchRanks(
    annotated.map(({ candidate }) => candidate),
    candidateRanks
  );

  const ranked = annotated.map(({ candidate, mountMatchTier }, idx) => ({
    candidate,
    entityMatchRank: entityRanks[idx]!,
    mountMatchTier,
    candidateMatchRank: candidateRanks[idx]!,
    providerPriority: priorityMap[candidate.source]
  }));

  return ranked
    .toSorted(
      (a, b) =>
        a.entityMatchRank - b.entityMatchRank ||
        a.mountMatchTier - b.mountMatchTier ||
        a.candidateMatchRank - b.candidateMatchRank ||
        a.providerPriority - b.providerPriority
    )
    .map((entry) => entry.candidate);
}

function annotateSelectedMetadata(
  selected: MetadataCandidate | undefined,
  mountLookup: MountLibraryLookup,
  mediaKind: MediaKind
): MetadataCandidate | undefined {
  return selected
    ? annotateCandidateWithMount(selected, mountLookup, mediaKind).candidate
    : undefined;
}

/** Annotates persisted queue items' candidates and selectedMetadata with live mount presence. */
export async function annotateQueueItemsWithMounts(
  items: readonly ScannedItem[],
  config: AppConfig
): Promise<ScannedItem[]> {
  if (items.length === 0) {
    return [];
  }
  const mountLookup = await buildAllMountLibraryLookup(buildMountPathsMap(config));
  return items.map((item): ScannedItem => {
    const candidates = annotateAndPrioritizeCandidates(item.candidates, {
      mountLookup,
      mediaKind: item.mediaKind,
      parsedTitle: item.parsedTitle,
      parsedYear: item.parsedYear
    });
    const selectedMetadata = annotateSelectedMetadata(
      item.selectedMetadata,
      mountLookup,
      item.mediaKind
    );
    return { ...item, candidates, selectedMetadata };
  });
}

function buildFallbackSearchQueries(parsedTitle: string, fileName: string): readonly string[] {
  const seen = new Set<string>();
  const queries: string[] = [];
  const pushQuery = (q: string): void => {
    const trimmed = q.trim();
    if (!trimmed || /^\d+$/.test(trimmed)) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      queries.push(trimmed);
    }
  };

  pushQuery(parsedTitle);
  const baseNoExt = path.basename(fileName, path.extname(fileName));
  const fileTitle = cleanTitleFromName(baseNoExt).title;
  pushQuery(fileTitle);

  const words = parsedTitle.trim().split(/\s+/).filter(Boolean);
  for (let len = words.length - 1; len >= 1; len -= 1) {
    pushQuery(words.slice(0, len).join(' '));
  }
  for (let start = 1; start < words.length; start += 1) {
    pushQuery(words.slice(start).join(' '));
  }
  return queries;
}

function resolveCategoryFromMetadata(
  mediaKind: MediaKind,
  selectedMetadata: MetadataCandidate | undefined,
  currentCategory: OutputCategory
): OutputCategory {
  const libraryCategory = selectedMetadata?.presentInLibrary;
  if (libraryCategory && isCategoryCompatibleWithMediaKind(libraryCategory, mediaKind)) {
    return libraryCategory;
  }
  if (selectedMetadata?.isAnimated) {
    return mediaKind === 'tv' ? 'animated-series' : 'animated-movies';
  }
  if (
    selectedMetadata &&
    (currentCategory === 'animated-series' || currentCategory === 'animated-movies')
  ) {
    return mediaKind === 'tv' ? 'tv-shows' : 'movies';
  }
  if (mediaKind === 'tv' && currentCategory === 'movies') {
    return 'tv-shows';
  }
  if (mediaKind === 'movie' && currentCategory === 'tv-shows') {
    return 'movies';
  }
  return currentCategory;
}

export function buildAutoSubtitleKey(
  config: Pick<AppConfig, 'inputDir' | 'configDir'>,
  sub: Pick<ExternalSubtitleFile, 'path' | 'relativePath'>
): AutoDownloadedSubtitleKey {
  const normalizedPath = sub.path.replace(/\\/g, '/');
  const configSubsDir = `${path.resolve(config.configDir, 'subtitles').replace(/\\/g, '/')}/`;
  if (
    normalizedPath.startsWith(configSubsDir) ||
    (normalizedPath.includes('/subtitles/') &&
      normalizePosixRelativePath(sub.relativePath) === path.posix.basename(normalizedPath))
  ) {
    return {
      storageScope: 'config',
      relativePath: path.posix.basename(normalizedPath)
    };
  }
  return {
    storageScope: 'input',
    relativePath: normalizePosixRelativePath(sub.relativePath || path.basename(sub.path))
  };
}

export function attachDownloadedSubtitle(
  item: ScannedItem,
  downloaded: ExternalSubtitleFile,
  candidate: SubtitleCandidate,
  origin: 'auto' | 'manual' = 'auto'
): ScannedItem {
  const downloadedWithOrigin: ExternalSubtitleFile = {
    ...downloaded,
    downloadOrigin: origin
  };
  const filteredSubs = item.externalSubtitles.filter(
    (sub) => sub.path !== downloaded.path && !sub.downloadedFrom
  );
  const nextExternalSubtitles = [...filteredSubs, downloadedWithOrigin];
  const filteredOrder = item.trackSelection.externalSubtitleOrder.filter(
    (subPath) =>
      subPath !== downloaded.path &&
      !item.externalSubtitles.some((old) => old.path === subPath && Boolean(old.downloadedFrom))
  );
  const nextOrder = [...filteredOrder, downloaded.path];
  return {
    ...item,
    externalSubtitles: nextExternalSubtitles,
    trackSelection: {
      ...item.trackSelection,
      externalSubtitleOrder: nextOrder
    },
    subtitleStatus: {
      status: 'downloaded',
      provider: candidate.provider,
      variant: candidate.variant
    }
  };
}

async function enrichEpisodeTitle(
  tvdbId: TvdbId,
  order: EpisodeOrderMode,
  episode: NonNullable<ScannedItem['episode']>,
  tvdbApiKey: string | undefined,
  options?: MetadataLookupOptions
): Promise<NonNullable<ScannedItem['episode']>> {
  const epMap = await fetchEpisodeTitleMap(tvdbId, order, tvdbApiKey, fetch, options);
  const title = epMap.get(`${String(episode.seasonNumber)}:${String(episode.episodeStart)}`);
  return title ? { ...episode, episodeTitle: title } : episode;
}

/** Returns true when a patch modifies persisted track selection or audio normalization fields. */
export function hasTrackOverridePatch(patch: ItemPatch): boolean {
  return (
    patch.trackSelection !== undefined ||
    patch.trackSelectionTemplate !== undefined ||
    patch.audioNormalization !== undefined
  );
}

export async function applyPatchToItem(
  current: ScannedItem,
  patch: ItemPatch,
  tvdbApiKey: string | undefined,
  prefetchedEpisodeMap?: ReadonlyMap<string, string>
): Promise<ScannedItem> {
  let nextEpisode = current.episode;
  const nextMeta = patch.selectedMetadata ?? current.selectedMetadata;
  const nextOrder = patch.episodeOrder ?? current.episodeOrder;
  const nextKind = patch.mediaKind ?? current.mediaKind;

  if (
    nextKind === 'tv' &&
    nextMeta?.tvdbId &&
    nextEpisode &&
    (patch.selectedMetadata !== undefined || patch.episodeOrder !== undefined)
  ) {
    if (prefetchedEpisodeMap) {
      const title = prefetchedEpisodeMap.get(
        `${String(nextEpisode.seasonNumber)}:${String(nextEpisode.episodeStart)}`
      );
      nextEpisode = title ? { ...nextEpisode, episodeTitle: title } : nextEpisode;
    } else {
      nextEpisode = await enrichEpisodeTitle(nextMeta.tvdbId, nextOrder, nextEpisode, tvdbApiKey);
    }
  }

  let nextCandidates = current.candidates;
  if (patch.candidates || patch.selectedMetadata) {
    nextCandidates = mergeDeduplicatedCandidates(
      patch.selectedMetadata ? [patch.selectedMetadata] : [],
      patch.candidates ?? [],
      current.candidates
    );
  }

  const nextEdition =
    patch.edition !== undefined ? patch.edition.trim() || undefined : current.edition;

  const nextTrackSelection = patch.trackSelectionTemplate
    ? buildMergedTrackSelection(current.trackSelection, patch.trackSelectionTemplate)
    : (patch.trackSelection ?? current.trackSelection);
  const updatedTrackSelection = patch.audioNormalization
    ? { ...nextTrackSelection, audioNormalization: patch.audioNormalization }
    : nextTrackSelection;
  const baseNoExt = path.basename(current.fileName, path.extname(current.fileName));
  const nextTags = hasTrackOverridePatch(patch)
    ? extractPlexTags(baseNoExt, current.probe, {
        trackSelection: updatedTrackSelection
      })
    : current.tags;

  const nextCategory =
    patch.category ??
    (patch.selectedMetadata !== undefined || patch.mediaKind !== undefined
      ? resolveCategoryFromMetadata(nextKind, nextMeta, current.category)
      : current.category);

  return {
    ...current,
    mediaKind: nextKind,
    category: nextCategory,
    edition: nextEdition,
    include: patch.include ?? current.include,
    tags: nextTags,
    candidates: nextCandidates,
    selectedMetadata: nextMeta,
    episodeOrder: nextOrder,
    episode: nextEpisode,
    trackSelection: updatedTrackSelection
  };
}

export async function applyBulkPatchToItems(
  items: readonly ScannedItem[],
  itemIds: readonly ItemId[],
  patch: ItemPatch,
  tvdbApiKey: string | undefined,
  preferredLanguages: readonly MetadataLanguageCode[]
): Promise<{ readonly nextItems: ScannedItem[]; readonly updatedCount: number }> {
  const idSet = new Set(itemIds);
  if (idSet.size === 0) {
    throw new Error('Bulk patch requires at least one item ID.');
  }

  let prefetchedEpisodeMap: ReadonlyMap<string, string> | undefined;
  if (
    patch.selectedMetadata?.tvdbId &&
    items.some((i) => idSet.has(i.id) && (patch.mediaKind ?? i.mediaKind) === 'tv' && i.episode)
  ) {
    const order = patch.episodeOrder ?? 'aired';
    prefetchedEpisodeMap = await fetchEpisodeTitleMap(
      patch.selectedMetadata.tvdbId,
      order,
      tvdbApiKey,
      fetch,
      { preferredLanguages }
    );
  }

  let updatedCount = 0;
  const nextItems: ScannedItem[] = [];
  for (const current of items) {
    if (!idSet.has(current.id)) {
      nextItems.push(current);
      continue;
    }
    nextItems.push(await applyPatchToItem(current, patch, tvdbApiKey, prefetchedEpisodeMap));
    updatedCount += 1;
  }

  if (updatedCount === 0) {
    throw new Error('No matching queue items found for bulk patch.');
  }
  return { nextItems, updatedCount };
}

function unifyTvSeriesMetadataByTvdbId(
  items: readonly ScannedItem[],
  mountLookup: MountLibraryLookup
): readonly ScannedItem[] {
  const byTvdbId = new Map<TvdbId, ScannedItem[]>();
  for (const item of items) {
    const tvdbId = item.mediaKind === 'tv' ? item.selectedMetadata?.tvdbId : undefined;
    if (!tvdbId) {
      continue;
    }
    const group = byTvdbId.get(tvdbId) ?? [];
    group.push(item);
    byTvdbId.set(tvdbId, group);
  }

  const canonicalByTvdbId = new Map<
    TvdbId,
    {
      readonly selected: MetadataCandidate;
      readonly candidates: readonly MetadataCandidate[];
    }
  >();
  for (const [tvdbId, group] of byTvdbId.entries()) {
    if (group.length < 2) {
      continue;
    }
    const rawPool = [
      ...group.flatMap((g) => g.candidates),
      ...group.map((g) => g.selectedMetadata).filter((c): c is MetadataCandidate => c !== undefined)
    ].toSorted((a, b) => {
      const tierDiff =
        (findCandidateMountMatch(a, mountLookup, 'tv')?.tier ?? MOUNT_TIER_NONE) -
        (findCandidateMountMatch(b, mountLookup, 'tv')?.tier ?? MOUNT_TIER_NONE);
      return tierDiff !== 0
        ? tierDiff
        : PROVIDER_PRIORITY_TV[a.source] - PROVIDER_PRIORITY_TV[b.source];
    });
    const allCandidates = mergeDeduplicatedCandidates(rawPool);
    const sameSeriesCandidates = allCandidates.filter((c) => c.tvdbId === tvdbId);
    const rankedSameSeries = annotateAndPrioritizeCandidates(sameSeriesCandidates, {
      mountLookup,
      mediaKind: 'tv'
    });
    const preferred = rankedSameSeries[0] ?? group[0]?.selectedMetadata;
    if (!preferred) {
      continue;
    }
    const prioritizedAll = annotateAndPrioritizeCandidates(
      mergeDeduplicatedCandidates([preferred], allCandidates),
      { mountLookup, mediaKind: 'tv' }
    );
    canonicalByTvdbId.set(tvdbId, {
      selected: preferred,
      candidates: prioritizedAll
    });
  }

  if (canonicalByTvdbId.size === 0) {
    return items;
  }
  return items.map((item) => {
    const tvdbId = item.mediaKind === 'tv' ? item.selectedMetadata?.tvdbId : undefined;
    const unified = tvdbId ? canonicalByTvdbId.get(tvdbId) : undefined;
    if (!unified) {
      return item;
    }
    return {
      ...item,
      selectedMetadata: unified.selected,
      candidates: unified.candidates,
      category: resolveCategoryFromMetadata(item.mediaKind, unified.selected, item.category)
    };
  });
}

async function searchByImdbRef(
  imdbRef: string,
  config: AppConfig,
  params: { readonly query: string; readonly year?: number; readonly kind: MediaKind },
  lookupOptions: MetadataLookupOptions
): Promise<readonly MetadataCandidate[]> {
  const found = await lookupMovieByImdbId(imdbRef, config.omdbApiKey, fetch, lookupOptions);
  if (found) {
    return [found];
  }
  const titleQuery = params.query.trim();
  if (!titleQuery || params.kind !== 'movie') {
    return [];
  }
  return searchMovies(titleQuery, params.year, config.omdbApiKey, fetch, {
    ...lookupOptions,
    throwOnFailure: false
  });
}

async function searchByTvdbRef(
  tvdbRef: string,
  config: AppConfig,
  params: { readonly query: string; readonly kind: MediaKind },
  lookupOptions: MetadataLookupOptions
): Promise<readonly MetadataCandidate[]> {
  const typedTvdbId = asTvdbId(tvdbRef);
  const titleQuery = params.query.trim();
  const [primaryFound, tvmazeFound, byTitle] = await Promise.all([
    lookupSeriesByTvdbId(typedTvdbId, config.tvdbApiKey, fetch, lookupOptions),
    config.tvdbApiKey
      ? lookupSeriesByTvdbId(typedTvdbId, undefined, fetch, {
          ...lookupOptions,
          throwOnFailure: false
        })
      : Promise.resolve(undefined),
    titleQuery && params.kind === 'tv'
      ? searchTvShows(titleQuery, config.tvdbApiKey, fetch, {
          ...lookupOptions,
          throwOnFailure: false
        })
      : Promise.resolve([])
  ]);
  return mergeDeduplicatedCandidates(
    primaryFound ? [primaryFound] : [],
    tvmazeFound ? [tvmazeFound] : [],
    byTitle
  );
}

export async function searchMetadataCatalog(
  config: AppConfig,
  preferredLanguages: readonly MetadataLanguageCode[],
  params: {
    readonly query: string;
    readonly year?: number;
    readonly kind: MediaKind;
    readonly imdbId?: string;
    readonly tvdbId?: string;
    readonly episodeOrder?: EpisodeOrderMode;
  }
): Promise<readonly MetadataCandidate[]> {
  const lookupOptions: MetadataLookupOptions = {
    throwOnFailure: true,
    preferredLanguages
  };
  const queryRef = parseProviderReference(params.query);
  const imdbRef = params.imdbId
    ? (parseProviderReference(params.imdbId).imdbId ?? params.imdbId)
    : queryRef.imdbId;
  const tvdbRef =
    (params.tvdbId
      ? (parseProviderReference(params.tvdbId).tvdbId ?? params.tvdbId.trim())
      : undefined) ?? queryRef.tvdbId;
  const tvmazeRef =
    (params.tvdbId ? parseProviderReference(params.tvdbId).tvmazeId : undefined) ??
    queryRef.tvmazeId;

  const mountLookup = await buildAllMountLibraryLookup(buildMountPathsMap(config));
  const isProviderIdQuery = Boolean(queryRef.imdbId || queryRef.tvdbId || queryRef.tvmazeId);
  const searchTitle = isProviderIdQuery ? undefined : params.query;
  const finalizeSearch = async (
    list: readonly MetadataCandidate[]
  ): Promise<readonly MetadataCandidate[]> => {
    const enrichedList = await enrichCandidatesWithLibrarySecondaryLookup({
      candidates: list,
      mediaKind: params.kind,
      mountLookup,
      config,
      lookupOptions,
      queryHint: searchTitle
    });
    return annotateAndPrioritizeCandidates(enrichedList, {
      mountLookup,
      mediaKind: params.kind,
      parsedTitle: searchTitle,
      parsedYear: params.year
    });
  };

  const validTvdbRef = tvdbRef && /^\d+$/.test(tvdbRef) ? tvdbRef : undefined;
  const idRefCount =
    Number(Boolean(imdbRef)) + Number(Boolean(tvmazeRef)) + Number(Boolean(validTvdbRef));
  if (idRefCount > 0) {
    const idLookupOpts: MetadataLookupOptions =
      idRefCount > 1 ? { ...lookupOptions, throwOnFailure: false } : lookupOptions;
    const [imdbMatches, tvmazeMatch, tvdbMatches] = await Promise.all([
      imdbRef ? searchByImdbRef(imdbRef, config, params, idLookupOpts) : Promise.resolve([]),
      tvmazeRef
        ? lookupSeriesByTvmazeId(tvmazeRef, fetch, idLookupOpts)
        : Promise.resolve(undefined),
      validTvdbRef
        ? searchByTvdbRef(validTvdbRef, config, params, idLookupOpts)
        : Promise.resolve([])
    ]);
    return finalizeSearch(
      mergeDeduplicatedCandidates(tvdbMatches, tvmazeMatch ? [tvmazeMatch] : [], imdbMatches)
    );
  }
  if (params.kind === 'movie') {
    const movies = await searchMovies(
      params.query,
      params.year,
      config.omdbApiKey,
      fetch,
      lookupOptions
    );
    return finalizeSearch(movies);
  }
  const [tvPrimary, tvSecondary] = await Promise.all([
    searchTvShows(params.query, config.tvdbApiKey, fetch, lookupOptions),
    config.tvdbApiKey
      ? searchTvShows(params.query, undefined, fetch, {
          ...lookupOptions,
          throwOnFailure: false
        })
      : Promise.resolve([])
  ]);
  return finalizeSearch(mergeDeduplicatedCandidates(tvPrimary, tvSecondary));
}

export interface ExecuteScanWorkflowOptions {
  readonly config: AppConfig;
  readonly preferredLanguages: readonly MetadataLanguageCode[];
  readonly audioPreferredLanguages: readonly AudioLanguageCode[];
  readonly autoDownloadSubtitles: boolean;
  readonly isCancelled: () => boolean;
  readonly isAudioCancelled?: () => boolean;
  readonly isSubtitlesCancelled?: () => boolean;
  readonly providerRegistry?: SubtitleProviderRegistry;
  readonly isItemSkipped: (itemId: ItemId) => boolean;
  readonly createChildTracker: () => (child: ChildProcess | null) => void;
  readonly createScanChildTracker: (itemId: ItemId) => (child: ChildProcess | null) => void;
  readonly searchSubtitles: typeof searchSpanishSubtitlesForItem;
  readonly downloadSubtitle: typeof downloadSubtitleCandidateForItem;
  readonly onLog: (level: LogLevel, message: string) => void;
  readonly onProgress: (progress: SseProgressEvent) => void;
  readonly onCancelledItems: (items: readonly ScannedItem[]) => void;
  readonly onCompleted: (items: readonly ScannedItem[]) => Promise<void>;
  readonly onError: (message: string) => void;
  readonly etaPredictor?: EtaPredictor;
  readonly previousItemsByPath?: ReadonlyMap<string, ScannedItem>;
  readonly persistedTrackOverrides?: ReadonlyMap<string, ItemTrackOverride>;
  readonly onTouchTrackOverrides?: (relativePaths: readonly string[]) => void;
  readonly persistedAutoSubtitles?: ReadonlyMap<string, AutoDownloadedSubtitleRecord>;
  readonly onRecordAutoDownloadedSubtitle?: (
    entry: Omit<AutoDownloadedSubtitleRecord, 'createdAt'>
  ) => void;
  readonly scanCacheDb?: ScanCacheDb | null;
}

async function cachedDirectLookup(
  cacheKey: string,
  lookupCache: Map<string, readonly MetadataCandidate[]>,
  itemDiagnostics: readonly MetadataDiagnostic[],
  fetcher: () => Promise<MetadataCandidate | undefined>
): Promise<MetadataCandidate | undefined> {
  const cached = lookupCache.get(cacheKey);
  if (cached !== undefined) {
    return cached[0];
  }
  const valid = await fetcher();
  if (valid || itemDiagnostics.length === 0) {
    lookupCache.set(cacheKey, valid ? [valid] : []);
  }
  return valid;
}

async function resolveDirectIdCandidate(
  item: ScannedItem,
  seed: MetadataCandidate | undefined,
  config: AppConfig,
  lookupCache: Map<string, readonly MetadataCandidate[]>,
  lookupOptions: MetadataLookupOptions,
  itemDiagnostics: readonly MetadataDiagnostic[]
): Promise<MetadataCandidate | undefined> {
  if (!seed) {
    return undefined;
  }
  if (item.mediaKind === 'movie' && seed.imdbId) {
    const imdbId = seed.imdbId;
    return cachedDirectLookup(`movie:imdb:${imdbId}`, lookupCache, itemDiagnostics, async () => {
      const found = await lookupMovieByImdbId(imdbId, config.omdbApiKey, fetch, lookupOptions);
      return found && found.source !== 'manual'
        ? { ...found, tmdbId: found.tmdbId ?? seed.tmdbId }
        : undefined;
    });
  }
  if (item.mediaKind === 'tv' && seed.tvdbId) {
    const tvdbId = seed.tvdbId;
    return cachedDirectLookup(`tv:tvdb:${tvdbId}`, lookupCache, itemDiagnostics, async () => {
      const found = await lookupSeriesByTvdbId(tvdbId, config.tvdbApiKey, fetch, lookupOptions);
      return found
        ? { ...found, imdbId: found.imdbId ?? seed.imdbId, tmdbId: found.tmdbId ?? seed.tmdbId }
        : undefined;
    });
  }
  if (item.mediaKind === 'tv' && seed.imdbId) {
    const imdbId = seed.imdbId;
    return cachedDirectLookup(`tv:imdb:${imdbId}`, lookupCache, itemDiagnostics, async () => {
      const found = await lookupSeriesByImdbId(imdbId, config.tvdbApiKey, fetch, lookupOptions);
      return found
        ? { ...found, imdbId: found.imdbId ?? seed.imdbId, tmdbId: found.tmdbId ?? seed.tmdbId }
        : undefined;
    });
  }
  return undefined;
}

interface EnrichSecondaryLookupParams {
  readonly candidates: readonly MetadataCandidate[];
  readonly mediaKind: MediaKind;
  readonly mountLookup: MountLibraryLookup;
  readonly config: AppConfig;
  readonly lookupOptions: MetadataLookupOptions;
  readonly lookupCache?: Map<string, readonly MetadataCandidate[]>;
  readonly metadataGuard?: ApiRateLimitGuard;
  readonly queryHint?: string;
}

async function enrichCandidatesWithLibrarySecondaryLookup(
  params: EnrichSecondaryLookupParams
): Promise<readonly MetadataCandidate[]> {
  const { candidates, mediaKind, mountLookup, config, lookupOptions, lookupCache, metadataGuard } =
    params;
  if (
    mediaKind !== 'tv' ||
    !config.tvdbApiKey ||
    metadataGuard?.isAborted() ||
    candidates.length === 0
  ) {
    return candidates;
  }
  if (
    candidates.some((cand) => findCandidateMountMatch(cand, mountLookup, mediaKind) !== undefined)
  ) {
    return candidates;
  }

  const matchedTvdbIds = new Set<TvdbId>();
  for (const cand of candidates) {
    if (!cand.tvdbId) {
      continue;
    }
    if (findLibraryEntriesByCandidateId(cand, mountLookup).length > 0) {
      matchedTvdbIds.add(cand.tvdbId);
    }
  }
  if (matchedTvdbIds.size === 0) {
    return candidates;
  }

  const secondaryMatches: MetadataCandidate[] = [];
  for (const tvdbId of matchedTvdbIds) {
    if (metadataGuard?.isAborted()) {
      break;
    }
    const cacheKey = `tv:tvmaze-by-tvdb:${tvdbId}`;
    let found = lookupCache?.get(cacheKey);
    if (found === undefined) {
      const res = await lookupSeriesByTvdbId(tvdbId, undefined, fetch, {
        ...lookupOptions,
        throwOnFailure: false
      });
      found = res ? [res] : [];
      lookupCache?.set(cacheKey, found);
    }
    secondaryMatches.push(...found);
  }

  const cleanQuery = params.queryHint?.trim();
  if (
    cleanQuery &&
    !metadataGuard?.isAborted() &&
    !secondaryMatches.some(
      (cand) => findCandidateMountMatch(cand, mountLookup, mediaKind) !== undefined
    )
  ) {
    const queryCacheKey = `tv:tvmaze-fallback:${cleanQuery.toLowerCase()}`;
    let fallbackList = lookupCache?.get(queryCacheKey);
    if (fallbackList === undefined) {
      fallbackList = await searchTvShows(cleanQuery, undefined, fetch, {
        ...lookupOptions,
        throwOnFailure: false
      });
      lookupCache?.set(queryCacheKey, fallbackList);
    }
    secondaryMatches.push(...fallbackList);
  }

  return secondaryMatches.length > 0
    ? mergeDeduplicatedCandidates(candidates, secondaryMatches)
    : candidates;
}

async function searchItemFallbackMetadata(
  item: ScannedItem,
  seed: MetadataCandidate | undefined,
  config: AppConfig,
  lookupCache: Map<string, readonly MetadataCandidate[]>,
  mountLookup: MountLibraryLookup,
  lookupOptions: MetadataLookupOptions,
  itemDiagnostics: readonly MetadataDiagnostic[],
  metadataGuard?: ApiRateLimitGuard
): Promise<readonly MetadataCandidate[]> {
  const queries = buildFallbackSearchQueries(item.parsedTitle, item.fileName);
  let fetched: readonly MetadataCandidate[] = [];
  for (const query of queries) {
    if (metadataGuard?.isAborted()) {
      break;
    }
    const lookupKey = `${item.mediaKind}:${query.toLowerCase()}:${String(item.parsedYear ?? '')}`;
    let result = lookupCache.get(lookupKey);
    if (result === undefined) {
      result =
        item.mediaKind === 'movie'
          ? await searchMovies(query, item.parsedYear, config.omdbApiKey, fetch, lookupOptions)
          : await searchTvShows(query, config.tvdbApiKey, fetch, lookupOptions);
      if (result.length > 0 || itemDiagnostics.length === 0) {
        lookupCache.set(lookupKey, result);
      }
    }
    if (result.length > 0) {
      fetched = result;
      break;
    }
  }
  const mergedRaw = fetched.map((cand) => ({
    ...cand,
    imdbId: cand.imdbId ?? seed?.imdbId,
    tvdbId: cand.tvdbId ?? seed?.tvdbId,
    tmdbId: cand.tmdbId ?? seed?.tmdbId
  }));
  const enrichedRaw = await enrichCandidatesWithLibrarySecondaryLookup({
    candidates: mergedRaw,
    mediaKind: item.mediaKind,
    mountLookup,
    config,
    lookupOptions,
    lookupCache,
    metadataGuard,
    queryHint: item.parsedTitle
  });
  return annotateAndPrioritizeCandidates(enrichedRaw, {
    mountLookup,
    mediaKind: item.mediaKind,
    parsedTitle: item.parsedTitle,
    parsedYear: item.parsedYear
  });
}

async function resolveSingleItemMetadata(
  item: ScannedItem,
  config: AppConfig,
  preferredLanguages: readonly MetadataLanguageCode[],
  lookupCache: Map<string, readonly MetadataCandidate[]>,
  mountLookup: MountLibraryLookup,
  reportedDiagnostics: Set<string>,
  onLog: (level: LogLevel, message: string) => void,
  metadataGuard?: ApiRateLimitGuard
): Promise<ScannedItem> {
  const itemDiagnostics: MetadataDiagnostic[] = [];
  const lookupOptions: MetadataLookupOptions = {
    preferredLanguages,
    onLog,
    onDiagnostic: (diagnostic) => {
      itemDiagnostics.push(diagnostic);
      if (diagnostic.kind === 'rate_limited') {
        metadataGuard?.trip(diagnostic.provider, diagnostic.message);
        return;
      }
      const dedupKey = `${diagnostic.provider}:${diagnostic.kind}`;
      if (!reportedDiagnostics.has(dedupKey)) {
        reportedDiagnostics.add(dedupKey);
        onLog('error', diagnostic.message);
      }
    }
  };

  const seed = item.selectedMetadata ?? item.candidates[0];
  const directMatch = await resolveDirectIdCandidate(
    item,
    seed,
    config,
    lookupCache,
    lookupOptions,
    itemDiagnostics
  );

  const candidates = directMatch
    ? annotateAndPrioritizeCandidates(
        await enrichCandidatesWithLibrarySecondaryLookup({
          candidates: [directMatch],
          mediaKind: item.mediaKind,
          mountLookup,
          config,
          lookupOptions,
          lookupCache,
          metadataGuard,
          queryHint: item.parsedTitle
        }),
        {
          mountLookup,
          mediaKind: item.mediaKind,
          parsedTitle: item.parsedTitle,
          parsedYear: item.parsedYear
        }
      )
    : await searchItemFallbackMetadata(
        item,
        seed,
        config,
        lookupCache,
        mountLookup,
        lookupOptions,
        itemDiagnostics,
        metadataGuard
      );
  const selectedMetadata = annotateSelectedMetadata(candidates[0], mountLookup, item.mediaKind);
  let episode = item.episode;
  if (
    !metadataGuard?.isAborted() &&
    item.mediaKind === 'tv' &&
    selectedMetadata?.tvdbId &&
    episode
  ) {
    episode = await enrichEpisodeTitle(
      selectedMetadata.tvdbId,
      item.episodeOrder,
      episode,
      config.tvdbApiKey,
      lookupOptions
    );
  }

  const warnings = [...item.warnings];
  if (candidates.length === 0) {
    for (const diag of itemDiagnostics.filter((d) => !warnings.includes(d.message))) {
      warnings.push(diag.message);
    }
  }
  if (item.mediaKind === 'tv' && selectedMetadata && !selectedMetadata.tvdbId) {
    warnings.push(
      'TVmaze did not provide a TVDB ID; {tvdb-...} will be omitted unless entered manually.'
    );
  }

  return {
    ...item,
    category: resolveCategoryFromMetadata(item.mediaKind, selectedMetadata, item.category),
    episode,
    candidates,
    selectedMetadata,
    warnings
  };
}

interface ParallelScanProgressEmitter {
  readonly updateAudio: (params: {
    readonly completed: number;
    readonly total: number;
    readonly percent: number;
    readonly activeTasks: readonly ActiveParallelTask[];
    readonly etaSeconds?: number;
    readonly etaState?: EtaState;
  }) => void;
  readonly completeAudio: () => void;
  readonly updateMetadata: (
    completed: number,
    total: number,
    activeTasks: readonly ActiveParallelTask[]
  ) => void;
  readonly completeMetadata: () => void;
  readonly updateSubtitles: (
    completed: number,
    total: number,
    percent: number,
    activeTasks: readonly ActiveParallelTask[]
  ) => void;
  readonly completeSubtitles: () => void;
  readonly updateSubtitleSync: (
    completed: number,
    total: number,
    activeTasks: readonly ActiveParallelTask[]
  ) => void;
  readonly completeSubtitleSync: () => void;
  readonly dispose: () => void;
}

type NetworkStageKind = 'metadata' | 'subtitles' | 'sync';

const NETWORK_STAGE_PREFIX: Readonly<Record<NetworkStageKind, string>> = {
  metadata: 'meta',
  subtitles: 'sub',
  sync: 'sync'
};

const NETWORK_STAGE_LABEL: Readonly<Record<NetworkStageKind, string>> = {
  metadata: 'Fetching metadata',
  subtitles: 'Fetching Spanish subtitles',
  sync: 'Verifying subtitle sync'
};

function createParallelScanProgressEmitter(
  scanJobId: JobId,
  totalItems: number,
  options: ExecuteScanWorkflowOptions
): ParallelScanProgressEmitter {
  const audioState = {
    active: totalItems > 0,
    done: totalItems === 0,
    completed: 0,
    total: totalItems,
    percent: 0,
    etaSeconds: undefined as number | undefined,
    etaState: undefined as EtaState | undefined,
    activeTasks: [] as readonly ActiveParallelTask[]
  };
  const networkState = {
    active: totalItems > 0,
    done: totalItems === 0,
    stageKind: 'metadata' as NetworkStageKind,
    completed: 0,
    total: totalItems,
    percent: 0,
    activeTasks: [] as readonly ActiveParallelTask[]
  };

  let lastEmitAtMs = 0;
  let lastActiveTaskCount = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearPendingTimer = (): void => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  const emitNow = (): void => {
    clearPendingTimer();
    if (disposed || options.isCancelled()) {
      return;
    }
    lastEmitAtMs = performance.now();
    const audioRunning = audioState.active && !audioState.done && !options.isAudioCancelled?.();
    const networkRunning = networkState.active && !networkState.done;

    const audioTasks: ActiveParallelTask[] = audioRunning
      ? audioState.activeTasks.map((t) => ({
          ...t,
          taskKey: `audio:${String(t.slot)}`,
          canSkip: true,
          stageLabel: 'Analyzing audio'
        }))
      : [];
    const netPrefix = NETWORK_STAGE_PREFIX[networkState.stageKind];
    const netTaskStage = NETWORK_STAGE_LABEL[networkState.stageKind];
    const netTasks: ActiveParallelTask[] = networkRunning
      ? networkState.activeTasks.map((t) => ({
          ...t,
          taskKey: `${netPrefix}:${String(t.slot)}`,
          canSkip: false,
          stageLabel: netTaskStage
        }))
      : [];

    const audioLabel = `Analyzing audio (${String(audioState.completed)}/${String(audioState.total)})`;
    const networkLabel = `${netTaskStage} (${String(networkState.completed)}/${String(networkState.total)})`;

    let total = networkState.total;
    let completed = networkState.completed;
    let percent = networkState.percent;
    let stageLabel = networkLabel;
    let etaSeconds: number | undefined;
    let etaState: EtaState | undefined;
    let secondaryProgress: SecondaryJobProgress | undefined;

    if (networkRunning && audioRunning) {
      secondaryProgress = {
        label: audioLabel,
        percent: audioState.percent,
        completedItems: audioState.completed,
        totalItems: audioState.total
      };
    } else if (audioRunning) {
      total = audioState.total;
      completed = audioState.completed;
      percent = audioState.percent;
      stageLabel = audioLabel;
      etaSeconds = audioState.etaSeconds;
      etaState = audioState.etaState;
    }

    const totalActiveTasks = audioTasks.length + netTasks.length;
    lastActiveTaskCount = totalActiveTasks;

    options.onProgress({
      jobId: scanJobId,
      activeTasks: [...audioTasks, ...netTasks],
      totalItems: total,
      completedItems: completed,
      percent,
      stage: 'scanning',
      stageLabel,
      etaSeconds,
      etaState,
      audioAnalysisActive: audioRunning,
      subtitlesDownloadActive:
        networkRunning &&
        networkState.stageKind === 'subtitles' &&
        !options.isSubtitlesCancelled?.(),
      subtitleSyncActive: networkRunning && networkState.stageKind === 'sync',
      secondaryProgress
    });
  };

  const scheduleEmit = (currentActiveCount: number): void => {
    if (disposed || options.isCancelled()) {
      return;
    }
    const elapsed = performance.now() - lastEmitAtMs;
    if (
      lastEmitAtMs === 0 ||
      (lastActiveTaskCount === 0 && currentActiveCount > 0) ||
      elapsed >= PROGRESS_COALESCE_MS
    ) {
      emitNow();
      return;
    }
    if (pendingTimer === null) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        emitNow();
      }, PROGRESS_COALESCE_MS - elapsed);
    }
  };

  const applyNetworkStageProgress = (
    stageKind: Exclude<NetworkStageKind, 'subtitles'>,
    completed: number,
    total: number,
    activeTasks: readonly ActiveParallelTask[]
  ): void => {
    networkState.active = total > 0;
    networkState.done = false;
    networkState.stageKind = stageKind;
    networkState.completed = completed;
    networkState.total = total;
    networkState.percent =
      total > 0 ? Math.min(PERCENT_MAX, Math.round((completed / total) * PERCENT_MAX)) : 0;
    networkState.activeTasks = activeTasks;
    scheduleEmit(audioState.activeTasks.length + networkState.activeTasks.length);
  };

  return {
    updateAudio: (params): void => {
      audioState.completed = params.completed;
      audioState.total = params.total;
      audioState.percent = params.percent;
      audioState.activeTasks = params.activeTasks;
      audioState.etaSeconds = params.etaSeconds;
      audioState.etaState = params.etaState;
      scheduleEmit(audioState.activeTasks.length + networkState.activeTasks.length);
    },
    completeAudio: (): void => {
      audioState.done = true;
      audioState.activeTasks = [];
      emitNow();
    },
    updateMetadata: (completed, total, activeTasks): void => {
      applyNetworkStageProgress('metadata', completed, total, activeTasks);
    },
    completeMetadata: (): void => {
      networkState.activeTasks = [];
      if (!options.autoDownloadSubtitles || Boolean(options.isSubtitlesCancelled?.())) {
        networkState.done = true;
      }
      emitNow();
    },
    updateSubtitles: (completed, total, percent, activeTasks): void => {
      networkState.active = total > 0;
      networkState.done = false;
      networkState.stageKind = 'subtitles';
      networkState.completed = completed;
      networkState.total = total;
      networkState.percent = percent;
      networkState.activeTasks = activeTasks;
      scheduleEmit(audioState.activeTasks.length + networkState.activeTasks.length);
    },
    completeSubtitles: (): void => {
      networkState.done = true;
      networkState.activeTasks = [];
      emitNow();
    },
    updateSubtitleSync: (completed, total, activeTasks): void => {
      applyNetworkStageProgress('sync', completed, total, activeTasks);
    },
    completeSubtitleSync: (): void => {
      networkState.done = true;
      networkState.activeTasks = [];
      emitNow();
    },
    dispose: (): void => {
      disposed = true;
      clearPendingTimer();
    }
  };
}

function mergeAudioAndMetadataItems(
  baseItems: readonly ScannedItem[],
  audioItems: readonly ScannedItem[],
  metadataItems: readonly ScannedItem[]
): ScannedItem[] {
  const audioById = new Map(audioItems.map((item) => [item.id, item]));
  const metaById = new Map(metadataItems.map((item) => [item.id, item]));
  return baseItems.map((base) => {
    const audio = audioById.get(base.id);
    const meta = metaById.get(base.id);
    const target = meta ?? base;
    const warnings = [...new Set([...base.warnings, ...(meta?.warnings ?? [])])];
    return {
      ...target,
      probe: audio ? { ...target.probe, audioAnalysis: audio.probe.audioAnalysis } : target.probe,
      warnings
    };
  });
}

async function downloadFirstAvailableCandidate(
  item: ScannedItem,
  candidates: readonly SubtitleCandidate[],
  registry: SubtitleProviderRegistry,
  options: ExecuteScanWorkflowOptions,
  notifiedProviders: Set<SubtitleProviderId>,
  onAllExhausted: (provider: SubtitleProviderId, message: string) => void
): Promise<{
  readonly downloaded: ExternalSubtitleFile;
  readonly candidate: SubtitleCandidate;
} | null> {
  const orderRank = new Map(registry.getProviderOrder().map((id, idx) => [id, idx]));
  const orderedCandidates = candidates.toSorted((a, b) => {
    const rankDiff =
      (orderRank.get(a.provider) ?? orderRank.size) - (orderRank.get(b.provider) ?? orderRank.size);
    return rankDiff !== 0 ? rankDiff : b.score - a.score;
  });
  for (const candidate of orderedCandidates) {
    if (options.isCancelled() || options.isSubtitlesCancelled?.()) {
      return null;
    }
    if (!registry.isProviderAvailable(candidate.provider)) {
      continue;
    }
    try {
      const downloaded = await options.downloadSubtitle(item, candidate, options.config, {
        providerRegistry: registry
      });
      return { downloaded, candidate };
    } catch (err) {
      if (!(err instanceof Error && err instanceof ApiRateLimitError)) {
        throw err;
      }
      if (!registry.hasAnyAvailableProvider()) {
        onAllExhausted(candidate.provider, err.message);
        return null;
      }
      if (!notifiedProviders.has(candidate.provider)) {
        notifiedProviders.add(candidate.provider);
        options.onLog(
          'warn',
          `[API Limit: ${formatExternalApiName(candidate.provider)}] ${err.message} Continuing with remaining subtitle providers.`
        );
      }
    }
  }
  return null;
}

async function autoDownloadMissingSpanishSubtitles(
  items: readonly ScannedItem[],
  options: ExecuteScanWorkflowOptions,
  emitter: ParallelScanProgressEmitter
): Promise<readonly ScannedItem[]> {
  const missingIndices: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item && needsSpanishSubtitles(item)) {
      missingIndices.push(i);
    }
  }
  if (missingIndices.length === 0) {
    emitter.completeSubtitles();
    return items;
  }

  const registry =
    options.providerRegistry ??
    new SubtitleProviderRegistry({ config: options.config, onLog: options.onLog });
  const notifiedProviders = new Set<SubtitleProviderId>();
  let allExhaustedNotified = false;
  const notifyAllExhausted = (provider: SubtitleProviderId, message: string): void => {
    if (allExhaustedNotified) {
      return;
    }
    allExhaustedNotified = true;
    options.onLog(
      'error',
      `[API Limit: ${formatExternalApiName(provider)}] ${message} All subtitle providers are exhausted or disabled; stopping remaining automatic subtitle download requests for this scan.`
    );
  };

  const result = [...items];
  const total = missingIndices.length;
  emitter.updateSubtitles(0, total, 0, []);

  const isLoopStopped = (): boolean =>
    options.isCancelled() ||
    Boolean(options.isSubtitlesCancelled?.()) ||
    allExhaustedNotified ||
    !registry.hasAnyAvailableProvider();

  try {
    await runTrackedSlotPool({
      items: missingIndices,
      concurrency: SUBTITLE_DOWNLOAD_CONCURRENCY,
      describeTask: (idx) => {
        const item = result[idx]!;
        return { fileName: item.fileName, itemId: item.id };
      },
      isCancelled: isLoopStopped,
      runItem: async (idx): Promise<void> => {
        if (isLoopStopped()) {
          return;
        }
        if (registry.hasOnlyCoolingDownProviders()) {
          await registry.waitForSoonestCooldown(
            () => options.isCancelled() || Boolean(options.isSubtitlesCancelled?.())
          );
        }
        const item = result[idx]!;
        try {
          const candidates = await options.searchSubtitles(
            item,
            options.config,
            { providerRegistry: registry },
            options.onLog
          );
          if (candidates.length === 0) {
            result[idx] = { ...item, subtitleStatus: { status: 'not_found' } };
            return;
          }
          if (isLoopStopped()) {
            return;
          }
          const resolved = await downloadFirstAvailableCandidate(
            item,
            candidates,
            registry,
            options,
            notifiedProviders,
            notifyAllExhausted
          );
          if (!resolved) {
            if (isLoopStopped()) {
              return;
            }
            result[idx] = { ...item, subtitleStatus: { status: 'not_found' } };
            return;
          }
          options.onRecordAutoDownloadedSubtitle?.({
            ...buildAutoSubtitleKey(options.config, resolved.downloaded),
            itemRelativePath: normalizePosixRelativePath(item.relativePath),
            provider: resolved.candidate.provider
          });
          result[idx] = attachDownloadedSubtitle(
            item,
            resolved.downloaded,
            resolved.candidate,
            'auto'
          );
          options.onLog(
            'info',
            `Auto-downloaded spa subtitle for ${item.fileName} (${resolved.candidate.provider}, ${resolved.candidate.variant})`
          );
        } catch (err) {
          if (err instanceof Error && err instanceof ApiRateLimitError) {
            if (!registry.hasAnyAvailableProvider()) {
              const parsedProvider = v.safeParse(SubtitleProviderIdSchema, err.provider);
              if (parsedProvider.success) {
                notifyAllExhausted(parsedProvider.output, err.message);
              }
            }
            result[idx] = { ...item, subtitleStatus: { status: 'failed', message: err.message } };
            return;
          }
          throw err;
        }
      },
      onItemError: (idx, _poolIdx, err): void => {
        const item = result[idx]!;
        const msg = err instanceof Error ? err.message : String(err);
        result[idx] = { ...item, subtitleStatus: { status: 'failed', message: msg } };
        options.onLog('warn', `Subtitle auto-download skipped for ${item.fileName}: ${msg}`);
      },
      onSnapshot: (snap): void => {
        emitter.updateSubtitles(
          snap.completed,
          total,
          Math.min(PERCENT_MAX, Math.round(snap.overallFraction * PERCENT_MAX)),
          snap.activeTasks
        );
      }
    });
  } finally {
    emitter.completeSubtitles();
  }
  return result;
}

async function runScanAudioAnalysisPhase(
  rawScanned: readonly ScannedItem[],
  options: ExecuteScanWorkflowOptions,
  emitter: ParallelScanProgressEmitter
): Promise<readonly ScannedItem[]> {
  const scanStartedAtMs = performance.now();
  try {
    return await enrichItemsWithAudioAnalysis(
      [...rawScanned],
      options.config.configDir,
      async (filePath, streamOrder, durationSeconds, onProgress, itemId) => {
        const tracker =
          itemId !== undefined
            ? options.createScanChildTracker(itemId)
            : options.createChildTracker();
        try {
          return await analyzeAudioVolume(
            filePath,
            streamOrder,
            durationSeconds,
            onProgress,
            tracker
          );
        } catch (err) {
          if (
            options.isCancelled() ||
            options.isAudioCancelled?.() ||
            (itemId !== undefined && options.isItemSkipped(itemId))
          ) {
            throw err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          options.onLog(
            'warn',
            `Audio analysis skipped for "${path.basename(filePath)}" (stream #${String(streamOrder)}): ${msg}`
          );
          throw err;
        }
      },
      {
        onProgress: (completed, total, activeTasks, overallFraction, activeFraction): void => {
          if (options.isCancelled()) {
            return;
          }
          const effectiveFraction = overallFraction ?? (total > 0 ? completed / total : 1);
          const etaFraction = activeFraction ?? effectiveFraction;
          const percent = Math.min(PERCENT_MAX, Math.round(effectiveFraction * PERCENT_MAX));
          const elapsedSec = (performance.now() - scanStartedAtMs) / MS_PER_SECOND;
          const etaEstimate = options.etaPredictor?.getEstimate();
          const etaSeconds = options.etaPredictor
            ? etaEstimate?.etaSeconds
            : computeLinearFallbackEta(etaFraction, completed, total, elapsedSec);
          emitter.updateAudio({
            completed,
            total,
            percent,
            activeTasks,
            etaSeconds,
            etaState: etaEstimate?.etaState
          });
        },
        shouldCancel: options.isCancelled,
        onStats: (stats): void => {
          const prunedSuffix = stats.pruned > 0 ? `, ${String(stats.pruned)} expired pruned` : '';
          options.onLog(
            'info',
            `Audio scan cache: ${String(stats.cacheHits)} cached, ${String(stats.analyzed)} analyzed${prunedSuffix}.`
          );
        },
        shouldSkipItem: options.isItemSkipped,
        etaPredictor: options.etaPredictor,
        shouldCancelAudio: options.isAudioCancelled
      }
    );
  } finally {
    emitter.completeAudio();
  }
}

interface RunScanMetadataOptions {
  readonly scanned: readonly ScannedItem[];
  readonly lookupCache: Map<string, readonly MetadataCandidate[]>;
  readonly mountLookup: MountLibraryLookup;
  readonly workflow: ExecuteScanWorkflowOptions;
  readonly emitter: ParallelScanProgressEmitter;
}

async function runScanMetadataEnrichmentPhase(
  params: RunScanMetadataOptions
): Promise<ScannedItem[]> {
  const { scanned, lookupCache, mountLookup, workflow: options, emitter } = params;
  const enriched: ScannedItem[] = [];
  const reportedDiagnostics = new Set<string>();
  const metadataGuard = createApiRateLimitGuard(options.onLog, 'metadata lookup');
  emitter.updateMetadata(0, scanned.length, []);

  try {
    for (const item of scanned) {
      if (options.isCancelled()) {
        break;
      }
      if (metadataGuard.isAborted()) {
        enriched.push(item);
        continue;
      }
      emitter.updateMetadata(enriched.length, scanned.length, [
        { slot: 0, itemId: item.id, fileName: item.fileName }
      ]);

      const updatedItem = await resolveSingleItemMetadata(
        item,
        options.config,
        options.preferredLanguages,
        lookupCache,
        mountLookup,
        reportedDiagnostics,
        options.onLog,
        metadataGuard
      );
      if (options.isCancelled()) {
        break;
      }
      enriched.push(updatedItem);
      emitter.updateMetadata(
        enriched.length,
        scanned.length,
        enriched.length < scanned.length
          ? [{ slot: 0, itemId: item.id, fileName: item.fileName }]
          : []
      );
    }
  } finally {
    emitter.completeMetadata();
  }
  return enriched;
}

function deduplicateItemShadowSubtitles(
  item: ScannedItem,
  configDir: string | undefined
): ScannedItem {
  const subs = item.externalSubtitles ?? [];
  if (!configDir || subs.length === 0) {
    return item;
  }
  const filtered = deduplicateShadowSpanishSubtitles(subs, configDir);
  return filtered === subs ? item : { ...item, externalSubtitles: filtered };
}

function createStage2Semaphore(): () => Promise<() => void> {
  let active = false;
  const waiters: (() => void)[] = [];
  return async (): Promise<() => void> => {
    if (active) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
    active = true;
    let released = false;
    return (): void => {
      if (released) {
        return;
      }
      released = true;
      const next = waiters.shift();
      if (next) {
        next();
      } else {
        active = false;
      }
    };
  };
}

async function runSubtitleSyncVerificationPhase(
  items: readonly ScannedItem[],
  options: ExecuteScanWorkflowOptions,
  emitter: ParallelScanProgressEmitter
): Promise<readonly ScannedItem[]> {
  const deduped = items.map((item) =>
    deduplicateItemShadowSubtitles(item, options.config.configDir)
  );
  const shadowPrefix = options.config.configDir
    ? formatConfigSubtitlesPrefix(options.config.configDir)
    : undefined;
  const targets = deduped.filter((item) =>
    Boolean(selectActiveSpanishSubtitle(item.externalSubtitles ?? [], shadowPrefix))
  );
  if (targets.length === 0 || options.isCancelled()) {
    return deduped;
  }

  const acquireStage2Slot = createStage2Semaphore();
  const updatedById = new Map<ItemId, ScannedItem>();
  emitter.updateSubtitleSync(0, targets.length, []);

  try {
    await runTrackedSlotPool({
      items: targets,
      concurrency: SUBTITLE_SYNC_CONCURRENCY,
      describeTask: (item) => ({ fileName: item.fileName, itemId: item.id }),
      isCancelled: () => options.isCancelled(),
      runItem: async (item) => {
        if (options.isCancelled()) {
          return;
        }
        try {
          const res = await verifyItemSubtitleSync(
            item,
            options.config,
            options.scanCacheDb ?? null,
            {
              autoRepair: true,
              acquireStage2Slot
            }
          );
          updatedById.set(item.id, res.item);
        } catch (err) {
          options.onLog(
            'warn',
            `Subtitle sync verification failed for ${item.fileName}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      },
      onSnapshot: (snap) => {
        emitter.updateSubtitleSync(snap.completed, snap.total, snap.activeTasks);
      }
    });
  } finally {
    emitter.completeSubtitleSync();
  }

  return deduped.map((item) => updatedById.get(item.id) ?? item);
}

function mergePreservedCandidatesOnRescan(
  items: readonly ScannedItem[],
  previousItemsByPath: ReadonlyMap<string, ScannedItem> | undefined,
  mountLookup: MountLibraryLookup
): readonly ScannedItem[] {
  if (!previousItemsByPath || previousItemsByPath.size === 0) {
    return items;
  }
  return items.map((item) => {
    const prev = previousItemsByPath.get(normalizePosixRelativePath(item.relativePath));
    if (!prev || prev.probe.sizeBytes !== item.probe.sizeBytes || prev.candidates.length === 0) {
      return item;
    }
    const prevPool = mergeDeduplicatedCandidates(
      prev.selectedMetadata ? [prev.selectedMetadata] : [],
      prev.candidates
    );
    const merged = mergeDeduplicatedCandidates(item.candidates, prevPool).map(
      (candidate) => annotateSelectedMetadata(candidate, mountLookup, item.mediaKind) ?? candidate
    );
    const selectedMetadata = item.selectedMetadata
      ? annotateSelectedMetadata(merged[0], mountLookup, item.mediaKind)
      : item.selectedMetadata;
    return {
      ...item,
      candidates: merged,
      selectedMetadata
    };
  });
}

async function runMetadataAndSubtitlesBranch(
  rawScanned: readonly ScannedItem[],
  lookupCache: Map<string, readonly MetadataCandidate[]>,
  options: ExecuteScanWorkflowOptions,
  emitter: ParallelScanProgressEmitter
): Promise<readonly ScannedItem[]> {
  const mountLookup = await buildAllMountLibraryLookup(buildMountPathsMap(options.config));
  const enriched = await runScanMetadataEnrichmentPhase({
    scanned: rawScanned,
    lookupCache,
    mountLookup,
    workflow: options,
    emitter
  });
  if (options.isCancelled()) {
    return enriched;
  }
  const enrichedWithPreserved = mergePreservedCandidatesOnRescan(
    enriched,
    options.previousItemsByPath,
    mountLookup
  );
  const unifiedEnriched = unifyTvSeriesMetadataByTvdbId(enrichedWithPreserved, mountLookup);
  const afterAutoDownload =
    !options.isCancelled() && !options.isSubtitlesCancelled?.() && options.autoDownloadSubtitles
      ? await autoDownloadMissingSpanishSubtitles(unifiedEnriched, options, emitter)
      : unifiedEnriched;
  if (options.isCancelled()) {
    return afterAutoDownload;
  }
  return runSubtitleSyncVerificationPhase(afterAutoDownload, options, emitter);
}

export function normalizePosixRelativePath(relPath: string): string {
  return relPath.split(path.sep).join('/');
}

function hydrateAutoDownloadedSubtitles(
  item: ScannedItem,
  config: Pick<AppConfig, 'inputDir' | 'configDir'>,
  persistedAutoSubtitles?: ReadonlyMap<string, AutoDownloadedSubtitleRecord>
): readonly ExternalSubtitleFile[] {
  if (!persistedAutoSubtitles || persistedAutoSubtitles.size === 0) {
    return item.externalSubtitles;
  }
  let changed = false;
  const nextSubs = item.externalSubtitles.map((sub) => {
    const key = buildAutoSubtitleKey(config, sub);
    const record = persistedAutoSubtitles.get(
      formatAutoSubtitleCompositeKey(key.storageScope, key.relativePath)
    );
    if (!record) {
      return sub;
    }
    if (sub.downloadOrigin === 'auto' && sub.downloadedFrom === record.provider) {
      return sub;
    }
    changed = true;
    return {
      ...sub,
      downloadOrigin: 'auto' as const,
      downloadedFrom: sub.downloadedFrom ?? record.provider
    };
  });
  return changed ? nextSubs : item.externalSubtitles;
}

function preserveUserTrackSelectionsOnRescan(
  items: readonly ScannedItem[],
  config: Pick<AppConfig, 'inputDir' | 'configDir'>,
  previousItemsByPath?: ReadonlyMap<string, ScannedItem>,
  persistedTrackOverrides?: ReadonlyMap<string, ItemTrackOverride>,
  persistedAutoSubtitles?: ReadonlyMap<string, AutoDownloadedSubtitleRecord>
): { readonly items: readonly ScannedItem[]; readonly touchedPaths: readonly string[] } {
  if (
    (!previousItemsByPath || previousItemsByPath.size === 0) &&
    (!persistedTrackOverrides || persistedTrackOverrides.size === 0) &&
    (!persistedAutoSubtitles || persistedAutoSubtitles.size === 0)
  ) {
    return { items, touchedPaths: [] };
  }
  const touchedPaths: string[] = [];
  const nextItems = items.map((item) => {
    const nextExternalSubtitles = hydrateAutoDownloadedSubtitles(
      item,
      config,
      persistedAutoSubtitles
    );
    const relKey = normalizePosixRelativePath(item.relativePath);
    const prev = previousItemsByPath?.get(relKey);
    const dbOverride = persistedTrackOverrides?.get(relKey);
    const validPrev =
      prev && prev.probe.sizeBytes === item.probe.sizeBytes ? prev.trackSelection : undefined;
    const validDb =
      dbOverride && dbOverride.sizeBytes === item.probe.sizeBytes
        ? dbOverride.trackSelection
        : undefined;
    const saved = validPrev ?? validDb;
    if (!saved) {
      return nextExternalSubtitles === item.externalSubtitles
        ? item
        : { ...item, externalSubtitles: nextExternalSubtitles };
    }
    if (validDb) {
      touchedPaths.push(relKey);
    }

    let updatedTrackSelection = item.trackSelection;
    if (saved.audioFilterCustomized) {
      const merged = buildMergedTrackSelection(updatedTrackSelection, saved);
      const validInternalOrders = new Set(item.probe.subtitleStreams.map((s) => s.streamOrder));
      const validExternalNames = new Set(nextExternalSubtitles.map((s) => s.path));
      updatedTrackSelection = {
        ...merged,
        includedInternalSubtitles: saved.includedInternalSubtitles.filter((ord) =>
          validInternalOrders.has(ord)
        ),
        externalSubtitleOrder: saved.externalSubtitleOrder.filter((name) =>
          validExternalNames.has(name)
        )
      };
    } else if (saved.skipAutoSubtitles !== undefined) {
      updatedTrackSelection = {
        ...updatedTrackSelection,
        skipAutoSubtitles: saved.skipAutoSubtitles
      };
    }
    if (saved.audioNormalization) {
      updatedTrackSelection = {
        ...updatedTrackSelection,
        audioNormalization: saved.audioNormalization
      };
    }
    if (
      updatedTrackSelection === item.trackSelection &&
      nextExternalSubtitles === item.externalSubtitles
    ) {
      return item;
    }

    const baseNoExt = path.basename(item.fileName, path.extname(item.fileName));
    const tags = extractPlexTags(baseNoExt, item.probe, {
      trackSelection: updatedTrackSelection
    });
    return {
      ...item,
      externalSubtitles: nextExternalSubtitles,
      trackSelection: updatedTrackSelection,
      tags
    };
  });
  return { items: nextItems, touchedPaths };
}

export async function executeScanWorkflow(options: ExecuteScanWorkflowOptions): Promise<void> {
  const scanJobId = asJobId('scan');
  const lookupCache = new Map<string, readonly MetadataCandidate[]>();
  try {
    options.onLog('info', `Scanning ${options.config.inputDir}...`);
    const rawScanned = await scanInputDirectory(
      options.config.inputDir,
      probeMedia,
      options.isCancelled,
      {
        configDir: options.config.configDir,
        audioPreferredLanguages: options.audioPreferredLanguages,
        etaPredictor: options.etaPredictor,
        onProgress: (completed, total): void => {
          if (options.isCancelled()) {
            return;
          }
          const etaEstimate = options.etaPredictor?.getEstimate();
          options.onProgress({
            jobId: scanJobId,
            activeTasks: [],
            totalItems: total,
            completedItems: completed,
            percent:
              total > 0 ? Math.min(PERCENT_MAX, Math.round((completed / total) * PERCENT_MAX)) : 0,
            stage: 'scanning',
            stageLabel: `Probing media (${String(completed)}/${String(total)})`,
            etaSeconds: etaEstimate?.etaSeconds,
            etaState: etaEstimate?.etaState
          });
        }
      }
    );
    const { items: restoredScanned, touchedPaths } = preserveUserTrackSelectionsOnRescan(
      rawScanned,
      options.config,
      options.previousItemsByPath,
      options.persistedTrackOverrides,
      options.persistedAutoSubtitles
    );
    if (touchedPaths.length > 0) {
      options.onTouchTrackOverrides?.(touchedPaths);
    }
    if (options.isCancelled()) {
      options.onCancelledItems(restoredScanned);
      return;
    }
    if (options.etaPredictor) {
      options.onLog('info', options.etaPredictor.formatBaselineSummaryLog());
    }

    const emitter = createParallelScanProgressEmitter(scanJobId, restoredScanned.length, options);
    let audioItems: readonly ScannedItem[];
    let metadataAndSubItems: readonly ScannedItem[];
    try {
      [audioItems, metadataAndSubItems] = await Promise.all([
        runScanAudioAnalysisPhase(restoredScanned, options, emitter),
        runMetadataAndSubtitlesBranch(restoredScanned, lookupCache, options, emitter)
      ]);
    } finally {
      emitter.dispose();
    }

    if (options.isCancelled()) {
      options.onCancelledItems(
        mergeAudioAndMetadataItems(audioItems, audioItems, metadataAndSubItems)
      );
      return;
    }

    const merged = mergeAudioAndMetadataItems(restoredScanned, audioItems, metadataAndSubItems);
    await options.onCompleted(merged);
  } catch (err) {
    if (options.isCancelled()) {
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    options.onError(msg);
  }
}
