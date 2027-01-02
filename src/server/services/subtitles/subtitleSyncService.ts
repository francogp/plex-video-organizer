import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createWeightedSubStep } from '../../../domain/concurrency.ts';
import {
  CONVERTIBLE_TEXT_SUBTITLE_CODEC_SET,
  MAX_CANDIDATES_PER_SEARCH,
  PERCENT_MAX,
  SCAN_CACHE_RETENTION_MS,
  SUBTITLE_SYNC_ALGO_VERSION,
  SUBTITLE_SYNC_AUTO_REPAIR_AUDIO_MIN_CORR,
  SUBTITLE_SYNC_COARSE_STEP_MS,
  SUBTITLE_SYNC_FIND_BEST_MIN_CORR,
  SUBTITLE_SYNC_MIN_WINDOW_CORR,
  SUBTITLE_SYNC_MIN_WINDOW_CUES,
  SUBTITLE_SYNC_WINDOW_SEC,
  SURROUND_MIN_CHANNELS
} from '../../../domain/constants.ts';
import { resolveChannelProfile } from '../../../domain/eta.ts';
import {
  binarizeVocalEnvelope,
  computeDialogueWindowStarts,
  evaluateSubtitleSyncAgainstReference,
  formatConfigSubtitlesPrefix,
  isRepairableClassification,
  parseAssDialogCues,
  parseFramecrcPgs,
  parseSrtDialogCues,
  resolveSubtitleStorageScope,
  rewriteSrtWithSyncReport,
  selectActiveSpanishSubtitle
} from '../../../domain/subtitleSync.ts';
import {
  asIso639_2Code,
  type AudioStreamInfo,
  type EtaChannelProfile,
  type ExternalSubtitleFile,
  type LogLevel,
  type ScannedItem,
  type SubtitleCandidate,
  type SubtitleCue,
  type SubtitleStreamInfo,
  type SubtitleSyncReferenceSource,
  type SubtitleSyncReport
} from '../../../domain/types.ts';
import { type AppConfig, resolvePortableInputPath } from '../../config.ts';
import { ApiRateLimitError } from '../apiRateLimitGuard.ts';
import {
  computeFastFileFingerprint,
  getNonEmptyContentHash,
  type FileContentFingerprint,
  type FingerprintCache
} from '../fileFingerprint.ts';
import {
  extractEmbeddedTextSubtitle,
  extractPgsFramecrcFull,
  extractPgsFramecrcWindows,
  extractVocalEnergyEnvelope,
  type FfmpegProgressUpdate
} from '../media/ffmpegRunner.ts';
import {
  formatAutoSubtitleCompositeKey,
  type AutoDownloadedSubtitleScope,
  type ScanCacheDb,
  type SubtitleSyncCacheKey
} from '../scanCacheDb.ts';
import { decodeSubtitleBuffer } from './subtitleLanguageDetector.ts';
import {
  getSubtitleProviderAuthMode,
  type SubtitleProviderRegistry
} from './subtitleProviderRegistry.ts';
import {
  downloadSubtitleCandidateForItem,
  searchSpanishSubtitlesForItem,
  type SubtitleServiceDeps
} from './subtitleService.ts';

const VOCAL_ENVELOPE_SAMPLE_RATE_HZ = 10;
const PGS_CODECS = ['hdmv_pgs_subtitle', 'pgssub'] as const;
const PGS_CODEC_SET: ReadonlySet<string> = new Set(PGS_CODECS);
const EMBEDDED_TEXT_CODECS = [
  'subrip',
  'srt',
  'ass',
  'ssa',
  'webvtt',
  ...CONVERTIBLE_TEXT_SUBTITLE_CODEC_SET
] as const;
const EMBEDDED_TEXT_SUBTITLE_CODECS: ReadonlySet<string> = new Set(EMBEDDED_TEXT_CODECS);
const EMBEDDED_RANK_CLEAN_OK = 3;
const EMBEDDED_RANK_OK_REVIEW = 2;
const EMBEDDED_RANK_ACTIONABLE = 1;
const EMBEDDED_RANK_LOW_CONFIDENCE = 0;

/** Domain validation error for subtitle-sync endpoints (maps to HTTP 422). */
export class SubtitleSyncValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'SubtitleSyncValidationError';
  }
}

export interface VerifySubtitleSyncOptions {
  readonly bypassCache?: boolean;
  readonly autoRepair?: boolean;
  readonly providerRegistry?: SubtitleProviderRegistry;
  readonly acquireStage2Slot?: () => Promise<() => void>;
  readonly onLog?: (level: LogLevel, message: string) => void;
  readonly onProgress?: (update: FfmpegProgressUpdate) => void;
  readonly registerChild?: (child: ChildProcess | null) => void;
  readonly fingerprintCache?: FingerprintCache;
}

export interface VerifySubtitleSyncResult {
  readonly item: ScannedItem;
  readonly report: SubtitleSyncReport | null;
}

interface CachedReference {
  readonly source: SubtitleSyncReferenceSource;
  readonly refData: Uint8Array | readonly SubtitleCue[];
  readonly sampleStepMs?: number;
  readonly isStereoAudio?: boolean;
}

function getConfigSubtitlesDir(configDir: string): string {
  return path.join(configDir, 'subtitles');
}

function getBackupDir(configDir: string): string {
  return path.join(configDir, 'subtitle-backups');
}

