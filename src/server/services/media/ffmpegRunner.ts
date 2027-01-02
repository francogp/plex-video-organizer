import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { createWeightedSubStep } from '../../../domain/concurrency.ts';
import {
  AUDIO_LOUDNORM_TARGET_I,
  AUDIO_LOUDNORM_TARGET_LRA,
  AUDIO_LOUDNORM_TARGET_TP,
  AUDIO_MEAN_QUIET_THRESHOLD_DB,
  AUDIO_PEAK_SUGGEST_THRESHOLD_DB,
  AUDIO_SAFE_PEAK_CEILING_DB,
  CONVERTIBLE_TEXT_SUBTITLE_CODEC_SET,
  SUBTITLE_SYNC_PREROLL_SEC,
  SUBTITLE_SYNC_WINDOW_SEC,
  SURROUND_MIN_CHANNELS,
  isLegacyTranscodeVideoCodec,
  isMatroskaIncompatibleAudioCodec,
  LANGUAGE_CODE_MAP,
  type AudioOutputCodec,
  type AudioSuggestionKind,
  type ConvertibleTextSubtitleCodec,
  type LanguageAlias,
  type LegacyTranscodeVideoCodec,
  type MatroskaIncompatibleAudioCodec
} from '../../../domain/constants.ts';
import { resolveIncludedInternalSubtitleOrders } from '../../../domain/trackSelection.ts';
import {
  asIso639_2Code,
  type AudioNormalizationConfig,
  type AudioStreamInfo,
  type AudioTrackAnalysis,
  type ExternalSubtitleFile,
  type Iso639_2Code,
  type MediaProbeSummary,
  type ScannedItem,
  type SubtitleStreamInfo,
  type VideoStreamInfo
} from '../../../domain/types.ts';

interface FfprobeSideData {
  readonly side_data_type?: string;
}

interface FfprobeRawStream {
  readonly index?: number;
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly profile?: string;
  readonly width?: number;
  readonly height?: number;
  readonly pix_fmt?: string;
  readonly bits_per_raw_sample?: string;
  readonly color_transfer?: string;
  readonly channels?: number;
  readonly channel_layout?: string;
  readonly bit_rate?: string;
  readonly sample_rate?: string;
  readonly side_data_list?: readonly FfprobeSideData[];
  readonly disposition?: {
    readonly default?: number;
    readonly dub?: number;
    readonly original?: number;
    readonly comment?: number;
    readonly forced?: number;
    readonly hearing_impaired?: number;
    readonly visual_impaired?: number;
    readonly attached_pic?: number;
  };
  readonly tags?: {
    readonly language?: string;
    readonly title?: string;
    readonly BPS?: string;
  };
}

interface FfprobeRawOutput {
  readonly format?: {
    readonly format_name?: string;
    readonly duration?: string;
    readonly size?: string;
    readonly bit_rate?: string;
  };
  readonly streams?: readonly FfprobeRawStream[];
}

const PERCENT_MAX = 100;
const MICROSECONDS_PER_SECOND = 1_000_000;
const DEFAULT_FFMPEG_STALL_TIMEOUT_MS = 120_000;
const REMUX_FFMPEG_STALL_TIMEOUT_MS = 300_000;
const FFMPEG_STAT_TIMEOUT_MS = 5_000;
const FFMPEG_VERSION_TIMEOUT_MS = 3000;
const UTF8_BOM_FIRST = 0xef;
const UTF8_BOM_SECOND = 0xbb;
const UTF8_BOM_THIRD = 0xbf;
const UTF16LE_BOM_FIRST = 0xff;
const UTF16LE_BOM_SECOND = 0xfe;
const MKV_MIN_RESERVE_INDEX_BYTES = 131_072;
const MKV_RESERVE_INDEX_BYTES_PER_HOUR = 262_144;
const MKV_RESERVE_BYTES_PER_STREAM = 8_192;
const SECONDS_PER_HOUR = 3600;

export interface FfmpegExecutionOptions {
  readonly outputPath?: string;
  readonly stallTimeoutMs?: number;
}

function resolveIsoCode(rawLang?: string): Iso639_2Code {
  if (!rawLang) {
    return asIso639_2Code('und');
  }
  const lower = rawLang.trim().toLowerCase();
  if (Object.hasOwn(LANGUAGE_CODE_MAP, lower)) {
    return asIso639_2Code(LANGUAGE_CODE_MAP[lower as LanguageAlias]);
  }
  return /^[a-z]{3}$/.test(lower) ? asIso639_2Code(lower) : asIso639_2Code('und');
}

const TEN_BIT_DEPTH = 10;
const PIX_FMT_TEN_BIT_REGEX = /(?:^p0|p)10(?:le|be)?$|10(?:le|be)$/i;
const PROFILE_TEN_BIT_REGEX = /\b(?:main|high)\s*10\b/i;

function inferVideoBitDepth(stream: FfprobeRawStream): number | undefined {
  if (stream.bits_per_raw_sample) {
    const bitDepth = Number(stream.bits_per_raw_sample);
    if (Number.isInteger(bitDepth) && bitDepth > 0) {
      return bitDepth;
    }
  }
  if (stream.pix_fmt && PIX_FMT_TEN_BIT_REGEX.test(stream.pix_fmt.trim())) {
    return TEN_BIT_DEPTH;
  }
  if (stream.profile && PROFILE_TEN_BIT_REGEX.test(stream.profile)) {
    return TEN_BIT_DEPTH;
  }
  return undefined;
}

/** Runs `ffprobe` without a shell and maps streams to `MediaProbeSummary`. */
function mapVideoStream(stream: NonNullable<FfprobeRawOutput['streams']>[number]): VideoStreamInfo {
  const sideDataTypes = (stream.side_data_list ?? []).map((sd) =>
    (sd.side_data_type ?? '').toLowerCase()
  );
  const hasDolbyVision = sideDataTypes.some(
    (type) => type.includes('dovi') || type.includes('dolby vision')
  );
  const hasHdr10Plus = sideDataTypes.some(
    (type) => type.includes('2094') || type.includes('hdr10+') || type.includes('hdr dynamic')
  );
  return {
    index: stream.index ?? 0,
    codecName: stream.codec_name ?? 'unknown',
    profile: stream.profile,
    width: stream.width ?? 0,
    height: stream.height ?? 0,
    bitDepth: inferVideoBitDepth(stream),
    colorTransfer: stream.color_transfer,
    hasDolbyVision: hasDolbyVision || undefined,
    hasHdr10Plus: hasHdr10Plus || undefined,
    isDefault: stream.disposition?.default === 1 || undefined
  };
}

