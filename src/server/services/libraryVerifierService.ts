import type { Dirent } from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  createWeightedSubStep,
  runTrackedSlotPool,
  type TrackedItemContext
} from '../../domain/concurrency.ts';
import {
  CASE_TMP_SUFFIX,
  DEFAULT_PREFERRED_LANGUAGES,
  OUTPUT_CATEGORIES,
  isActivePartialDownloadName,
  isHiddenOrTempEntryName,
  isVideoExtension
} from '../../domain/constants.ts';
import {
  buildMovieVerificationEntry,
  buildTvVerificationEntry,
  isMkvFile,
  parseLibraryRootName,
  type SeasonDirFiles
} from '../../domain/libraryVerifier.ts';
import { resolveContainedOutputPath } from '../../domain/plexFormatter.ts';
import {
  asVerifierEntryId,
  type ConflictComparison,
  type ConflictDecision,
  type EtaWorkType,
  type MediaProbeSummary,
  type MetadataCandidate,
  type MetadataLanguageCode,
  type MetadataLookupOptions,
  type OutputCategory,
  type VerifierEntry,
  type VerifierEntryId,
  type VerifierProgress,
  type VerifierRenameKind,
  type VerifierRenameStep,
  type VerifierSummary
} from '../../domain/types.ts';
import { buildMountPathsMap, type AppConfig } from '../config.ts';
import type { EtaPredictor } from './etaPredictor.ts';
import { moveTempOutputFile } from './fileMover.ts';
import { buildExistingFileConflictComparison } from './libraryCollision.ts';
import { probeMedia } from './media/ffmpegRunner.ts';
import { lookupMovieByImdbId, searchMovies } from './metadata/imdbClient.ts';
import {
  fetchEpisodeTitleMap,
  lookupSeriesByTvdbId,
  searchTvShows
} from './metadata/tvdbClient.ts';
import { type ScanCacheDb, openScanCacheDb, probeVideoWithCache } from './scanCacheDb.ts';

const VERIFIER_CONCURRENCY = 4;

function isTvCategory(category: OutputCategory): boolean {
  return category === 'tv-shows' || category === 'animated-series';
}

function stepOrder(kind: VerifierRenameKind): number {
  if (kind === 'move-to-input') {
    return 0;
  }
  if (kind === 'file') {
    return 1;
  }
  if (kind === 'season-dir') {
    return 2;
  }
  if (kind === 'root-dir') {
    return 3;
  }
  return 4;
}

export type VerifierLogCallback = (level: 'info' | 'warn' | 'error', message: string) => void;
export type VerifierProgressCallback = (progress: VerifierProgress) => void;

export interface VerifierMetadataDeps {
  readonly lookupSeriesByTvdbId?: typeof lookupSeriesByTvdbId;
  readonly searchTvShows?: typeof searchTvShows;
  readonly fetchEpisodeTitleMap?: typeof fetchEpisodeTitleMap;
  readonly lookupMovieByImdbId?: typeof lookupMovieByImdbId;
  readonly searchMovies?: typeof searchMovies;
}

export interface VerifierScanResult {
  readonly summary: VerifierSummary;
  readonly entries: readonly VerifierEntry[];
}

export interface VerifierFixFailure {
  readonly id: VerifierEntry['id'];
  readonly currentRootName: string;
  readonly error: string;
}