function getBackupFilePath(
  configDir: string,
  storageScope: AutoDownloadedSubtitleScope,
  relativePath: string
): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${storageScope}:${relativePath}`)
    .digest('hex')
    .slice(0, 16);
  return path.join(getBackupDir(configDir), `${hash}.bak.srt`);
}

interface ClearSubtitleSyncFlagsParams {
  readonly db: ScanCacheDb | null;
  readonly scope: AutoDownloadedSubtitleScope;
  readonly relativePath: string;
  readonly preSubFp: FileContentFingerprint | null;
}

function clearSubtitleSyncFlags(params: ClearSubtitleSyncFlagsParams): void {
  const { db, scope, relativePath, preSubFp } = params;
  if (!db) {
    return;
  }
  const preSubHash = getNonEmptyContentHash(preSubFp);
  db.deleteSubtitleSyncManualVerified(scope, relativePath, preSubHash, preSubFp?.sizeBytes);
  db.deleteSubtitleSyncOverride(scope, relativePath, preSubHash, preSubFp?.sizeBytes);
}

interface BuildSubtitleSyncCacheKeyParams {
  readonly subStorageScope: AutoDownloadedSubtitleScope;
  readonly subRelativePath: string;
  readonly subStat: { readonly size: number; readonly mtimeMs: number };
  readonly videoStat: { readonly size: number; readonly mtimeMs: number };
  readonly subContentHash?: string;
  readonly videoContentHash?: string;
}

function buildSubtitleSyncCacheKey(params: BuildSubtitleSyncCacheKeyParams): SubtitleSyncCacheKey {
  const { subStorageScope, subRelativePath, subStat, videoStat, subContentHash, videoContentHash } =
    params;
  return {
    subStorageScope,
    subRelativePath,
    subSizeBytes: subStat.size,
    subMtimeMs: subStat.mtimeMs,
    videoSizeBytes: videoStat.size,
    videoMtimeMs: videoStat.mtimeMs,
    algoVersion: SUBTITLE_SYNC_ALGO_VERSION,
    ...(subContentHash && subStat.size > 0 ? { subContentHash } : {}),
    ...(videoContentHash && videoStat.size > 0 ? { videoContentHash } : {})
  };
}

function buildPrimaryRefLanguages(item: ScannedItem): readonly string[] {
  const audioStream = selectReferenceAudioStream(item.probe.audioStreams);
  const candidates = [audioStream?.language ?? '', 'eng', 'spa'];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const lang of candidates) {
    const clean = lang.trim().toLowerCase();
    if (clean && clean !== 'und' && !seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  }
  return result;
}

const NON_DIALOGUE_SUBTITLE_TITLE_RE =
  /\b(signs?|songs?|karaoke|lyrics?|commentary|carteles?|letreros?|canciones?|comentarios?|chansons?|pancartes?)\b/i;

function isNonDialogueSubtitleTitle(title?: string): boolean {
  return typeof title === 'string' && NON_DIALOGUE_SUBTITLE_TITLE_RE.test(title);
}

function rankReferenceSubtitleStreams(
  streams: readonly SubtitleStreamInfo[],
  primaryLangs: readonly string[],
  mode: 'primary' | 'fallback'
): readonly SubtitleStreamInfo[] {
  const dialogueCandidates = streams.filter((s) => !isNonDialogueSubtitleTitle(s.title));
  if (dialogueCandidates.length === 0) {
    return [];
  }
  const primaryRank = new Map(primaryLangs.map((lang, idx) => [lang, idx]));
  const matched = dialogueCandidates.filter((s) => {
    const lang = s.language.trim().toLowerCase();
    return mode === 'fallback' ? !primaryRank.has(lang) : primaryRank.has(lang);
  });
  return matched.toSorted((a, b) => {
    const forcedDiff = Number(a.isForced) - Number(b.isForced);
    if (forcedDiff !== 0) {
      return forcedDiff;
    }
    const langDiff =
      (primaryRank.get(a.language.trim().toLowerCase()) ?? primaryRank.size) -
      (primaryRank.get(b.language.trim().toLowerCase()) ?? primaryRank.size);
    return langDiff;
  });
}

function selectReferenceAudioStream(
  streams: readonly AudioStreamInfo[]
): AudioStreamInfo | undefined {
  const eligible = streams.filter((s) => !s.isCommentary && !s.isAudioDescription);
  if (eligible.length === 0) {
    return undefined;
  }
  return [...eligible].sort((a, b) => b.channels - a.channels)[0];
}

/** Resolves the ETA channel profile for subtitle sync (`'default'` for embedded text/PGS, or audio channel profile for Tier 3). */
export function resolveSubtitleSyncEtaProfile(item: ScannedItem): EtaChannelProfile {
  const hasUsableEmbedded = item.probe.subtitleStreams.some(
    (s) =>
      (EMBEDDED_TEXT_SUBTITLE_CODECS.has(s.codecName) || PGS_CODEC_SET.has(s.codecName)) &&
      !isNonDialogueSubtitleTitle(s.title)
  );
  if (hasUsableEmbedded) {
    return 'default';
  }
  const audioStream = selectReferenceAudioStream(item.probe.audioStreams);
  if (!audioStream) {
    return 'default';
  }
  return resolveChannelProfile(audioStream.channels);
}

function hasSparseWindows(cues: readonly SubtitleCue[], windows: readonly number[]): boolean {
  if (windows.length === 0) {
    return cues.length < SUBTITLE_SYNC_MIN_WINDOW_CUES;
  }
  let sparseCount = 0;
  for (const winStart of windows) {
    const winEnd = winStart + SUBTITLE_SYNC_WINDOW_SEC;
    const count = cues.filter((c) => c.startSec >= winStart && c.startSec <= winEnd).length;
    if (count < SUBTITLE_SYNC_MIN_WINDOW_CUES) {
      sparseCount += 1;
    }
  }
  return sparseCount >= 2;
}

function filterCuesToWindows(
  cues: readonly SubtitleCue[],
  windows: readonly number[]
): readonly SubtitleCue[] {
  return cues.filter((cue) =>
    windows.some(
      (winStart) => cue.endSec >= winStart && cue.startSec <= winStart + SUBTITLE_SYNC_WINDOW_SEC
    )
  );
}

async function runWithStage2Slot<T>(
  options: VerifySubtitleSyncOptions,
  fn: () => Promise<T>
): Promise<T> {
  if (!options.acquireStage2Slot) {
    return fn();
  }
  const release = await options.acquireStage2Slot();
  try {
    return await fn();
  } finally {
    release();
  }
}

async function resolveReadablePath(
  config: AppConfig,
  storedPath: string,
  relativePath: string
): Promise<string> {
  try {
    return await resolvePortableInputPath(config, storedPath, relativePath);
  } catch {
    return storedPath;
  }
}

async function resolveReadableVideoPath(item: ScannedItem, config: AppConfig): Promise<string> {
  return resolveReadablePath(config, item.sourcePath, item.relativePath);
}

async function evaluateWindowedCueTier(
  referenceSource: 'embedded_text' | 'embedded_pgs',
  extractStage1: () => Promise<string>,
  extractFull: () => Promise<string>,
  parseCues: (raw: string) => readonly SubtitleCue[],
  spaCues: readonly SubtitleCue[],
  durationSeconds: number,
  windows: readonly number[],
  options: VerifySubtitleSyncOptions
): Promise<{
  readonly report: SubtitleSyncReport;
  readonly refCues: readonly SubtitleCue[];
} | null> {
  const rawStage1 = await extractStage1();
  const cues1 = filterCuesToWindows(parseCues(rawStage1), windows);
  if (cues1.length > 0 && !hasSparseWindows(cues1, windows)) {
    const report1 = evaluateSubtitleSyncAgainstReference(spaCues, cues1, {
      durationSeconds,
      referenceSource,
      isWindowedStage1: true
    });
    const hasWeakStage1Window = report1.windows.some((w) => w.corr < SUBTITLE_SYNC_MIN_WINDOW_CORR);
    if (
      report1.classification !== 'LOW_CONFIDENCE' &&
      report1.classification !== 'PIECEWISE_SYNC' &&
      !report1.reviewWarning &&
      !hasWeakStage1Window
    ) {
      return { report: report1, refCues: cues1 };
    }
  }

  const rawFull = await runWithStage2Slot(options, extractFull);
  const cuesFull = parseCues(rawFull);
  if (cuesFull.length < 2) {
    return null;
  }
  if (hasSparseWindows(cuesFull, windows) && !hasSparseWindows(spaCues, windows)) {
    return null;
  }
  return {
    report: evaluateSubtitleSyncAgainstReference(spaCues, cuesFull, {
      durationSeconds,
      referenceSource
    }),
    refCues: cuesFull
  };
}

function evaluateTier1Text(
  videoPath: string,
  stream: SubtitleStreamInfo,
  spaCues: readonly SubtitleCue[],
  durationSeconds: number,
  windows: readonly number[],
  options: VerifySubtitleSyncOptions
): Promise<{
  readonly report: SubtitleSyncReport;
  readonly refCues: readonly SubtitleCue[];
} | null> {
  const codec = stream.codecName.toLowerCase();
  const isAss = codec === 'ass' || codec === 'ssa';
  const format = isAss ? 'ass' : 'srt';
  return evaluateWindowedCueTier(
    'embedded_text',
    () =>
      extractEmbeddedTextSubtitle(videoPath, stream.index, windows, options.registerChild, format),
    () =>
      extractEmbeddedTextSubtitle(
        videoPath,
        stream.index,
        undefined,
        options.registerChild,
        format
      ),
    isAss ? parseAssDialogCues : parseSrtDialogCues,
    spaCues,
    durationSeconds,
    windows,
    options
  );
}

interface Stage2ProgressMetadata {
  readonly etaSeconds?: number;
  readonly outTimeSec?: number;
  readonly speed?: number;
}

const STAGE1_END_FRACTION = 0.2;

function createStage2ProgressContext(
  durationSeconds: number,
  onProgress?: (update: FfmpegProgressUpdate) => void
):
  | { readonly durationSeconds: number; readonly onProgress: (p: FfmpegProgressUpdate) => void }
  | undefined {
  if (!onProgress || durationSeconds <= 0) {
    return undefined;
  }
  let currentMeta: Stage2ProgressMetadata | undefined;
  const reportWeighted = createWeightedSubStep(STAGE1_END_FRACTION, 1, (mappedFraction) => {
    onProgress({
      percent: Math.round(mappedFraction * PERCENT_MAX),
      ...(currentMeta?.etaSeconds !== undefined ? { etaSeconds: currentMeta.etaSeconds } : {}),
      ...(currentMeta?.outTimeSec !== undefined ? { outTimeSec: currentMeta.outTimeSec } : {}),
      ...(currentMeta?.speed !== undefined ? { speed: currentMeta.speed } : {})
    });
  });
  return {
    durationSeconds,
    onProgress: (p): void => {
      currentMeta = {
        etaSeconds: p.etaSeconds,
        outTimeSec: p.outTimeSec,
        speed: p.speed
      };
      reportWeighted(p.percent);
    }
  };
}

function evaluateTier2Pgs(
  videoPath: string,
  stream: SubtitleStreamInfo,
  spaCues: readonly SubtitleCue[],
  durationSeconds: number,
  windows: readonly number[],
  options: VerifySubtitleSyncOptions
): Promise<{
  readonly report: SubtitleSyncReport;
  readonly refCues: readonly SubtitleCue[];
} | null> {
  const stage2Progress = createStage2ProgressContext(durationSeconds, options.onProgress);
  return evaluateWindowedCueTier(
    'embedded_pgs',
    () => extractPgsFramecrcWindows(videoPath, stream.index, windows, options.registerChild),
    () => extractPgsFramecrcFull(videoPath, stream.index, options.registerChild, stage2Progress),
    parseFramecrcPgs,
    spaCues,
    durationSeconds,
    windows,
    options
  );
}

async function evaluateTier3Audio(
  videoPath: string,
  stream: AudioStreamInfo,
  spaCues: readonly SubtitleCue[],
  durationSeconds: number,
  windows: readonly number[],
  options: VerifySubtitleSyncOptions
): Promise<{
  readonly report: SubtitleSyncReport;
  readonly refSignal: Uint8Array;
  readonly isStereoAudio: boolean;
  readonly accepted: boolean;
} | null> {
  const isStereoAudio = stream.channels < SURROUND_MIN_CHANNELS;
  const reportStage1 = options.onProgress
    ? createWeightedSubStep(0, STAGE1_END_FRACTION, (mappedFraction) => {
        options.onProgress?.({ percent: Math.round(mappedFraction * PERCENT_MAX) });
      })
    : undefined;
  const rms1 = await extractVocalEnergyEnvelope(
    videoPath,
    stream.index,
    stream.channels,
    windows,
    options.registerChild,
    reportStage1
      ? {
          onProgress: (p): void => {
            reportStage1(p.percent);
          }
        }
      : undefined
  );
  const bin1 = binarizeVocalEnvelope(
    rms1,
    VOCAL_ENVELOPE_SAMPLE_RATE_HZ,
    SUBTITLE_SYNC_COARSE_STEP_MS,
    'global'
  );
  if (bin1.length > 0) {
    const report1 = evaluateSubtitleSyncAgainstReference(spaCues, bin1, {
      durationSeconds,
      referenceSource: 'direct_audio_fc',
      sampleStepMs: SUBTITLE_SYNC_COARSE_STEP_MS,
      isStereoAudio,
      isWindowedStage1: true
    });
    if (
      report1.classification !== 'LOW_CONFIDENCE' &&
      report1.classification !== 'PIECEWISE_SYNC'
    ) {
      return { report: report1, refSignal: bin1, isStereoAudio, accepted: true };
    }
  }

  const stage2Progress = createStage2ProgressContext(durationSeconds, options.onProgress);
  const rmsFull = await runWithStage2Slot(options, () =>
    extractVocalEnergyEnvelope(
      videoPath,
      stream.index,
      stream.channels,
      undefined,
      options.registerChild,
      stage2Progress
    )
  );
  const binFull = binarizeVocalEnvelope(
    rmsFull,
    VOCAL_ENVELOPE_SAMPLE_RATE_HZ,
    SUBTITLE_SYNC_COARSE_STEP_MS,
    isStereoAudio ? 'local' : 'global'
  );
  if (binFull.length === 0) {
    return null;
  }
  const reportFull = evaluateSubtitleSyncAgainstReference(spaCues, binFull, {
    durationSeconds,
    referenceSource: 'direct_audio_fc',
    sampleStepMs: SUBTITLE_SYNC_COARSE_STEP_MS,
    isStereoAudio,
    isWindowedStage1: false
  });
  return {
    report: reportFull,
    refSignal: binFull,
    isStereoAudio,
    accepted: reportFull.classification !== 'LOW_CONFIDENCE'
  };
}

const TIER4_TEXT_SIDE_EXTENSIONS: ReadonlySet<string> = new Set(['.srt', '.vtt', '.ass', '.ssa']);
const TIER4_ASS_EXTENSIONS: ReadonlySet<string> = new Set(['.ass', '.ssa']);

interface Tier4EvalParams {
  readonly item: ScannedItem;
  readonly config: AppConfig;
  readonly spaCues: readonly SubtitleCue[];
  readonly durationSeconds: number;
}

async function evaluateTier4ExternalSidecar(params: Tier4EvalParams): Promise<{
  readonly report: SubtitleSyncReport;
  readonly cachedRef: CachedReference;
} | null> {
  const { item, config, spaCues, durationSeconds } = params;
  const sidecars = item.externalSubtitles.filter((sub) => {
    if (sub.isForced || sub.language === 'spa') {
      return false;
    }
    const ext = (sub.extension || path.extname(sub.path)).toLowerCase();
    return TIER4_TEXT_SIDE_EXTENSIONS.has(ext);
  });
  // Prioritize English sidecars before other non-Spanish external subtitles.
  const ordered = sidecars.toSorted((a, b) => {
    const aRank = a.language === 'eng' ? 0 : 1;
    const bRank = b.language === 'eng' ? 0 : 1;
    return aRank - bRank;
  });

  let best: {
    readonly report: SubtitleSyncReport;
    readonly cachedRef: CachedReference;
  } | null = null;
  for (const sidecar of ordered) {
    try {
      const readablePath = await resolveReadablePath(config, sidecar.path, sidecar.relativePath);
      const rawBuf = await fs.readFile(readablePath);
      const decoded = decodeSubtitleBuffer(rawBuf);
      const ext = (sidecar.extension || path.extname(sidecar.path)).toLowerCase();
      const cues = TIER4_ASS_EXTENSIONS.has(ext)
        ? parseAssDialogCues(decoded)
        : parseSrtDialogCues(decoded);
      if (cues.length < 2) {
        continue;
      }
      const report = evaluateSubtitleSyncAgainstReference(spaCues, cues, {
        durationSeconds,
        referenceSource: 'external_eng_fallback'
      });
      const candidate = {
        report,
        cachedRef: { source: 'external_eng_fallback' as const, refData: cues }
      };
      if (report.classification === 'OK') {
        return candidate;
      }
      if (!best || report.meanCorr > best.report.meanCorr) {
        best = candidate;
      }
    } catch {
      // Try next external sidecar candidate.
    }
  }
  return best;
}

interface RunCascadeParams {
  readonly item: ScannedItem;
  readonly config: AppConfig;
  readonly videoPath: string;
  readonly spaCues: readonly SubtitleCue[];
  readonly options: VerifySubtitleSyncOptions;
}

async function runCascadeForCues(params: RunCascadeParams): Promise<{
  readonly report: SubtitleSyncReport;
  readonly cachedRef?: CachedReference;
}> {
  const { item, config, videoPath, spaCues, options } = params;
  const durationSeconds = item.probe.durationSeconds;
  const windows = computeDialogueWindowStarts(spaCues, durationSeconds);
  const primaryLangs = buildPrimaryRefLanguages(item);
  const textStreams = item.probe.subtitleStreams.filter((s) =>
    EMBEDDED_TEXT_SUBTITLE_CODECS.has(s.codecName)
  );
  const pgsStreams = item.probe.subtitleStreams.filter((s) => PGS_CODEC_SET.has(s.codecName));

  const tryEvaluateStream = async (
    kind: 'text' | 'pgs',
    stream: SubtitleStreamInfo | undefined
  ): Promise<{
    readonly report: SubtitleSyncReport;
    readonly cachedRef: CachedReference;
  } | null> => {
    if (!stream) {
      return null;
    }
    const source = kind === 'text' ? 'embedded_text' : 'embedded_pgs';
    try {
      const res =
        kind === 'text'
          ? await evaluateTier1Text(videoPath, stream, spaCues, durationSeconds, windows, options)
          : await evaluateTier2Pgs(videoPath, stream, spaCues, durationSeconds, windows, options);
      return res ? { report: res.report, cachedRef: { source, refData: res.refCues } } : null;
    } catch {
      return null;
    }
  };

  type EmbeddedCandidate = {
    readonly kind: 'text' | 'pgs';
    readonly stream: SubtitleStreamInfo;
  };
  const collectEmbeddedCandidates = (
    mode: 'primary' | 'fallback'
  ): readonly EmbeddedCandidate[] => [
    ...rankReferenceSubtitleStreams(textStreams, primaryLangs, mode).map((stream) => ({
      kind: 'text' as const,
      stream
    })),
    ...rankReferenceSubtitleStreams(pgsStreams, primaryLangs, mode).map((stream) => ({
      kind: 'pgs' as const,
      stream
    }))
  ];
  const isCleanOk = (report: SubtitleSyncReport): boolean =>
    report.classification === 'OK' && !report.reviewWarning;
  const getEmbeddedRank = (report: SubtitleSyncReport): number => {
    if (isCleanOk(report)) {
      return EMBEDDED_RANK_CLEAN_OK;
    }
    if (report.classification === 'OK') {
      return EMBEDDED_RANK_OK_REVIEW;
    }
    return report.classification === 'LOW_CONFIDENCE'
      ? EMBEDDED_RANK_LOW_CONFIDENCE
      : EMBEDDED_RANK_ACTIONABLE;
  };
  const isBetterEmbeddedCandidate = (
    next: SubtitleSyncReport,
    current: SubtitleSyncReport
  ): boolean => {
    const rankDiff = getEmbeddedRank(next) - getEmbeddedRank(current);
    if (rankDiff !== 0) {
      return rankDiff > 0;
    }
    return next.meanCorr > current.meanCorr;
  };

  let bestEmbedded: {
    readonly report: SubtitleSyncReport;
    readonly cachedRef: CachedReference;
  } | null = null;
  for (const candidate of collectEmbeddedCandidates('primary')) {
    const result = await tryEvaluateStream(candidate.kind, candidate.stream);
    if (!result) {
      continue;
    }
    if (isCleanOk(result.report)) {
      return result;
    }
    if (!bestEmbedded || isBetterEmbeddedCandidate(result.report, bestEmbedded.report)) {
      bestEmbedded = result;
    }
  }
  if (bestEmbedded) {
    return bestEmbedded;
  }

  for (const candidate of collectEmbeddedCandidates('fallback')) {
    const result = await tryEvaluateStream(candidate.kind, candidate.stream);
    if (result) {
      return result;
    }
  }

  const audioStream = selectReferenceAudioStream(item.probe.audioStreams);
  let fallbackTier3: {
    readonly report: SubtitleSyncReport;
    readonly cachedRef: CachedReference;
  } | null = null;
  if (audioStream) {
    try {
      const tier3 = await evaluateTier3Audio(
        videoPath,
        audioStream,
        spaCues,
        durationSeconds,
        windows,
        options
      );
      if (tier3) {
        const tier3Result = {
          report: tier3.report,
          cachedRef: {
            source: 'direct_audio_fc' as const,
            refData: tier3.refSignal,
            sampleStepMs: SUBTITLE_SYNC_COARSE_STEP_MS,
            isStereoAudio: tier3.isStereoAudio
          }
        };
        if (tier3.accepted) {
          return tier3Result;
        }
        fallbackTier3 = tier3Result;
      }
    } catch {
      // Fall through to Tier 4.
    }
  }

  const tier4Result = await evaluateTier4ExternalSidecar({
    item,
    config,
    spaCues,
    durationSeconds
  });
  if (tier4Result) {
    return tier4Result;
  }

  if (fallbackTier3) {
    return fallbackTier3;
  }

  return {
    report: evaluateSubtitleSyncAgainstReference(spaCues, [], {
      durationSeconds,
      referenceSource: 'none'
    })
  };
}

async function ensurePristineBackup(
  subPath: string,
  configDir: string,
  storageScope: AutoDownloadedSubtitleScope,
  relativePath: string
): Promise<string> {
  const backupPath = getBackupFilePath(configDir, storageScope, relativePath);
  try {
    await fs.access(backupPath);
    return backupPath;
  } catch {
    await fs.mkdir(getBackupDir(configDir), { recursive: true });
    const raw = await fs.readFile(subPath);
    await fs.writeFile(backupPath, raw);
    return backupPath;
  }
}

async function writeAtomicFileSameDir(targetPath: string, content: string | Buffer): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${String(Temporal.Now.instant().epochMilliseconds)}.tmp`
  );
  await fs.writeFile(tmpPath, content);
  await fs.rename(tmpPath, targetPath);
}