function parsePositiveNumber(raw?: string): number | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function mapAudioStream(
  stream: NonNullable<FfprobeRawOutput['streams']>[number],
  streamOrder: number
): AudioStreamInfo {
  const disp = stream.disposition;
  return {
    index: stream.index ?? 0,
    streamOrder,
    codecName: stream.codec_name ?? 'unknown',
    profile: stream.profile,
    language: resolveIsoCode(stream.tags?.language),
    title: stream.tags?.title,
    channels: stream.channels ?? 2,
    channelLayout: stream.channel_layout,
    bitrateBps: parsePositiveNumber(stream.bit_rate) ?? parsePositiveNumber(stream.tags?.BPS),
    sampleRateHz: parsePositiveNumber(stream.sample_rate),
    isDefault: disp?.default === 1,
    isCommentary: disp?.comment === 1 || undefined,
    isAudioDescription: disp?.visual_impaired === 1 || undefined,
    isHearingImpaired: disp?.hearing_impaired === 1 || undefined,
    isOriginal: disp?.original === 1 || undefined,
    isDub: disp?.dub === 1 || undefined
  };
}

function buildMediaProbeSummary(parsed: FfprobeRawOutput): MediaProbeSummary {
  const videoStreams: VideoStreamInfo[] = [];
  const audioStreams: AudioStreamInfo[] = [];
  const subtitleStreams: SubtitleStreamInfo[] = [];
  let audioOrder = 0;
  let subOrder = 0;

  for (const stream of parsed.streams ?? []) {
    if (stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1) {
      videoStreams.push(mapVideoStream(stream));
    } else if (stream.codec_type === 'audio') {
      audioStreams.push(mapAudioStream(stream, audioOrder));
      audioOrder += 1;
    } else if (stream.codec_type === 'subtitle') {
      subtitleStreams.push({
        index: stream.index ?? 0,
        streamOrder: subOrder,
        codecName: stream.codec_name ?? 'unknown',
        language: resolveIsoCode(stream.tags?.language),
        title: stream.tags?.title,
        isForced: stream.disposition?.forced === 1,
        isHearingImpaired: stream.disposition?.hearing_impaired === 1
      });
      subOrder += 1;
    }
  }

  return {
    formatName: parsed.format?.format_name ?? 'unknown',
    durationSeconds: Number(parsed.format?.duration ?? '0') || 0,
    sizeBytes: Number(parsed.format?.size ?? '0') || 0,
    bitrateBps: Number(parsed.format?.bit_rate ?? '0') || 0,
    videoStreams,
    audioStreams,
    subtitleStreams
  };
}

export async function probeMedia(filePath: string): Promise<MediaProbeSummary> {
  const stdout = await new Promise<string>((resolve, reject): void => {
    const ffprobeBin = process.env['FFPROBE_BIN'] ?? 'ffprobe';
    const child = spawn(
      ffprobeBin,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code): void => {
      if (code === 0) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      } else {
        reject(
          new Error(
            `ffprobe exited with code ${String(code)}: ${Buffer.concat(errChunks).toString('utf8')}`
          )
        );
      }
    });
  });

  return buildMediaProbeSummary(JSON.parse(stdout) as FfprobeRawOutput);
}

/** Normalizes non-UTF-8 text subtitles to UTF-8 in a temporary file for safe `ffmpeg` muxing. */
export async function normalizeSubtitleToUtf8(
  sub: ExternalSubtitleFile,
  tempDir: string
): Promise<{ readonly inputPath: string; readonly tempCreated?: string }> {
  if (sub.extension === '.sub' && sub.idxPairPath) {
    return { inputPath: sub.idxPairPath };
  }
  const raw = await fs.readFile(sub.path);
  if (raw.length >= 2 && raw[0] === UTF16LE_BOM_FIRST && raw[1] === UTF16LE_BOM_SECOND) {
    const decoded = new TextDecoder('utf-16le').decode(raw.subarray(2));
    const outPath = path.join(tempDir, `${path.basename(sub.path)}.utf8${sub.extension}`);
    await fs.writeFile(outPath, decoded, 'utf8');
    return { inputPath: outPath, tempCreated: outPath };
  }
  const hasUtf8Bom =
    raw.length >= 3 &&
    raw[0] === UTF8_BOM_FIRST &&
    raw[1] === UTF8_BOM_SECOND &&
    raw[2] === UTF8_BOM_THIRD;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(hasUtf8Bom ? raw.subarray(3) : raw);
    return { inputPath: sub.path };
  } catch {
    const decoded = new TextDecoder('windows-1252').decode(raw);
    const outPath = path.join(tempDir, `${path.basename(sub.path)}.utf8${sub.extension}`);
    await fs.writeFile(outPath, decoded, 'utf8');
    return { inputPath: outPath, tempCreated: outPath };
  }
}

export interface LoudnormMeasurements {
  readonly inputI: string;
  readonly inputTp: string;
  readonly inputLra: string;
  readonly inputThresh: string;
  readonly targetOffset: string;
}

const DEFAULT_AUDIO_NORMALIZATION: AudioNormalizationConfig = {
  mode: 'copy',
  codec: 'auto',
  downmixStereo: false
};

interface AudioEncoderSpec {
  readonly encoder: string;
  readonly stereoBitrate?: string;
  readonly surroundBitrate?: string;
}

const SOURCE_AUDIO_ENCODER_MAP = new Map<string, AudioEncoderSpec>([
  ['aac', { encoder: 'aac', stereoBitrate: '256k', surroundBitrate: '384k' }],
  ['ac3', { encoder: 'ac3', stereoBitrate: '384k', surroundBitrate: '640k' }],
  ['eac3', { encoder: 'eac3', stereoBitrate: '384k', surroundBitrate: '640k' }],
  ['flac', { encoder: 'flac' }],
  ['opus', { encoder: 'libopus', stereoBitrate: '192k', surroundBitrate: '320k' }],
  ['mp3', { encoder: 'libmp3lame', stereoBitrate: '320k', surroundBitrate: '320k' }]
]);

function parseVolumedetectStderr(
  stderr: string
): { readonly meanVolumeDb: number; readonly maxVolumeDb: number } | null {
  const meanMatch = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i.exec(stderr);
  const maxMatch = /max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i.exec(stderr);
  if (!meanMatch?.[1] || !maxMatch?.[1]) {
    return null;
  }
  const meanVolumeDb = Number(meanMatch[1]);
  const maxVolumeDb = Number(maxMatch[1]);
  if (!Number.isFinite(meanVolumeDb) || !Number.isFinite(maxVolumeDb)) {
    return null;
  }
  return { meanVolumeDb, maxVolumeDb };
}

