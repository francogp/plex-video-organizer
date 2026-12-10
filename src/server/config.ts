import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as v from 'valibot';

import {
  DEFAULT_APP_PORT,
  DEFAULT_DEV_CLIENT_PORT,
  DEFAULT_PGID,
  DEFAULT_PUID
} from '../domain/constants.ts';
import type { MountPathsMap } from '../domain/types.ts';

const BYTES_PER_GIB = 1024 ** 3;
const HOST_HASH_HEX_LENGTH = 16;
const SERVER_TAG_HASH_LENGTH = 8;
const SERVER_TAG_MAX_LENGTH = 16;
const HW_PREFIX_LENGTH = 3;

const PortSchema = v.pipe(
  v.optional(v.string()),
  v.transform((val) => {
    const parsed = Number(val);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  })
);

const EnvSchema = v.object({
  SERVER_ID: v.optional(v.string()),
  APP_PORT: PortSchema,
  DEV_CLIENT_PORT: PortSchema,
  PUID: PortSchema,
  PGID: PortSchema,
  CONFIG_DIR: v.optional(v.string()),
  HOST_CONFIG_DIR: v.optional(v.string()),
  MEDIA_ROOT: v.optional(v.string()),
  HOST_MEDIA_ROOT: v.optional(v.string()),
  INPUT_DIR: v.optional(v.string()),
  INPUT_SUBDIR: v.optional(v.string()),
  BACKUP_DIR: v.optional(v.string()),
  BACKUP_SUBDIR: v.optional(v.string()),
  OUTPUT_MOVIES_DIR: v.optional(v.string()),
  OUTPUT_MOVIES_SUBDIR: v.optional(v.string()),
  OUTPUT_ANIMATED_MOVIES_DIR: v.optional(v.string()),
  OUTPUT_ANIMATED_MOVIES_SUBDIR: v.optional(v.string()),
  OUTPUT_TV_SHOWS_DIR: v.optional(v.string()),
  OUTPUT_TV_SHOWS_SUBDIR: v.optional(v.string()),
  OUTPUT_ANIMATED_SERIES_DIR: v.optional(v.string()),
  OUTPUT_ANIMATED_SERIES_SUBDIR: v.optional(v.string()),
  OMDB_API_KEY: v.optional(v.string()),
  TVDB_API_KEY: v.optional(v.string()),
  OPENSUBTITLES_API_KEY: v.optional(v.string()),
  OPENSUBTITLES_USERNAME: v.optional(v.string()),
  OPENSUBTITLES_PASSWORD: v.optional(v.string()),
  SUBDL_API_KEY: v.optional(v.string())
});

export interface AppConfig {
  readonly serverId?: string;
  readonly appPort: number;
  readonly devClientPort: number;
  readonly puid: number;
  readonly pgid: number;
  readonly configDir: string;
  readonly hostConfigDir?: string;
  readonly hostMediaRoot?: string;
  readonly inputDir: string;
  readonly backupDir: string;
  readonly outputMoviesDir: string;
  readonly outputAnimatedMoviesDir: string;
  readonly outputTvShowsDir: string;
  readonly outputAnimatedSeriesDir: string;
  readonly omdbApiKey?: string;
  readonly tvdbApiKey?: string;
  readonly openSubtitlesApiKey?: string;
  readonly openSubtitlesUsername?: string;
  readonly openSubtitlesPassword?: string;
  readonly subdlApiKey?: string;
}

function resolveMediaSubdir(
  mediaRoot: string,
  rawSubdir: string | undefined,
  defaultSubdir: string
): string {
  const cleaned = (rawSubdir?.trim() || defaultSubdir).replace(/^[/\\]+/, '');
  const segments = cleaned.split(/[/\\]+/).filter(Boolean);
  if (segments.includes('..')) {
    throw new Error(`Invalid media subdir "${rawSubdir ?? defaultSubdir}": ".." is not allowed.`);
  }
  const resolvedRoot = path.resolve(mediaRoot);
  const resolved = path.resolve(resolvedRoot, ...segments);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (resolved !== resolvedRoot && !resolved.startsWith(rootPrefix)) {
    throw new Error(`Media subdir "${cleaned}" escapes MEDIA_ROOT (${resolvedRoot}).`);
  }
  return resolved;
}