async function resolveWritableRepairTarget(
  item: ScannedItem,
  sub: ExternalSubtitleFile,
  config: AppConfig
): Promise<{
  readonly targetPath: string;
  readonly relativePath: string;
  readonly scope: AutoDownloadedSubtitleScope;
}> {
  const dir = path.dirname(sub.path);
  try {
    await fs.access(dir, fs.constants.W_OK);
    return {
      targetPath: sub.path,
      relativePath: sub.relativePath,
      scope: resolveSubtitleStorageScope(sub.path, config.configDir)
    };
  } catch {
    const shadowDir = getConfigSubtitlesDir(config.configDir);
    const shadowName = `${item.id}.spa${sub.extension || '.srt'}`;
    return {
      targetPath: path.join(shadowDir, shadowName),
      relativePath: shadowName,
      scope: 'config'
    };
  }
}

function updateItemExternalSubSync(
  item: ScannedItem,
  subPath: string,
  updatedSub: ExternalSubtitleFile
): ScannedItem {
  const exists = item.externalSubtitles.some((s) => s.path === updatedSub.path);
  const nextSubs = exists
    ? item.externalSubtitles.map((s) => (s.path === updatedSub.path ? updatedSub : s))
    : [...item.externalSubtitles.filter((s) => s.path !== subPath), updatedSub];
  return { ...item, externalSubtitles: nextSubs };
}