function classifyAudioSuggestion(
  meanVolumeDb: number,
  maxVolumeDb: number
): { readonly suggestion: AudioSuggestionKind; readonly recommendedGainDb: number } {
  const rawGain = AUDIO_SAFE_PEAK_CEILING_DB - maxVolumeDb;
  const recommendedGainDb = rawGain > 0 ? Math.round(rawGain * 10) / 10 : 0;

  if (meanVolumeDb <= AUDIO_MEAN_QUIET_THRESHOLD_DB) {
    return { suggestion: 'loudnorm', recommendedGainDb };
  }
  if (maxVolumeDb <= AUDIO_PEAK_SUGGEST_THRESHOLD_DB && recommendedGainDb > 0) {
    return { suggestion: 'peak-gain', recommendedGainDb };
  }
  return { suggestion: 'ok', recommendedGainDb: 0 };
}

function parseLoudnormJsonStderr(stderr: string): LoudnormMeasurements | null {
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    const raw = JSON.parse(stderr.slice(start, end + 1)) as Readonly<Record<string, unknown>>;
    const inputI = typeof raw['input_i'] === 'string' ? raw['input_i'] : null;
    const inputTp = typeof raw['input_tp'] === 'string' ? raw['input_tp'] : null;
    const inputLra = typeof raw['input_lra'] === 'string' ? raw['input_lra'] : null;
    const inputThresh = typeof raw['input_thresh'] === 'string' ? raw['input_thresh'] : null;
    const targetOffset = typeof raw['target_offset'] === 'string' ? raw['target_offset'] : null;
    if (!inputI || !inputTp || !inputLra || !inputThresh || !targetOffset) {
      return null;
    }
    return { inputI, inputTp, inputLra, inputThresh, targetOffset };
  } catch {
    return null;
  }
}

export interface FfmpegProgressUpdate {
  readonly percent: number;
  readonly etaSeconds?: number;
  readonly speed?: number;
  readonly outTimeSec?: number;
}

const PROGRESS_THROTTLE_MS = 1000;
const MS_PER_SECOND = 1000;

function parseFfmpegSpeed(line: string): number | undefined {
  const rawSpeed = line.slice('speed='.length).trim();
  if (!rawSpeed.endsWith('x')) {
    return undefined;
  }
  const parsed = Number(rawSpeed.slice(0, -1));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function computeFfmpegEtaSeconds(
  durationSeconds: number,
  outTimeSec: number,
  percent: number,
  lastSpeed: number | undefined,
  elapsedSec: number
): number | undefined {
  const remainingMediaSec = Math.max(0, durationSeconds - outTimeSec);
  if (lastSpeed !== undefined && lastSpeed > 0) {
    return Math.max(0, Math.round(remainingMediaSec / lastSpeed));
  }
  if (percent > 0 && elapsedSec > 0) {
    return Math.max(0, Math.round((elapsedSec * (PERCENT_MAX - percent)) / percent));
  }
  return undefined;
}

interface FfmpegProgressParserState {
  buffer: string;
  lastSpeed: number | undefined;
  lastPercent: number;
  lastEmitAtMs: number;
  readonly startedAtMs: number;
}

const FFMPEG_PROGRESS_KEY_REGEX =
  /^(?:frame|fps|stream_\d+_\d+_q|bitrate|total_size|out_time_us|out_time_ms|out_time|dup_frames|drop_frames|speed|progress)=/;

function parseFfmpegProgressChunk(
  chunkText: string,
  durationSeconds: number,
  state: FfmpegProgressParserState,
  onProgress?: (update: FfmpegProgressUpdate) => void
): string[] {
  const nonProgressLines: string[] = [];
  state.buffer += chunkText;
  const lines = state.buffer.split(/\r?\n/);
  state.buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (line.startsWith('speed=')) {
      state.lastSpeed = parseFfmpegSpeed(line) ?? state.lastSpeed;
      continue;
    }
    if (line.startsWith('out_time_us=')) {
      if (durationSeconds <= 0 || !onProgress) {
        continue;
      }
      const us = Number(line.slice('out_time_us='.length));
      if (!Number.isFinite(us) || us < 0) {
        continue;
      }
      const outTimeSec = us / MICROSECONDS_PER_SECOND;
      const percent = Math.min(
        PERCENT_MAX,
        Math.round((outTimeSec / durationSeconds) * PERCENT_MAX)
      );
      const nowMs = performance.now();
      if (percent !== state.lastPercent || nowMs - state.lastEmitAtMs >= PROGRESS_THROTTLE_MS) {
        state.lastPercent = percent;
        state.lastEmitAtMs = nowMs;
        const etaSeconds = computeFfmpegEtaSeconds(
          durationSeconds,
          outTimeSec,
          percent,
          state.lastSpeed,
          (nowMs - state.startedAtMs) / MS_PER_SECOND
        );
        onProgress({ percent, etaSeconds, speed: state.lastSpeed, outTimeSec });
      }
      continue;
    }
    if (FFMPEG_PROGRESS_KEY_REGEX.test(line)) {
      continue;
    }
    if (line.length > 0) {
      nonProgressLines.push(line);
    }
  }
  return nonProgressLines;
}

interface OutputFileSnapshot {
  readonly size: number;
  readonly mtimeMs: number;
}

async function readOutputStatSnapshot(outputPath: string): Promise<OutputFileSnapshot | null> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const stat = await Promise.race([
      fs.stat(outputPath),
      new Promise<never>((_resolve, reject): void => {
        timeoutId = setTimeout((): void => {
          reject(new Error(`fs.stat timed out after ${String(FFMPEG_STAT_TIMEOUT_MS)}ms`));
        }, FFMPEG_STAT_TIMEOUT_MS);
      })
    ]);
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

function createFfmpegStallWatchdog(
  child: ChildProcess,
  options: FfmpegExecutionOptions,
  isSettled: () => boolean,
  onStall: (err: Error) => void,
  registerChild?: (child: ChildProcess | null) => void
): { readonly clear: () => void; readonly reset: () => void } {
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_FFMPEG_STALL_TIMEOUT_MS;
  const outputPath = options.outputPath;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let lastSnapshot: OutputFileSnapshot | undefined;

  function triggerStall(): void {
    registerChild?.(null);
    try {
      if (!child.kill('SIGKILL')) {
        child.kill();
      }
    } catch {
      // Process already exited before watchdog fired.
    }
    onStall(new Error(`ffmpeg stalled with no output for ${String(stallTimeoutMs)}ms`));
  }

  function clear(): void {
    generation += 1;
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  }

  function reset(): void {
    clear();
    if (stallTimeoutMs <= 0 || isSettled()) {
      return;
    }
    const scheduledGeneration = generation;
    stallTimer = setTimeout((): void => {
      if (isSettled() || scheduledGeneration !== generation) {
        return;
      }
      if (!outputPath) {
        triggerStall();
        return;
      }
      void readOutputStatSnapshot(outputPath).then((snapshot): void => {
        if (isSettled() || scheduledGeneration !== generation) {
          return;
        }
        if (!snapshot) {
          triggerStall();
          return;
        }
        if (
          lastSnapshot === undefined ||
          snapshot.size !== lastSnapshot.size ||
          snapshot.mtimeMs !== lastSnapshot.mtimeMs
        ) {
          lastSnapshot = snapshot;
          reset();
          return;
        }
        triggerStall();
      });
    }, stallTimeoutMs);
  }

  return { clear, reset };
}

