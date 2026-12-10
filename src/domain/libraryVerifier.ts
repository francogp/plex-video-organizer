import path from 'node:path';

import {
  SUBTITLE_EXTENSION_SET,
  VIDEO_EXTENSION_SET,
  type SubtitleExtension,
  type VideoExtension
} from './constants.ts';
import {
  extractSplitPart,
  formatMovieRelativePath,
  formatTvRelativePath
} from './plexFormatter.ts';
import { extractPlexTags } from './plexTagExtractor.ts';
import {
  asImdbId,
  asTmdbId,
  asTvdbId,
  asVerifierEntryId,
  type ImdbId,
  type MediaProbeSummary,
  type OutputCategory,
  type TmdbId,
  type TvdbId,
  type VerifierEntry,
  type VerifierIssueCode,
  type VerifierRenameStep
} from './types.ts';

export const TVDB_TAG_REGEX = /\{tvdb-(\d+)\}/i;
export const IMDB_TAG_REGEX = /\{imdb-(tt\d+)\}/i;
export const TMDB_TAG_REGEX = /\{tmdb-(\d+)\}/i;
const EDITION_TAG_REGEX = /\{edition-([^}]+)\}/i;
const BRACKET_TAG_REGEX = /\[([^\]]+)\]/g;
export const YEAR_PAREN_REGEX = /\((\d{4})\)/;
export const SEASON_DIR_REGEX = /^(?:season|temporada|s)[\s._-]*(\d{1,2})$/i;
const EPISODE_CODE_REGEX =
  /(?:^|[\s._-])(?:s(\d{1,2})e(\d{1,3})(?:-?e(\d{1,3}))?|(\d{1,2})x(\d{2,3}))(?=$|[\s._-])/i;

const MIN_VALID_YEAR = 1888;
const MAX_VALID_YEAR = 2100;

export interface ParsedLibraryRoot {
  readonly rawName: string;
  readonly cleanTitle: string;
  readonly year?: number;
  readonly tvdbId?: TvdbId;
  readonly imdbId?: ImdbId;
  readonly tmdbId?: TmdbId;
  readonly edition?: string;
  readonly bracketTags: readonly string[];
}

export interface SeasonDirFiles {
  readonly dirName: string;
  readonly files: readonly string[];
}

/** Parses metadata tags, year, and clean title from a Plex library root folder name. */
export function parseLibraryRootName(folderName: string): ParsedLibraryRoot {
  const trailingExt = path.extname(folderName).toLowerCase();
  const normalizedName = VIDEO_EXTENSION_SET.has(trailingExt as VideoExtension)
    ? folderName.slice(0, -trailingExt.length).trimEnd()
    : folderName;

  const firstBracketMatch = /\[([^\]]+)\]/.exec(normalizedName);
  const firstTrailingBracketIndex =
    firstBracketMatch && firstBracketMatch.index > 0 ? firstBracketMatch.index : undefined;

  const metaStartCandidates = [
    TVDB_TAG_REGEX.exec(normalizedName)?.index,
    IMDB_TAG_REGEX.exec(normalizedName)?.index,
    TMDB_TAG_REGEX.exec(normalizedName)?.index,
    EDITION_TAG_REGEX.exec(normalizedName)?.index,
    YEAR_PAREN_REGEX.exec(normalizedName)?.index,
    firstTrailingBracketIndex
  ].filter((idx): idx is number => typeof idx === 'number');

  const metaStartIndex =
    metaStartCandidates.length > 0 ? Math.min(...metaStartCandidates) : normalizedName.length;
  const titlePart = normalizedName.slice(0, metaStartIndex);
  const metaPart = normalizedName.slice(metaStartIndex);

  const tvdbMatch = TVDB_TAG_REGEX.exec(metaPart);
  const imdbMatch = IMDB_TAG_REGEX.exec(metaPart);
  const tmdbMatch = TMDB_TAG_REGEX.exec(metaPart);
  const editionMatch = EDITION_TAG_REGEX.exec(metaPart);

  const bracketTags: string[] = [];
  let bracketMatch: RegExpExecArray | null;
  BRACKET_TAG_REGEX.lastIndex = 0;
  while ((bracketMatch = BRACKET_TAG_REGEX.exec(metaPart)) !== null) {
    const inner = bracketMatch[1]?.trim();
    if (inner) {
      for (const part of inner.split(',')) {
        const trimmed = part.trim();
        if (trimmed) {
          bracketTags.push(trimmed);
        }
      }
    }
  }

  const yearMatch = YEAR_PAREN_REGEX.exec(metaPart);
  const parsedYear = yearMatch?.[1] ? Number(yearMatch[1]) : undefined;
  const year =
    parsedYear && parsedYear >= MIN_VALID_YEAR && parsedYear <= MAX_VALID_YEAR
      ? parsedYear
      : undefined;

  const cleanTitle = titlePart.replace(/\s+/g, ' ').trim();

  return {
    rawName: folderName,
    cleanTitle,
    year,
    tvdbId: tvdbMatch?.[1] ? asTvdbId(tvdbMatch[1]) : undefined,
    imdbId: imdbMatch?.[1] ? asImdbId(imdbMatch[1]) : undefined,
    tmdbId: tmdbMatch?.[1] ? asTmdbId(tmdbMatch[1]) : undefined,
    edition: editionMatch?.[1]?.trim(),
    bracketTags
  };
}