function canAutoRepairInScan(report: SubtitleSyncReport): boolean {
  if (!isRepairableClassification(report.classification)) {
    return false;
  }
  if (report.referenceSource === 'embedded_text' || report.referenceSource === 'embedded_pgs') {
    return true;
  }
  return (
    report.referenceSource === 'direct_audio_fc' &&
    report.meanCorr >= SUBTITLE_SYNC_AUTO_REPAIR_AUDIO_MIN_CORR
  );
}

const REPAIR_CORR_REGRESSION_TOLERANCE = 0.03;

function verifyRepairedSrtInMemory(
  repairedContent: string,
  durationSeconds: number,
  preReport: SubtitleSyncReport,
  cachedRef?: CachedReference
): { readonly postReport: SubtitleSyncReport; readonly degraded: boolean } {
  if (!cachedRef) {
    return { postReport: { ...preReport, repaired: true }, degraded: false };
  }
  const repairedCues = parseSrtDialogCues(repairedContent);
  const postReport = evaluateSubtitleSyncAgainstReference(repairedCues, cachedRef.refData, {
    durationSeconds,
    referenceSource: cachedRef.source,
    sampleStepMs: cachedRef.sampleStepMs,
    isStereoAudio: cachedRef.isStereoAudio
  });
  const degraded =
    postReport.classification === 'LOW_CONFIDENCE' ||
    (postReport.classification !== 'OK' &&
      postReport.meanCorr < preReport.meanCorr - REPAIR_CORR_REGRESSION_TOLERANCE);
  return {
    postReport: { ...postReport, repaired: !degraded && postReport.classification === 'OK' },
    degraded
  };
}