interface FfmpegExecutionMonitor {
  readonly progressState: FfmpegProgressParserState;
  readonly settle: () => boolean;
  readonly resetWatchdog: () => void;
}

function createFfmpegExecutionMonitor(
  child: ChildProcess,
  options: FfmpegExecutionOptions,
  reject: (err: Error) => void,
  registerChild?: (child: ChildProcess | null) => void
): FfmpegExecutionMonitor {
  const progressState: FfmpegProgressParserState = {
    buffer: '',
    lastSpeed: undefined,
    lastPercent: -1,
    lastEmitAtMs: 0,
    startedAtMs: performance.now()
  };
  let settled = false;
  const watchdog = createFfmpegStallWatchdog(
    child,
    options,
    () => settled,
    (err) => {
      settled = true;
      reject(err);
    },
    registerChild
  );
  watchdog.reset();

  return {
    progressState,
    settle: (): boolean => {
      if (settled) {
        return false;
      }
      settled = true;
      watchdog.clear();
      registerChild?.(null);
      return true;
    },
    resetWatchdog: () => watchdog.reset()
  };
}

function runFfmpegProcess(
  args: readonly string[],
  durationSeconds: number,
  onProgress?: (update: FfmpegProgressUpdate) => void,
  registerChild?: (child: ChildProcess | null) => void,
  options: FfmpegExecutionOptions = {}
): Promise<string> {
  return new Promise((resolve, reject): void => {
    const ffmpegBin = process.env['FFMPEG_BIN'] ?? 'ffmpeg';
    const child = spawn(ffmpegBin, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    registerChild?.(child);
    const errChunks: Buffer[] = [];
    const monitor = createFfmpegExecutionMonitor(child, options, reject, registerChild);

    child.stdout?.on('data', (chunk: Buffer): void => {
      monitor.resetWatchdog();
      parseFfmpegProgressChunk(
        chunk.toString('utf8'),
        durationSeconds,
        monitor.progressState,
        onProgress
      );
    });

    child.stderr?.on('data', (chunk: Buffer): void => {
      monitor.resetWatchdog();
      errChunks.push(chunk);
    });
    child.on('error', (err): void => {
      if (!monitor.settle()) {
        return;
      }
      reject(err);
    });
    child.on('close', (code): void => {
      if (!monitor.settle()) {
        return;
      }
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code === 0) {
        onProgress?.({
          percent: PERCENT_MAX,
          etaSeconds: 0,
          speed: monitor.progressState.lastSpeed
        });
        resolve(stderr);
      } else {
        reject(new Error(`ffmpeg exited with code ${String(code)}: ${stderr}`));
      }
    });
  });
}

function runFfmpegStderr(
  args: readonly string[],
  registerChild?: (child: ChildProcess | null) => void,
  stallTimeoutMs = DEFAULT_FFMPEG_STALL_TIMEOUT_MS
): Promise<string> {
  return runFfmpegProcess(args, 0, undefined, registerChild, { stallTimeoutMs });
}

/** Runs `ffmpeg -vn -sn -dn -af volumedetect` for a single audio stream. */
export async function analyzeAudioVolume(
  filePath: string,
  streamOrder: number,
  durationSeconds = 0,
  onProgress?: (update: FfmpegProgressUpdate) => void,
  registerChild?: (child: ChildProcess | null) => void,
  stallTimeoutMs = DEFAULT_FFMPEG_STALL_TIMEOUT_MS
): Promise<AudioTrackAnalysis | null> {
  const args = [
    '-nostdin',
    '-hide_banner',
    '-nostats',
    '-threads',
    '0',
    '-vn',
    '-sn',
    '-dn',
    '-i',
    filePath,
    '-map',
    `0:a:${String(streamOrder)}`,
    '-af',
    'volumedetect',
    '-f',
    'null',
    '-'
  ];
  const stderr =
    onProgress && durationSeconds > 0
      ? await runFfmpegProcess(
          [...args, '-progress', 'pipe:1'],
          durationSeconds,
          onProgress,
          registerChild,
          { stallTimeoutMs }
        )
      : await runFfmpegStderr(args, registerChild, stallTimeoutMs);
  const parsed = parseVolumedetectStderr(stderr);
  if (!parsed) {
    return null;
  }
  const classified = classifyAudioSuggestion(parsed.meanVolumeDb, parsed.maxVolumeDb);
  return {
    streamOrder,
    meanVolumeDb: parsed.meanVolumeDb,
    maxVolumeDb: parsed.maxVolumeDb,
    suggestion: classified.suggestion,
    recommendedGainDb: classified.recommendedGainDb
  };
}

/** Executes pass 1 of EBU R128 2-pass `loudnorm` measurement for an audio stream. */
export async function measureLoudnormPass1(
  filePath: string,
  streamOrder: number,
  downmixStereo: boolean,
  durationSeconds = 0,
  onProgress?: (update: FfmpegProgressUpdate) => void,
  registerChild?: (child: ChildProcess | null) => void
): Promise<LoudnormMeasurements> {
  const args = [
    '-hide_banner',
    '-nostats',
    '-threads',
    '0',
    '-vn',
    '-sn',
    '-dn',
    '-i',
    filePath,
    '-map',
    `0:a:${String(streamOrder)}`
  ];
  if (downmixStereo) {
    args.push('-ac', '2');
  }
  args.push(
    '-af',
    `loudnorm=I=${String(AUDIO_LOUDNORM_TARGET_I)}:TP=${String(AUDIO_LOUDNORM_TARGET_TP)}:LRA=${String(AUDIO_LOUDNORM_TARGET_LRA)}:print_format=json`,
    '-progress',
    'pipe:1',
    '-f',
    'null',
    '-'
  );
  const stderr = await runFfmpegProcess(args, durationSeconds, onProgress, registerChild);
  const measured = parseLoudnormJsonStderr(stderr);
  if (!measured) {
    throw new Error(
      `Failed to parse loudnorm pass 1 measurements for stream ${String(streamOrder)}`
    );
  }
  return measured;
}