/** Parses a season directory name (`Season 01`, `Season 1`, `S01`, `Specials`) into its season number. */
function parseSeasonDirName(dirName: string): number | null {
  if (/^specials$/i.test(dirName.trim())) {
    return 0;
  }
  const match = SEASON_DIR_REGEX.exec(dirName.trim());
  if (!match?.[1]) {
    return null;
  }
  return Number(match[1]);
}

function parseEpisodeFromFileName(
  fileName: string,
  fallbackSeason?: number
): {
  readonly seasonNumber: number;
  readonly episodeStart: number;
  readonly episodeEnd?: number;
} | null {
  const match = EPISODE_CODE_REGEX.exec(fileName);
  if (!match) {
    return null;
  }
  const seasonRaw = match[1] ?? match[4];
  const epStartRaw = match[2] ?? match[5];
  const epEndRaw = match[3];
  const seasonNumber = seasonRaw ? Number(seasonRaw) : fallbackSeason;
  const episodeStart = epStartRaw ? Number(epStartRaw) : NaN;
  if (
    seasonNumber === undefined ||
    !Number.isInteger(seasonNumber) ||
    !Number.isInteger(episodeStart)
  ) {
    return null;
  }
  const episodeEnd = epEndRaw ? Number(epEndRaw) : undefined;
  return {
    seasonNumber,
    episodeStart,
    episodeEnd: episodeEnd && episodeEnd > episodeStart ? episodeEnd : undefined
  };
}

function isVideoFile(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase() as VideoExtension;
  return VIDEO_EXTENSION_SET.has(ext);
}

/** Returns true if the filename uses the `.mkv` container extension (case-insensitive). */
export function isMkvFile(fileName: string): boolean {
  return path.extname(fileName).toLowerCase() === '.mkv';
}

function isSubtitleFile(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase() as SubtitleExtension;
  return SUBTITLE_EXTENSION_SET.has(ext);
}

/**
 * Assigns each sidecar subtitle in `allFiles` to the longest matching video stem
 * (preferring `.mkv` on equal stem lengths so `.mkv` subtitles are never stolen by non-MKV files).
 */
function assignSubtitlesToVideoStems(allFiles: readonly string[]): Map<string, string> {
  const videos = allFiles
    .filter(isVideoFile)
    .map((file) => ({
      file,
      stemLower: path.basename(file, path.extname(file)).toLowerCase(),
      isMkv: isMkvFile(file)
    }))
    .sort((a, b) => {
      const lenDiff = b.stemLower.length - a.stemLower.length;
      if (lenDiff !== 0) {
        return lenDiff;
      }
      if (a.isMkv !== b.isMkv) {
        return a.isMkv ? -1 : 1;
      }
      return a.file.localeCompare(b.file);
    });

  const ownerBySubtitle = new Map<string, string>();
  for (const file of allFiles) {
    if (!isSubtitleFile(file)) {
      continue;
    }
    const fileLower = file.toLowerCase();
    const extLower = path.extname(file).toLowerCase();
    const owner = videos.find(
      (video) =>
        fileLower === `${video.stemLower}${extLower}` || fileLower.startsWith(`${video.stemLower}.`)
    );
    if (owner) {
      ownerBySubtitle.set(file, owner.file);
    }
  }
  return ownerBySubtitle;
}

