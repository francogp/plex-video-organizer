import type { ChildProcess } from 'node:child_process';
import path from 'node:path';

import * as v from 'valibot';

import { PROGRESS_COALESCE_MS } from '../../domain/constants.ts';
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
  type ItemManualOverridePayload,
  type ItemPatch,
  type LogLevel,
  type MediaKind,
  type MetadataCandidate,
  type MetadataDiagnostic,
  type MetadataLanguageCode,
  type MetadataLookupOptions,
  type OutputCategory,
  type ScannedItem,
  type SseProgressEvent,
  type SubtitleCandidate,
  type SubtitleProviderId,
  type TvdbId,
  type UserItemOverrides
} from '../../domain/types.ts';
import { buildMountPathsMap, resolvePortableInputPath, type AppConfig } from '../config.ts';
import {
  ApiRateLimitError,
  createApiRateLimitGuard,
  formatExternalApiName,
  type ApiRateLimitGuard
} from './apiRateLimitGuard.ts';
import type { EtaPredictor } from './etaPredictor.ts';
import { runEtaTrackedPool } from './etaSlotSupervisor.ts';
import {
  buildContentIdentityKey,
  computeFastFileFingerprint,
  getNonEmptyContentHash,
  type FingerprintCache
} from './fileFingerprint.ts';
import { JobProgressCoordinator } from './jobProgressCoordinator.ts';
import {
  MOUNT_TIER_NONE,
  buildAllMountLibraryLookup,
  findCandidateMountMatch,
  findLibraryEntriesByCandidateId,
  hasPlausibleTitleMatch,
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
  type ItemManualOverride,
  type ItemTrackOverride,
  type OverrideContentHashEntry,
  type ScanCacheDb
} from './scanCacheDb.ts';
import {
  buildSiblingAnimeEpisodeMap,
  cleanTitleFromName,
  deriveItemTitleAndEpisode,
  enrichItemsWithAudioAnalysis,
  scanInputDirectory
} from './scanner.ts';
import { SubtitleProviderRegistry } from './subtitles/subtitleProviderRegistry.ts';
import {
  downloadSubtitleCandidateForItem,
  searchSpanishSubtitlesForItem
} from './subtitles/subtitleService.ts';
import {
  hydrateSkippedSubtitleSync,
  resolveSubtitleSyncEtaProfile,
  verifyItemSubtitleSync
} from './subtitles/subtitleSyncService.ts';

const PERCENT_MAX = 100;
const MS_PER_SECOND = 1000;
const SUBTITLE_DOWNLOAD_CONCURRENCY = 3;
const SUBTITLE_SYNC_CONCURRENCY = 2;
const HYDRATION_CONCURRENCY = 4;
const SCAN_DISCOVER_WEIGHT = 0.08;
const SCAN_METADATA_WEIGHT = 0.14;
const SCAN_SUBTITLES_WEIGHT = 0.14;
const SCAN_SYNC_WEIGHT = 0.19;
const SCAN_AUDIO_WEIGHT = 0.45;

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
        (mediaKind === 'tv' && a.mountMatchTier === MOUNT_TIER_NONE
          ? a.providerPriority - b.providerPriority || a.candidateMatchRank - b.candidateMatchRank
          : a.candidateMatchRank - b.candidateMatchRank || a.providerPriority - b.providerPriority)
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

function migrateCategoryForMediaKind(
  currentCategory: OutputCategory,
  nextKind: MediaKind
): OutputCategory {
  if (nextKind === 'tv') {
    return currentCategory === 'animated-movies' || currentCategory === 'animated-series'
      ? 'animated-series'
      : 'tv-shows';
  }
  return currentCategory === 'animated-series' || currentCategory === 'animated-movies'
    ? 'animated-movies'
    : 'movies';
}

function resolvePatchedCategory(
  current: ScannedItem,
  nextKind: MediaKind,
  nextMeta: MetadataCandidate | undefined,
  kindChanged: boolean,
  patch: ItemPatch
): OutputCategory {
  if (patch.category !== undefined) {
    return patch.category;
  }
  if (kindChanged) {
    const migrated = migrateCategoryForMediaKind(current.category, nextKind);
    return patch.selectedMetadata !== undefined
      ? resolveCategoryFromMetadata(nextKind, nextMeta, migrated)
      : migrated;
  }
  if (current.userOverrides?.category) {
    return current.category;
  }
  return patch.selectedMetadata !== undefined
    ? resolveCategoryFromMetadata(nextKind, nextMeta, current.category)
    : current.category;
}

async function resolvePatchedEpisodeTitle(
  nextKind: MediaKind,
  nextMeta: MetadataCandidate | undefined,
  nextEpisode: ScannedItem['episode'],
  nextOrder: EpisodeOrderMode,
  shouldEnrich: boolean,
  tvdbApiKey: string | undefined,
  prefetchedEpisodeMap?: ReadonlyMap<string, string>,
  preferredLanguages?: readonly MetadataLanguageCode[]
): Promise<ScannedItem['episode']> {
  if (nextKind !== 'tv' || !nextMeta?.tvdbId || !nextEpisode || !shouldEnrich) {
    return nextEpisode;
  }
  if (prefetchedEpisodeMap) {
    const title = prefetchedEpisodeMap.get(
      `${String(nextEpisode.seasonNumber)}:${String(nextEpisode.episodeStart)}`
    );
    return title ? { ...nextEpisode, episodeTitle: title } : nextEpisode;
  }
  try {
    return await enrichEpisodeTitle(
      nextMeta.tvdbId,
      nextOrder,
      nextEpisode,
      tvdbApiKey,
      preferredLanguages ? { preferredLanguages } : undefined
    );
  } catch {
    return nextEpisode;
  }
}

function resolvePatchedTrackAndTags(
  current: ScannedItem,
  patch: ItemPatch,
  baseNoExt: string
): { readonly trackSelection: ScannedItem['trackSelection']; readonly tags: ScannedItem['tags'] } {
  const nextTrackSelection = patch.trackSelectionTemplate
    ? buildMergedTrackSelection(current.trackSelection, patch.trackSelectionTemplate)
    : (patch.trackSelection ?? current.trackSelection);
  const trackSelection = patch.audioNormalization
    ? { ...nextTrackSelection, audioNormalization: patch.audioNormalization }
    : nextTrackSelection;
  const tags = hasTrackOverridePatch(patch)
    ? extractPlexTags(baseNoExt, current.probe, { trackSelection })
    : current.tags;
  return { trackSelection, tags };
}

function resolvePatchedUserOverrides(
  current: ScannedItem,
  patch: ItemPatch,
  kindChanged: boolean
): UserItemOverrides {
  return {
    mediaKind: kindChanged ? true : current.userOverrides?.mediaKind,
    category: patch.category !== undefined ? true : current.userOverrides?.category,
    selectedMetadata:
      patch.selectedMetadata !== undefined
        ? true
        : kindChanged
          ? false
          : current.userOverrides?.selectedMetadata
  };
}