function resolveAudioEncoderArgs(
  sourceCodec: string,
  targetCodec: AudioOutputCodec,
  outIdx: number,
  channels: number,
  downmixStereo: boolean
): readonly string[] {
  const targetChannels = downmixStereo && channels > 2 ? 2 : channels;
  const normalizedSource = sourceCodec.toLowerCase();
  const isLegacyIncompatible =
    targetCodec === 'auto' && isMatroskaIncompatibleAudioCodec(normalizedSource);
  const resolvedKey = isLegacyIncompatible
    ? 'aac'
    : targetCodec === 'auto'
      ? SOURCE_AUDIO_ENCODER_MAP.has(normalizedSource)
        ? normalizedSource
        : 'ac3'
      : targetCodec;

  const spec = SOURCE_AUDIO_ENCODER_MAP.get(resolvedKey) ?? SOURCE_AUDIO_ENCODER_MAP.get('ac3')!;
  const args = [`-c:a:${String(outIdx)}`, spec.encoder];
  const bitrate = isLegacyIncompatible
    ? targetChannels === 1
      ? LEGACY_AUDIO_MONO_BITRATE
      : targetChannels > 2
        ? LEGACY_AUDIO_SURROUND_BITRATE
        : LEGACY_AUDIO_STEREO_BITRATE
    : targetChannels > 2
      ? spec.surroundBitrate
      : spec.stereoBitrate;
  if (bitrate) {
    args.push(`-b:a:${String(outIdx)}`, bitrate);
  }
  if (downmixStereo && channels > 2) {
    args.push(`-ac:a:${String(outIdx)}`, '2');
  }
  return args;
}

const GENPTS_FORMAT_TOKENS: ReadonlySet<string> = new Set([
  'avi',
  'mpeg',
  'mpegts',
  'mpegvideo',
  'svcd',
  'vcd',
  'vob',
  'asf',
  'rm',
  'flv'
]);

const GENPTS_FALLBACK_EXTENSIONS: ReadonlySet<string> = new Set([
  '.avi',
  '.mpg',
  '.mpeg',
  '.m2v',
  '.mpv',
  '.vob',
  '.ts',
  '.m2ts',
  '.mts',
  '.dat',
  '.wmv',
  '.asf',
  '.rm',
  '.rmvb',
  '.flv'
]);

const LEGACY_VIDEO_TRANSCODE_ARGS = [
  '-c:v',
  'libx264',
  '-preset',
  'medium',
  '-crf',
  '20',
  '-pix_fmt',
  'yuv420p',
  '-fps_mode',
  'passthrough',
  '-vf',
  'scale=trunc(iw/2)*2:trunc(ih/2)*2'
] as const;

const STANDARD_AUDIO_SAMPLE_RATES: ReadonlySet<number> = new Set([32_000, 44_100, 48_000]);
const LEGACY_AUDIO_FALLBACK_SAMPLE_RATE_HZ = '48000';
const LEGACY_AUDIO_MONO_BITRATE = '96k';
const LEGACY_AUDIO_STEREO_BITRATE = '128k';
const LEGACY_AUDIO_SURROUND_BITRATE = '384k';

export interface AutoTranscodeAudioEntry {
  readonly streamOrder: number;
  readonly from: MatroskaIncompatibleAudioCodec;
  readonly to: Exclude<AudioOutputCodec, 'auto'>;
}

export interface AutoTranscodePlan {
  readonly video?: { readonly from: LegacyTranscodeVideoCodec; readonly to: 'h264' };
  readonly audio: readonly AutoTranscodeAudioEntry[];
  readonly summary: string;
}

/** Resolves automatic compatibility transcoding requirements for legacy RealMedia streams. */
export function resolveAutoTranscodePlan(item: ScannedItem): AutoTranscodePlan {
  const rawVideoCodec = item.probe.videoStreams[0]?.codecName.toLowerCase();
  const video =
    rawVideoCodec && isLegacyTranscodeVideoCodec(rawVideoCodec)
      ? { from: rawVideoCodec, to: 'h264' as const }
      : undefined;

  const normCodec = item.trackSelection.audioNormalization?.codec ?? 'auto';
  const targetAudioCodec: Exclude<AudioOutputCodec, 'auto'> =
    normCodec === 'auto' ? 'aac' : normCodec;
  const audio: AutoTranscodeAudioEntry[] = [];
  for (const track of item.trackSelection.audioTracks) {
    if (!track.include) {
      continue;
    }
    const stream = item.probe.audioStreams.find((s) => s.streamOrder === track.streamOrder);
    const codec = stream?.codecName.toLowerCase();
    if (codec && isMatroskaIncompatibleAudioCodec(codec)) {
      audio.push({ streamOrder: track.streamOrder, from: codec, to: targetAudioCodec });
    }
  }

  const summaryParts: string[] = [];
  if (video) {
    summaryParts.push(`${video.from} -> ${video.to}`);
  }
  const seenAudioPairs = new Set<string>();
  for (const entry of audio) {
    const pair = `${entry.from} -> ${entry.to}`;
    if (!seenAudioPairs.has(pair)) {
      seenAudioPairs.add(pair);
      summaryParts.push(pair);
    }
  }

  return { video, audio, summary: summaryParts.join(', ') };
}

export interface FfmpegRemuxOptions {
  readonly forceGenpts?: boolean;
  readonly disableMpeg4UnpackBframes?: boolean;
  readonly videoThreads?: number;
}

const MISSING_TIMESTAMP_ERROR_REGEX =
  /can't write packet with unknown timestamp|timestamps are unset in a packet/i;

/** Returns true when FFmpeg failed because Matroska rejected packets with unset PTS/DTS. */
export function isMissingTimestampRemuxError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return MISSING_TIMESTAMP_ERROR_REGEX.test(msg);
}

function needsGenptsInput(item: ScannedItem, options?: FfmpegRemuxOptions): boolean {
  if (options?.forceGenpts) {
    return true;
  }
  if (
    !options?.disableMpeg4UnpackBframes &&
    item.probe.videoStreams[0]?.codecName.toLowerCase() === 'mpeg4'
  ) {
    return true;
  }
  const rawFormat = item.probe.formatName.trim().toLowerCase();
  if (rawFormat && rawFormat !== 'unknown') {
    return rawFormat.split(',').some((token) => GENPTS_FORMAT_TOKENS.has(token.trim()));
  }
  return GENPTS_FALLBACK_EXTENSIONS.has(path.extname(item.sourcePath).toLowerCase());
}

/** Computes Matroska `-reserve_index_space` bytes scaled by duration and total stream count. */
function computeMkvReserveIndexBytes(durationSeconds: number, streamCount = 0): number {
  const safeSeconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  const safeStreams = Number.isFinite(streamCount) && streamCount > 0 ? Math.floor(streamCount) : 0;
  return Math.max(
    MKV_MIN_RESERVE_INDEX_BYTES,
    Math.ceil(safeSeconds / SECONDS_PER_HOUR) * MKV_RESERVE_INDEX_BYTES_PER_HOUR +
      safeStreams * MKV_RESERVE_BYTES_PER_STREAM
  );
}