function collectNonMkvMoveSteps(params: {
  dirRel: string;
  videoFile: string;
  allFiles: readonly string[];
  ownerBySubtitle: ReadonlyMap<string, string>;
  moveSteps: VerifierRenameStep[];
  issues: Set<VerifierIssueCode>;
}): void {
  params.issues.add('NON_MKV_CONTAINER');
  const videoRel = path.posix.join(params.dirRel, params.videoFile);
  params.moveSteps.push({
    kind: 'move-to-input',
    fromRelative: videoRel,
    toRelative: videoRel
  });
  for (const file of params.allFiles) {
    if (!isSubtitleFile(file)) {
      continue;
    }
    if (params.ownerBySubtitle.get(file) === params.videoFile) {
      const subRel = path.posix.join(params.dirRel, file);
      params.moveSteps.push({
        kind: 'move-to-input',
        fromRelative: subRel,
        toRelative: subRel
      });
    }
  }
}

function swapExtension(mkvPath: string, originalExt: string): string {
  const parsed = path.posix.parse(mkvPath);
  return parsed.dir ? `${parsed.dir}/${parsed.name}${originalExt}` : `${parsed.name}${originalExt}`;
}

function collectCompanionSubtitleSteps(
  dirRelative: string,
  oldStem: string,
  newStem: string,
  allFiles: readonly string[],
  steps: VerifierRenameStep[]
): void {
  if (oldStem === newStem) {
    return;
  }
  for (const file of allFiles) {
    if (!isSubtitleFile(file)) {
      continue;
    }
    if (file === `${oldStem}${path.extname(file)}` || file.startsWith(`${oldStem}.`)) {
      const suffix = file.slice(oldStem.length);
      const expectedSub = `${newStem}${suffix}`;
      if (file !== expectedSub) {
        steps.push({
          kind: 'file',
          fromRelative: path.posix.join(dirRelative, file),
          toRelative: path.posix.join(dirRelative, expectedSub)
        });
      }
    }
  }
}

export interface TvVerifyInput {
  readonly category: OutputCategory;
  readonly currentRootName: string;
  readonly resolvedTitle: string;
  readonly resolvedYear?: number;
  readonly tvdbId?: TvdbId;
  readonly tmdbId?: TmdbId;
  readonly edition?: string;
  readonly episodeTitles?: ReadonlyMap<string, string>;
  readonly seasonDirs: readonly SeasonDirFiles[];
  readonly rootFiles?: readonly string[];
  readonly unresolvedMetadata?: boolean;
}

interface VerificationContext {
  readonly parsed: ReturnType<typeof parseLibraryRootName>;
  readonly issues: Set<VerifierIssueCode>;
  readonly fileSteps: VerifierRenameStep[];
  readonly rootDirSteps: VerifierRenameStep[];
}

function createVerificationContext(
  currentRootName: string,
  unresolvedMetadata: boolean | undefined,
  resolvedYear: number | undefined,
  hasProviderId: boolean
): VerificationContext {
  const parsed = parseLibraryRootName(currentRootName);
  const issues = new Set<VerifierIssueCode>();
  if (unresolvedMetadata) {
    issues.add('UNRESOLVED_METADATA');
  }
  if (!parsed.year && resolvedYear) {
    issues.add('MISSING_YEAR');
  }
  if (!hasProviderId) {
    issues.add('MISSING_PROVIDER_ID');
  }
  return { parsed, issues, fileSteps: [], rootDirSteps: [] };
}

function collectVideoAndCompanionSteps(params: {
  dirRel: string;
  file: string;
  formattedRelative: string;
  allFiles: readonly string[];
  fileSteps: VerifierRenameStep[];
  issues: Set<VerifierIssueCode>;
}): void {
  const ext = path.extname(params.file);
  const oldStem = path.basename(params.file, ext);
  const expectedFileWithExt = swapExtension(path.basename(params.formattedRelative), ext);
  if (params.file === expectedFileWithExt) {
    return;
  }
  params.issues.add('NON_STANDARD_FILENAME');
  params.fileSteps.push({
    kind: 'file',
    fromRelative: path.posix.join(params.dirRel, params.file),
    toRelative: path.posix.join(params.dirRel, expectedFileWithExt)
  });
  const newStem = path.basename(expectedFileWithExt, ext);
  collectCompanionSubtitleSteps(params.dirRel, oldStem, newStem, params.allFiles, params.fileSteps);
}

