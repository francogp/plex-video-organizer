import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  OUTPUT_CATEGORIES,
  isHiddenOrTempEntryName,
  isVideoExtension
} from '../../domain/constants.ts';
import {
  IMDB_TAG_REGEX,
  SEASON_DIR_REGEX,
  TMDB_TAG_REGEX,
  TVDB_TAG_REGEX,
  YEAR_PAREN_REGEX
} from '../../domain/libraryVerifier.ts';
import {
  asImdbId,
  asTmdbId,
  asTvdbId,
  type ConflictComparison,
  type ImdbId,
  type MediaKind,
  type MediaProbeSummary,
  type MetadataCandidate,
  type MountPathsMap,
  type OutputCategory,
  type ScannedItem,
  type TmdbId,
  type TvdbId
} from '../../domain/types.ts';

export interface LibraryRootEntry {
  readonly dirName: string;
  readonly absPath: string;
  readonly tvdbId?: TvdbId;
  readonly tmdbId?: TmdbId;
  readonly imdbId?: ImdbId;
  readonly year?: number;
  readonly normalizedTitle: string;
}

const EXTRA_SUFFIX_REGEX =
  /-(trailer|behindthescenes|deleted|featurette|interview|scene|short|other)\.[^.]+$/iu;

export function normalizeTitleForCollision(rawTitle: string): string {
  return rawTitle
    .normalize('NFKD')
    .replaceAll(/[\u0300-\u036f]/gu, '')
    .replaceAll(/\{[^}]*\}/gu, ' ')
    .replaceAll(/\[[^\]]*\]/gu, ' ')
    .replaceAll(/\(\d{4}\)/gu, ' ')
    .replaceAll('&', ' and ')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, ' ')
    .trim();
}

function parseLibraryRootEntry(dirName: string, absPath: string): LibraryRootEntry {
  const tvdbMatch = TVDB_TAG_REGEX.exec(dirName);
  const tmdbMatch = TMDB_TAG_REGEX.exec(dirName);
  const imdbMatch = IMDB_TAG_REGEX.exec(dirName);
  const yearMatch = YEAR_PAREN_REGEX.exec(dirName);

  return {
    dirName,
    absPath,
    tvdbId: tvdbMatch?.[1] ? asTvdbId(tvdbMatch[1]) : undefined,
    tmdbId: tmdbMatch?.[1] ? asTmdbId(tmdbMatch[1]) : undefined,
    imdbId: imdbMatch?.[1] ? asImdbId(imdbMatch[1].toLowerCase()) : undefined,
    year: yearMatch?.[1] ? Number(yearMatch[1]) : undefined,
    normalizedTitle: normalizeTitleForCollision(dirName)
  };
}

/** Scans a category root directory once and extracts IDs and normalized titles for collision lookup. */
export async function buildLibraryRootIndex(
  libraryRoot: string
): Promise<readonly LibraryRootEntry[]> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(libraryRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const roots: LibraryRootEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || isHiddenOrTempEntryName(entry.name)) {
      continue;
    }
    roots.push(parseLibraryRootEntry(entry.name, path.join(libraryRoot, entry.name)));
  }
  return roots;
}

export function yearsAreCompatible(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) {
    return true;
  }
  return Math.abs(a - b) <= 1;
}

const TITLE_STOPWORDS: ReadonlySet<string> = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'las',
  'los',
  'una',
  'uno',
  'con',
  'por',
  'para',
  'del',
  'des',
  'les',
  'une',
  'der',
  'die',
  'das',
  'und'
]);

const MIN_PLAUSIBLE_DICE_SCORE = 0.35;
const MIN_SIGNIFICANT_TOKEN_LEN = 3;

function computeBigramDice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2);
    const prev = counts.get(bg) ?? 0;
    if (prev > 0) {
      intersection += 1;
      counts.set(bg, prev - 1);
    }
  }
  return (2 * intersection) / (a.length - 1 + (b.length - 1));
}

/** Returns true when two titles share an exact, prefix, token, or bigram-Dice match. */
export function hasPlausibleTitleMatch(parsedTitle: string, candidateTitle: string): boolean {
  const normA = normalizeTitleForCollision(parsedTitle);
  const normB = normalizeTitleForCollision(candidateTitle);
  if (!normA || !normB) {
    return false;
  }
  if (normA === normB || normA.startsWith(`${normB} `) || normB.startsWith(`${normA} `)) {
    return true;
  }
  const tokensA = new Set(
    normA.split(' ').filter((t) => t.length >= MIN_SIGNIFICANT_TOKEN_LEN && !TITLE_STOPWORDS.has(t))
  );
  if (tokensA.size > 0) {
    for (const token of normB.split(' ')) {
      if (token.length >= MIN_SIGNIFICANT_TOKEN_LEN && tokensA.has(token)) {
        return true;
      }
    }
  }
  return computeBigramDice(normA, normB) >= MIN_PLAUSIBLE_DICE_SCORE;
}