interface ActiveSubSyncContext {
  readonly activeSub: ExternalSubtitleFile;
  readonly storageScope: AutoDownloadedSubtitleScope;
  readonly readableSubPath: string;
  readonly subStat: { readonly size: number; readonly mtimeMs: number };
  readonly subFp: FileContentFingerprint | null;
  readonly ignoredByUser: boolean;
  readonly manualVerified: boolean;
}

async function resolveActiveSubSyncContext(
  item: ScannedItem,
  config: AppConfig,
  db: ScanCacheDb | null,
  fingerprintCache?: FingerprintCache
): Promise<ActiveSubSyncContext | null> {
  const activeSub = selectActiveSpanishSubtitle(
    item.externalSubtitles,
    formatConfigSubtitlesPrefix(config.configDir)
  );
  if (!activeSub) {
    return null;
  }
  const storageScope = resolveSubtitleStorageScope(activeSub.path, config.configDir);
  const readableSubPath = await resolveReadablePath(config, activeSub.path, activeSub.relativePath);
  const subStat = await fs.stat(readableSubPath);
  const subFp =
    subStat.size > 0 ? await computeFastFileFingerprint(readableSubPath, fingerprintCache) : null;
  const subContentHash = getNonEmptyContentHash(subFp);
  const ignoredByUser = db
    ? db.getSubtitleSyncOverride(storageScope, activeSub.relativePath, subStat.size, subContentHash)
    : false;
  const manualVerified = db
    ? db.getSubtitleSyncManualVerified(
        storageScope,
        activeSub.relativePath,
        subStat.size,
        subContentHash
      )
    : false;
  return {
    activeSub,
    storageScope,
    readableSubPath,
    subStat,
    subFp,
    ignoredByUser,
    manualVerified
  };
}

interface LookupSubtitleSyncCacheParams {
  readonly db: ScanCacheDb;
  readonly ctx: ActiveSubSyncContext;
  readonly videoPath: string;
  readonly videoStat: { readonly size: number; readonly mtimeMs: number };
  readonly fingerprintCache?: FingerprintCache;
}

async function lookupSubtitleSyncCacheWithContentFallback(
  params: LookupSubtitleSyncCacheParams
): Promise<{
  readonly cached: SubtitleSyncReport | null;
  readonly videoFp: FileContentFingerprint | null;
}> {
  const { db, ctx, videoPath, videoStat, fingerprintCache } = params;
  const subHash = getNonEmptyContentHash(ctx.subFp);
  const baseKey = buildSubtitleSyncCacheKey({
    subStorageScope: ctx.storageScope,
    subRelativePath: ctx.activeSub.relativePath,
    subStat: ctx.subStat,
    videoStat,
    subContentHash: subHash
  });
  const entry = db.getSubtitleSyncCacheEntry(baseKey);
  if (entry) {
    let videoFp: FileContentFingerprint | null = null;
    if ((!entry.subContentHash || !entry.videoContentHash) && subHash && videoStat.size > 0) {
      videoFp = await computeFastFileFingerprint(videoPath, fingerprintCache);
      if (videoFp && videoFp.sizeBytes > 0) {
        db.backfillSubtitleSyncContentHashes(baseKey, subHash, videoFp.contentHash);
      }
    }
    return { cached: entry.report, videoFp };
  }
  const videoFp =
    videoStat.size > 0 ? await computeFastFileFingerprint(videoPath, fingerprintCache) : null;
  if (subHash && videoFp && videoFp.sizeBytes > 0) {
    const byContent = db.getSubtitleSyncCacheByContent(
      subHash,
      videoFp.contentHash,
      SUBTITLE_SYNC_ALGO_VERSION,
      ctx.subStat.size,
      videoStat.size
    );
    if (byContent) {
      db.setSubtitleSyncCache(
        buildSubtitleSyncCacheKey({
          subStorageScope: ctx.storageScope,
          subRelativePath: ctx.activeSub.relativePath,
          subStat: ctx.subStat,
          videoStat,
          subContentHash: subHash,
          videoContentHash: videoFp.contentHash
        }),
        byContent
      );
      return { cached: byContent, videoFp };
    }
  }
  return { cached: null, videoFp };
}