function resolveMountPath(
  explicitDir: string | undefined,
  mediaRoot: string | undefined,
  rawSubdir: string | undefined,
  defaultSubdir: string,
  fallbackContainerDir: string
): string {
  const trimmedExplicit = explicitDir?.trim();
  if (trimmedExplicit) {
    return path.resolve(trimmedExplicit);
  }
  if (mediaRoot) {
    return resolveMediaSubdir(mediaRoot, rawSubdir, defaultSubdir);
  }
  return path.resolve(fallbackContainerDir);
}

/** Parses and validates environment variables into canonical server configuration. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = v.parse(EnvSchema, env);
  const mediaRoot = parsed.MEDIA_ROOT?.trim() || undefined;
  return {
    serverId: parsed.SERVER_ID?.trim() || undefined,
    appPort: parsed.APP_PORT ?? DEFAULT_APP_PORT,
    devClientPort: parsed.DEV_CLIENT_PORT ?? DEFAULT_DEV_CLIENT_PORT,
    puid: parsed.PUID ?? DEFAULT_PUID,
    pgid: parsed.PGID ?? DEFAULT_PGID,
    configDir: path.resolve(parsed.CONFIG_DIR?.trim() || '/config'),
    hostConfigDir: parsed.HOST_CONFIG_DIR?.trim() || undefined,
    hostMediaRoot: parsed.HOST_MEDIA_ROOT?.trim() || undefined,
    inputDir: resolveMountPath(
      parsed.INPUT_DIR,
      mediaRoot,
      parsed.INPUT_SUBDIR,
      'input',
      '/data/input'
    ),
    backupDir: resolveMountPath(
      parsed.BACKUP_DIR,
      mediaRoot,
      parsed.BACKUP_SUBDIR,
      'backup',
      '/data/backup'
    ),
    outputMoviesDir: resolveMountPath(
      parsed.OUTPUT_MOVIES_DIR,
      mediaRoot,
      parsed.OUTPUT_MOVIES_SUBDIR,
      'output/movies',
      '/data/output/movies'
    ),
    outputAnimatedMoviesDir: resolveMountPath(
      parsed.OUTPUT_ANIMATED_MOVIES_DIR,
      mediaRoot,
      parsed.OUTPUT_ANIMATED_MOVIES_SUBDIR,
      'output/animated-movies',
      '/data/output/animated-movies'
    ),
    outputTvShowsDir: resolveMountPath(
      parsed.OUTPUT_TV_SHOWS_DIR,
      mediaRoot,
      parsed.OUTPUT_TV_SHOWS_SUBDIR,
      'output/tv-shows',
      '/data/output/tv-shows'
    ),
    outputAnimatedSeriesDir: resolveMountPath(
      parsed.OUTPUT_ANIMATED_SERIES_DIR,
      mediaRoot,
      parsed.OUTPUT_ANIMATED_SERIES_SUBDIR,
      'output/animated-series',
      '/data/output/animated-series'
    ),
    omdbApiKey: parsed.OMDB_API_KEY?.trim() || undefined,
    tvdbApiKey: parsed.TVDB_API_KEY?.trim() || undefined,
    openSubtitlesApiKey: parsed.OPENSUBTITLES_API_KEY?.trim() || undefined,
    openSubtitlesUsername: parsed.OPENSUBTITLES_USERNAME?.trim() || undefined,
    openSubtitlesPassword: parsed.OPENSUBTITLES_PASSWORD?.trim() || undefined,
    subdlApiKey: parsed.SUBDL_API_KEY?.trim() || undefined
  };
}

/** Projects configured roots into the read-only `MountPathsMap` contract for `/api/state`. */
export function buildMountPathsMap(config: AppConfig): MountPathsMap {
  return {
    configDir: config.configDir,
    inputDir: config.inputDir,
    backupDir: config.backupDir,
    movies: config.outputMoviesDir,
    'animated-movies': config.outputAnimatedMoviesDir,
    'tv-shows': config.outputTvShowsDir,
    'animated-series': config.outputAnimatedSeriesDir
  };
}