function hasConflictingExternalId(
  meta: ScannedItem['selectedMetadata'],
  entry: Pick<LibraryRootEntry, 'tvdbId' | 'tmdbId' | 'imdbId'>
): boolean {
  if (!meta) {
    return false;
  }
  if (meta.tvdbId !== undefined && entry.tvdbId !== undefined && meta.tvdbId !== entry.tvdbId) {
    return true;
  }
  if (meta.tmdbId !== undefined && entry.tmdbId !== undefined && meta.tmdbId !== entry.tmdbId) {
    return true;
  }
  if (
    meta.imdbId !== undefined &&
    entry.imdbId !== undefined &&
    meta.imdbId.toLowerCase() !== entry.imdbId
  ) {
    return true;
  }
  return false;
}

/** Finds all root folders in a library that match the item's external IDs or normalized titles. */
export function findMatchingLibraryFolders(
  item: ScannedItem,
  rootEntries: readonly LibraryRootEntry[]
): readonly LibraryRootEntry[] {
  const meta = item.selectedMetadata ?? item.candidates[0];
  const itemYear = meta?.year ?? item.parsedYear;

  const titleCandidates = new Set<string>();
  const primaryTitle = meta?.title ?? item.parsedTitle;
  if (primaryTitle) {
    const normalized = normalizeTitleForCollision(primaryTitle);
    if (normalized) {
      titleCandidates.add(normalized);
    }
  }
  if (item.parsedTitle) {
    const normalizedParsed = normalizeTitleForCollision(item.parsedTitle);
    if (normalizedParsed) {
      titleCandidates.add(normalizedParsed);
    }
  }

  const matches: LibraryRootEntry[] = [];
  for (const entry of rootEntries) {
    const idMatch =
      (meta?.tvdbId !== undefined && entry.tvdbId === meta.tvdbId) ||
      (meta?.tmdbId !== undefined && entry.tmdbId === meta.tmdbId) ||
      (meta?.imdbId !== undefined && entry.imdbId === meta.imdbId.toLowerCase());

    if (idMatch) {
      matches.push(entry);
      continue;
    }

    if (hasConflictingExternalId(meta, entry)) {
      continue;
    }

    if (
      entry.normalizedTitle.length > 0 &&
      titleCandidates.has(entry.normalizedTitle) &&
      yearsAreCompatible(itemYear, entry.year)
    ) {
      matches.push(entry);
    }
  }

  return matches;
}

function listVideoFilesInDir(entries: readonly Dirent[]): readonly Dirent[] {
  return entries.filter(
    (entry): boolean =>
      entry.isFile() &&
      !isHiddenOrTempEntryName(entry.name) &&
      isVideoExtension(path.extname(entry.name).toLowerCase())
  );
}

function matchesTvEpisodeFileName(fileName: string, item: ScannedItem): boolean {
  const ep = item.episode ?? { seasonNumber: 1, episodeStart: 1 };
  if (ep.airDate) {
    return fileName.toLowerCase().includes(ep.airDate.toLowerCase());
  }
  const episodeRegex = new RegExp(
    `(?:^|[^a-z0-9])s0*${String(ep.seasonNumber)}e0*${String(ep.episodeStart)}(?:[^0-9]|$)`,
    'iu'
  );
  return episodeRegex.test(fileName);
}

async function searchTvEpisodeInDir(dirPath: string, item: ScannedItem): Promise<string | null> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const match = listVideoFilesInDir(entries).find((entry): boolean =>
    matchesTvEpisodeFileName(entry.name, item)
  );
  return match ? path.join(dirPath, match.name) : null;
}