function hydrateFromSkippedContext(
  item: ScannedItem,
  ctx: ActiveSubSyncContext,
  cached: SubtitleSyncReport | null,
  rawSrt?: string
): VerifySubtitleSyncResult {
  if (cached) {
    const merged: SubtitleSyncReport = {
      ...cached,
      ignoredByUser: ctx.ignoredByUser,
      manualVerified: ctx.manualVerified
    };
    return {
      item: updateItemExternalSubSync(item, ctx.activeSub.path, {
        ...ctx.activeSub,
        syncReport: merged
      }),
      report: merged
    };
  }
  const spaCues = parseSrtDialogCues(rawSrt ?? '');
  const baseReport = evaluateSubtitleSyncAgainstReference(spaCues, [], {
    durationSeconds: item.probe.durationSeconds,
    referenceSource: 'none'
  });
  const finalReport: SubtitleSyncReport = {
    ...baseReport,
    ignoredByUser: ctx.ignoredByUser,
    manualVerified: ctx.manualVerified
  };
  return {
    item: updateItemExternalSubSync(item, ctx.activeSub.path, {
      ...ctx.activeSub,
      syncReport: finalReport
    }),
    report: finalReport
  };
}

/**
 * Hydrates an item's active `.spa.srt` sync report without running FFmpeg when the user already
 * marked it `ignoredByUser` or `manualVerified`. Returns `null` when normal verification is needed.
 */
export async function hydrateSkippedSubtitleSync(
  item: ScannedItem,
  config: AppConfig,
  db: ScanCacheDb | null,
  fingerprintCache?: FingerprintCache
): Promise<VerifySubtitleSyncResult | null> {
  if (!db) {
    return null;
  }
  const ctx = await resolveActiveSubSyncContext(item, config, db, fingerprintCache);
  if (!ctx || (!ctx.ignoredByUser && !ctx.manualVerified)) {
    return null;
  }

  let cached: SubtitleSyncReport | null;
  try {
    const videoPath = await resolveReadableVideoPath(item, config);
    const videoStat = await fs.stat(videoPath);
    const lookedUp = await lookupSubtitleSyncCacheWithContentFallback({
      db,
      ctx,
      videoPath,
      videoStat,
      fingerprintCache
    });
    cached = lookedUp.cached;
  } catch {
    cached = null;
  }

  const rawSrt = cached ? undefined : await fs.readFile(ctx.readableSubPath, 'utf8');
  return hydrateFromSkippedContext(item, ctx, cached, rawSrt);
}

/** Verifies (and optionally auto-repairs) an item's active non-forced `.spa.srt` subtitle. */
export async function verifyItemSubtitleSync(
  item: ScannedItem,
  config: AppConfig,
  db: ScanCacheDb | null,
  options: VerifySubtitleSyncOptions = {}
): Promise<VerifySubtitleSyncResult> {
  const ctx = await resolveActiveSubSyncContext(item, config, db, options.fingerprintCache);
  if (!ctx) {
    return { item, report: null };
  }

  const { activeSub, storageScope, readableSubPath, subStat, subFp } = ctx;
  let { ignoredByUser, manualVerified } = ctx;
  const subHash = getNonEmptyContentHash(subFp);
  const videoPath = await resolveReadableVideoPath(item, config);
  const videoStat = await fs.stat(videoPath);
  let videoFp: FileContentFingerprint | null = null;

  if (!options.bypassCache && db) {
    const lookedUp = await lookupSubtitleSyncCacheWithContentFallback({
      db,
      ctx,
      videoPath,
      videoStat,
      fingerprintCache: options.fingerprintCache
    });
    videoFp = lookedUp.videoFp;
    const cached = lookedUp.cached;
    if (ignoredByUser || manualVerified) {
      const rawSrt = cached ? undefined : await fs.readFile(readableSubPath, 'utf8');
      return hydrateFromSkippedContext(item, ctx, cached, rawSrt);
    }
    if (cached) {
      const merged: SubtitleSyncReport = { ...cached, ignoredByUser, manualVerified };
      return {
        item: updateItemExternalSubSync(item, activeSub.path, {
          ...activeSub,
          syncReport: merged
        }),
        report: merged
      };
    }
  }

  const rawSrt = await fs.readFile(readableSubPath, 'utf8');
  const spaCues = parseSrtDialogCues(rawSrt);
  options.onLog?.(
    'info',
    `Analyzing subtitle sync for ${item.fileName} (${String(spaCues.length)} cues)...`
  );
  const { report: baseReport, cachedRef } = await runCascadeForCues({
    item,
    config,
    videoPath,
    spaCues,
    options
  });

  // If an explicit Re-check found a real reference, clear stale manualVerified override.
  if (options.bypassCache && baseReport.referenceSource !== 'none' && manualVerified) {
    db?.setSubtitleSyncManualVerified(
      storageScope,
      activeSub.relativePath,
      subStat.size,
      false,
      subHash
    );
    manualVerified = false;
  }

  const autoKey = formatAutoSubtitleCompositeKey(storageScope, activeSub.relativePath);
  const isAuto =
    activeSub.downloadOrigin === 'auto' ||
    Boolean(
      db &&
      (db.getAllAutoDownloadedSubtitles().has(autoKey) ||
        (subHash && db.hasAutoDownloadedSubtitleByContentHash(subHash)))
    );

  let finalReport: SubtitleSyncReport = { ...baseReport, ignoredByUser, manualVerified };
  let updatedSub: ExternalSubtitleFile = { ...activeSub, syncReport: finalReport };

  const candidateAutoSrt =
    options.autoRepair && isAuto && canAutoRepairInScan(finalReport)
      ? rewriteSrtWithSyncReport(rawSrt, finalReport)
      : null;
  const autoVerify =
    candidateAutoSrt !== null
      ? verifyRepairedSrtInMemory(
          candidateAutoSrt,
          item.probe.durationSeconds,
          finalReport,
          cachedRef
        )
      : null;

  if (db && !videoFp && videoStat.size > 0) {
    videoFp = await computeFastFileFingerprint(videoPath, options.fingerprintCache);
  }
  const videoHash = getNonEmptyContentHash(videoFp);

  if (candidateAutoSrt !== null && autoVerify && !autoVerify.degraded) {
    await ensurePristineBackup(
      readableSubPath,
      config.configDir,
      storageScope,
      activeSub.relativePath
    );
    await writeAtomicFileSameDir(readableSubPath, candidateAutoSrt);
    options.fingerprintCache?.delete(readableSubPath);
    const postStat = await fs.stat(readableSubPath);
    const postSubFp = postStat.size > 0 ? await computeFastFileFingerprint(readableSubPath) : null;
    if (postSubFp) {
      options.fingerprintCache?.set(readableSubPath, postSubFp);
    }
    clearSubtitleSyncFlags({
      db,
      scope: storageScope,
      relativePath: activeSub.relativePath,
      preSubFp: subFp
    });
    ignoredByUser = false;
    manualVerified = false;
    finalReport = { ...autoVerify.postReport, ignoredByUser, manualVerified };
    updatedSub = { ...updatedSub, syncReport: finalReport };
    db?.setSubtitleSyncCache(
      buildSubtitleSyncCacheKey({
        subStorageScope: storageScope,
        subRelativePath: activeSub.relativePath,
        subStat: postStat,
        videoStat,
        subContentHash: getNonEmptyContentHash(postSubFp),
        videoContentHash: videoHash
      }),
      finalReport
    );
  } else {
    db?.setSubtitleSyncCache(
      buildSubtitleSyncCacheKey({
        subStorageScope: storageScope,
        subRelativePath: activeSub.relativePath,
        subStat,
        videoStat,
        subContentHash: subHash,
        videoContentHash: videoHash
      }),
      finalReport
    );
  }

  return {
    item: updateItemExternalSubSync(item, activeSub.path, updatedSub),
    report: finalReport
  };
}