function resolveAudioFilterExpr(
  norm: AudioNormalizationConfig,
  gainDb: number,
  measured: LoudnormMeasurements | undefined
): string | null {
  if (norm.mode === 'peak') {
    return gainDb > 0 ? `volume=${String(gainDb)}dB` : null;
  }
  if (norm.mode === 'loudnorm') {
    if (measured) {
      return (
        `loudnorm=I=${String(AUDIO_LOUDNORM_TARGET_I)}:TP=${String(AUDIO_LOUDNORM_TARGET_TP)}:LRA=${String(AUDIO_LOUDNORM_TARGET_LRA)}:` +
        `measured_I=${measured.inputI}:measured_TP=${measured.inputTp}:measured_LRA=${measured.inputLra}:` +
        `measured_thresh=${measured.inputThresh}:offset=${measured.targetOffset}:linear=true`
      );
    }
    return `loudnorm=I=${String(AUDIO_LOUDNORM_TARGET_I)}:TP=${String(AUDIO_LOUDNORM_TARGET_TP)}:LRA=${String(AUDIO_LOUDNORM_TARGET_LRA)}`;
  }
  return null;
}

interface AppendAudioStreamRemuxOptions {
  readonly args: string[];
  readonly item: ScannedItem;
  readonly track: ScannedItem['trackSelection']['audioTracks'][number];
  readonly outIdx: number;
  readonly norm: AudioNormalizationConfig;
  readonly needsPerStreamAudio: boolean;
  readonly loudnormByStreamOrder?: ReadonlyMap<number, LoudnormMeasurements>;
}

function appendAudioStreamRemuxArgs(options: AppendAudioStreamRemuxOptions): void {
  const { args, item, track, outIdx, norm, needsPerStreamAudio, loudnormByStreamOrder } = options;
  args.push('-map', `0:a:${String(track.streamOrder)}`);
  args.push(`-metadata:s:a:${String(outIdx)}`, `language=${track.language}`);

  if (!needsPerStreamAudio) {
    return;
  }

  const probeStream = item.probe.audioStreams.find(
    (s): boolean => s.streamOrder === track.streamOrder
  );
  const channels = probeStream?.channels ?? 2;
  const sourceCodec = probeStream?.codecName ?? 'ac3';
  const needsIncompatibleTranscode = isMatroskaIncompatibleAudioCodec(sourceCodec.toLowerCase());
  const analysis = item.probe.audioAnalysis?.find(
    (a): boolean => a.streamOrder === track.streamOrder
  );
  const filterExpr = resolveAudioFilterExpr(
    norm,
    analysis?.recommendedGainDb ?? 0,
    loudnormByStreamOrder?.get(track.streamOrder)
  );
  const needsDownmix = norm.downmixStereo && channels > 2;
  if (!filterExpr && !needsDownmix && !needsIncompatibleTranscode) {
    args.push(`-c:a:${String(outIdx)}`, 'copy');
    return;
  }

  if (filterExpr) {
    args.push(`-filter:a:${String(outIdx)}`, filterExpr);
  }
  args.push(
    ...resolveAudioEncoderArgs(sourceCodec, norm.codec, outIdx, channels, norm.downmixStereo)
  );
  if (
    needsIncompatibleTranscode &&
    (!probeStream?.sampleRateHz || !STANDARD_AUDIO_SAMPLE_RATES.has(probeStream.sampleRateHz))
  ) {
    args.push(`-ar:a:${String(outIdx)}`, LEGACY_AUDIO_FALLBACK_SAMPLE_RATE_HZ);
  }
}

function resolveExternalSubtitleCodec(sub: ExternalSubtitleFile): 'srt' | 'copy' {
  if (sub.extension === '.srt' || sub.extension === '.vtt') {
    return 'srt';
  }
  if (sub.extension === '.sub' && !sub.idxPairPath) {
    return 'srt';
  }
  return 'copy';
}

/** Builds deterministic shell-free `ffmpeg` arguments for lossless V/A MKV remuxing (with optional audio normalization). */
export function buildFfmpegRemuxArgs(
  item: ScannedItem,
  tempOutputPath: string,
  resolvedSubInputs: readonly { readonly sub: ExternalSubtitleFile; readonly inputPath: string }[],
  loudnormByStreamOrder?: ReadonlyMap<number, LoudnormMeasurements>,
  options?: FfmpegRemuxOptions
): readonly string[] {
  const autoTranscode = resolveAutoTranscodePlan(item);
  const threadCount =
    autoTranscode.video && options?.videoThreads && options.videoThreads > 0
      ? String(Math.floor(options.videoThreads))
      : '0';
  const args: string[] = ['-y', '-threads', threadCount];
  if (needsGenptsInput(item, options)) {
    args.push('-fflags', '+genpts');
  }
  args.push('-i', item.sourcePath);

  for (const entry of resolvedSubInputs) {
    args.push('-i', entry.inputPath);
  }

  if (autoTranscode.video) {
    args.push('-map', '0:V:0', ...LEGACY_VIDEO_TRANSCODE_ARGS);
  } else {
    args.push('-map', '0:V:0', '-c:v', 'copy');
    if (
      !options?.disableMpeg4UnpackBframes &&
      item.probe.videoStreams[0]?.codecName.toLowerCase() === 'mpeg4'
    ) {
      args.push('-bsf:v', 'mpeg4_unpack_bframes');
    }
  }

  const norm = item.trackSelection.audioNormalization ?? DEFAULT_AUDIO_NORMALIZATION;
  const includedAudio = item.trackSelection.audioTracks.filter((t) => t.include);
  const needsPerStreamAudio =
    norm.mode !== 'copy' || norm.downmixStereo || autoTranscode.audio.length > 0;

  if (!needsPerStreamAudio) {
    args.push('-c:a', 'copy');
  }

  includedAudio.forEach((track, outIdx): void => {
    appendAudioStreamRemuxArgs({
      args,
      item,
      track,
      outIdx,
      norm,
      needsPerStreamAudio,
      loudnormByStreamOrder
    });
  });

  if (includedAudio.length > 0) {
    const defaultIdx = Math.max(
      0,
      includedAudio.findIndex((t) => t.isDefault)
    );
    includedAudio.forEach((_track, outIdx): void => {
      args.push(`-disposition:a:${String(outIdx)}`, outIdx === defaultIdx ? 'default' : '0');
    });
  }

  let outSubIdx = 0;
  if (item.trackSelection.subtitleMergeMode !== 'replace') {
    const includedSet = new Set(
      resolveIncludedInternalSubtitleOrders(
        item.probe.subtitleStreams,
        item.trackSelection.subtitleMergeMode,
        item.trackSelection.includedInternalSubtitles
      )
    );
    const includedInternal = item.probe.subtitleStreams.filter((s): boolean =>
      includedSet.has(s.streamOrder)
    );

    for (const internalSub of includedInternal) {
      args.push('-map', `0:s:${String(internalSub.streamOrder)}`);
      const subCodec = CONVERTIBLE_TEXT_SUBTITLE_CODEC_SET.has(
        internalSub.codecName as ConvertibleTextSubtitleCodec
      )
        ? 'srt'
        : 'copy';
      args.push(`-c:s:${String(outSubIdx)}`, subCodec);
      args.push(`-metadata:s:s:${String(outSubIdx)}`, `language=${internalSub.language}`);
      if (internalSub.isForced) {
        args.push(`-disposition:s:${String(outSubIdx)}`, 'forced');
      } else if (internalSub.isHearingImpaired) {
        args.push(`-disposition:s:${String(outSubIdx)}`, 'hearing_impaired');
      }
      outSubIdx += 1;
    }
  }

  resolvedSubInputs.forEach((entry, inputOffset): void => {
    args.push('-map', `${String(inputOffset + 1)}:0`);
    args.push(`-c:s:${String(outSubIdx)}`, resolveExternalSubtitleCodec(entry.sub));
    args.push(`-metadata:s:s:${String(outSubIdx)}`, `language=${entry.sub.language}`);
    if (entry.sub.isForced) {
      args.push(`-disposition:s:${String(outSubIdx)}`, 'forced');
    } else if (entry.sub.isHearingImpaired) {
      args.push(`-disposition:s:${String(outSubIdx)}`, 'hearing_impaired');
    }
    outSubIdx += 1;
  });

  args.push('-metadata', `ORIGINAL_FILENAME=${item.fileName}`);
  if (item.relativePath && item.relativePath !== item.fileName) {
    args.push('-metadata', `ORIGINAL_PATH=${item.relativePath}`);
  }

  const streamCount = 1 + includedAudio.length + outSubIdx;

  args.push(
    '-avoid_negative_ts',
    'make_non_negative',
    '-reserve_index_space',
    String(computeMkvReserveIndexBytes(item.probe.durationSeconds, streamCount)),
    '-cues_to_front',
    '1',
    '-progress',
    'pipe:1',
    '-nostats',
    tempOutputPath
  );
  return args;
}