/** Searches a matched library root folder for an existing colliding video file. */
export async function findExistingVideoInLibraryFolder(
  item: ScannedItem,
  folderAbsPath: string
): Promise<string | null> {
  let rootEntries: Dirent[];
  try {
    rootEntries = await fs.readdir(folderAbsPath, { withFileTypes: true });
  } catch {
    return null;
  }

  if (item.mediaKind !== 'tv') {
    const mainMovie = listVideoFilesInDir(rootEntries).find(
      (entry): boolean => !EXTRA_SUFFIX_REGEX.test(entry.name)
    );
    return mainMovie ? path.join(folderAbsPath, mainMovie.name) : null;
  }

  const seasonNumber = item.episode?.seasonNumber ?? 1;
  const candidateDirs: string[] = [];

  for (const entry of rootEntries) {
    if (!entry.isDirectory() || isHiddenOrTempEntryName(entry.name)) {
      continue;
    }
    if (seasonNumber === 0 && entry.name.toLowerCase() === 'specials') {
      candidateDirs.push(path.join(folderAbsPath, entry.name));
      continue;
    }
    const seasonMatch = SEASON_DIR_REGEX.exec(entry.name);
    if (seasonMatch?.[1] && Number(seasonMatch[1]) === seasonNumber) {
      candidateDirs.push(path.join(folderAbsPath, entry.name));
    }
  }

  for (const dirPath of candidateDirs) {
    const found = await searchTvEpisodeInDir(dirPath, item);
    if (found) {
      return found;
    }
  }

  // Also check root folder in case legacy files live directly under the show directory
  const rootMatch = listVideoFilesInDir(rootEntries).find((entry): boolean =>
    matchesTvEpisodeFileName(entry.name, item)
  );
  return rootMatch ? path.join(folderAbsPath, rootMatch.name) : null;
}

export interface BuildConflictComparisonOptions<TId extends string> {
  readonly itemId: TId;
  readonly sourceFileName: string;
  readonly destinationPath: string;
  readonly existingPath: string;
  readonly displayPath?: string;
  readonly incoming: MediaProbeSummary;
  readonly existing: MediaProbeSummary;
}

/** Shared builder for existing-file ConflictComparison records across Organizer and Verifier. */
export function buildExistingFileConflictComparison<TId extends string>(
  options: BuildConflictComparisonOptions<TId>
): ConflictComparison<TId> {
  return {
    itemId: options.itemId,
    sourceFileName: options.sourceFileName,
    kind: 'existing-file',
    destinationPath: options.destinationPath,
    existingPath: options.existingPath,
    ...(options.displayPath ? { displayPath: options.displayPath } : {}),
    incoming: options.incoming,
    existing: options.existing
  };
}

const MOUNT_TIER_PROVIDER_MATCH = 0;
const MOUNT_TIER_ID_MATCH = 1;
const MOUNT_TIER_TITLE_MATCH = 2;
export const MOUNT_TIER_NONE = 3;

export type MountLibraryEntry = Omit<LibraryRootEntry, 'absPath'> & {
  readonly category: OutputCategory;
};

export interface CandidateMountMatch {
  readonly category: OutputCategory;
  readonly tier: number;
  readonly idMatched: boolean;
  readonly providerMatched: boolean;
}

export interface MountLibraryLookup {
  readonly byTvdbId: ReadonlyMap<TvdbId, readonly MountLibraryEntry[]>;
  readonly byImdbId: ReadonlyMap<ImdbId, readonly MountLibraryEntry[]>;
  readonly byTmdbId: ReadonlyMap<TmdbId, readonly MountLibraryEntry[]>;
  readonly byNormalizedTitle: ReadonlyMap<string, readonly MountLibraryEntry[]>;
}

function appendMountEntry<K>(
  map: Map<K, MountLibraryEntry[]>,
  key: K,
  entry: MountLibraryEntry
): void {
  const list = map.get(key) ?? [];
  list.push(entry);
  map.set(key, list);
}

/** Builds an O(1) lookup index of existing titles and provider IDs across all output mount libraries. */
export async function buildAllMountLibraryLookup(
  mountPaths: MountPathsMap
): Promise<MountLibraryLookup> {
  const byTvdbId = new Map<TvdbId, MountLibraryEntry[]>();
  const byImdbId = new Map<ImdbId, MountLibraryEntry[]>();
  const byTmdbId = new Map<TmdbId, MountLibraryEntry[]>();
  const byNormalizedTitle = new Map<string, MountLibraryEntry[]>();

  const perCategory = await Promise.all(
    OUTPUT_CATEGORIES.map(async (category) => ({
      category,
      roots: await buildLibraryRootIndex(mountPaths[category])
    }))
  );

  for (const { category, roots } of perCategory) {
    for (const root of roots) {
      const entry: MountLibraryEntry = {
        category,
        dirName: root.dirName,
        normalizedTitle: root.normalizedTitle,
        year: root.year,
        tvdbId: root.tvdbId,
        imdbId: root.imdbId,
        tmdbId: root.tmdbId
      };
      if (root.tvdbId) {
        appendMountEntry(byTvdbId, root.tvdbId, entry);
      }
      if (root.imdbId) {
        appendMountEntry(byImdbId, root.imdbId, entry);
      }
      if (root.tmdbId) {
        appendMountEntry(byTmdbId, root.tmdbId, entry);
      }
      if (root.normalizedTitle) {
        appendMountEntry(byNormalizedTitle, root.normalizedTitle, entry);
      }
    }
  }

  return { byTvdbId, byImdbId, byTmdbId, byNormalizedTitle };
}