/** Manually repairs an item's active `.spa.srt`, writing a shadow file if `INPUT_DIR` is `:ro`. */
export async function repairItemSubtitleSync(
  item: ScannedItem,
  config: AppConfig,
  db: ScanCacheDb | null
): Promise<VerifySubtitleSyncResult> {
  const activeSub = selectActiveSpanishSubtitle(
    item.externalSubtitles,
    formatConfigSubtitlesPrefix(config.configDir)
  );
  if (!activeSub) {
    throw new SubtitleSyncValidationError('No active non-forced Spanish subtitle found for item.');
  }

  const readableSubPath = await resolveReadablePath(config, activeSub.path, activeSub.relativePath);
  const videoPath = await resolveReadableVideoPath(item, config);
  const origScope = resolveSubtitleStorageScope(activeSub.path, config.configDir);
  const backupPath = getBackupFilePath(config.configDir, origScope, activeSub.relativePath);
  let sourceRaw: string;
  try {
    sourceRaw = await fs.readFile(backupPath, 'utf8');
  } catch {
    sourceRaw = await fs.readFile(readableSubPath, 'utf8');
  }
  const sourceCues = parseSrtDialogCues(sourceRaw);
  const { report, cachedRef } = await runCascadeForCues({
    item,
    config,
    videoPath,
    spaCues: sourceCues,
    options: {}
  });
  if (!isRepairableClassification(report.classification)) {
    throw new SubtitleSyncValidationError('Subtitle sync report is not repairable.');
  }

  const repairedContent = rewriteSrtWithSyncReport(sourceRaw, report);
  const { postReport, degraded } = verifyRepairedSrtInMemory(
    repairedContent,
    item.probe.durationSeconds,
    report,
    cachedRef
  );
  if (degraded) {
    throw new Error(
      'Automatic repair did not improve subtitle alignment. Try searching for another subtitle.'
    );
  }

  await ensurePristineBackup(readableSubPath, config.configDir, origScope, activeSub.relativePath);
  const preSubFp = await computeFastFileFingerprint(readableSubPath);
  const target = await resolveWritableRepairTarget(item, activeSub, config);
  await writeAtomicFileSameDir(target.targetPath, repairedContent);

  const [postStat, videoStat, postSubFp, videoFp] = await Promise.all([
    fs.stat(target.targetPath),
    fs.stat(videoPath),
    computeFastFileFingerprint(target.targetPath),
    computeFastFileFingerprint(videoPath)
  ]);
  clearSubtitleSyncFlags({
    db,
    scope: origScope,
    relativePath: activeSub.relativePath,
    preSubFp
  });
  clearSubtitleSyncFlags({
    db,
    scope: target.scope,
    relativePath: target.relativePath,
    preSubFp
  });

  const repairedReport: SubtitleSyncReport = {
    ...postReport,
    checkedAt: Temporal.Now.instant().toString()
  };

  db?.setSubtitleSyncCache(
    buildSubtitleSyncCacheKey({
      subStorageScope: target.scope,
      subRelativePath: target.relativePath,
      subStat: postStat,
      videoStat,
      subContentHash: getNonEmptyContentHash(postSubFp),
      videoContentHash: getNonEmptyContentHash(videoFp)
    }),
    repairedReport
  );

  const nextSub: ExternalSubtitleFile = {
    ...activeSub,
    path: target.targetPath,
    relativePath: target.relativePath,
    syncReport: repairedReport
  };

  return {
    item: updateItemExternalSubSync(item, activeSub.path, nextSub),
    report: repairedReport
  };
}

function sortCandidatesKeylessFirst(
  candidates: readonly SubtitleCandidate[]
): readonly SubtitleCandidate[] {
  return [...candidates].sort((a, b) => {
    const aKeyed = getSubtitleProviderAuthMode(a.provider) === 'keyed' ? 1 : 0;
    const bKeyed = getSubtitleProviderAuthMode(b.provider) === 'keyed' ? 1 : 0;
    if (aKeyed !== bKeyed) {
      return aKeyed - bKeyed;
    }
    return b.score - a.score;
  });
}

/** Searches and evaluates up to `MAX_CANDIDATES_PER_SEARCH` (8) candidates, stopping on first passing match. */
async function downloadAndEvaluateCandidate(
  item: ScannedItem,
  candidate: SubtitleCandidate,
  config: AppConfig,
  deps: SubtitleServiceDeps,
  tempDir: string,
  videoPath: string,
  cachedRef: CachedReference | null,
  onLog?: (level: LogLevel, message: string) => void
): Promise<{
  readonly rawCandidate: string;
  readonly report: SubtitleSyncReport;
  readonly cachedRef: CachedReference | null;
} | null> {
  let downloaded: ExternalSubtitleFile;
  try {
    downloaded = await downloadSubtitleCandidateForItem(item, candidate, config, {
      ...deps,
      targetDir: tempDir
    });
  } catch (err) {
    const msg =
      err instanceof ApiRateLimitError
        ? `Provider ${candidate.provider} rate-limited during search; continuing.`
        : `Candidate ${candidate.releaseName} failed: ${err instanceof Error ? err.message : String(err)}`;
    onLog?.('warn', msg);
    return null;
  }

  const rawCandidate = await fs.readFile(downloaded.path, 'utf8');
  const spaCues = parseSrtDialogCues(rawCandidate);
  if (cachedRef) {
    const report = evaluateSubtitleSyncAgainstReference(spaCues, cachedRef.refData, {
      durationSeconds: item.probe.durationSeconds,
      referenceSource: cachedRef.source,
      sampleStepMs: cachedRef.sampleStepMs,
      isStereoAudio: cachedRef.isStereoAudio
    });
    return { rawCandidate, report, cachedRef };
  }
  const cascade = await runCascadeForCues({ item, config, videoPath, spaCues, options: {} });
  return {
    rawCandidate,
    report: cascade.report,
    cachedRef: cascade.cachedRef ?? null
  };
}