/** Spawns `ffmpeg` without a shell and streams `0..100` progress percentage and ETA. */
export async function runFfmpegRemux(
  args: readonly string[],
  durationSeconds: number,
  onProgress: (percent: number, etaSeconds?: number, update?: FfmpegProgressUpdate) => void,
  registerChild?: (child: ChildProcess | null) => void,
  options?: FfmpegExecutionOptions
): Promise<void> {
  await runFfmpegProcess(
    args,
    durationSeconds,
    (update) => onProgress(update.percent, update.etaSeconds, update),
    registerChild,
    {
      outputPath: options?.outputPath,
      stallTimeoutMs: options?.stallTimeoutMs ?? REMUX_FFMPEG_STALL_TIMEOUT_MS
    }
  );
}

/** Extracts the FFmpeg version token from `ffmpeg -version` stdout. */
function parseFfmpegVersionOutput(stdout: string): string | null {
  const match = /^ffmpeg\s+version\s+(\S+)/im.exec(stdout);
  return match?.[1] ?? null;
}

/** Probes the installed `ffmpeg` binary version (`null` if unavailable). */
export function detectFfmpegVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', ['-version'], {
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, FFMPEG_VERSION_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.on('error', () => {
      finish(null);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const output = Buffer.concat(chunks).toString('utf8');
      finish(parseFfmpegVersionOutput(output));
    });
  });
}

const VOCAL_PCM_SAMPLE_RATE_HZ = 8000;
const VOCAL_RMS_FRAME_RATE_HZ = 10;
const VOCAL_PCM_SAMPLES_PER_FRAME = VOCAL_PCM_SAMPLE_RATE_HZ / VOCAL_RMS_FRAME_RATE_HZ;
const INT16_MAX_ABS = 32_768;

const MAX_STDERR_ERROR_LINES = 20;

interface StdoutProgressContext {
  readonly durationSeconds: number;
  readonly onProgress: (update: FfmpegProgressUpdate) => void;
  readonly stallTimeoutMs?: number;
}

function spawnFfmpegStdout(
  args: readonly string[],
  registerChild?: (child: ChildProcess | null) => void,
  progressContext?: StdoutProgressContext
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ffmpegBin = process.env['FFMPEG_BIN'] ?? 'ffmpeg';
    const fullArgs = progressContext
      ? ['-nostdin', '-progress', 'pipe:2', '-nostats', ...args]
      : ['-nostdin', ...args];
    const child = spawn(ffmpegBin, fullArgs, {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    registerChild?.(child);
    const stdoutChunks: Buffer[] = [];
    const errorLines: string[] = [];
    const stallTimeoutMs = progressContext?.stallTimeoutMs ?? DEFAULT_FFMPEG_STALL_TIMEOUT_MS;
    const monitor = createFfmpegExecutionMonitor(child, { stallTimeoutMs }, reject, registerChild);

    child.stdout.on('data', (chunk: Buffer) => {
      monitor.resetWatchdog();
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      monitor.resetWatchdog();
      const nonProgress = parseFfmpegProgressChunk(
        chunk.toString('utf8'),
        progressContext?.durationSeconds ?? 0,
        monitor.progressState,
        progressContext?.onProgress
      );
      if (nonProgress.length > 0) {
        errorLines.push(...nonProgress);
        if (errorLines.length > MAX_STDERR_ERROR_LINES) {
          errorLines.splice(0, errorLines.length - MAX_STDERR_ERROR_LINES);
        }
      }
    });
    child.on('error', (err) => {
      if (!monitor.settle()) {
        return;
      }
      reject(err);
    });
    child.on('close', (code) => {
      if (!monitor.settle()) {
        return;
      }
      if (code !== 0) {
        const stderrTail = errorLines.join('\n').slice(-400);
        reject(new Error(`ffmpeg exited with code ${String(code)}: ${stderrTail}`));
        return;
      }
      if (progressContext) {
        progressContext.onProgress({
          percent: PERCENT_MAX,
          etaSeconds: 0,
          speed: monitor.progressState.lastSpeed
        });
      }
      resolve(Buffer.concat(stdoutChunks));
    });
  });
}

function computeRmsFramesFromS16le(pcmBuffer: Buffer): Float32Array {
  const totalSamples = Math.floor(pcmBuffer.length / 2);
  const frameCount = Math.ceil(totalSamples / VOCAL_PCM_SAMPLES_PER_FRAME);
  const frames = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    const startSample = f * VOCAL_PCM_SAMPLES_PER_FRAME;
    const endSample = Math.min(totalSamples, startSample + VOCAL_PCM_SAMPLES_PER_FRAME);
    let sumSq = 0;
    const count = endSample - startSample;
    for (let s = startSample; s < endSample; s++) {
      const normalized = pcmBuffer.readInt16LE(s * 2) / INT16_MAX_ABS;
      sumSq += normalized * normalized;
    }
    frames[f] = count > 0 ? Math.sqrt(sumSq / count) : 0;
  }
  return frames;
}