export function isCategoryCompatibleWithMediaKind(
  category: OutputCategory,
  mediaKind: MediaKind
): boolean {
  const isTvCategory = category === 'tv-shows' || category === 'animated-series';
  return mediaKind === 'tv' ? isTvCategory : !isTvCategory;
}

interface MountTierFlags {
  readonly idMatched: boolean;
  readonly providerMatched: boolean;
}

function computeMountEntryTier({ idMatched, providerMatched }: MountTierFlags): number {
  if (idMatched && providerMatched) {
    return MOUNT_TIER_PROVIDER_MATCH;
  }
  return idMatched ? MOUNT_TIER_ID_MATCH : MOUNT_TIER_TITLE_MATCH;
}

/** Returns the best matching on-disk library entry only when the candidate's normalized title actually exists on disk. */
export function findCandidateMountMatch(
  candidate: MetadataCandidate,
  lookup: MountLibraryLookup,
  mediaKind: MediaKind
): CandidateMountMatch | undefined {
  const normalized = normalizeTitleForCollision(candidate.title);
  if (!normalized) {
    return undefined;
  }
  const titleHits = lookup.byNormalizedTitle.get(normalized);
  if (!titleHits || titleHits.length === 0) {
    return undefined;
  }

  const candImdb = candidate.imdbId?.toLowerCase();
  let bestMatch: CandidateMountMatch | undefined;

  for (const entry of titleHits) {
    if (
      !yearsAreCompatible(entry.year, candidate.year) ||
      hasConflictingExternalId(candidate, entry)
    ) {
      continue;
    }
    const tvdbMatched = entry.tvdbId !== undefined && candidate.tvdbId === entry.tvdbId;
    const imdbMatched =
      entry.imdbId !== undefined && candImdb !== undefined && candImdb === entry.imdbId;
    const tmdbMatched = entry.tmdbId !== undefined && candidate.tmdbId === entry.tmdbId;
    const idMatched = tvdbMatched || imdbMatched || tmdbMatched;

    if (!idMatched && !isCategoryCompatibleWithMediaKind(entry.category, mediaKind)) {
      continue;
    }

    const providerMatched =
      (tvdbMatched && candidate.source === 'tvdb') ||
      (imdbMatched && (candidate.source === 'imdb' || candidate.source === 'omdb'));
    const tier = computeMountEntryTier({ idMatched, providerMatched });
    if (!bestMatch || tier < bestMatch.tier) {
      bestMatch = {
        category: entry.category,
        tier,
        idMatched,
        providerMatched
      };
      if (tier === MOUNT_TIER_PROVIDER_MATCH) {
        break;
      }
    }
  }

  return bestMatch;
}

/** Finds all on-disk library entries that share any external ID with `candidate`. */
export function findLibraryEntriesByCandidateId(
  candidate: MetadataCandidate,
  lookup: MountLibraryLookup
): readonly MountLibraryEntry[] {
  const seen = new Set<string>();
  const entries: MountLibraryEntry[] = [];
  const candImdb = candidate.imdbId ? asImdbId(candidate.imdbId.toLowerCase()) : undefined;
  const buckets = [
    candidate.tvdbId ? lookup.byTvdbId.get(candidate.tvdbId) : undefined,
    candImdb ? lookup.byImdbId.get(candImdb) : undefined,
    candidate.tmdbId ? lookup.byTmdbId.get(candidate.tmdbId) : undefined
  ];
  for (const bucket of buckets) {
    if (!bucket) {
      continue;
    }
    for (const entry of bucket) {
      const key = `${entry.category}:${entry.dirName}`;
      if (!seen.has(key)) {
        seen.add(key);
        entries.push(entry);
      }
    }
  }
  return entries;
}