function projectDisplayMediaPath(containerPath: string, hostMediaRoot?: string): string {
  if (!hostMediaRoot) {
    return containerPath;
  }
  const normalizedContainer = containerPath.replace(/\\/g, '/');
  const dataMarkerIdx = normalizedContainer.indexOf('/data');
  if (dataMarkerIdx < 0) {
    return containerPath;
  }
  const afterData = normalizedContainer.slice(dataMarkerIdx + '/data'.length);
  if (afterData !== '' && !afterData.startsWith('/')) {
    return containerPath;
  }
  const sep = hostMediaRoot.includes('\\') && !hostMediaRoot.includes('/') ? '\\' : '/';
  const trimmedRoot = hostMediaRoot.replace(/[/\\]+$/, '');
  const sub = afterData.replace(/^\/+/, '');
  if (!sub) {
    return trimmedRoot || hostMediaRoot;
  }
  return `${trimmedRoot}${sep}${sub.split('/').join(sep)}`;
}

/**
 * Projects configured roots for UI display (`Mounts` drawer), substituting Docker container
 * `/config` and `/data/*` paths with `HOST_CONFIG_DIR` and `HOST_MEDIA_ROOT` when set.
 */
export function buildDisplayMountPathsMap(config: AppConfig): MountPathsMap {
  return {
    configDir: config.hostConfigDir ?? config.configDir,
    inputDir: projectDisplayMediaPath(config.inputDir, config.hostMediaRoot),
    backupDir: projectDisplayMediaPath(config.backupDir, config.hostMediaRoot),
    movies: projectDisplayMediaPath(config.outputMoviesDir, config.hostMediaRoot),
    'animated-movies': projectDisplayMediaPath(
      config.outputAnimatedMoviesDir,
      config.hostMediaRoot
    ),
    'tv-shows': projectDisplayMediaPath(config.outputTvShowsDir, config.hostMediaRoot),
    'animated-series': projectDisplayMediaPath(config.outputAnimatedSeriesDir, config.hostMediaRoot)
  };
}