export async function findBestSubtitleCandidateForItem(
  item: ScannedItem,
  config: AppConfig,
  db: ScanCacheDb | null,
  deps: SubtitleServiceDeps = {},
  onLog?: (level: LogLevel, message: string) => void
): Promise<VerifySubtitleSyncResult> {
  const candidates = await searchSpanishSubtitlesForItem(item, config, deps, onLog);
  const ordered = sortCandidatesKeylessFirst(candidates).slice(0, MAX_CANDIDATES_PER_SEARCH);
  if (ordered.length === 0) {
    return {
      item,
      report: selectActiveSpanishSubtitle(item.externalSubtitles)?.syncReport ?? null
    };
  }

  const videoPath = await resolveReadableVideoPath(item, config);
  const videoStat = await fs.stat(videoPath);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sub-search-'));
  let cachedRef: CachedReference | null = null;

  try {
    for (const candidate of ordered) {
      const evaluated = await downloadAndEvaluateCandidate(
        item,
        candidate,
        config,
        deps,
        tempDir,
        videoPath,
        cachedRef,
        onLog
      );
      if (!evaluated) {
        continue;
      }
      cachedRef = evaluated.cachedRef;
      const { rawCandidate, report } = evaluated;

      const passes =
        report.classification === 'OK' ||
        (isRepairableClassification(report.classification) &&
          report.meanCorr >= SUBTITLE_SYNC_FIND_BEST_MIN_CORR);
      if (!passes) {
        continue;
      }

      const finalSrt = isRepairableClassification(report.classification)
        ? rewriteSrtWithSyncReport(rawCandidate, report)
        : rawCandidate;
      const finalReport: SubtitleSyncReport = isRepairableClassification(report.classification)
        ? { ...report, repaired: true }
        : report;

      const existing = selectActiveSpanishSubtitle(
        item.externalSubtitles,
        formatConfigSubtitlesPrefix(config.configDir)
      );
      const readableExistingPath = existing
        ? await resolveReadablePath(config, existing.path, existing.relativePath)
        : undefined;
      const preSubFp = readableExistingPath
        ? await computeFastFileFingerprint(readableExistingPath)
        : null;
      const target = existing
        ? await resolveWritableRepairTarget(item, existing, config)
        : {
            targetPath: path.join(getConfigSubtitlesDir(config.configDir), `${item.id}.spa.srt`),
            relativePath: `${item.id}.spa.srt`,
            scope: 'config' as AutoDownloadedSubtitleScope
          };

      await writeAtomicFileSameDir(target.targetPath, finalSrt);
      if (existing) {
        const existingScope = resolveSubtitleStorageScope(existing.path, config.configDir);
        const existingBackupPath = getBackupFilePath(
          config.configDir,
          existingScope,
          existing.relativePath
        );
        await fs.rm(existingBackupPath, { force: true });
        db?.deleteAutoDownloadedSubtitlesByKeys([
          { storageScope: existingScope, relativePath: existing.relativePath }
        ]);
        clearSubtitleSyncFlags({
          db,
          scope: existingScope,
          relativePath: existing.relativePath,
          preSubFp
        });
      }
      const [postStat, postSubFp, videoFp] = await Promise.all([
        fs.stat(target.targetPath),
        computeFastFileFingerprint(target.targetPath),
        computeFastFileFingerprint(videoPath)
      ]);
      db?.setSubtitleSyncCache(
        buildSubtitleSyncCacheKey({
          subStorageScope: target.scope,
          subRelativePath: target.relativePath,
          subStat: postStat,
          videoStat,
          subContentHash: getNonEmptyContentHash(postSubFp),
          videoContentHash: getNonEmptyContentHash(videoFp)
        }),
        finalReport
      );
      db?.deleteAutoDownloadedSubtitlesByKeys([
        { storageScope: target.scope, relativePath: target.relativePath }
      ]);

      const nextSub: ExternalSubtitleFile = {
        path: target.targetPath,
        relativePath: target.relativePath,
        extension: path.extname(target.targetPath) || '.srt',
        language: asIso639_2Code('spa'),
        isForced: false,
        isHearingImpaired: false,
        isLanguageAmbiguous: false,
        downloadedFrom: candidate.provider,
        downloadOrigin: 'manual',
        syncReport: finalReport
      };
      return {
        item: updateItemExternalSubSync(item, existing?.path ?? target.targetPath, nextSub),
        report: finalReport
      };
    }

    return {
      item,
      report:
        selectActiveSpanishSubtitle(
          item.externalSubtitles,
          formatConfigSubtitlesPrefix(config.configDir)
        )?.syncReport ?? null
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

/** Deletes a writable `.spa.srt` (or shadow copy in `CONFIG_DIR/subtitles/`), its backup, and cache. */
export async function deleteItemSubtitleShadow(
  item: ScannedItem,
  config: AppConfig,
  db: ScanCacheDb | null
): Promise<ScannedItem> {
  const activeSub = selectActiveSpanishSubtitle(
    item.externalSubtitles,
    formatConfigSubtitlesPrefix(config.configDir)
  );
  if (!activeSub) {
    return item;
  }

  const scope = resolveSubtitleStorageScope(activeSub.path, config.configDir);
  try {
    await fs.access(path.dirname(activeSub.path), fs.constants.W_OK);
  } catch {
    throw new SubtitleSyncValidationError(
      'Subtitle directory is read-only; no writable shadow subtitle exists to delete.'
    );
  }
  const preSubFp = await computeFastFileFingerprint(activeSub.path);
  await fs.rm(activeSub.path, { force: true });
  const backupPath = getBackupFilePath(config.configDir, scope, activeSub.relativePath);
  await fs.rm(backupPath, { force: true });
  db?.deleteSubtitleSyncCache(scope, activeSub.relativePath);
  clearSubtitleSyncFlags({
    db,
    scope,
    relativePath: activeSub.relativePath,
    preSubFp
  });
  db?.deleteAutoDownloadedSubtitlesByKeys([
    {
      storageScope: scope,
      relativePath: activeSub.relativePath
    }
  ]);

  return {
    ...item,
    externalSubtitles: item.externalSubtitles.filter((s) => s.path !== activeSub.path)
  };
}

/** Prunes expired subtitle backup files under `CONFIG_DIR/subtitle-backups/`. */
export async function purgeExpiredBackups(
  configDir: string,
  maxAgeMs: number = SCAN_CACHE_RETENTION_MS
): Promise<number> {
  const dir = getBackupDir(configDir);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return 0;
  }
  const cutoff = Temporal.Now.instant().epochMilliseconds - maxAgeMs;
  let removed = 0;
  for (const name of entries) {
    const fullPath = path.join(dir, name);
    try {
      const stat = await fs.stat(fullPath);
      if (stat.mtimeMs < cutoff) {
        await fs.rm(fullPath, { force: true });
        removed += 1;
      }
    } catch {
      // Ignore concurrent deletion.
    }
  }
  return removed;
}