/** Verifies a TV show folder and generates bottom-up rename steps (`move-to-input` -> `file` -> `season-dir` -> `root-dir`). */
export function buildTvVerificationEntry(input: TvVerifyInput): VerifierEntry | null {
  const { issues, fileSteps, rootDirSteps } = createVerificationContext(
    input.currentRootName,
    input.unresolvedMetadata,
    input.resolvedYear,
    Boolean(input.tvdbId || input.tmdbId)
  );
  const moveSteps: VerifierRenameStep[] = [];
  const seasonDirSteps: VerifierRenameStep[] = [];
  let rootHasMkv = false;
  let rootHasNonMkv = false;

  const sampleRelative = formatTvRelativePath({
    showTitle: input.resolvedTitle,
    year: input.resolvedYear,
    tvdbId: input.tvdbId,
    tmdbId: input.tmdbId,
    edition: input.edition,
    episode: { seasonNumber: 1, episodeStart: 1 }
  });
  const [expectedRootName] = sampleRelative.split(path.sep);
  const targetRootName = expectedRootName || input.currentRootName;

  if (input.rootFiles && input.rootFiles.length > 0) {
    const rootSubOwners = assignSubtitlesToVideoStems(input.rootFiles);
    for (const file of input.rootFiles) {
      if (!isVideoFile(file)) {
        continue;
      }
      if (!isMkvFile(file)) {
        rootHasNonMkv = true;
        collectNonMkvMoveSteps({
          dirRel: input.currentRootName,
          videoFile: file,
          allFiles: input.rootFiles,
          ownerBySubtitle: rootSubOwners,
          moveSteps,
          issues
        });
      } else {
        rootHasMkv = true;
      }
    }
  }

  for (const season of input.seasonDirs) {
    const dirSeasonNum = parseSeasonDirName(season.dirName);
    const currentSeasonRel = path.posix.join(input.currentRootName, season.dirName);
    const seasonSubOwners = assignSubtitlesToVideoStems(season.files);
    let seasonHasMkv = false;
    let seasonHasNonMkv = false;

    for (const file of season.files) {
      if (!isVideoFile(file)) {
        continue;
      }
      if (!isMkvFile(file)) {
        seasonHasNonMkv = true;
        rootHasNonMkv = true;
        collectNonMkvMoveSteps({
          dirRel: currentSeasonRel,
          videoFile: file,
          allFiles: season.files,
          ownerBySubtitle: seasonSubOwners,
          moveSteps,
          issues
        });
        continue;
      }
      seasonHasMkv = true;
      rootHasMkv = true;
      const ext = path.extname(file);
      const oldStem = path.basename(file, ext);
      const ep = parseEpisodeFromFileName(oldStem, dirSeasonNum ?? undefined);
      if (!ep) {
        continue;
      }
      const epKey = `${String(ep.seasonNumber)}:${String(ep.episodeStart)}`;
      const episodeTitle = input.episodeTitles?.get(epKey);
      const formatted = formatTvRelativePath({
        showTitle: input.resolvedTitle,
        year: input.resolvedYear,
        tvdbId: input.tvdbId,
        tmdbId: input.tmdbId,
        edition: input.edition,
        episode: {
          seasonNumber: ep.seasonNumber,
          episodeStart: ep.episodeStart,
          episodeEnd: ep.episodeEnd,
          episodeTitle
        },
        splitPart: extractSplitPart(oldStem)
      });
      collectVideoAndCompanionSteps({
        dirRel: currentSeasonRel,
        file,
        formattedRelative: formatted,
        allFiles: season.files,
        fileSteps,
        issues
      });
    }

    const seasonAllNonMkv = seasonHasNonMkv && !seasonHasMkv;
    if (dirSeasonNum !== null && !seasonAllNonMkv) {
      const expectedSeasonDir = `Season ${String(dirSeasonNum).padStart(2, '0')}`;
      if (season.dirName !== expectedSeasonDir) {
        issues.add('NON_STANDARD_SEASON_DIR');
        seasonDirSteps.push({
          kind: 'season-dir',
          fromRelative: currentSeasonRel,
          toRelative: path.posix.join(input.currentRootName, expectedSeasonDir)
        });
      }
    }
  }

  const rootAllNonMkv = rootHasNonMkv && !rootHasMkv;
  if (input.currentRootName !== targetRootName && !rootAllNonMkv) {
    rootDirSteps.push({
      kind: 'root-dir',
      fromRelative: input.currentRootName,
      toRelative: targetRootName
    });
  }

  const steps = [...moveSteps, ...fileSteps, ...seasonDirSteps, ...rootDirSteps];
  if (steps.length === 0 && !input.unresolvedMetadata) {
    return null;
  }

  return {
    id: asVerifierEntryId(`${input.category}:${input.currentRootName}`),
    category: input.category,
    mediaKind: 'tv',
    currentRootName: input.currentRootName,
    expectedRootName: targetRootName,
    issues: [...issues],
    steps,
    providerTag: input.tvdbId
      ? `tvdb-${input.tvdbId}`
      : input.tmdbId
        ? `tmdb-${input.tmdbId}`
        : undefined,
    resolvedTitle: input.resolvedTitle,
    resolvedYear: input.resolvedYear
  };
}