/** Verifies that all configured mount directories exist and are readable/writable. */
export async function validateMountDirectories(config: AppConfig): Promise<readonly string[]> {
  const dirs = [
    config.configDir,
    config.inputDir,
    config.backupDir,
    config.outputMoviesDir,
    config.outputAnimatedMoviesDir,
    config.outputTvShowsDir,
    config.outputAnimatedSeriesDir
  ];
  try {
    await fs.mkdir(config.backupDir, { recursive: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return [`Backup dir create failed (${config.backupDir}): ${msg}`];
  }
  const errors: string[] = [];
  for (const dir of dirs) {
    try {
      await fs.access(dir);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Mount inaccessible (${dir}): ${msg}`);
    }
  }
  return errors;
}

export interface MountAtomicRenameReport {
  readonly allSameDevice: boolean;
  readonly sameDeviceTargets: readonly string[];
  readonly crossDeviceTargets: readonly string[];
  readonly inaccessibleTargets: readonly string[];
}

/**
 * Inspects `fs.stat().dev` across `inputDir`, `backupDir`, and all output mounts so startup logs
 * confirm same-device atomic `fs.rename()` or warn about `EXDEV` cross-device boundaries.
 */
export async function inspectMountAtomicRenameCapability(
  config: AppConfig
): Promise<MountAtomicRenameReport> {
  const mounts = buildMountPathsMap(config);
  let inputDev: number | bigint;
  try {
    inputDev = (await fs.stat(mounts.inputDir)).dev;
  } catch {
    return {
      allSameDevice: false,
      sameDeviceTargets: [],
      crossDeviceTargets: [],
      inaccessibleTargets: [`inputDir (${mounts.inputDir})`]
    };
  }

  const targets: readonly (readonly [string, string])[] = [
    ['backupDir', mounts.backupDir],
    ['movies', mounts.movies],
    ['animated-movies', mounts['animated-movies']],
    ['tv-shows', mounts['tv-shows']],
    ['animated-series', mounts['animated-series']]
  ];

  const sameDeviceTargets: string[] = [];
  const crossDeviceTargets: string[] = [];
  const inaccessibleTargets: string[] = [];

  for (const [label, dirPath] of targets) {
    try {
      const targetDev = (await fs.stat(dirPath)).dev;
      if (targetDev === inputDev) {
        sameDeviceTargets.push(label);
      } else {
        crossDeviceTargets.push(`${label} (${dirPath})`);
      }
    } catch {
      inaccessibleTargets.push(`${label} (${dirPath})`);
    }
  }

  return {
    allSameDevice: crossDeviceTargets.length === 0 && inaccessibleTargets.length === 0,
    sameDeviceTargets,
    crossDeviceTargets,
    inaccessibleTargets
  };
}

/** Resolves a stored file path across host boundaries (e.g. Docker `/data/input` vs Windows `inputDir`). */
export async function resolvePortableInputPath(
  config: Pick<AppConfig, 'inputDir' | 'configDir'>,
  storedPath: string,
  relativePath?: string
): Promise<string> {
  const normalizedStored = storedPath.replace(/\\/g, '/');
  const normalizedRel = relativePath ? relativePath.replace(/\\/g, '/') : undefined;
  const candidates: string[] = [storedPath];
  if (normalizedRel) {
    candidates.push(path.join(config.inputDir, ...normalizedRel.split('/')));
  }
  if (normalizedStored.includes('/subtitles/')) {
    candidates.push(
      path.join(config.configDir, 'subtitles', path.posix.basename(normalizedStored))
    );
  }
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try next candidate root when cache was populated from another host.
    }
  }
  return normalizedRel ? path.join(config.inputDir, ...normalizedRel.split('/')) : storedPath;
}

/**
 * Resolves a stable per-server key from `SERVER_ID` or deterministic hardware traits
 * so Docker container recreations retain history and Windows dev never pollutes NAS baselines.
 */
export function resolveHostKey(serverId?: string): string {
  const trimmed = serverId?.trim();
  if (trimmed) {
    return `env:${trimmed}`;
  }
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model ?? 'unknown';
  const cpuCount = Math.max(1, cpus.length);
  const ramGiB = Math.max(1, Math.round(os.totalmem() / BYTES_PER_GIB));
  const raw = `${process.platform}|${os.arch()}|${cpuModel}|${String(cpuCount)}|${String(ramGiB)}`;
  const digest = crypto
    .createHash('sha256')
    .update(raw)
    .digest('hex')
    .slice(0, HOST_HASH_HEX_LENGTH);
  return `hw:${digest}`;
}

/**
 * Derives a compact, filesystem-safe per-server tag (`nas`, `dev`, `hw-<8hex>`) so concurrent
 * servers sharing an SMB/NAS `INPUT_DIR` never delete or collide on each other's temp files.
 */
export function resolveServerTag(serverId?: string): string {
  const trimmed = serverId?.trim();
  if (trimmed) {
    const cleaned = trimmed
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, SERVER_TAG_MAX_LENGTH);
    if (cleaned.length > 0) {
      return cleaned;
    }
    const digest = crypto
      .createHash('sha256')
      .update(trimmed)
      .digest('hex')
      .slice(0, SERVER_TAG_HASH_LENGTH);
    return `srv-${digest}`;
  }
  const hwKey = resolveHostKey(undefined);
  return `hw-${hwKey.slice(HW_PREFIX_LENGTH, HW_PREFIX_LENGTH + SERVER_TAG_HASH_LENGTH)}`;
}