export interface VerifierFixResult {
  readonly fixedEntries: number;
  readonly renamedSteps: number;
  readonly renamedFiles: number;
  readonly renamedDirs: number;
  readonly movedToInput: number;
  readonly failures: readonly VerifierFixFailure[];
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

const MIN_FALLBACK_TITLE_SIMILARITY = 0.75;

function normalizeTitleTokens(title: string): string[] {
  return title
    .toLowerCase()
    .normalize('NFKD')
    .replaceAll(/[\u0300-\u036f]/g, '')
    .replaceAll(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((token): boolean => token.length > 0);
}

function isPlausibleTitleFallback(queryTitle: string, candidateTitle: string): boolean {
  const qTokens = normalizeTitleTokens(queryTitle);
  const cTokens = normalizeTitleTokens(candidateTitle);
  if (qTokens.length === 0 || cTokens.length === 0) {
    return false;
  }
  if (qTokens.join(' ') === cTokens.join(' ')) {
    return true;
  }
  const qSet = new Set(qTokens);
  const cSet = new Set(cTokens);
  let intersection = 0;
  for (const token of qSet) {
    if (cSet.has(token)) {
      intersection++;
    }
  }
  const union = new Set([...qSet, ...cSet]).size;
  return union > 0 && intersection / union >= MIN_FALLBACK_TITLE_SIMILARITY;
}

function pickBestCandidate(
  candidates: readonly MetadataCandidate[],
  preferredYear?: number
): MetadataCandidate | undefined {
  if (candidates.length === 0) {
    return undefined;
  }
  if (preferredYear !== undefined) {
    const yearMatch = candidates.find((c): boolean => c.year === preferredYear);
    if (yearMatch) {
      return yearMatch;
    }
  }
  return candidates[0];
}

async function resolvePlausibleFallback(
  searchFn: () => Promise<readonly MetadataCandidate[]>,
  resolvedTitle: string,
  parsedYear: number | undefined
): Promise<{ readonly title: string; readonly year: number | undefined }> {
  const candidates = await searchFn();
  const best = pickBestCandidate(
    candidates.filter((c) => isPlausibleTitleFallback(resolvedTitle, c.title)),
    parsedYear
  );
  if (!best) {
    return { title: resolvedTitle, year: parsedYear };
  }
  return {
    title: best.title || resolvedTitle,
    year: parsedYear ?? best.year
  };
}

async function resolveTvMetadata(
  folderName: string,
  config: AppConfig,
  deps: Required<VerifierMetadataDeps>,
  onLog?: VerifierLogCallback,
  lookupOptions?: MetadataLookupOptions
): Promise<{
  readonly resolvedTitle: string;
  readonly resolvedYear?: number;
  readonly tvdbId?: ReturnType<typeof parseLibraryRootName>['tvdbId'];
  readonly tmdbId?: ReturnType<typeof parseLibraryRootName>['tmdbId'];
  readonly edition?: string;
  readonly episodeTitles?: ReadonlyMap<string, string>;
  readonly unresolvedMetadata: boolean;
}> {
  const parsed = parseLibraryRootName(folderName);
  let resolvedTitle = parsed.cleanTitle || folderName;
  let resolvedYear = parsed.year;
  let tvdbId = parsed.tvdbId;
  const tmdbId = parsed.tmdbId;
  let unresolvedMetadata = false;

  if (tvdbId) {
    if (!resolvedYear || !parsed.cleanTitle) {
      const lookedUp = await deps.lookupSeriesByTvdbId(
        tvdbId,
        config.tvdbApiKey,
        fetch,
        lookupOptions
      );
      if (lookedUp) {
        resolvedTitle = lookedUp.title || resolvedTitle;
        resolvedYear = resolvedYear ?? lookedUp.year;
      } else if (parsed.cleanTitle) {
        const fallback = await resolvePlausibleFallback(
          () => deps.searchTvShows(resolvedTitle, config.tvdbApiKey, fetch, lookupOptions),
          resolvedTitle,
          parsed.year
        );
        resolvedTitle = fallback.title;
        resolvedYear = resolvedYear ?? fallback.year;
      }
      if (!resolvedYear) {
        unresolvedMetadata = true;
      }
    }
  } else if (!tmdbId) {
    const candidates = await deps.searchTvShows(
      resolvedTitle,
      config.tvdbApiKey,
      fetch,
      lookupOptions
    );
    const best = pickBestCandidate(candidates, parsed.year);
    if (best) {
      resolvedTitle = best.title;
      resolvedYear = resolvedYear ?? best.year;
      tvdbId = best.tvdbId;
    } else {
      unresolvedMetadata = true;
    }
  }

  let episodeTitles: ReadonlyMap<string, string> | undefined;
  if (tvdbId) {
    try {
      episodeTitles = await deps.fetchEpisodeTitleMap(
        tvdbId,
        'aired',
        config.tvdbApiKey,
        fetch,
        lookupOptions
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onLog?.('warn', `Failed to fetch episode titles for ${folderName}: ${msg}`);
    }
  }

  return {
    resolvedTitle,
    resolvedYear,
    tvdbId,
    tmdbId,
    edition: parsed.edition,
    episodeTitles,
    unresolvedMetadata
  };
}

async function resolveMovieMetadata(
  folderName: string,
  config: AppConfig,
  deps: Required<VerifierMetadataDeps>,
  lookupOptions?: MetadataLookupOptions
): Promise<{
  readonly resolvedTitle: string;
  readonly resolvedYear?: number;
  readonly imdbId?: ReturnType<typeof parseLibraryRootName>['imdbId'];
  readonly tmdbId?: ReturnType<typeof parseLibraryRootName>['tmdbId'];
  readonly edition?: string;
  readonly unresolvedMetadata: boolean;
}> {
  const parsed = parseLibraryRootName(folderName);
  let resolvedTitle = parsed.cleanTitle || folderName;
  let resolvedYear = parsed.year;
  let imdbId = parsed.imdbId;
  let tmdbId = parsed.tmdbId;
  let unresolvedMetadata = false;

  if (imdbId) {
    if (!resolvedYear || !parsed.cleanTitle) {
      const lookedUp = await deps.lookupMovieByImdbId(
        imdbId,
        config.omdbApiKey,
        fetch,
        lookupOptions
      );
      if (lookedUp) {
        resolvedTitle = lookedUp.title || resolvedTitle;
        resolvedYear = resolvedYear ?? lookedUp.year;
      } else if (parsed.cleanTitle) {
        const fallback = await resolvePlausibleFallback(
          () =>
            deps.searchMovies(resolvedTitle, parsed.year, config.omdbApiKey, fetch, lookupOptions),
          resolvedTitle,
          parsed.year
        );
        resolvedTitle = fallback.title;
        resolvedYear = resolvedYear ?? fallback.year;
      }
      if (!resolvedYear) {
        unresolvedMetadata = true;
      }
    }
  } else if (!tmdbId || !resolvedYear) {
    const candidates = await deps.searchMovies(
      resolvedTitle,
      parsed.year,
      config.omdbApiKey,
      fetch,
      lookupOptions
    );
    const best = pickBestCandidate(candidates, parsed.year);
    if (best) {
      resolvedTitle = best.title;
      resolvedYear = resolvedYear ?? best.year;
      imdbId = best.imdbId;
      tmdbId = tmdbId ?? best.tmdbId;
    } else {
      unresolvedMetadata = true;
    }
  }

  return {
    resolvedTitle,
    resolvedYear,
    imdbId,
    tmdbId,
    edition: parsed.edition,
    unresolvedMetadata
  };
}

function computePercent(completed: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round((completed / total) * 100)));
}

/** Scans all configured output libraries and returns only non-compliant entries plus full analysis counts. */
function computeEtaSeconds(
  startedAtMs: number,
  completed: number,
  total: number
): number | undefined {
  if (completed <= 0 || completed >= total) {
    return undefined;
  }
  const elapsedSeconds = (performance.now() - startedAtMs) / 1000;
  if (elapsedSeconds <= 0) {
    return undefined;
  }
  const remaining = total - completed;
  return Math.max(0, Math.round((elapsedSeconds / completed) * remaining));
}

interface DiscoveredLibrary {
  readonly category: OutputCategory;
  readonly libraryRoot: string;
  readonly rootDirs: readonly string[];
}

interface RootInspectionContext {
  readonly category: OutputCategory;
  readonly libraryRoot: string;
  readonly rootName: string;
  readonly config: AppConfig;
  readonly deps: Required<VerifierMetadataDeps>;
  readonly lookupOptions: MetadataLookupOptions;
  readonly recalculateTags: boolean;
  readonly probeDb: ScanCacheDb | undefined;
  readonly onLog?: VerifierLogCallback;
}

interface RootInspectionResult {
  readonly entry: VerifierEntry | null;
  readonly seasonFolderCount: number;
  readonly fileCount: number;
}

async function discoverVerifierLibraries(
  mountPaths: Readonly<Record<OutputCategory, string>>,
  verifierWorkType: EtaWorkType,
  etaPredictor?: EtaPredictor,
  onLog?: VerifierLogCallback
): Promise<{
  readonly discovered: readonly DiscoveredLibrary[];
  readonly totalRootFolders: number;
}> {
  const discovered: DiscoveredLibrary[] = [];
  let totalRootFolders = 0;

  for (const category of OUTPUT_CATEGORIES) {
    const libraryRoot = mountPaths[category];
    try {
      const dirents = await fs.readdir(libraryRoot, { withFileTypes: true });
      const rootDirs = dirents
        .filter((d): boolean => d.isDirectory() && !isHiddenOrTempEntryName(d.name))
        .map((d) => d.name)
        .toSorted((a, b) => a.localeCompare(b));
      discovered.push({ category, libraryRoot, rootDirs });
      totalRootFolders += rootDirs.length;
      if (etaPredictor && rootDirs.length > 0) {
        etaPredictor.reconcileStage(
          verifierWorkType,
          [{ profile: 'default', units: totalRootFolders, taskCount: totalRootFolders }],
          VERIFIER_CONCURRENCY
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onLog?.('warn', `Skipping inaccessible library ${category} (${libraryRoot}): ${msg}`);
    }
  }
  return { discovered, totalRootFolders };
}

async function inspectTvRootCompliance(
  ctx: RootInspectionContext,
  rootPath: string,
  childDirents: readonly Dirent[]
): Promise<RootInspectionResult> {
  const seasonSubdirs = childDirents
    .filter((d): boolean => d.isDirectory() && !isHiddenOrTempEntryName(d.name))
    .map((d) => d.name)
    .toSorted((a, b) => a.localeCompare(b));
  const rootFiles = childDirents
    .filter((d): boolean => d.isFile() && !isHiddenOrTempEntryName(d.name))
    .map((d) => d.name);
  let fileCount = rootFiles.length;

  const seasonDirs: SeasonDirFiles[] = [];
  for (const seasonName of seasonSubdirs) {
    const seasonPath = path.join(rootPath, seasonName);
    const seasonChildren = await fs.readdir(seasonPath, { withFileTypes: true });
    const files = seasonChildren
      .filter((d): boolean => d.isFile() && !isHiddenOrTempEntryName(d.name))
      .map((d) => d.name);
    fileCount += files.length;
    seasonDirs.push({ dirName: seasonName, files });
  }

  const meta = await resolveTvMetadata(
    ctx.rootName,
    ctx.config,
    ctx.deps,
    ctx.onLog,
    ctx.lookupOptions
  );
  const entry = buildTvVerificationEntry({
    category: ctx.category,
    currentRootName: ctx.rootName,
    resolvedTitle: meta.resolvedTitle,
    resolvedYear: meta.resolvedYear,
    tvdbId: meta.tvdbId,
    tmdbId: meta.tmdbId,
    edition: meta.edition,
    episodeTitles: meta.episodeTitles,
    seasonDirs,
    rootFiles,
    unresolvedMetadata: meta.unresolvedMetadata
  });
  return { entry, seasonFolderCount: seasonSubdirs.length, fileCount };
}

async function inspectMovieRootCompliance(
  ctx: RootInspectionContext,
  rootPath: string,
  childDirents: readonly Dirent[]
): Promise<RootInspectionResult> {
  const files = childDirents
    .filter((d): boolean => d.isFile() && !isHiddenOrTempEntryName(d.name))
    .map((d) => d.name);
  const meta = await resolveMovieMetadata(ctx.rootName, ctx.config, ctx.deps, ctx.lookupOptions);
  let probe: MediaProbeSummary | undefined;
  if (ctx.recalculateTags) {
    const firstMkv = files.find(
      (f) => isVideoExtension(path.extname(f).toLowerCase()) && isMkvFile(f)
    );
    if (firstMkv) {
      const videoPath = path.join(rootPath, firstMkv);
      try {
        const relativePath = `${ctx.category}/${ctx.rootName}/${firstMkv}`;
        probe = await probeVideoWithCache(
          ctx.probeDb,
          videoPath,
          relativePath,
          probeMedia,
          'verifier:'
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.onLog?.('warn', `FFprobe failed for ${ctx.rootName}/${firstMkv}: ${msg}`);
      }
    }
  }
  const entry = buildMovieVerificationEntry({
    category: ctx.category,
    currentRootName: ctx.rootName,
    resolvedTitle: meta.resolvedTitle,
    resolvedYear: meta.resolvedYear,
    imdbId: meta.imdbId,
    tmdbId: meta.tmdbId,
    edition: meta.edition,
    files,
    unresolvedMetadata: meta.unresolvedMetadata,
    probe,
    recalculateTags: ctx.recalculateTags
  });
  return { entry, seasonFolderCount: 0, fileCount: files.length };
}

async function inspectSingleLibraryRoot(ctx: RootInspectionContext): Promise<RootInspectionResult> {
  const rootPath = path.join(ctx.libraryRoot, ctx.rootName);
  const isTv = isTvCategory(ctx.category);
  if (await isDirectoryEmptyRecursive(rootPath)) {
    return {
      entry: {
        id: asVerifierEntryId(`${ctx.category}:${ctx.rootName}`),
        category: ctx.category,
        mediaKind: isTv ? 'tv' : 'movie',
        currentRootName: ctx.rootName,
        expectedRootName: 'Delete empty directory',
        issues: ['EMPTY_DIRECTORY'],
        steps: [{ kind: 'delete-dir', fromRelative: ctx.rootName, toRelative: '(delete)' }]
      },
      seasonFolderCount: 0,
      fileCount: 0
    };
  }
  const childDirents = await fs.readdir(rootPath, { withFileTypes: true });
  return isTv
    ? inspectTvRootCompliance(ctx, rootPath, childDirents)
    : inspectMovieRootCompliance(ctx, rootPath, childDirents);
}

export async function scanLibrariesForCompliance(
  config: AppConfig,
  onLog?: VerifierLogCallback,
  metadataDeps: VerifierMetadataDeps = {},
  onProgress?: VerifierProgressCallback,
  preferredLanguages: readonly MetadataLanguageCode[] = DEFAULT_PREFERRED_LANGUAGES,
  recalculateTags = false,
  etaPredictor?: EtaPredictor
): Promise<VerifierScanResult> {
  const deps: Required<VerifierMetadataDeps> = {
    lookupSeriesByTvdbId: metadataDeps.lookupSeriesByTvdbId ?? lookupSeriesByTvdbId,
    searchTvShows: metadataDeps.searchTvShows ?? searchTvShows,
    fetchEpisodeTitleMap: metadataDeps.fetchEpisodeTitleMap ?? fetchEpisodeTitleMap,
    lookupMovieByImdbId: metadataDeps.lookupMovieByImdbId ?? lookupMovieByImdbId,
    searchMovies: metadataDeps.searchMovies ?? searchMovies
  };

  const mountPaths = buildMountPathsMap(config);
  const verifierWorkType: EtaWorkType = recalculateTags
    ? 'verifier_scan_probe'
    : 'verifier_scan_fs';
  if (etaPredictor) {
    etaPredictor.initStageInventory(verifierWorkType, [], VERIFIER_CONCURRENCY);
    etaPredictor.setActiveStage(verifierWorkType);
  }
  const { discovered, totalRootFolders } = await discoverVerifierLibraries(
    mountPaths,
    verifierWorkType,
    etaPredictor,
    onLog
  );

  const totalLibraries = discovered.length;
  const totalUnits = totalRootFolders > 0 ? totalRootFolders : Math.max(1, totalLibraries);
  const startedAtMs = performance.now();
  if (etaPredictor) {
    onLog?.('info', etaPredictor.formatBaselineSummaryLog());
  }
  const initialEta = etaPredictor?.getEstimate();
  let completedUnits = 0;
  onProgress?.({
    completed: 0,
    total: totalUnits,
    percent: 0,
    stageLabel: 'Discovering libraries...',
    activeTasks: [],
    etaSeconds: initialEta?.etaSeconds,
    etaState: initialEta?.etaState
  });

  const allEntries: VerifierEntry[] = [];
  const reportedDiagnostics = new Set<string>();
  const lookupOptions: MetadataLookupOptions = {
    preferredLanguages,
    onLog: (level, message) => onLog?.(level, message),
    onDiagnostic: (diagnostic) => {
      const key = `${diagnostic.provider}:${diagnostic.kind}`;
      if (!reportedDiagnostics.has(key)) {
        reportedDiagnostics.add(key);
        onLog?.('error', diagnostic.message);
      }
    }
  };
  let totalSeasonFolders = 0;
  let totalFiles = 0;
  const probeDb: ScanCacheDb | undefined = recalculateTags
    ? await openScanCacheDb(config.configDir)
    : undefined;

  try {
    for (const { category, libraryRoot, rootDirs } of discovered) {
      onLog?.('info', `Scanning ${category}: ${String(rootDirs.length)} folder(s)`);

      const categoryResults = await runTrackedSlotPool({
        items: rootDirs,
        concurrency: VERIFIER_CONCURRENCY,
        describeTask: (rootName): { readonly fileName: string } => ({ fileName: rootName }),
        runItem: async (rootName): Promise<VerifierEntry | null> => {
          const taskId = `${verifierWorkType}:${category}:${rootName}`;
          etaPredictor?.startTask(taskId, verifierWorkType, 'default', 1);

          const inspected = await inspectSingleLibraryRoot({
            category,
            libraryRoot,
            rootName,
            config,
            deps,
            lookupOptions,
            recalculateTags,
            probeDb,
            onLog
          });
          totalSeasonFolders += inspected.seasonFolderCount;
          totalFiles += inspected.fileCount;

          etaPredictor?.completeTask(taskId);
          return inspected.entry;
        },
        onSnapshot: (snap): void => {
          if (totalRootFolders <= 0) {
            return;
          }
          const globalCompleted = completedUnits + snap.completed;
          const etaEstimate = etaPredictor?.getEstimate();
          onProgress?.({
            completed: globalCompleted,
            total: totalUnits,
            percent: computePercent(globalCompleted, totalUnits),
            stageLabel: category,
            activeTasks: snap.activeTasks,
            etaSeconds: etaPredictor
              ? etaEstimate?.etaSeconds
              : computeEtaSeconds(startedAtMs, globalCompleted, totalUnits),
            etaState: etaEstimate?.etaState
          });
        }
      });
      completedUnits += rootDirs.length;
      const categoryEntries = categoryResults.map((entry) => entry ?? null);

      if (totalRootFolders === 0) {
        completedUnits += 1;
        onProgress?.({
          completed: completedUnits,
          total: totalUnits,
          percent: computePercent(completedUnits, totalUnits),
          stageLabel: `Scanned ${category} (0 folders)`,
          activeTasks: []
        });
      }

      for (const entry of await annotateDestinationCollisions(
        libraryRoot,
        rootDirs,
        categoryEntries,
        category,
        probeDb,
        config.configDir,
        onLog
      )) {
        allEntries.push(entry);
      }
    }
  } finally {
    etaPredictor?.flush();
    probeDb?.close();
  }

  allEntries.sort((a, b) => {
    const catCmp = a.category.localeCompare(b.category);
    return catCmp !== 0 ? catCmp : a.currentRootName.localeCompare(b.currentRootName);
  });

  const issueCount = allEntries.length;
  const summary: VerifierSummary = {
    librariesScanned: totalLibraries,
    totalRootsAnalyzed: totalRootFolders,
    totalSeasonDirsAnalyzed: totalSeasonFolders,
    totalFilesAnalyzed: totalFiles,
    compliantRoots: Math.max(0, totalRootFolders - issueCount),
    issueCount,
    scannedAt: Temporal.Now.instant().toString()
  };

  return { summary, entries: allEntries };
}

const RM_RETRY_ATTEMPTS = 3;
const RM_RETRY_DELAY_MS = 40;

async function findFirstVideoInSubdir(
  rootDir: string,
  dirName: string
): Promise<{ readonly absPath: string; readonly relName: string } | null> {
  const subEntries = await fs.readdir(path.join(rootDir, dirName), { withFileTypes: true });
  subEntries.sort((a, b) => a.name.localeCompare(b.name));
  for (const sub of subEntries) {
    if (
      sub.isFile() &&
      !isHiddenOrTempEntryName(sub.name) &&
      isVideoExtension(path.extname(sub.name).toLowerCase())
    ) {
      return {
        absPath: path.join(rootDir, dirName, sub.name),
        relName: path.posix.join(dirName, sub.name)
      };
    }
  }
  return null;
}

async function findPrimaryVideoFile(
  rootDir: string
): Promise<{ readonly absPath: string; readonly relName: string } | null> {
  try {
    const entries = await fs.readdir(rootDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (isHiddenOrTempEntryName(entry.name)) {
        continue;
      }
      if (entry.isFile() && isVideoExtension(path.extname(entry.name).toLowerCase())) {
        return { absPath: path.join(rootDir, entry.name), relName: entry.name };
      }
    }
    const subdirEntries = entries.filter(
      (entry) => entry.isDirectory() && !isHiddenOrTempEntryName(entry.name)
    );
    const subdirMatches = await Promise.all(
      subdirEntries.map((entry) => findFirstVideoInSubdir(rootDir, entry.name))
    );
    return subdirMatches.find((match) => match !== null) ?? null;
  } catch {
    return null;
  }
}

async function buildVerifierCollisionComparison(
  libraryRoot: string,
  category: OutputCategory,
  entry: VerifierEntry,
  collisionTarget: string,
  probeDb: ScanCacheDb | undefined
): Promise<ConflictComparison<VerifierEntryId> | undefined> {
  const sourceRoot = path.join(libraryRoot, entry.currentRootName);
  const destRoot = path.join(libraryRoot, collisionTarget);
  const [sourceVideo, destVideo] = await Promise.all([
    findPrimaryVideoFile(sourceRoot),
    findPrimaryVideoFile(destRoot)
  ]);
  if (!sourceVideo || !destVideo) {
    return undefined;
  }
  try {
    const [incomingProbe, existingProbe]: readonly [MediaProbeSummary, MediaProbeSummary] =
      await Promise.all([
        probeVideoWithCache(
          probeDb,
          sourceVideo.absPath,
          path.posix.join(category, entry.currentRootName, sourceVideo.relName),
          probeMedia,
          'verifier:'
        ),
        probeVideoWithCache(
          probeDb,
          destVideo.absPath,
          path.posix.join(category, collisionTarget, destVideo.relName),
          probeMedia,
          'verifier:'
        )
      ]);
    return buildExistingFileConflictComparison({
      itemId: entry.id,
      sourceFileName: path.posix.join(entry.currentRootName, sourceVideo.relName),
      destinationPath: destVideo.absPath,
      existingPath: destVideo.absPath,
      incoming: incomingProbe,
      existing: existingProbe
    });
  } catch {
    return undefined;
  }
}

interface CollisionEvalContext {
  readonly libraryRoot: string;
  readonly category: OutputCategory;
  readonly existingByLower: ReadonlyMap<string, string>;
  readonly targetCounts: ReadonlyMap<string, number>;
  readonly configDir: string;
  readonly getProbeDb: (needDb: boolean) => Promise<ScanCacheDb | undefined>;
  readonly onLog?: VerifierLogCallback;
}

async function annotateSingleEntryCollision(
  entry: VerifierEntry,
  ctx: CollisionEvalContext
): Promise<VerifierEntry> {
  if (
    entry.issues.includes('EMPTY_DIRECTORY') ||
    entry.currentRootName === entry.expectedRootName ||
    !entry.steps.some((step) => step.kind === 'root-dir')
  ) {
    return entry;
  }
  const currentLower = entry.currentRootName.toLowerCase();
  const expectedLower = entry.expectedRootName.toLowerCase();
  const isCaseOnlyRename = currentLower === expectedLower;
  const existingMatch = ctx.existingByLower.get(expectedLower);
  const hasExistingCollision = !isCaseOnlyRename && existingMatch !== undefined;
  const hasPeerCollision = (ctx.targetCounts.get(expectedLower) ?? 0) > 1;
  if (!hasExistingCollision && !hasPeerCollision) {
    return entry;
  }
  const collisionTarget = existingMatch ?? entry.expectedRootName;
  ctx.onLog?.(
    'warn',
    `Destination collision detected in ${ctx.category}: ${entry.currentRootName} -> ${collisionTarget} already exists`
  );
  const activeDb = await ctx.getProbeDb(hasExistingCollision);
  const collisionComparison = hasExistingCollision
    ? await buildVerifierCollisionComparison(
        ctx.libraryRoot,
        ctx.category,
        entry,
        collisionTarget,
        activeDb
      )
    : undefined;
  return {
    ...entry,
    issues: [...entry.issues, 'DESTINATION_COLLISION'],
    collisionTarget,
    ...(collisionComparison ? { collisionComparison } : {})
  };
}

async function annotateDestinationCollisions(
  libraryRoot: string,
  rootDirs: readonly string[],
  categoryEntries: readonly (VerifierEntry | null)[],
  category: OutputCategory,
  probeDb: ScanCacheDb | undefined,
  configDir: string,
  onLog?: VerifierLogCallback
): Promise<VerifierEntry[]> {
  let lazyDb: ScanCacheDb | undefined;
  const existingByLower = new Map<string, string>();
  for (const dirName of rootDirs) {
    existingByLower.set(dirName.toLowerCase(), dirName);
  }

  const targetCounts = new Map<string, number>();
  for (const entry of categoryEntries) {
    if (!entry || entry.issues.includes('EMPTY_DIRECTORY')) {
      continue;
    }
    const expectedLower = entry.expectedRootName.toLowerCase();
    targetCounts.set(expectedLower, (targetCounts.get(expectedLower) ?? 0) + 1);
  }

  const ctx: CollisionEvalContext = {
    libraryRoot,
    category,
    existingByLower,
    targetCounts,
    configDir,
    onLog,
    getProbeDb: async (needDb: boolean) => {
      if (!needDb) {
        return probeDb ?? lazyDb;
      }
      if (!probeDb && !lazyDb) {
        lazyDb = await openScanCacheDb(configDir);
      }
      return probeDb ?? lazyDb;
    }
  };

  const annotated: VerifierEntry[] = [];
  try {
    for (const entry of categoryEntries) {
      if (entry) {
        annotated.push(await annotateSingleEntryCollision(entry, ctx));
      }
    }
  } finally {
    lazyDb?.close();
  }
  return annotated;
}

async function removeDirectoryRobust(dirPath: string): Promise<void> {
  for (let attempt = 1; attempt <= RM_RETRY_ATTEMPTS; attempt += 1) {
    try {
      await fs.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const isRetryable = code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY';
      if (!isRetryable || attempt === RM_RETRY_ATTEMPTS) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, RM_RETRY_DELAY_MS * attempt));
    }
  }
}

function sortStepsBottomUp(steps: readonly VerifierRenameStep[]): readonly VerifierRenameStep[] {
  return steps.toSorted((a, b): number => stepOrder(a.kind) - stepOrder(b.kind));
}

async function isDirectoryEmptyRecursive(dirPath: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (isActivePartialDownloadName(entry.name)) {
        return false;
      }
      if (isHiddenOrTempEntryName(entry.name)) {
        continue;
      }
      if (!entry.isDirectory()) {
        return false;
      }
      if (!(await isDirectoryEmptyRecursive(path.join(dirPath, entry.name)))) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function moveDirectoryContentsFallback(fromAbs: string, toAbs: string): Promise<void> {
  await fs.mkdir(toAbs, { recursive: true });
  const children = await fs.readdir(fromAbs, { withFileTypes: true });
  for (const child of children) {
    const childFrom = path.join(fromAbs, child.name);
    const childTo = path.join(toAbs, child.name);
    if (isHiddenOrTempEntryName(child.name) && !isActivePartialDownloadName(child.name)) {
      await fs.rm(childFrom, { recursive: true, force: true });
      continue;
    }
    if (child.isDirectory()) {
      if (await isDirectoryEmptyRecursive(childFrom)) {
        await removeDirectoryRobust(childFrom);
      } else {
        await renamePathStrict(childFrom, childTo);
      }
    } else {
      await fs.rename(childFrom, childTo);
    }
  }
  await removeDirectoryRobust(fromAbs);
}

async function renamePathStrict(fromAbs: string, toAbs: string): Promise<void> {
  try {
    await fs.rename(fromAbs, toAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') {
      const stats = await fs.lstat(fromAbs);
      if (stats.isDirectory()) {
        // Windows Docker bind mounts can block MoveFileEx on non-empty directories; move children safely without touching NAS ACLs.
        await moveDirectoryContentsFallback(fromAbs, toAbs);
        return;
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${detail} (Check mount write permissions or PUID/PGID ownership on the host/NAS)`,
        { cause: err }
      );
    }
    throw err;
  }
}

async function renameSingleStep(
  libraryRoot: string,
  step: VerifierRenameStep,
  onLog?: VerifierLogCallback
): Promise<boolean> {
  const fromAbs = resolveContainedOutputPath(libraryRoot, step.fromRelative);
  if (step.kind === 'delete-dir') {
    if (!(await pathExists(fromAbs))) {
      return false;
    }
    if (!(await isDirectoryEmptyRecursive(fromAbs))) {
      throw new Error(`Cannot delete non-empty directory: ${step.fromRelative}`);
    }
    await removeDirectoryRobust(fromAbs);
    onLog?.('info', `Removed empty directory (${step.kind}): ${step.fromRelative}`);
    return true;
  }

  const toAbs = resolveContainedOutputPath(libraryRoot, step.toRelative);
  if (fromAbs === toAbs) {
    return false;
  }

  if (
    step.kind !== 'file' &&
    (await pathExists(fromAbs)) &&
    (await isDirectoryEmptyRecursive(fromAbs))
  ) {
    await removeDirectoryRobust(fromAbs);
    onLog?.('info', `Removed empty directory (${step.kind}): ${step.fromRelative}`);
    return true;
  }

  const isCaseOnlyRename = fromAbs.toLowerCase() === toAbs.toLowerCase() && fromAbs !== toAbs;
  if (!isCaseOnlyRename && (await pathExists(toAbs))) {
    throw new Error(`Destination already exists: ${step.toRelative}`);
  }

  if (isCaseOnlyRename) {
    const tmpAbs = `${fromAbs}${CASE_TMP_SUFFIX}`;
    await renamePathStrict(fromAbs, tmpAbs);
    await renamePathStrict(tmpAbs, toAbs);
  } else {
    await renamePathStrict(fromAbs, toAbs);
  }

  onLog?.('info', `Renamed (${step.kind}): ${step.fromRelative} -> ${step.toRelative}`);
  return true;
}

async function findRootDirCollision(
  libraryRoot: string,
  entry: VerifierEntry
): Promise<{ readonly rootStep: VerifierRenameStep; readonly toAbs: string } | null> {
  const rootStep = entry.steps.find((s) => s.kind === 'root-dir');
  if (!rootStep) {
    return null;
  }
  const fromAbs = resolveContainedOutputPath(libraryRoot, rootStep.fromRelative);
  const toAbs = resolveContainedOutputPath(libraryRoot, rootStep.toRelative);
  const isCaseOnlyRename = fromAbs.toLowerCase() === toAbs.toLowerCase() && fromAbs !== toAbs;
  if (fromAbs !== toAbs && !isCaseOnlyRename && (await pathExists(toAbs))) {
    return { rootStep, toAbs };
  }
  return null;
}

async function assertRootDestinationAvailable(
  libraryRoot: string,
  entry: VerifierEntry
): Promise<void> {
  const collision = await findRootDirCollision(libraryRoot, entry);
  if (collision) {
    throw new Error(`Destination already exists: ${collision.rootStep.toRelative}`);
  }
}

async function assertWritableAncestor(targetDir: string): Promise<void> {
  let current = path.resolve(targetDir);
  while (!(await pathExists(current))) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  await fs.access(current, fsConstants.W_OK);
}

async function prevalidateMoveToInputSteps(
  libraryRoot: string,
  inputDir: string,
  steps: readonly VerifierRenameStep[]
): Promise<void> {
  const moveSteps = steps.filter((step) => step.kind === 'move-to-input');
  if (moveSteps.length === 0) {
    return;
  }
  await assertWritableAncestor(inputDir);
  for (const step of moveSteps) {
    resolveContainedOutputPath(libraryRoot, step.fromRelative);
    const toInInputAbs = resolveContainedOutputPath(inputDir, step.toRelative);
    if (await pathExists(toInInputAbs)) {
      throw new Error(`Input destination already exists: ${step.toRelative}`);
    }
    await assertWritableAncestor(path.dirname(toInInputAbs));
  }
}

async function moveStepToInput(
  libraryRoot: string,
  inputDir: string,
  step: VerifierRenameStep,
  onLog?: VerifierLogCallback,
  onFileProgress?: (percent: number) => void
): Promise<boolean> {
  const fromAbs = resolveContainedOutputPath(libraryRoot, step.fromRelative);
  if (!(await pathExists(fromAbs))) {
    return false;
  }
  const toInInputAbs = resolveContainedOutputPath(inputDir, step.toRelative);
  await moveTempOutputFile(fromAbs, toInInputAbs, false, onFileProgress);
  onLog?.('info', `Moved non-MKV to INPUT: ${step.fromRelative} -> ${step.toRelative}`);
  return true;
}

async function pruneEmptyAncestors(
  libraryRoot: string,
  movedFromRelatives: readonly string[],
  onLog?: VerifierLogCallback
): Promise<void> {
  const candidateDirs = new Set<string>();
  for (const rel of movedFromRelatives) {
    let dirRel = path.posix.dirname(rel);
    while (dirRel && dirRel !== '.') {
      candidateDirs.add(dirRel);
      dirRel = path.posix.dirname(dirRel);
    }
  }
  const sortedDeepestFirst = [...candidateDirs].toSorted(
    (a, b) => b.split('/').length - a.split('/').length
  );
  for (const dirRel of sortedDeepestFirst) {
    const dirAbs = resolveContainedOutputPath(libraryRoot, dirRel);
    if ((await pathExists(dirAbs)) && (await isDirectoryEmptyRecursive(dirAbs))) {
      await removeDirectoryRobust(dirAbs);
      onLog?.('info', `Removed empty output directory: ${dirRel}`);
    }
  }
}

async function applyEntrySteps(
  libraryRoot: string,
  inputDir: string,
  entry: VerifierEntry,
  onLog?: VerifierLogCallback,
  overwriteDestination = false,
  ctx?: TrackedItemContext
): Promise<{
  readonly renamedFiles: number;
  readonly renamedDirs: number;
  readonly movedToInput: number;
}> {
  await prevalidateMoveToInputSteps(libraryRoot, inputDir, entry.steps);
  if (overwriteDestination) {
    const collision = await findRootDirCollision(libraryRoot, entry);
    if (collision) {
      await removeDirectoryRobust(collision.toAbs);
      onLog?.(
        'warn',
        `Removed colliding destination directory for overwrite: ${collision.rootStep.toRelative}`
      );
    }
  }
  await assertRootDestinationAvailable(libraryRoot, entry);
  let renamedFiles = 0;
  let renamedDirs = 0;
  let movedToInput = 0;
  const movedFromRelatives: string[] = [];
  const sortedSteps = sortStepsBottomUp(entry.steps);
  const totalSteps = Math.max(1, sortedSteps.length);
  let stepIndex = 0;
  for (const step of sortedSteps) {
    if (step.kind !== 'move-to-input') {
      continue;
    }
    const currentStepIdx = stepIndex;
    stepIndex += 1;
    const baseName = path.posix.basename(step.fromRelative);
    ctx?.reportFraction(currentStepIdx / totalSteps, {
      fileName: baseName,
      stageLabel: 'Moving to INPUT',
      percent: 0
    });
    const didMove = await moveStepToInput(libraryRoot, inputDir, step, onLog, (filePercent) => {
      const subStep = createWeightedSubStep(
        currentStepIdx / totalSteps,
        (currentStepIdx + 1) / totalSteps,
        (fraction) => {
          ctx?.reportFraction(fraction, {
            fileName: baseName,
            stageLabel: 'Moving to INPUT',
            percent: filePercent
          });
        }
      );
      subStep(filePercent);
    });
    if (didMove) {
      movedToInput += 1;
      movedFromRelatives.push(step.fromRelative);
    }
  }
  if (movedFromRelatives.length > 0) {
    await pruneEmptyAncestors(libraryRoot, movedFromRelatives, onLog);
  }
  for (const step of sortedSteps) {
    if (step.kind === 'move-to-input') {
      continue;
    }
    const currentStepIdx = stepIndex;
    stepIndex += 1;
    const didRename = await renameSingleStep(libraryRoot, step, onLog);
    if (!didRename) {
      continue;
    }
    if (step.kind === 'file') {
      renamedFiles += 1;
    } else {
      renamedDirs += 1;
    }
    ctx?.reportFraction((currentStepIdx + 1) / totalSteps, {
      fileName: path.posix.basename(step.fromRelative),
      stageLabel: entry.category
    });
  }
  return { renamedFiles, renamedDirs, movedToInput };
}

/** Applies selected verification fixes using strict bottom-up rename order (`move-to-input` -> `file` -> `season-dir` -> `root-dir`). */
function getVerifierEntryStepUnits(entry: VerifierEntry): number {
  return Math.max(1, entry.steps.length);
}

/** Initializes `EtaPredictor` stage inventory for a batch of Verifier fix entries. */
export function initVerifierFixEtaStage(
  etaPredictor: EtaPredictor,
  entries: readonly VerifierEntry[]
): void {
  if (entries.length === 0) {
    return;
  }
  etaPredictor.initStageInventory(
    'verifier_fix',
    entries.map((entry) => ({
      profile: 'default',
      units: getVerifierEntryStepUnits(entry)
    })),
    1
  );
  etaPredictor.setActiveStage('verifier_fix');
}

export async function applyVerifierRenames(
  config: AppConfig,
  entries: readonly VerifierEntry[],
  onLog?: VerifierLogCallback,
  onProgress?: VerifierProgressCallback,
  conflictResolutions?: Readonly<Partial<Record<VerifierEntryId, ConflictDecision>>>,
  etaPredictor?: EtaPredictor
): Promise<VerifierFixResult> {
  const mountPaths = buildMountPathsMap(config);
  let fixedEntries = 0;
  let renamedSteps = 0;
  let renamedFiles = 0;
  let renamedDirs = 0;
  let movedToInput = 0;
  const failures: VerifierFixFailure[] = [];

  const executableEntries: VerifierEntry[] = [];
  for (const entry of entries) {
    const hasCollision = entry.issues.includes('DESTINATION_COLLISION');
    const decision = hasCollision ? conflictResolutions?.[entry.id] : undefined;
    if (hasCollision && decision === 'ignore') {
      onLog?.('info', `Skipped conflict entry (${entry.currentRootName}) per user decision.`);
      continue;
    }
    executableEntries.push(entry);
  }

  const totalSteps = executableEntries.reduce(
    (sum, entry) => sum + getVerifierEntryStepUnits(entry),
    0
  );
  const startedAtMs = performance.now();

  if (etaPredictor && executableEntries.length > 0) {
    initVerifierFixEtaStage(etaPredictor, executableEntries);
  }

  const initialEta = etaPredictor?.getEstimate();
  onProgress?.({
    completed: 0,
    total: totalSteps,
    percent: 0,
    stageLabel: 'Applying bottom-up renames...',
    activeTasks: [],
    etaSeconds: initialEta?.etaSeconds,
    etaState: initialEta?.etaState
  });

  await runTrackedSlotPool({
    items: executableEntries,
    concurrency: 1,
    describeTask: (entry) => ({
      fileName: entry.currentRootName,
      stageLabel: entry.category
    }),
    getItemUnits: getVerifierEntryStepUnits,
    runItem: async (entry, ctx): Promise<void> => {
      const hasCollision = entry.issues.includes('DESTINATION_COLLISION');
      const decision = hasCollision ? conflictResolutions?.[entry.id] : undefined;
      const libraryRoot = mountPaths[entry.category];
      const stepUnits = getVerifierEntryStepUnits(entry);
      const taskId = `verifier_fix:${entry.id}`;
      etaPredictor?.startTask(taskId, 'verifier_fix', 'default', stepUnits);

      const trackedCtx: TrackedItemContext = {
        ...ctx,
        reportFraction(fraction, taskOverride) {
          etaPredictor?.recordTaskProgress(taskId, fraction * stepUnits);
          ctx.reportFraction(fraction, taskOverride);
        }
      };

      const counts = await applyEntrySteps(
        libraryRoot,
        config.inputDir,
        entry,
        onLog,
        hasCollision && decision === 'overwrite',
        trackedCtx
      );
      etaPredictor?.completeTask(taskId);
      renamedFiles += counts.renamedFiles;
      renamedDirs += counts.renamedDirs;
      renamedSteps += counts.renamedFiles + counts.renamedDirs;
      movedToInput += counts.movedToInput;
      fixedEntries += 1;
    },
    onItemError: (entry, _idx, err): void => {
      etaPredictor?.skipTask(`verifier_fix:${entry.id}`);
      const msg = err instanceof Error ? err.message : String(err);
      onLog?.('error', `Failed to fix ${entry.currentRootName}: ${msg}`);
      failures.push({
        id: entry.id,
        currentRootName: entry.currentRootName,
        error: msg
      });
    },
    onSnapshot: (snap): void => {
      const activeStage = snap.activeTasks[0]?.stageLabel ?? 'Applying bottom-up renames...';
      const etaEstimate = etaPredictor?.getEstimate();
      onProgress?.({
        completed: snap.completedUnits,
        total: snap.totalUnits,
        percent: Math.min(100, Math.round(snap.overallFraction * 100)),
        stageLabel: activeStage,
        activeTasks: snap.activeTasks,
        etaSeconds: etaPredictor
          ? etaEstimate?.etaSeconds
          : computeEtaSeconds(startedAtMs, snap.overallFraction * snap.totalUnits, snap.totalUnits),
        etaState: etaEstimate?.etaState
      });
    }
  });

  return { fixedEntries, renamedSteps, renamedFiles, renamedDirs, movedToInput, failures };
}