export interface MovieVerifyInput {
  readonly category: OutputCategory;
  readonly currentRootName: string;
  readonly resolvedTitle: string;
  readonly resolvedYear?: number;
  readonly imdbId?: ImdbId;
  readonly tmdbId?: TmdbId;
  readonly edition?: string;
  readonly files: readonly string[];
  readonly unresolvedMetadata?: boolean;
  readonly probe?: MediaProbeSummary;
  readonly recalculateTags?: boolean;
}

/** Verifies a movie folder and generates bottom-up rename steps (`move-to-input` -> `file` -> `root-dir`). */
export function buildMovieVerificationEntry(input: MovieVerifyInput): VerifierEntry | null {
  const { parsed, issues, fileSteps, rootDirSteps } = createVerificationContext(
    input.currentRootName,
    input.unresolvedMetadata,
    input.resolvedYear,
    Boolean(input.imdbId || input.tmdbId)
  );
  const moveSteps: VerifierRenameStep[] = [];

  const videoFiles = input.files.filter(isVideoFile);
  const mkvFiles = videoFiles.filter(isMkvFile);
  const hasMkv = mkvFiles.length > 0;
  const hasNonMkv = videoFiles.some((file) => !isMkvFile(file));
  const subtitleOwners = assignSubtitlesToVideoStems(input.files);

  const shouldRecalculate = Boolean(input.recalculateTags);
  const resolveTags = (sourceName: string): readonly string[] =>
    !shouldRecalculate && parsed.bracketTags.length > 0
      ? parsed.bracketTags
      : extractPlexTags(sourceName, input.probe);
  const tags = resolveTags(mkvFiles[0] ?? videoFiles[0] ?? input.currentRootName);

  const rootFormatted = formatMovieRelativePath({
    title: input.resolvedTitle,
    year: input.resolvedYear,
    imdbId: input.imdbId,
    tmdbId: input.tmdbId,
    edition: input.edition,
    tags
  });
  const [expectedRootName] = rootFormatted.split(path.sep);
  const targetRootName = expectedRootName || input.currentRootName;

  for (const file of videoFiles) {
    if (!isMkvFile(file)) {
      collectNonMkvMoveSteps({
        dirRel: input.currentRootName,
        videoFile: file,
        allFiles: input.files,
        ownerBySubtitle: subtitleOwners,
        moveSteps,
        issues
      });
      continue;
    }
    const ext = path.extname(file);
    const oldStem = path.basename(file, ext);
    const splitPart = extractSplitPart(oldStem);
    const fileTags = resolveTags(oldStem);
    const formatted = formatMovieRelativePath({
      title: input.resolvedTitle,
      year: input.resolvedYear,
      imdbId: input.imdbId,
      tmdbId: input.tmdbId,
      edition: input.edition,
      tags: fileTags,
      splitPart
    });
    collectVideoAndCompanionSteps({
      dirRel: input.currentRootName,
      file,
      formattedRelative: formatted,
      allFiles: input.files,
      fileSteps,
      issues
    });
  }

  const allNonMkv = hasNonMkv && !hasMkv;
  if (input.currentRootName !== targetRootName && !allNonMkv) {
    rootDirSteps.push({
      kind: 'root-dir',
      fromRelative: input.currentRootName,
      toRelative: targetRootName
    });
  }

  const steps = [...moveSteps, ...fileSteps, ...rootDirSteps];
  if (steps.length === 0 && !input.unresolvedMetadata) {
    return null;
  }

  return {
    id: asVerifierEntryId(`${input.category}:${input.currentRootName}`),
    category: input.category,
    mediaKind: 'movie',
    currentRootName: input.currentRootName,
    expectedRootName: targetRootName,
    issues: [...issues],
    steps,
    providerTag: input.imdbId
      ? `imdb-${input.imdbId}`
      : input.tmdbId
        ? `tmdb-${input.tmdbId}`
        : undefined,
    resolvedTitle: input.resolvedTitle,
    resolvedYear: input.resolvedYear
  };
}