function resolvePatchedCandidates(
  current: ScannedItem,
  patch: ItemPatch,
  kindChanged: boolean
): readonly MetadataCandidate[] {
  if (patch.candidates || patch.selectedMetadata) {
    return mergeDeduplicatedCandidates(
      patch.selectedMetadata ? [patch.selectedMetadata] : [],
      patch.candidates ?? [],
      kindChanged ? [] : current.candidates
    );
  }
  return kindChanged ? [] : current.candidates;
}

export async function applyPatchToItem(
  current: ScannedItem,
  patch: ItemPatch,
  tvdbApiKey: string | undefined,
  prefetchedEpisodeMap?: ReadonlyMap<string, string>,
  preferredLanguages?: readonly MetadataLanguageCode[],
  corroboratedEpisode?: number
): Promise<ScannedItem> {
  const nextKind = patch.mediaKind ?? current.mediaKind;
  const kindChanged = patch.mediaKind !== undefined && patch.mediaKind !== current.mediaKind;
  const baseNoExt = path.basename(current.fileName, path.extname(current.fileName));

  const derived = kindChanged
    ? deriveItemTitleAndEpisode({
        relativePath: current.relativePath ?? current.fileName,
        fileNameNoExt: baseNoExt,
        mediaKind: nextKind,
        corroboratedEpisode
      })
    : undefined;

  const nextMeta =
    patch.selectedMetadata !== undefined
      ? patch.selectedMetadata
      : kindChanged
        ? undefined
        : current.selectedMetadata;
  const nextOrder = patch.episodeOrder ?? current.episodeOrder;
  const nextEpisode = await resolvePatchedEpisodeTitle(
    nextKind,
    nextMeta,
    derived ? derived.episode : current.episode,
    nextOrder,
    patch.selectedMetadata !== undefined || patch.episodeOrder !== undefined || kindChanged,
    tvdbApiKey,
    prefetchedEpisodeMap,
    preferredLanguages
  );

  const { trackSelection, tags } = resolvePatchedTrackAndTags(current, patch, baseNoExt);

  return {
    ...current,
    mediaKind: nextKind,
    category: resolvePatchedCategory(current, nextKind, nextMeta, kindChanged, patch),
    parsedTitle: derived?.parsedTitle ?? current.parsedTitle,
    parsedYear: derived ? derived.parsedYear : current.parsedYear,
    edition: patch.edition !== undefined ? patch.edition.trim() || undefined : current.edition,
    include: patch.include ?? current.include,
    tags,
    candidates: resolvePatchedCandidates(current, patch, kindChanged),
    selectedMetadata: nextMeta,
    episodeOrder: nextOrder,
    episode: nextEpisode,
    trackSelection,
    userOverrides: resolvePatchedUserOverrides(current, patch, kindChanged)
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

  const affectedItems = items.filter((i) => idSet.has(i.id));
  const siblingEpisodes =
    patch.mediaKind === 'tv'
      ? buildSiblingAnimeEpisodeMap(
          affectedItems.map((i) => ({
            name: i.fileName,
            parentPath: path.dirname(i.sourcePath)
          }))
        )
      : undefined;

  const episodeMapsByOrder = new Map<EpisodeOrderMode, ReadonlyMap<string, string>>();
  if (patch.selectedMetadata?.tvdbId) {
    const ordersToFetch = new Set<EpisodeOrderMode>();
    for (const item of affectedItems) {
      const nextKind = patch.mediaKind ?? item.mediaKind;
      if (nextKind === 'tv' && (item.episode !== undefined || patch.mediaKind === 'tv')) {
        ordersToFetch.add(patch.episodeOrder ?? item.episodeOrder);
      }
    }
    for (const order of ordersToFetch) {
      try {
        episodeMapsByOrder.set(
          order,
          await fetchEpisodeTitleMap(patch.selectedMetadata.tvdbId, order, tvdbApiKey, fetch, {
            preferredLanguages
          })
        );
      } catch {
        // Non-fatal: continue applying patch if episode title map lookup fails.
      }
    }
  }

  let updatedCount = 0;
  const nextItems: ScannedItem[] = [];
  for (const current of items) {
    if (!idSet.has(current.id)) {
      nextItems.push(current);
      continue;
    }
    const order = patch.episodeOrder ?? current.episodeOrder;
    const prefetched = episodeMapsByOrder.get(order);
    const corroboratedEp = siblingEpisodes?.get(
      path.join(path.dirname(current.sourcePath), current.fileName)
    );
    nextItems.push(
      await applyPatchToItem(
        current,
        patch,
        tvdbApiKey,
        prefetched,
        preferredLanguages,
        corroboratedEp
      )
    );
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
    if (item.userOverrides?.selectedMetadata) {
      return {
        ...item,
        candidates: mergeDeduplicatedCandidates(
          item.selectedMetadata ? [item.selectedMetadata] : [],
          unified.candidates
        )
      };
    }
    return {
      ...item,
      selectedMetadata: unified.selected,
      candidates: unified.candidates,
      category: item.userOverrides?.category
        ? item.category
        : resolveCategoryFromMetadata(item.mediaKind, unified.selected, item.category)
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
  readonly persistedManualOverrides?: ReadonlyMap<string, ItemManualOverride>;
  readonly onTouchManualOverrides?: (relativePaths: readonly string[]) => void;
  readonly onUpsertTrackOverrides?: (
    entries: readonly Omit<ItemTrackOverride, 'updatedAt'>[]
  ) => void;
  readonly onUpsertManualOverrides?: (
    entries: readonly Omit<ItemManualOverride, 'updatedAt'>[]
  ) => void;
  readonly onBackfillOverrideContentHashes?: (entries: readonly OverrideContentHashEntry[]) => void;
  readonly persistedAutoSubtitles?: ReadonlyMap<string, AutoDownloadedSubtitleRecord>;
  readonly onRecordAutoDownloadedSubtitle?: (
    entry: Omit<AutoDownloadedSubtitleRecord, 'createdAt'>
  ) => void;
  readonly onRecordAutoDownloadedSubtitles?: (
    entries: readonly Omit<AutoDownloadedSubtitleRecord, 'createdAt'>[]
  ) => void;
  readonly scanCacheDb?: ScanCacheDb | null;
  readonly onCoordinatorCreated?: (coordinator: JobProgressCoordinator) => void;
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

function createSecondaryLookupOptions(
  lookupOptions: MetadataLookupOptions,
  onError: () => void
): MetadataLookupOptions {
  return {
    preferredLanguages: lookupOptions.preferredLanguages,
    onLog: lookupOptions.onLog,
    throwOnFailure: false,
    onDiagnostic: (diagnostic) => {
      onError();
      lookupOptions.onLog?.('warn', diagnostic.message);
    }
  };
}

interface EnrichTvAlternativesParams {
  readonly candidates: readonly MetadataCandidate[];
  readonly seed?: MetadataCandidate;
  readonly config: AppConfig;
  readonly lookupOptions: MetadataLookupOptions;
  readonly lookupCache?: Map<string, readonly MetadataCandidate[]>;
  readonly metadataGuard?: ApiRateLimitGuard;
}

interface SecondaryTvdbLookupParams {
  readonly tvdbId: TvdbId;
  readonly lookupOptions: MetadataLookupOptions;
  readonly lookupCache?: Map<string, readonly MetadataCandidate[]>;
}

async function lookupTvmazeByTvdbCached(
  params: SecondaryTvdbLookupParams
): Promise<readonly MetadataCandidate[]> {
  const { tvdbId, lookupOptions, lookupCache } = params;
  const cacheKey = `tv:tvmaze-by-tvdb:${tvdbId}`;
  const cached = lookupCache?.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  let hadError = false;
  const secondaryOptions = createSecondaryLookupOptions(lookupOptions, () => {
    hadError = true;
  });
  const res = await lookupSeriesByTvdbId(tvdbId, undefined, fetch, secondaryOptions);
  const found = res ? [res] : [];
  if (found.length > 0 || !hadError) {
    lookupCache?.set(cacheKey, found);
  }
  return found;
}

interface SecondaryOmdbLookupParams {
  readonly imdbId: NonNullable<MetadataCandidate['imdbId']>;
  readonly omdbApiKey: string;
  readonly topTvdbId?: TvdbId;
  readonly isAnimated?: boolean;
  readonly lookupOptions: MetadataLookupOptions;
  readonly lookupCache?: Map<string, readonly MetadataCandidate[]>;
}

async function lookupOmdbAlternativeCached(
  params: SecondaryOmdbLookupParams
): Promise<readonly MetadataCandidate[]> {
  const { imdbId, omdbApiKey, topTvdbId, isAnimated, lookupOptions, lookupCache } = params;
  const cacheKey = `tv:imdb-alt:${imdbId}:omdb`;
  const cached = lookupCache?.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  let hadError = false;
  const secondaryOptions = createSecondaryLookupOptions(lookupOptions, () => {
    hadError = true;
  });
  const res = await lookupMovieByImdbId(imdbId, omdbApiKey, fetch, secondaryOptions);
  const valid =
    res && res.source !== 'manual'
      ? {
          ...res,
          tvdbId: res.tvdbId ?? topTvdbId,
          isAnimated: res.isAnimated ?? isAnimated
        }
      : undefined;
  const found = valid ? [valid] : [];
  if (found.length > 0 || !hadError) {
    lookupCache?.set(cacheKey, found);
  }
  return found;
}

async function enrichTvCandidateAlternatives(
  params: EnrichTvAlternativesParams
): Promise<readonly MetadataCandidate[]> {
  const { candidates, seed, config, lookupOptions, lookupCache, metadataGuard } = params;
  if (candidates.length === 0 || metadataGuard?.isAborted()) {
    return candidates;
  }
  const primary = candidates[0];
  const topTvdbId = primary?.tvdbId ?? seed?.tvdbId;
  let topImdbId = primary?.imdbId ?? seed?.imdbId;
  const secondaryMatches: MetadataCandidate[] = [];

  if (topTvdbId && !candidates.some((c) => c.source === 'tvmaze' && c.tvdbId === topTvdbId)) {
    const found = await lookupTvmazeByTvdbCached({ tvdbId: topTvdbId, lookupOptions, lookupCache });
    secondaryMatches.push(...found);
    topImdbId ??= found.find((c) => Boolean(c.imdbId))?.imdbId;
  }

  const shouldLookupOmdb =
    !metadataGuard?.isAborted() &&
    Boolean(config.omdbApiKey) &&
    Boolean(topImdbId) &&
    !candidates.some((c) => (c.source === 'imdb' || c.source === 'omdb') && c.imdbId === topImdbId);
  if (shouldLookupOmdb && topImdbId && config.omdbApiKey) {
    const found = await lookupOmdbAlternativeCached({
      imdbId: topImdbId,
      omdbApiKey: config.omdbApiKey,
      topTvdbId,
      isAnimated: primary?.isAnimated,
      lookupOptions,
      lookupCache
    });
    secondaryMatches.push(...found);
  }

  return secondaryMatches.length > 0
    ? mergeDeduplicatedCandidates(candidates, secondaryMatches)
    : candidates;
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
    const found = await lookupTvmazeByTvdbCached({ tvdbId, lookupOptions, lookupCache });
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
      let hadError = false;
      const secondaryOptions = createSecondaryLookupOptions(lookupOptions, () => {
        hadError = true;
      });
      fallbackList = await searchTvShows(cleanQuery, undefined, fetch, secondaryOptions);
      if (fallbackList.length > 0 || !hadError) {
        lookupCache?.set(queryCacheKey, fallbackList);
      }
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
      let hadSecondaryError = false;
      if (item.mediaKind === 'movie') {
        result = await searchMovies(
          query,
          item.parsedYear,
          config.omdbApiKey,
          fetch,
          lookupOptions
        );
      } else if (config.tvdbApiKey) {
        const secondaryOptions = createSecondaryLookupOptions(lookupOptions, () => {
          hadSecondaryError = true;
        });
        const [tvPrimary, tvSecondary] = await Promise.all([
          searchTvShows(query, config.tvdbApiKey, fetch, lookupOptions),
          searchTvShows(query, undefined, fetch, secondaryOptions)
        ]);
        result = mergeDeduplicatedCandidates(tvPrimary, tvSecondary);
      } else {
        result = await searchTvShows(query, undefined, fetch, lookupOptions);
      }
      if ((result.length > 0 || itemDiagnostics.length === 0) && !hadSecondaryError) {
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
  const withAlternatives =
    item.mediaKind === 'tv'
      ? await enrichTvCandidateAlternatives({
          candidates: mergedRaw,
          seed,
          config,
          lookupOptions,
          lookupCache,
          metadataGuard
        })
      : mergedRaw;
  const enrichedRaw = await enrichCandidatesWithLibrarySecondaryLookup({
    candidates: withAlternatives,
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

function isAutoSelectableCandidate(
  candidate: MetadataCandidate | undefined,
  index: number,
  parsedTitle: string,
  parsedYear: number | undefined,
  isDirectMatch: boolean
): boolean {
  if (!candidate) {
    return false;
  }
  if (isDirectMatch || candidate.presentInLibrary) {
    return true;
  }
  if (hasPlausibleTitleMatch(parsedTitle, candidate.title)) {
    return true;
  }
  if (candidate.source === 'tvdb' || candidate.source === 'tvmaze') {
    return yearsAreCompatible(candidate.year, parsedYear);
  }
  if (candidate.source === 'imdb' || candidate.source === 'omdb') {
    return index === 0 && parsedYear !== undefined && candidate.year === parsedYear;
  }
  return false;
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
  if (item.userOverrides?.selectedMetadata && item.selectedMetadata) {
    const preservedMeta =
      annotateSelectedMetadata(item.selectedMetadata, mountLookup, item.mediaKind) ??
      item.selectedMetadata;
    const candidates = annotateAndPrioritizeCandidates(
      mergeDeduplicatedCandidates([preservedMeta], item.candidates),
      {
        mountLookup,
        mediaKind: item.mediaKind,
        parsedTitle: item.parsedTitle,
        parsedYear: item.parsedYear
      }
    );
    let episode = item.episode;
    if (!metadataGuard?.isAborted() && item.mediaKind === 'tv' && preservedMeta.tvdbId && episode) {
      episode = await enrichEpisodeTitle(
        preservedMeta.tvdbId,
        item.episodeOrder,
        episode,
        config.tvdbApiKey,
        { preferredLanguages, onLog }
      );
    }
    return {
      ...item,
      category: item.userOverrides.category
        ? item.category
        : resolveCategoryFromMetadata(item.mediaKind, preservedMeta, item.category),
      episode,
      candidates,
      selectedMetadata: preservedMeta
    };
  }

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
          candidates:
            item.mediaKind === 'tv'
              ? await enrichTvCandidateAlternatives({
                  candidates: [directMatch],
                  seed,
                  config,
                  lookupOptions,
                  lookupCache,
                  metadataGuard
                })
              : [directMatch],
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
  const autoCandidate = isAutoSelectableCandidate(
    candidates[0],
    0,
    item.parsedTitle,
    item.parsedYear,
    Boolean(directMatch)
  )
    ? candidates[0]
    : undefined;
  const selectedMetadata = annotateSelectedMetadata(autoCandidate, mountLookup, item.mediaKind);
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
    category: item.userOverrides?.category
      ? item.category
      : resolveCategoryFromMetadata(item.mediaKind, selectedMetadata, item.category),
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

function createParallelScanProgressEmitter(
  coordinator: JobProgressCoordinator,
  _totalItems: number,
  options: ExecuteScanWorkflowOptions
): ParallelScanProgressEmitter {
  return {
    updateAudio: (params): void => {
      if (options.isAudioCancelled?.()) {
        coordinator.cancelGroup('audio');
        options.etaPredictor?.clearStage('volumedetect');
        return;
      }
      coordinator.syncGroupTasks(
        'audio',
        params.activeTasks.map((t) => ({ ...t, canSkip: true, stageLabel: 'Analyzing audio' })),
        params.completed,
        params.total
      );
    },
    completeAudio: (): void => {
      if (options.isAudioCancelled?.()) {
        coordinator.cancelGroup('audio');
        options.etaPredictor?.clearStage('volumedetect');
      } else {
        coordinator.completeGroup('audio');
        options.etaPredictor?.completeWorkType('volumedetect');
      }
    },
    updateMetadata: (completed, total, activeTasks): void => {
      coordinator.syncGroupTasks(
        'metadata',
        activeTasks.map((t) => ({ ...t, canSkip: false, stageLabel: 'Fetching metadata' })),
        completed,
        total
      );
    },
    completeMetadata: (): void => {
      coordinator.completeGroup('metadata');
      if (!options.autoDownloadSubtitles || Boolean(options.isSubtitlesCancelled?.())) {
        coordinator.cancelGroup('subtitles');
      }
    },
    updateSubtitles: (completed, total, _percent, activeTasks): void => {
      if (options.isSubtitlesCancelled?.()) {
        coordinator.cancelGroup('subtitles');
        return;
      }
      coordinator.syncGroupTasks(
        'subtitles',
        activeTasks.map((t) => ({
          ...t,
          canSkip: false,
          stageLabel: 'Fetching Spanish subtitles'
        })),
        completed,
        total
      );
    },
    completeSubtitles: (): void => {
      if (options.isSubtitlesCancelled?.()) {
        coordinator.cancelGroup('subtitles');
      } else {
        coordinator.completeGroup('subtitles');
      }
    },
    updateSubtitleSync: (completed, total, activeTasks): void => {
      coordinator.syncGroupTasks(
        'sync',
        activeTasks.map((t) => ({ ...t, canSkip: false, stageLabel: 'Verifying subtitle sync' })),
        completed,
        total
      );
    },
    completeSubtitleSync: (): void => {
      coordinator.completeGroup('sync');
    },
    dispose: (): void => {
      coordinator.dispose();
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
  emitter: ParallelScanProgressEmitter,
  fingerprintCache?: FingerprintCache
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
    await runEtaTrackedPool({
      workType: 'scan_subtitles',
      items: missingIndices,
      concurrency: SUBTITLE_DOWNLOAD_CONCURRENCY,
      etaPredictor: options.etaPredictor,
      getTaskId: (idx) => `scan_subtitles:${result[idx]!.id}`,
      describeTask: (idx) => {
        const item = result[idx]!;
        return { fileName: item.fileName, itemId: item.id };
      },
      getProfile: () => 'default',
      getUnits: () => 1,
      isCancelled: () => options.isCancelled(),
      isStageCancelled: () =>
        Boolean(
          options.isSubtitlesCancelled?.() ||
          allExhaustedNotified ||
          !registry.hasAnyAvailableProvider()
        ),
      run: async (idx, _ctx, reportProgress) => {
        if (isLoopStopped()) {
          return { result: undefined, excluded: true };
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
            return { result: undefined };
          }
          if (isLoopStopped()) {
            return { result: undefined, excluded: true };
          }
          const SCAN_SUBTITLE_MIDPOINT_PERCENT = 50;
          reportProgress({ fraction: 0.5, percent: SCAN_SUBTITLE_MIDPOINT_PERCENT });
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
              return { result: undefined, excluded: true };
            }
            result[idx] = { ...item, subtitleStatus: { status: 'not_found' } };
            return { result: undefined };
          }
          // Invalidate any fingerprint cached before overwriting an existing path.
          fingerprintCache?.delete(resolved.downloaded.path);
          const subFp = await computeFastFileFingerprint(
            resolved.downloaded.path,
            fingerprintCache
          );
          const subContentHash = getNonEmptyContentHash(subFp);
          options.onRecordAutoDownloadedSubtitle?.({
            ...buildAutoSubtitleKey(options.config, resolved.downloaded),
            itemRelativePath: normalizePosixRelativePath(item.relativePath),
            provider: resolved.candidate.provider,
            ...(subContentHash ? { subContentHash } : {})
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
          return { result: undefined };
        } catch (err) {
          if (err instanceof Error && err instanceof ApiRateLimitError) {
            if (!registry.hasAnyAvailableProvider()) {
              const parsedProvider = v.safeParse(SubtitleProviderIdSchema, err.provider);
              if (parsedProvider.success) {
                notifyAllExhausted(parsedProvider.output, err.message);
              }
            }
            result[idx] = { ...item, subtitleStatus: { status: 'failed', message: err.message } };
            return { result: undefined };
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
  emitter: ParallelScanProgressEmitter,
  fingerprintCache?: FingerprintCache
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
        shouldCancelAudio: options.isAudioCancelled,
        fingerprintCache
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
    await runEtaTrackedPool({
      workType: 'scan_metadata',
      items: scanned,
      concurrency: 1,
      etaPredictor: options.etaPredictor,
      getTaskId: (item) => `scan_metadata:${item.id}`,
      describeTask: (item) => ({ itemId: item.id, fileName: item.fileName }),
      getProfile: () => 'default',
      getUnits: () => 1,
      isCancelled: () => options.isCancelled(),
      run: async (item) => {
        if (options.isCancelled()) {
          return { result: undefined, excluded: true };
        }
        if (metadataGuard.isAborted()) {
          enriched.push(item);
          return { result: undefined, excluded: true };
        }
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
          return { result: undefined, excluded: true };
        }
        enriched.push(updatedItem);
        return { result: undefined };
      },
      onSnapshot: (snap): void => {
        emitter.updateMetadata(snap.completed, snap.total, snap.activeTasks);
      }
    });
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
  emitter: ParallelScanProgressEmitter,
  fingerprintCache?: FingerprintCache
): Promise<readonly ScannedItem[]> {
  const deduped = items.map((item) =>
    deduplicateItemShadowSubtitles(item, options.config.configDir)
  );
  const shadowPrefix = options.config.configDir
    ? formatConfigSubtitlesPrefix(options.config.configDir)
    : undefined;
  const candidateTargets = deduped.filter((item) =>
    Boolean(selectActiveSpanishSubtitle(item.externalSubtitles ?? [], shadowPrefix))
  );
  if (candidateTargets.length === 0 || options.isCancelled()) {
    return deduped;
  }

  const updatedById = new Map<ItemId, ScannedItem>();
  const targets: ScannedItem[] = [];
  for (const item of candidateTargets) {
    if (options.isCancelled()) {
      return deduped;
    }
    try {
      const skipped = await hydrateSkippedSubtitleSync(
        item,
        options.config,
        options.scanCacheDb ?? null,
        fingerprintCache
      );
      if (skipped) {
        updatedById.set(item.id, skipped.item);
        continue;
      }
    } catch {
      // Fall back to queued verification if pre-hydration stat fails.
    }
    targets.push(item);
  }
  if (targets.length === 0 || options.isCancelled()) {
    return deduped.map((item) => updatedById.get(item.id) ?? item);
  }

  const acquireStage2Slot = createStage2Semaphore();
  emitter.updateSubtitleSync(0, targets.length, []);

  try {
    await runEtaTrackedPool({
      workType: 'scan_subtitle_sync',
      items: targets,
      concurrency: SUBTITLE_SYNC_CONCURRENCY,
      etaPredictor: options.etaPredictor,
      getTaskId: (item) => `scan_subtitle_sync:${item.id}`,
      describeTask: (item) => ({ fileName: item.fileName, itemId: item.id }),
      getProfile: resolveSubtitleSyncEtaProfile,
      getUnits: (item) => Math.max(1, item.probe.durationSeconds),
      getContext: (item) => ({ mediaDurationSec: Math.max(1, item.probe.durationSeconds) }),
      isCancelled: () => options.isCancelled(),
      run: async (item, _ctx, reportProgress) => {
        if (options.isCancelled()) {
          return { result: undefined, excluded: true };
        }
        try {
          const res = await verifyItemSubtitleSync(
            item,
            options.config,
            options.scanCacheDb ?? null,
            {
              autoRepair: true,
              onLog: options.onLog,
              acquireStage2Slot,
              fingerprintCache,
              onProgress: (p): void => {
                reportProgress({
                  fraction: p.percent / PERCENT_MAX,
                  percent: p.percent,
                  etaSeconds: p.etaSeconds,
                  outTimeSec: p.outTimeSec,
                  speed: p.speed
                });
              }
            }
          );
          updatedById.set(item.id, res.item);
        } catch (err) {
          options.onLog(
            'warn',
            `Subtitle sync verification failed for ${item.fileName}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        return { result: undefined };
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
  mountLookup: MountLibraryLookup,
  prevByContent?: ReadonlyMap<string, ScannedItem>
): readonly ScannedItem[] {
  if (
    (!previousItemsByPath || previousItemsByPath.size === 0) &&
    (!prevByContent || prevByContent.size === 0)
  ) {
    return items;
  }
  return items.map((item) => {
    const relKey = normalizePosixRelativePath(item.relativePath);
    const byPath = previousItemsByPath?.get(relKey);
    const byContent =
      !byPath && item.contentHash && item.probe.sizeBytes > 0
        ? prevByContent?.get(buildContentIdentityKey(item.contentHash, item.probe.sizeBytes))
        : undefined;
    const prev = byPath ?? byContent;
    if (
      !prev ||
      prev.probe.sizeBytes !== item.probe.sizeBytes ||
      (prev.mediaKind !== undefined && prev.mediaKind !== item.mediaKind) ||
      prev.candidates.length === 0
    ) {
      return item;
    }
    const prevPool = mergeDeduplicatedCandidates(
      prev.selectedMetadata ? [prev.selectedMetadata] : [],
      prev.candidates
    );
    const merged = (
      item.userOverrides?.selectedMetadata && item.selectedMetadata
        ? mergeDeduplicatedCandidates([item.selectedMetadata], item.candidates, prevPool)
        : mergeDeduplicatedCandidates(item.candidates, prevPool)
    ).map(
      (candidate) => annotateSelectedMetadata(candidate, mountLookup, item.mediaKind) ?? candidate
    );
    const selectedMetadata = item.selectedMetadata
      ? annotateSelectedMetadata(item.selectedMetadata, mountLookup, item.mediaKind)
      : undefined;
    return {
      ...item,
      candidates: merged,
      selectedMetadata
    };
  });
}

interface MetadataAndSubtitlesBranchParams {
  readonly rawScanned: readonly ScannedItem[];
  readonly lookupCache: Map<string, readonly MetadataCandidate[]>;
  readonly options: ExecuteScanWorkflowOptions;
  readonly emitter: ParallelScanProgressEmitter;
  readonly fingerprintCache?: FingerprintCache;
  readonly prevByContent?: ReadonlyMap<string, ScannedItem>;
}

async function runMetadataAndSubtitlesBranch(
  params: MetadataAndSubtitlesBranchParams
): Promise<readonly ScannedItem[]> {
  const { rawScanned, lookupCache, options, emitter, fingerprintCache, prevByContent } = params;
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
    mountLookup,
    prevByContent
  );
  const unifiedEnriched = unifyTvSeriesMetadataByTvdbId(enrichedWithPreserved, mountLookup);
  const afterAutoDownload =
    !options.isCancelled() && !options.isSubtitlesCancelled?.() && options.autoDownloadSubtitles
      ? await autoDownloadMissingSpanishSubtitles(
          unifiedEnriched,
          options,
          emitter,
          fingerprintCache
        )
      : unifiedEnriched;
  if (options.isCancelled()) {
    return afterAutoDownload;
  }
  return runSubtitleSyncVerificationPhase(afterAutoDownload, options, emitter, fingerprintCache);
}

export function normalizePosixRelativePath(relPath: string): string {
  return relPath.split(path.sep).join('/');
}

async function resolveAutoSubDiskPath(
  config: AppConfig,
  sub: ExternalSubtitleFile,
  key: AutoDownloadedSubtitleKey
): Promise<string> {
  if (key.storageScope === 'config') {
    return path.join(config.configDir, 'subtitles', path.basename(key.relativePath));
  }
  try {
    return await resolvePortableInputPath(config, sub.path, key.relativePath);
  } catch {
    return sub.path;
  }
}

interface HydrateAutoSubtitlesParams {
  readonly item: ScannedItem;
  readonly config: AppConfig;
  readonly persistedAutoSubtitles: ReadonlyMap<string, AutoDownloadedSubtitleRecord> | undefined;
  readonly autoByContent: ReadonlyMap<string, AutoDownloadedSubtitleRecord>;
  readonly fingerprintCache?: FingerprintCache;
  readonly pendingAutoSubRecords: Omit<AutoDownloadedSubtitleRecord, 'createdAt'>[];
}

async function hydrateAutoDownloadedSubtitles(
  params: HydrateAutoSubtitlesParams
): Promise<readonly ExternalSubtitleFile[]> {
  const {
    item,
    config,
    persistedAutoSubtitles,
    autoByContent,
    fingerprintCache,
    pendingAutoSubRecords
  } = params;
  if (!persistedAutoSubtitles || persistedAutoSubtitles.size === 0) {
    return item.externalSubtitles;
  }
  let changed = false;
  const itemRelPosix = normalizePosixRelativePath(item.relativePath);
  const nextSubs: ExternalSubtitleFile[] = [];
  const appendWithProvenance = (sub: ExternalSubtitleFile, provider: SubtitleProviderId): void => {
    if (sub.downloadOrigin === 'auto' && sub.downloadedFrom === provider) {
      nextSubs.push(sub);
    } else {
      changed = true;
      nextSubs.push({
        ...sub,
        downloadOrigin: 'auto',
        downloadedFrom: sub.downloadedFrom ?? provider
      });
    }
  };
  const fingerprintSub = async (
    sub: ExternalSubtitleFile,
    key: AutoDownloadedSubtitleKey
  ): Promise<string | undefined> => {
    const diskPath = await resolveAutoSubDiskPath(config, sub, key);
    const subFp = await computeFastFileFingerprint(diskPath, fingerprintCache);
    return getNonEmptyContentHash(subFp);
  };
  for (const sub of item.externalSubtitles) {
    const key = buildAutoSubtitleKey(config, sub);
    const exactRecord = persistedAutoSubtitles.get(
      formatAutoSubtitleCompositeKey(key.storageScope, key.relativePath)
    );
    if (exactRecord) {
      if (!exactRecord.subContentHash) {
        const subContentHash = await fingerprintSub(sub, key);
        if (subContentHash) {
          pendingAutoSubRecords.push({
            storageScope: exactRecord.storageScope,
            relativePath: exactRecord.relativePath,
            itemRelativePath: exactRecord.itemRelativePath,
            provider: exactRecord.provider,
            subContentHash
          });
        }
      }
      appendWithProvenance(sub, exactRecord.provider);
      continue;
    }
    if (autoByContent.size === 0) {
      nextSubs.push(sub);
      continue;
    }
    const subContentHash = await fingerprintSub(sub, key);
    const byContent = subContentHash ? autoByContent.get(subContentHash) : undefined;
    if (!byContent || !subContentHash) {
      nextSubs.push(sub);
      continue;
    }
    pendingAutoSubRecords.push({
      storageScope: key.storageScope,
      relativePath: key.relativePath,
      itemRelativePath: itemRelPosix,
      provider: byContent.provider,
      subContentHash
    });
    appendWithProvenance(sub, byContent.provider);
  }
  return changed ? nextSubs : item.externalSubtitles;
}

function mergeRestoredExternalSubtitleOrder(
  savedOrder: readonly string[],
  validExternalNames: ReadonlySet<string>
): readonly string[] {
  const kept = savedOrder.filter((name) => validExternalNames.has(name));
  const keptSet = new Set(kept);
  const appended: string[] = [];
  for (const name of validExternalNames) {
    if (!keptSet.has(name)) {
      appended.push(name);
    }
  }
  return [...kept, ...appended];
}

export function buildItemManualOverridePayload(item: ScannedItem): ItemManualOverridePayload {
  return {
    mediaKind: item.mediaKind,
    category: item.category,
    selectedMetadata: item.selectedMetadata ?? null,
    candidates: [...item.candidates],
    edition: item.edition ?? null,
    episodeOrder: item.episodeOrder,
    include: item.include,
    userOverrides: item.userOverrides
  };
}

function buildManualOverrideFromItem(item: ScannedItem): ItemManualOverridePayload | null {
  const overrides = item.userOverrides;
  if (!overrides?.mediaKind && !overrides?.category && !overrides?.selectedMetadata) {
    return null;
  }
  return buildItemManualOverridePayload(item);
}

function restoreManualItemOverrides(
  item: ScannedItem,
  baseNoExt: string,
  validPrevManual: ScannedItem | undefined,
  validDbManual: ItemManualOverridePayload | undefined,
  corroboratedEpisode?: number
): ScannedItem {
  const manualSource: ItemManualOverridePayload | null = validPrevManual
    ? (buildManualOverrideFromItem(validPrevManual) ?? {
        edition: validPrevManual.edition ?? null,
        episodeOrder: validPrevManual.episodeOrder,
        include: validPrevManual.include
      })
    : (validDbManual ?? null);

  if (!manualSource) {
    return item;
  }
  const restoredKind = manualSource.mediaKind ?? item.mediaKind;
  let restoredTitle = item.parsedTitle;
  let restoredYear = item.parsedYear;
  let restoredEpisode = item.episode;
  if (restoredKind !== item.mediaKind) {
    const derived = deriveItemTitleAndEpisode({
      relativePath: item.relativePath,
      fileNameNoExt: baseNoExt,
      mediaKind: restoredKind,
      corroboratedEpisode
    });
    restoredTitle = derived.parsedTitle;
    restoredYear = derived.parsedYear;
    restoredEpisode = derived.episode;
  }
  return {
    ...item,
    mediaKind: restoredKind,
    category: manualSource.category ?? item.category,
    parsedTitle: restoredTitle,
    parsedYear: restoredYear,
    episode: restoredEpisode,
    edition:
      manualSource.edition !== undefined ? (manualSource.edition ?? undefined) : item.edition,
    episodeOrder: manualSource.episodeOrder ?? item.episodeOrder,
    include: manualSource.include ?? item.include,
    selectedMetadata:
      manualSource.selectedMetadata !== undefined
        ? (manualSource.selectedMetadata ?? undefined)
        : item.selectedMetadata,
    candidates: manualSource.candidates ?? item.candidates,
    userOverrides: manualSource.userOverrides ?? item.userOverrides
  };
}

function applySavedTrackAndSubtitleSelection(
  baseTrackSelection: ScannedItem['trackSelection'],
  saved: ScannedItem['trackSelection'],
  nextExternalSubtitles: readonly ExternalSubtitleFile[],
  probeSubtitleStreams: ScannedItem['probe']['subtitleStreams']
): ScannedItem['trackSelection'] {
  const validInternalOrders = new Set(probeSubtitleStreams.map((s) => s.streamOrder));
  const validExternalNames = new Set(nextExternalSubtitles.map((s) => s.path));
  const restoredInternalSubtitles = saved.includedInternalSubtitles.filter((ord) =>
    validInternalOrders.has(ord)
  );
  const restoredExternalOrder = mergeRestoredExternalSubtitleOrder(
    saved.externalSubtitleOrder,
    validExternalNames
  );

  let updated = baseTrackSelection;
  if (saved.audioFilterCustomized) {
    const merged = buildMergedTrackSelection(updated, saved);
    updated = {
      ...merged,
      subtitlesCustomized: saved.subtitlesCustomized ?? merged.subtitlesCustomized,
      includedInternalSubtitles: restoredInternalSubtitles,
      externalSubtitleOrder: restoredExternalOrder
    };
  } else if (saved.subtitlesCustomized) {
    updated = {
      ...updated,
      subtitleMergeMode: saved.subtitleMergeMode,
      subtitlesCustomized: true,
      includedInternalSubtitles: restoredInternalSubtitles,
      externalSubtitleOrder: restoredExternalOrder,
      skipAutoSubtitles: saved.skipAutoSubtitles ?? updated.skipAutoSubtitles
    };
  } else if (saved.skipAutoSubtitles !== undefined) {
    updated = {
      ...updated,
      skipAutoSubtitles: saved.skipAutoSubtitles
    };
  }
  if (saved.audioNormalization) {
    updated = {
      ...updated,
      audioNormalization: saved.audioNormalization
    };
  }
  return updated;
}

function buildPrevItemsByContent(
  previousItemsByPath?: ReadonlyMap<string, ScannedItem>
): Map<string, ScannedItem> {
  const out = new Map<string, ScannedItem>();
  if (!previousItemsByPath) {
    return out;
  }
  for (const prev of previousItemsByPath.values()) {
    if (prev.contentHash && prev.probe.sizeBytes > 0) {
      out.set(buildContentIdentityKey(prev.contentHash, prev.probe.sizeBytes), prev);
    }
  }
  return out;
}

function buildOverridesByContent<
  T extends {
    readonly contentHash?: string;
    readonly sizeBytes: number;
    readonly updatedAt: number;
  }
>(overrides?: ReadonlyMap<string, T>): Map<string, T> {
  const out = new Map<string, T>();
  if (!overrides) {
    return out;
  }
  for (const entry of overrides.values()) {
    if (!entry.contentHash || entry.sizeBytes <= 0) {
      continue;
    }
    const key = buildContentIdentityKey(entry.contentHash, entry.sizeBytes);
    const current = out.get(key);
    if (!current || entry.updatedAt > current.updatedAt) {
      out.set(key, entry);
    }
  }
  return out;
}

function buildAutoSubtitlesByContent(
  records?: ReadonlyMap<string, AutoDownloadedSubtitleRecord>
): Map<string, AutoDownloadedSubtitleRecord> {
  const out = new Map<string, AutoDownloadedSubtitleRecord>();
  if (!records) {
    return out;
  }
  for (const rec of records.values()) {
    if (!rec.subContentHash) {
      continue;
    }
    const current = out.get(rec.subContentHash);
    if (!current || rec.createdAt > current.createdAt) {
      out.set(rec.subContentHash, rec);
    }
  }
  return out;
}

interface PreserveRescanSelectionsParams {
  readonly items: readonly ScannedItem[];
  readonly config: AppConfig;
  readonly previousItemsByPath: ReadonlyMap<string, ScannedItem> | undefined;
  readonly persistedTrackOverrides: ReadonlyMap<string, ItemTrackOverride> | undefined;
  readonly persistedAutoSubtitles: ReadonlyMap<string, AutoDownloadedSubtitleRecord> | undefined;
  readonly persistedManualOverrides: ReadonlyMap<string, ItemManualOverride> | undefined;
  readonly prevByContent: ReadonlyMap<string, ScannedItem>;
  readonly fingerprintCache: FingerprintCache | undefined;
  readonly callbacks: Pick<
    ExecuteScanWorkflowOptions,
    | 'onUpsertTrackOverrides'
    | 'onUpsertManualOverrides'
    | 'onBackfillOverrideContentHashes'
    | 'onRecordAutoDownloadedSubtitles'
  >;
}

async function preserveUserTrackSelectionsOnRescan(
  params: PreserveRescanSelectionsParams
): Promise<{
  readonly items: readonly ScannedItem[];
  readonly touchedPaths: readonly string[];
  readonly touchedManualPaths: readonly string[];
}> {
  const {
    items,
    config,
    previousItemsByPath,
    persistedTrackOverrides,
    persistedAutoSubtitles,
    persistedManualOverrides,
    prevByContent,
    fingerprintCache,
    callbacks
  } = params;
  if (
    (!previousItemsByPath || previousItemsByPath.size === 0) &&
    (!persistedTrackOverrides || persistedTrackOverrides.size === 0) &&
    (!persistedAutoSubtitles || persistedAutoSubtitles.size === 0) &&
    (!persistedManualOverrides || persistedManualOverrides.size === 0)
  ) {
    return { items, touchedPaths: [], touchedManualPaths: [] };
  }
  const touchedPaths: string[] = [];
  const touchedManualPaths: string[] = [];
  const trackByContent = buildOverridesByContent(persistedTrackOverrides);
  const manualByContent = buildOverridesByContent(persistedManualOverrides);
  const autoByContent = buildAutoSubtitlesByContent(persistedAutoSubtitles);
  const rekeyedTrackOverrides: Omit<ItemTrackOverride, 'updatedAt'>[] = [];
  const rekeyedManualOverrides: Omit<ItemManualOverride, 'updatedAt'>[] = [];
  const pendingOverrideBackfills: OverrideContentHashEntry[] = [];
  const pendingAutoSubRecords: Omit<AutoDownloadedSubtitleRecord, 'createdAt'>[] = [];
  const siblingEpisodes = buildSiblingAnimeEpisodeMap(
    items.map((i) => ({
      name: i.fileName,
      parentPath: path.dirname(i.sourcePath)
    }))
  );
  const nextItems = Array.from<ScannedItem>({ length: items.length });
  let nextIndex = 0;
  const workerCount = Math.min(HYDRATION_CONCURRENCY, items.length);
  const resolveDbOverride = <
    T extends { readonly sizeBytes: number; readonly contentHash?: string }
  >(
    item: ScannedItem,
    relKey: string,
    contentKey: string | undefined,
    exactMap: ReadonlyMap<string, T> | undefined,
    contentMap: ReadonlyMap<string, T>
  ): { readonly exact?: T; readonly valid?: T; readonly needsBackfill: boolean } => {
    const exact = exactMap?.get(relKey);
    const matched = exact ?? (contentKey ? contentMap.get(contentKey) : undefined);
    const valid = matched && matched.sizeBytes === item.probe.sizeBytes ? matched : undefined;
    const needsBackfill = Boolean(valid && exact && !exact.contentHash);
    return { exact, valid, needsBackfill };
  };
  const processItem = async (item: ScannedItem): Promise<ScannedItem> => {
    const nextExternalSubtitles = await hydrateAutoDownloadedSubtitles({
      item,
      config,
      persistedAutoSubtitles,
      autoByContent,
      fingerprintCache,
      pendingAutoSubRecords
    });
    const relKey = normalizePosixRelativePath(item.relativePath);
    const hasHash = Boolean(item.contentHash && item.probe.sizeBytes > 0);
    const contentKey =
      hasHash && item.contentHash
        ? buildContentIdentityKey(item.contentHash, item.probe.sizeBytes)
        : undefined;
    const prev =
      previousItemsByPath?.get(relKey) ?? (contentKey ? prevByContent.get(contentKey) : undefined);
    const validPrevManual =
      prev && prev.probe.sizeBytes === item.probe.sizeBytes ? prev : undefined;

    const track = resolveDbOverride(
      item,
      relKey,
      contentKey,
      persistedTrackOverrides,
      trackByContent
    );
    if (track.valid) {
      if (track.exact) {
        touchedPaths.push(relKey);
      } else if (hasHash && item.contentHash) {
        rekeyedTrackOverrides.push({
          relativePath: relKey,
          sizeBytes: item.probe.sizeBytes,
          trackSelection: track.valid.trackSelection,
          contentHash: item.contentHash
        });
      }
    }

    const manual = resolveDbOverride(
      item,
      relKey,
      contentKey,
      persistedManualOverrides,
      manualByContent
    );
    if (manual.valid) {
      if (manual.exact) {
        touchedManualPaths.push(relKey);
      } else if (hasHash && item.contentHash) {
        rekeyedManualOverrides.push({
          relativePath: relKey,
          sizeBytes: item.probe.sizeBytes,
          payload: manual.valid.payload,
          contentHash: item.contentHash
        });
      }
    }
    if ((track.needsBackfill || manual.needsBackfill) && hasHash && item.contentHash) {
      pendingOverrideBackfills.push({ relativePath: relKey, contentHash: item.contentHash });
    }

    const saved = validPrevManual?.trackSelection ?? track.valid?.trackSelection;
    const updatedTrackSelection = saved
      ? applySavedTrackAndSubtitleSelection(
          item.trackSelection,
          saved,
          nextExternalSubtitles,
          item.probe.subtitleStreams
        )
      : item.trackSelection;

    const baseNoExt = path.basename(item.fileName, path.extname(item.fileName));
    const tags =
      updatedTrackSelection === item.trackSelection
        ? item.tags
        : extractPlexTags(baseNoExt, item.probe, { trackSelection: updatedTrackSelection });
    const nextItem: ScannedItem =
      updatedTrackSelection === item.trackSelection &&
      nextExternalSubtitles === item.externalSubtitles
        ? item
        : {
            ...item,
            externalSubtitles: nextExternalSubtitles,
            trackSelection: updatedTrackSelection,
            tags
          };

    const corroboratedEp = siblingEpisodes.get(
      path.join(path.dirname(item.sourcePath), item.fileName)
    );
    return restoreManualItemOverrides(
      nextItem,
      baseNoExt,
      validPrevManual,
      manual.valid?.payload,
      corroboratedEp
    );
  };
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        nextItems[currentIndex] = await processItem(items[currentIndex]!);
      }
    })
  );
  if (rekeyedTrackOverrides.length > 0) {
    callbacks.onUpsertTrackOverrides?.(rekeyedTrackOverrides);
  }
  if (rekeyedManualOverrides.length > 0) {
    callbacks.onUpsertManualOverrides?.(rekeyedManualOverrides);
  }
  if (pendingOverrideBackfills.length > 0) {
    callbacks.onBackfillOverrideContentHashes?.(pendingOverrideBackfills);
  }
  if (pendingAutoSubRecords.length > 0) {
    callbacks.onRecordAutoDownloadedSubtitles?.(pendingAutoSubRecords);
  }
  return { items: nextItems, touchedPaths, touchedManualPaths };
}

export async function executeScanWorkflow(options: ExecuteScanWorkflowOptions): Promise<void> {
  const scanJobId = asJobId('scan');
  const lookupCache = new Map<string, readonly MetadataCandidate[]>();
  const fingerprintCache: FingerprintCache = new Map();
  const coordinator = new JobProgressCoordinator((snap) => {
    if (options.isCancelled()) {
      return;
    }
    const etaEstimate = options.etaPredictor?.getEstimate();
    const activeIds = new Set(snap.activeGroups.map((g) => g.groupId));
    options.onProgress({
      jobId: scanJobId,
      activeTasks: snap.activeTasks,
      totalItems: snap.totalItems,
      completedItems: snap.completedItems,
      percent: snap.overallPercent,
      stage: 'scanning',
      stageLabel: snap.stageLabel,
      etaSeconds: etaEstimate?.etaSeconds,
      etaState: etaEstimate?.etaState,
      audioAnalysisActive: activeIds.has('audio') && !options.isAudioCancelled?.(),
      subtitlesDownloadActive: activeIds.has('subtitles') && !options.isSubtitlesCancelled?.(),
      subtitleSyncActive: activeIds.has('sync'),
      activeGroups: snap.activeGroups
    });
  }, PROGRESS_COALESCE_MS);
  coordinator.registerGroup({
    groupId: 'discover',
    badgeKey: 'probe',
    label: 'Probing media',
    totalItems: 0,
    weight: SCAN_DISCOVER_WEIGHT,
    active: true
  });
  coordinator.registerGroup({
    groupId: 'metadata',
    badgeKey: 'meta',
    label: 'Fetching metadata',
    totalItems: 0,
    weight: SCAN_METADATA_WEIGHT
  });
  if (options.autoDownloadSubtitles) {
    coordinator.registerGroup({
      groupId: 'subtitles',
      badgeKey: 'subs',
      label: 'Fetching Spanish subtitles',
      totalItems: 0,
      weight: SCAN_SUBTITLES_WEIGHT
    });
  }
  coordinator.registerGroup({
    groupId: 'sync',
    badgeKey: 'sync',
    label: 'Verifying subtitle sync',
    totalItems: 0,
    weight: SCAN_SYNC_WEIGHT
  });
  coordinator.registerGroup({
    groupId: 'audio',
    badgeKey: 'audio',
    label: 'Analyzing audio',
    totalItems: 0,
    weight: SCAN_AUDIO_WEIGHT
  });
  options.onCoordinatorCreated?.(coordinator);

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
        fingerprintCache,
        onProgress: (completed, total): void => {
          if (options.isCancelled()) {
            return;
          }
          coordinator.updateGroupCount('discover', completed, total);
        }
      }
    );
    coordinator.completeGroup('discover');
    const prevByContent = buildPrevItemsByContent(options.previousItemsByPath);
    const {
      items: restoredScanned,
      touchedPaths,
      touchedManualPaths
    } = await preserveUserTrackSelectionsOnRescan({
      items: rawScanned,
      config: options.config,
      previousItemsByPath: options.previousItemsByPath,
      persistedTrackOverrides: options.persistedTrackOverrides,
      persistedAutoSubtitles: options.persistedAutoSubtitles,
      persistedManualOverrides: options.persistedManualOverrides,
      prevByContent,
      fingerprintCache,
      callbacks: options
    });
    if (touchedPaths.length > 0) {
      options.onTouchTrackOverrides?.(touchedPaths);
    }
    if (touchedManualPaths.length > 0) {
      options.onTouchManualOverrides?.(touchedManualPaths);
    }
    if (options.isCancelled()) {
      options.onCancelledItems(restoredScanned);
      return;
    }
    if (options.etaPredictor) {
      options.onLog('info', options.etaPredictor.formatBaselineSummaryLog());
    }

    const emitter = createParallelScanProgressEmitter(coordinator, restoredScanned.length, options);
    const [audioItems, metadataAndSubItems] = await Promise.all([
      runScanAudioAnalysisPhase(restoredScanned, options, emitter, fingerprintCache),
      runMetadataAndSubtitlesBranch({
        rawScanned: restoredScanned,
        lookupCache,
        options,
        emitter,
        fingerprintCache,
        prevByContent
      })
    ]);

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
  } finally {
    coordinator.dispose();
  }
}