async function runWindowedFfmpegSubtitleExtract(
  inputPath: string,
  streamIndex: number,
  windows: readonly number[],
  outputArgs: readonly string[],
  joiner: string,
  registerChild?: (child: ChildProcess | null) => void
): Promise<string> {
  const chunks: string[] = [];
  for (const winStart of windows) {
    const seekSec = Math.max(0, winStart - SUBTITLE_SYNC_PREROLL_SEC);
    const durSec = SUBTITLE_SYNC_WINDOW_SEC + SUBTITLE_SYNC_PREROLL_SEC;
    const buf = await spawnFfmpegStdout(
      [
        '-copyts',
        '-ss',
        String(seekSec),
        '-t',
        String(durSec),
        '-i',
        inputPath,
        '-map',
        `0:${String(streamIndex)}`,
        ...outputArgs
      ],
      registerChild
    );
    chunks.push(buf.toString('utf8'));
  }
  return chunks.join(joiner);
}

const EMBEDDED_TEXT_SUBTITLE_FORMATS = ['srt', 'ass'] as const;
export type EmbeddedTextSubtitleFormat = (typeof EMBEDDED_TEXT_SUBTITLE_FORMATS)[number];

/** Extracts an embedded text subtitle stream (all or 5 pre-rolled windows) as SRT or native ASS text. */
export async function extractEmbeddedTextSubtitle(
  inputPath: string,
  streamIndex: number,
  windows?: readonly number[],
  registerChild?: (child: ChildProcess | null) => void,
  outputFormat: EmbeddedTextSubtitleFormat = 'srt'
): Promise<string> {
  const codecArgs =
    outputFormat === 'ass'
      ? (['-c:s', 'copy', '-f', 'ass', 'pipe:1'] as const)
      : (['-c:s', 'srt', '-f', 'srt', 'pipe:1'] as const);
  if (!windows || windows.length === 0) {
    const buf = await spawnFfmpegStdout(
      ['-i', inputPath, '-map', `0:${String(streamIndex)}`, ...codecArgs],
      registerChild
    );
    return buf.toString('utf8');
  }
  return runWindowedFfmpegSubtitleExtract(
    inputPath,
    streamIndex,
    windows,
    codecArgs,
    '\n\n',
    registerChild
  );
}

/** Extracts PGS packet timestamps via `framecrc` across 5 pre-rolled windows (no OCR). */
export function extractPgsFramecrcWindows(
  inputPath: string,
  streamIndex: number,
  windows: readonly number[],
  registerChild?: (child: ChildProcess | null) => void
): Promise<string> {
  return runWindowedFfmpegSubtitleExtract(
    inputPath,
    streamIndex,
    windows,
    ['-c:s', 'copy', '-f', 'framecrc', '-'],
    '\n',
    registerChild
  );
}

/** Extracts full-stream PGS packet timestamps via `framecrc` for Stage 2 escalation. */
export async function extractPgsFramecrcFull(
  inputPath: string,
  streamIndex: number,
  registerChild?: (child: ChildProcess | null) => void,
  progressContext?: {
    readonly durationSeconds: number;
    readonly onProgress: (update: FfmpegProgressUpdate) => void;
  }
): Promise<string> {
  const buf = await spawnFfmpegStdout(
    ['-i', inputPath, '-map', `0:${String(streamIndex)}`, '-c:s', 'copy', '-f', 'framecrc', '-'],
    registerChild,
    progressContext
  );
  return buf.toString('utf8');
}

/**
 * Extracts a 10 Hz (`100 ms`) vocal-band RMS envelope from the 5.1 center channel (`FC`) or stereo vocal band.
 * When `windows` is provided (Stage 1), only those 180 s segments are decoded and placed on the timeline.
 */
export async function extractVocalEnergyEnvelope(
  inputPath: string,
  streamIndex: number,
  channels: number,
  windows?: readonly number[],
  registerChild?: (child: ChildProcess | null) => void,
  options?: {
    readonly durationSeconds?: number;
    readonly onProgress?: (update: FfmpegProgressUpdate) => void;
  }
): Promise<Float32Array> {
  const filter =
    channels >= SURROUND_MIN_CHANNELS
      ? 'pan=mono|c0=FC,highpass=f=300,lowpass=f=3400'
      : 'highpass=f=300,lowpass=f=2800';

  if (!windows || windows.length === 0) {
    const pcm = await spawnFfmpegStdout(
      [
        '-i',
        inputPath,
        '-map',
        `0:${String(streamIndex)}`,
        '-vn',
        '-sn',
        '-dn',
        '-af',
        filter,
        '-ac',
        '1',
        '-ar',
        String(VOCAL_PCM_SAMPLE_RATE_HZ),
        '-f',
        's16le',
        'pipe:1'
      ],
      registerChild,
      options?.onProgress && (options.durationSeconds ?? 0) > 0
        ? { durationSeconds: options.durationSeconds ?? 0, onProgress: options.onProgress }
        : undefined
    );
    return computeRmsFramesFromS16le(pcm);
  }

  const maxEndSec = Math.max(...windows.map((w) => w + SUBTITLE_SYNC_WINDOW_SEC));
  const timeline = new Float32Array(Math.ceil(maxEndSec * VOCAL_RMS_FRAME_RATE_HZ));
  for (let wIdx = 0; wIdx < windows.length; wIdx++) {
    const winStart = windows[wIdx] ?? 0;
    const pcm = await spawnFfmpegStdout(
      [
        '-ss',
        String(Math.max(0, winStart)),
        '-t',
        String(SUBTITLE_SYNC_WINDOW_SEC),
        '-i',
        inputPath,
        '-map',
        `0:${String(streamIndex)}`,
        '-vn',
        '-sn',
        '-dn',
        '-af',
        filter,
        '-ac',
        '1',
        '-ar',
        String(VOCAL_PCM_SAMPLE_RATE_HZ),
        '-f',
        's16le',
        'pipe:1'
      ],
      registerChild,
      options?.onProgress
        ? {
            durationSeconds: SUBTITLE_SYNC_WINDOW_SEC,
            onProgress: ((): ((p: FfmpegProgressUpdate) => void) => {
              const reportWindow = createWeightedSubStep(
                wIdx / windows.length,
                (wIdx + 1) / windows.length,
                (fraction) => {
                  options.onProgress?.({ percent: Math.round(fraction * PERCENT_MAX) });
                }
              );
              return (p): void => {
                reportWindow(p.percent);
              };
            })()
          }
        : undefined
    );
    const frames = computeRmsFramesFromS16le(pcm);
    const offsetFrames = Math.floor(Math.max(0, winStart) * VOCAL_RMS_FRAME_RATE_HZ);
    for (let i = 0; i < frames.length && offsetFrames + i < timeline.length; i++) {
      timeline[offsetFrames + i] = frames[i] ?? 0;
    }
  }
  return timeline;
}
