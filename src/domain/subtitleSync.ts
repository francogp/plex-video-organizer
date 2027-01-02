import {
  MIN_AUDIO_SRT_CORR,
  MIN_STEREO_AUDIO_SRT_CORR,
  NTSC_TO_PAL_SCALE,
  PAL_TO_NTSC_SCALE,
  STEREO_AUDIO_ANCHOR_CORR,
  STEREO_AUDIO_CONSENSUS_MAX_SPREAD_SEC,
  STEREO_AUDIO_CONSENSUS_MAX_WINDOW_LAG_SEC,
  STEREO_AUDIO_CONSENSUS_MIN_MEAN_CORR,
  STEREO_AUDIO_CONSENSUS_MIN_WINDOW_CORR,
  STEREO_AUDIO_MIN_CONSENSUS_ANCHORS,
  STEREO_AUDIO_MIN_WINDOW_CORR,
  SUBTITLE_SYNC_ANCHOR_CORR,
  SUBTITLE_SYNC_AUDIO_WEIGHT,
  SUBTITLE_SYNC_COARSE_STEP_MS,
  SUBTITLE_SYNC_CONSTANT_MAX_SPREAD_SEC,
  SUBTITLE_SYNC_ENG_FALLBACK_WARNING,
  SUBTITLE_SYNC_ENG_FALLBACK_WEIGHT,
  SUBTITLE_SYNC_FINE_STEP_MS,
  SUBTITLE_SYNC_LINEAR_MAX_MID_RESIDUAL_SEC,
  SUBTITLE_SYNC_MAX_LAG_SEC,
  SUBTITLE_SYNC_MIN_COVERAGE_RATIO,
  SUBTITLE_SYNC_MIN_LAG_SEC,
  SUBTITLE_SYNC_MIN_WINDOW_CORR,
  SUBTITLE_SYNC_OK_MAX_LAG_SEC,
  SUBTITLE_SYNC_OK_MAX_WINDOW_JITTER_SEC,
  SUBTITLE_SYNC_TAIL_REVIEW_WARNING,
  SUBTITLE_SYNC_WINDOW_SEC,
  SUBTITLE_SYNC_WINDOW_SLOTS,
  TEXT_TAIL_CONSENSUS_MAX_SPREAD_SEC,
  TEXT_TAIL_CONSENSUS_MAX_WINDOW_LAG_SEC,
  TEXT_TAIL_CONSENSUS_MIN_ANCHORS,
  TEXT_TAIL_CONSENSUS_MIN_STRONG_ANCHORS,
  VOCAL_LOCAL_BINARIZATION_BLOCK_SEC,
  VOCAL_LOCAL_NOISE_FLOOR_RATIO
} from './constants.ts';
import type {
  ExternalSubtitleFile,
  SubtitleCue,
  SubtitleSyncClassification,
  SubtitleSyncReferenceSource,
  SubtitleSyncReport,
  SubtitleSyncWindow,
  VocalBinarizationMode
} from './types.ts';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const MIN_PGS_DISPLAY_SIZE_BYTES = 50;
const MIN_CUE_DURATION_SEC = 0.1;
const MAX_CUE_DURATION_SEC = 10;
const DEFAULT_FRAMECRC_TB_DEN = 1000;
const RMS_PERCENTILE = 0.6;
const FINE_SEARCH_HALF_WINDOW_SEC = 1.5;
const MIN_CUES_REQUIRED = 2;
const SCALE_TIE_BREAK_EPSILON = 0.02;
const COARSE_CORR_TIE_EPSILON = 1e-6;
const EARLY_SCALE_EXIT_CORR = 0.7;
const COARSE_LAG_STRIDE = 2;
const WINDOW_FRACTIONS = [0, 0.25, 0.5, 0.75, 1] as const;

const CREDIT_LINE_REGEX =
  /(?:subt[ií]tulos?|subtitulado|subtitles?\s+by|resync|sync(?:ed)?\s+by|opensubtitles|subdivx|argenteam|yify|traducido\s+por|correcci[oó]n|encoded\s+by|ripped\s+by|https?:\/\/|www\.)/i;

const SRT_TIMESTAMP_LINE_REGEX =
  /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})(.*)$/;

const FRAMECRC_TB_REGEX = /^#tb\s+\d+:\s*(\d+)\/(\d+)/;
const FRAMECRC_PACKET_REGEX = /^\d+,\s*-?\d+,\s*(-?\d+),\s*\d+,\s*(\d+),/;
const ASS_CENTISECONDS_PER_SECOND = 100;
const ASS_TIMESTAMP_REGEX = /^(\d+):(\d{2}):(\d{2})\.(\d{2})$/;
const ASS_NON_DIALOGUE_STYLE_RE =
  /\b(op|ed|opening|ending|lyrics?|karaoke|signs?|songs?|title|credits?|note|screen|banner|next|preview)\b/i;

function parseAssTimestampSec(raw: string): number | null {
  const match = ASS_TIMESTAMP_REGEX.exec(raw.trim());
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  const mins = Number(match[2]);
  const secs = Number(match[3]);
  const centis = Number(match[4]);
  return (
    hours * SECONDS_PER_HOUR +
    mins * SECONDS_PER_MINUTE +
    secs +
    centis / ASS_CENTISECONDS_PER_SECOND
  );
}

function splitAssDialogueFields(body: string, fieldCount: number): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < fieldCount - 1; i++) {
    const commaIdx = body.indexOf(',', start);
    if (commaIdx < 0) {
      parts.push(body.slice(start));
      return parts;
    }
    parts.push(body.slice(start, commaIdx));
    start = commaIdx + 1;
  }
  parts.push(body.slice(start));
  return parts;
}

interface AssFormatIndices {
  readonly length: number;
  readonly startIdx: number;
  readonly endIdx: number;
  readonly styleIdx: number;
  readonly textIdx: number;
}

function parseAssFormatHeader(trimmedLine: string): AssFormatIndices {
  const fields = trimmedLine
    .slice('Format:'.length)
    .split(',')
    .map((field) => field.trim().toLowerCase());
  return {
    length: fields.length,
    startIdx: fields.indexOf('start'),
    endIdx: fields.indexOf('end'),
    styleIdx: fields.indexOf('style'),
    textIdx: fields.indexOf('text')
  };
}

function parseAssDialogueCueLine(
  trimmedLine: string,
  format: AssFormatIndices
): SubtitleCue | null {
  if (format.length === 0 || format.startIdx < 0 || format.endIdx < 0 || format.textIdx < 0) {
    return null;
  }
  const fields = splitAssDialogueFields(
    trimmedLine.slice('Dialogue:'.length).trimStart(),
    format.length
  );
  const style = format.styleIdx >= 0 ? (fields[format.styleIdx] ?? '').trim() : '';
  if (style && ASS_NON_DIALOGUE_STYLE_RE.test(style)) {
    return null;
  }
  const startSec = parseAssTimestampSec(fields[format.startIdx] ?? '');
  const endSec = parseAssTimestampSec(fields[format.endIdx] ?? '');
  if (startSec === null || endSec === null || endSec <= startSec) {
    return null;
  }
  const rawText = (fields[format.textIdx] ?? '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\N/g, ' ')
    .replace(/\\n/g, ' ')
    .replace(/\\h/g, ' ');
  const text = cleanCueText([rawText]);
  if (!text || CREDIT_LINE_REGEX.test(text)) {
    return null;
  }
  return { startSec, endSec, text };
}

/**
 * Parses raw ASS/SSA subtitle text (including concatenated windowed extracts with repeated
 * headers) into dialogue cues, filtering non-dialogue styles (`OP`, `ED`, `Signs`, `Songs`, etc.)
 * and deduplicating cues from pre-roll overlaps.
 */
export function parseAssDialogCues(rawAss: string): readonly SubtitleCue[] {
  const lines = stripBomAndNormalizeNewlines(rawAss).split('\n');
  let inEvents = false;
  let format: AssFormatIndices | null = null;
  const seenKeys = new Set<string>();
  const cues: SubtitleCue[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      inEvents = trimmed.toLowerCase() === '[events]';
      if (!inEvents) {
        format = null;
      }
      continue;
    }
    if (!inEvents) {
      continue;
    }
    if (/^Format:/i.test(trimmed)) {
      format = parseAssFormatHeader(trimmed);
      continue;
    }
    if (!/^Dialogue:/i.test(trimmed) || !format) {
      continue;
    }
    const cue = parseAssDialogueCueLine(trimmed, format);
    if (!cue) {
      continue;
    }
    const startCs = String(Math.round(cue.startSec * ASS_CENTISECONDS_PER_SECOND));
    const endCs = String(Math.round(cue.endSec * ASS_CENTISECONDS_PER_SECOND));
    const dedupKey = `${startCs}:${endCs}:${cue.text}`;
    if (!seenKeys.has(dedupKey)) {
      seenKeys.add(dedupKey);
      cues.push(cue);
    }
  }

  return cues.toSorted((a, b) => a.startSec - b.startSec);
}

function stripBomAndNormalizeNewlines(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function parseSrtTimestampSec(hours: string, mins: string, secs: string, ms: string): number {
  return (
    Number(hours) * SECONDS_PER_HOUR +
    Number(mins) * SECONDS_PER_MINUTE +
    Number(secs) +
    Number(ms) / MS_PER_SECOND
  );
}

function formatSrtTimestampSec(totalSec: number): string {
  const clampedMs = Math.max(0, Math.round(totalSec * MS_PER_SECOND));
  const ms = clampedMs % MS_PER_SECOND;
  const totalWholeSec = Math.floor(clampedMs / MS_PER_SECOND);
  const secs = totalWholeSec % SECONDS_PER_MINUTE;
  const totalMins = Math.floor(totalWholeSec / SECONDS_PER_MINUTE);
  const mins = totalMins % SECONDS_PER_MINUTE;
  const hours = Math.floor(totalMins / SECONDS_PER_MINUTE);
  const hh = String(hours).padStart(2, '0');
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  const mmm = String(ms).padStart(3, '0');
  return `${hh}:${mm}:${ss},${mmm}`;
}

function cleanCueText(lines: readonly string[]): string {
  return lines
    .join(' ')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSrtTimestampMatch(match: RegExpExecArray): {
  readonly startSec: number;
  readonly endSec: number;
} {
  const startSec = parseSrtTimestampSec(
    match[1] ?? '0',
    match[2] ?? '0',
    match[3] ?? '0',
    match[4] ?? '0'
  );
  const endSec = parseSrtTimestampSec(
    match[5] ?? '0',
    match[6] ?? '0',
    match[7] ?? '0',
    match[8] ?? '0'
  );
  return { startSec, endSec };
}

/** Parses SRT content into dialogue cues while filtering fansub/credit lines. */
export function parseSrtDialogCues(rawSrt: string): readonly SubtitleCue[] {
  const normalized = stripBomAndNormalizeNewlines(rawSrt);
  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length < 2) {
      continue;
    }

    const tsLineIdx = lines.findIndex((line) => SRT_TIMESTAMP_LINE_REGEX.test(line));
    if (tsLineIdx === -1) {
      continue;
    }
    const tsLine = lines[tsLineIdx] ?? '';
    const match = SRT_TIMESTAMP_LINE_REGEX.exec(tsLine);
    if (!match) {
      continue;
    }

    const { startSec, endSec } = parseSrtTimestampMatch(match);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
      continue;
    }

    const text = cleanCueText(lines.slice(tsLineIdx + 1));
    if (!text || CREDIT_LINE_REGEX.test(text)) {
      continue;
    }
    cues.push({ startSec, endSec, text });
  }

  return cues;
}

/** Parses `ffmpeg -f framecrc -` PGS packet output into timestamped cues clamped to `[0.1 s, 10 s]`. */
export function parseFramecrcPgs(rawFramecrc: string): readonly SubtitleCue[] {
  const lines = stripBomAndNormalizeNewlines(rawFramecrc).split('\n');
  let tbNum = 1;
  let tbDen = DEFAULT_FRAMECRC_TB_DEN;
  const events: Array<{ readonly ptsSec: number; readonly isDisplay: boolean }> = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const tbMatch = FRAMECRC_TB_REGEX.exec(line);
    if (tbMatch) {
      const num = Number(tbMatch[1]);
      const den = Number(tbMatch[2]);
      if (num > 0 && den > 0) {
        tbNum = num;
        tbDen = den;
      }
      continue;
    }
    if (line.startsWith('#')) {
      continue;
    }
    const pktMatch = FRAMECRC_PACKET_REGEX.exec(line);
    if (!pktMatch) {
      continue;
    }
    const ptsTicks = Number(pktMatch[1]);
    const sizeBytes = Number(pktMatch[2]);
    if (!Number.isFinite(ptsTicks) || ptsTicks < 0 || !Number.isFinite(sizeBytes)) {
      continue;
    }
    events.push({
      ptsSec: (ptsTicks * tbNum) / tbDen,
      isDisplay: sizeBytes > MIN_PGS_DISPLAY_SIZE_BYTES
    });
  }

  const cues: SubtitleCue[] = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || !ev.isDisplay) {
      continue;
    }
    const nextEv = events[i + 1];
    const rawDuration = nextEv ? nextEv.ptsSec - ev.ptsSec : MAX_CUE_DURATION_SEC;
    const duration = Math.min(MAX_CUE_DURATION_SEC, Math.max(MIN_CUE_DURATION_SEC, rawDuration));
    cues.push({
      startSec: ev.ptsSec,
      endSec: ev.ptsSec + duration,
      text: '[pgs]'
    });
  }

  return cues;
}

function computeSortedPercentile(sortedValues: readonly number[], percentile: number): number {
  if (sortedValues.length === 0) {
    return 0;
  }
  const idx = Math.min(sortedValues.length - 1, Math.floor(sortedValues.length * percentile));
  return sortedValues[idx] ?? 0;
}

function computeBinRmsEnergies(
  rmsSamples: Float32Array,
  samplesPerBin: number
): { readonly binEnergy: Float32Array; readonly nonZeroEnergies: number[] } {
  const binCount = Math.max(1, Math.ceil(rmsSamples.length / samplesPerBin));
  const binEnergy = new Float32Array(binCount);
  const nonZeroEnergies: number[] = [];

  for (let b = 0; b < binCount; b++) {
    const startIdx = b * samplesPerBin;
    const endIdx = Math.min(rmsSamples.length, startIdx + samplesPerBin);
    let sumSq = 0;
    const count = endIdx - startIdx;
    for (let i = startIdx; i < endIdx; i++) {
      const sample = rmsSamples[i] ?? 0;
      sumSq += sample * sample;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    binEnergy[b] = rms;
    if (rms > 0) {
      nonZeroEnergies.push(rms);
    }
  }

  return { binEnergy, nonZeroEnergies };
}

function applyThresholdToBinRange(
  binEnergy: Float32Array,
  binary: Uint8Array,
  startBin: number,
  endBin: number,
  threshold: number
): void {
  for (let b = startBin; b < endBin; b++) {
    const energy = binEnergy[b] ?? 0;
    binary[b] = energy >= threshold && energy > 0 ? 1 : 0;
  }
}

function binarizeLocalBlocks(
  binEnergy: Float32Array,
  sortedNonZero: readonly number[],
  stepMs: number
): Uint8Array {
  const binary = new Uint8Array(binEnergy.length);
  const globalFloor = computeSortedPercentile(sortedNonZero, 0.5) * VOCAL_LOCAL_NOISE_FLOOR_RATIO;
  const binsPerBlock = Math.max(
    1,
    Math.round((VOCAL_LOCAL_BINARIZATION_BLOCK_SEC * MS_PER_SECOND) / stepMs)
  );
  for (let blockStart = 0; blockStart < binEnergy.length; blockStart += binsPerBlock) {
    const blockEnd = Math.min(binEnergy.length, blockStart + binsPerBlock);
    const blockNonZero: number[] = [];
    for (let b = blockStart; b < blockEnd; b++) {
      const energy = binEnergy[b] ?? 0;
      if (energy > 0) {
        blockNonZero.push(energy);
      }
    }
    if (blockNonZero.length === 0) {
      continue;
    }
    blockNonZero.sort((a, b) => a - b);
    const localThreshold = Math.max(
      computeSortedPercentile(blockNonZero, RMS_PERCENTILE),
      globalFloor
    );
    applyThresholdToBinRange(binEnergy, binary, blockStart, blockEnd, localThreshold);
  }
  return binary;
}

/** Converts PCM/RMS vocal samples into a binary speech-activity vector at `stepMs` resolution. */
export function binarizeVocalEnvelope(
  rmsSamples: Float32Array,
  sampleRateHz: number,
  stepMs: number,
  mode: VocalBinarizationMode = 'global'
): Uint8Array {
  if (rmsSamples.length === 0 || sampleRateHz <= 0 || stepMs <= 0) {
    return new Uint8Array(0);
  }
  const samplesPerBin = Math.max(1, Math.round((sampleRateHz * stepMs) / MS_PER_SECOND));
  const { binEnergy, nonZeroEnergies } = computeBinRmsEnergies(rmsSamples, samplesPerBin);
  if (nonZeroEnergies.length === 0) {
    return new Uint8Array(binEnergy.length);
  }
  nonZeroEnergies.sort((a, b) => a - b);

  if (mode === 'local') {
    return binarizeLocalBlocks(binEnergy, nonZeroEnergies, stepMs);
  }

  const binary = new Uint8Array(binEnergy.length);
  const threshold = computeSortedPercentile(nonZeroEnergies, RMS_PERCENTILE);
  applyThresholdToBinRange(binEnergy, binary, 0, binEnergy.length, threshold);
  return binary;
}

/** Builds a binary speech-activity vector (`1` = active cue) at `stepMs` resolution. */
function buildBinarySpeechSignal(
  cues: readonly SubtitleCue[],
  maxSec: number,
  stepMs: number
): Uint8Array {
  if (maxSec <= 0 || stepMs <= 0) {
    return new Uint8Array(0);
  }
  const totalBins = Math.max(1, Math.ceil((maxSec * MS_PER_SECOND) / stepMs));
  const signal = new Uint8Array(totalBins);
  const stepSec = stepMs / MS_PER_SECOND;

  for (const cue of cues) {
    if (cue.endSec <= 0 || cue.startSec >= maxSec) {
      continue;
    }
    const startBin = Math.max(0, Math.floor(cue.startSec / stepSec));
    const endBin = Math.min(totalBins - 1, Math.floor(cue.endSec / stepSec));
    for (let b = startBin; b <= endBin; b++) {
      signal[b] = 1;
    }
  }
  return signal;
}

export interface VoiceBounds {
  readonly firstSec?: number;
  readonly lastSec?: number;
}

function resolveSecondaryVoiceRange(secondaryBounds?: readonly SubtitleCue[] | VoiceBounds): {
  readonly firstSec?: number;
  readonly lastSec?: number;
} {
  if (!secondaryBounds) {
    return {};
  }
  if (Array.isArray(secondaryBounds)) {
    if (secondaryBounds.length === 0) {
      return {};
    }
    const first = Math.max(0, secondaryBounds[0]?.startSec ?? 0);
    const last = Math.max(first, secondaryBounds[secondaryBounds.length - 1]?.startSec ?? first);
    return { firstSec: first, lastSec: last };
  }
  return secondaryBounds as VoiceBounds;
}

/** Computes 5 dialogue-anchored window start timestamps across the media duration. */
export function computeDialogueWindowStarts(
  cues: readonly SubtitleCue[],
  durationSeconds: number,
  secondaryBounds?: readonly SubtitleCue[] | VoiceBounds
): readonly number[] {
  const maxStart = Math.max(0, durationSeconds - SUBTITLE_SYNC_WINDOW_SEC);
  if (cues.length === 0) {
    return WINDOW_FRACTIONS.map((fraction) => Math.round(maxStart * fraction));
  }
  let startAnchor = Math.max(0, cues[0]?.startSec ?? 0);
  const originalEndAnchor = Math.max(startAnchor, cues[cues.length - 1]?.startSec ?? startAnchor);
  let endAnchor = originalEndAnchor;

  const secRange = resolveSecondaryVoiceRange(secondaryBounds);
  if (secRange.firstSec !== undefined && secRange.lastSec !== undefined) {
    const overlapStart = Math.max(startAnchor, Math.max(0, secRange.firstSec));
    const overlapEnd = Math.min(endAnchor, Math.max(0, secRange.lastSec));
    if (overlapEnd - overlapStart >= SUBTITLE_SYNC_WINDOW_SEC) {
      startAnchor = overlapStart;
      endAnchor = overlapEnd;
    }
  }

  const endTrimmedByRef = endAnchor < originalEndAnchor;
  const spanSec = Math.max(0, endAnchor - startAnchor);

  return WINDOW_FRACTIONS.map((fraction, idx) => {
    if (idx === 0) {
      return Math.min(maxStart, Math.max(0, Math.floor(startAnchor)));
    }
    if (idx === WINDOW_FRACTIONS.length - 1) {
      const endTarget = endTrimmedByRef
        ? Math.max(startAnchor, endAnchor - SUBTITLE_SYNC_WINDOW_SEC)
        : Math.max(0, endAnchor - SUBTITLE_SYNC_WINDOW_SEC * 0.5);
      return Math.min(maxStart, Math.max(0, Math.floor(endTarget)));
    }
    const target = startAnchor + spanSec * fraction - SUBTITLE_SYNC_WINDOW_SEC * 0.25;
    return Math.min(maxStart, Math.max(0, Math.floor(target)));
  });
}

function resampleBinarySignal(
  source: Uint8Array,
  sourceStepMs: number,
  targetStepMs: number
): Uint8Array {
  if (sourceStepMs === targetStepMs || source.length === 0) {
    return source;
  }
  const ratio = sourceStepMs / targetStepMs;
  const targetLength = Math.max(1, Math.round(source.length * ratio));
  const out = new Uint8Array(targetLength);
  for (let i = 0; i < targetLength; i++) {
    const srcIdx = Math.min(source.length - 1, Math.floor(i / ratio));
    out[i] = source[srcIdx] ?? 0;
  }
  return out;
}

function pearsonWindowCorrelation(
  refSignal: Uint8Array,
  subSignal: Uint8Array,
  winStartBin: number,
  winBins: number,
  lagBins: number
): number {
  let n = 0;
  let sumR = 0;
  let sumS = 0;
  let sumRR = 0;
  let sumSS = 0;
  let sumRS = 0;

  for (let i = 0; i < winBins; i++) {
    const subIdx = winStartBin + i;
    const refIdx = subIdx + lagBins;
    if (subIdx < 0 || subIdx >= subSignal.length || refIdx < 0 || refIdx >= refSignal.length) {
      continue;
    }
    const r = refSignal[refIdx] ?? 0;
    const s = subSignal[subIdx] ?? 0;
    n += 1;
    sumR += r;
    sumS += s;
    sumRR += r * r;
    sumSS += s * s;
    sumRS += r * s;
  }

  if (n < Math.floor(winBins * 0.5)) {
    return 0;
  }
  const num = n * sumRS - sumR * sumS;
  const denR = n * sumRR - sumR * sumR;
  const denS = n * sumSS - sumS * sumS;
  const den = Math.sqrt(Math.max(0, denR) * Math.max(0, denS));
  return den > 0 ? num / den : 0;
}

function correlateSingleWindow(
  refCoarse: Uint8Array,
  subCoarse: Uint8Array,
  refFine: Uint8Array,
  subFine: Uint8Array,
  winStartSec: number
): { readonly lagSec: number; readonly corr: number } {
  const coarseWinStart = Math.floor((winStartSec * MS_PER_SECOND) / SUBTITLE_SYNC_COARSE_STEP_MS);
  const coarseWinBins = Math.floor(
    (SUBTITLE_SYNC_WINDOW_SEC * MS_PER_SECOND) / SUBTITLE_SYNC_COARSE_STEP_MS
  );
  const minCoarseLag = Math.floor(
    (SUBTITLE_SYNC_MIN_LAG_SEC * MS_PER_SECOND) / SUBTITLE_SYNC_COARSE_STEP_MS
  );
  const maxCoarseLag = Math.ceil(
    (SUBTITLE_SYNC_MAX_LAG_SEC * MS_PER_SECOND) / SUBTITLE_SYNC_COARSE_STEP_MS
  );

  let bestCoarseLag = 0;
  let bestCoarseCorr = -1;
  for (let lag = minCoarseLag; lag <= maxCoarseLag; lag += COARSE_LAG_STRIDE) {
    const corr = pearsonWindowCorrelation(refCoarse, subCoarse, coarseWinStart, coarseWinBins, lag);
    if (
      corr > bestCoarseCorr + COARSE_CORR_TIE_EPSILON ||
      (Math.abs(corr - bestCoarseCorr) <= COARSE_CORR_TIE_EPSILON &&
        Math.abs(lag) < Math.abs(bestCoarseLag))
    ) {
      bestCoarseCorr = corr;
      bestCoarseLag = lag;
    }
  }

  const coarseLagSec = (bestCoarseLag * SUBTITLE_SYNC_COARSE_STEP_MS) / MS_PER_SECOND;
  const fineWinStart = Math.floor((winStartSec * MS_PER_SECOND) / SUBTITLE_SYNC_FINE_STEP_MS);
  const fineWinBins = Math.floor(
    (SUBTITLE_SYNC_WINDOW_SEC * MS_PER_SECOND) / SUBTITLE_SYNC_FINE_STEP_MS
  );
  const minFineLag = Math.max(
    Math.floor((SUBTITLE_SYNC_MIN_LAG_SEC * MS_PER_SECOND) / SUBTITLE_SYNC_FINE_STEP_MS),
    Math.floor(
      ((coarseLagSec - FINE_SEARCH_HALF_WINDOW_SEC) * MS_PER_SECOND) / SUBTITLE_SYNC_FINE_STEP_MS
    )
  );
  const maxFineLag = Math.min(
    Math.ceil((SUBTITLE_SYNC_MAX_LAG_SEC * MS_PER_SECOND) / SUBTITLE_SYNC_FINE_STEP_MS),
    Math.ceil(
      ((coarseLagSec + FINE_SEARCH_HALF_WINDOW_SEC) * MS_PER_SECOND) / SUBTITLE_SYNC_FINE_STEP_MS
    )
  );

  let bestFineLag = Math.round((coarseLagSec * MS_PER_SECOND) / SUBTITLE_SYNC_FINE_STEP_MS);
  let bestFineCorr = -1;
  for (let lag = minFineLag; lag <= maxFineLag; lag++) {
    const corr = pearsonWindowCorrelation(refFine, subFine, fineWinStart, fineWinBins, lag);
    if (corr > bestFineCorr) {
      bestFineCorr = corr;
      bestFineLag = lag;
    }
  }

  return {
    lagSec: Number(((bestFineLag * SUBTITLE_SYNC_FINE_STEP_MS) / MS_PER_SECOND).toFixed(3)),
    corr: Number(Math.max(0, bestFineCorr).toFixed(4))
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function getSubAnchorSec(window: SubtitleSyncWindow): number {
  return window.srcStartSec + SUBTITLE_SYNC_WINDOW_SEC / 2;
}

function fitLinearLagModel(windows: readonly SubtitleSyncWindow[]): {
  readonly slope: number;
  readonly intercept: number;
  readonly maxMidResSec: number;
} {
  if (windows.length < 2) {
    const lag = windows[0]?.lagSec ?? 0;
    return { slope: 0, intercept: lag, maxMidResSec: 0 };
  }
  const n = windows.length;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (const w of windows) {
    const x = getSubAnchorSec(w);
    sumX += x;
    sumY += w.lagSec;
    sumXX += x * x;
    sumXY += x * w.lagSec;
  }
  const den = n * sumXX - sumX * sumX;
  const slope = Math.abs(den) > 1e-9 ? (n * sumXY - sumX * sumY) / den : 0;
  const intercept = (sumY - slope * sumX) / n;

  let maxMidResSec = 0;
  for (let i = 1; i < windows.length - 1; i++) {
    const w = windows[i];
    if (!w) {
      continue;
    }
    const predicted = slope * getSubAnchorSec(w) + intercept;
    maxMidResSec = Math.max(maxMidResSec, Math.abs(w.lagSec - predicted));
  }
  return { slope, intercept, maxMidResSec: Number(maxMidResSec.toFixed(4)) };
}

function findFirstAndLastVoice(
  signal: Uint8Array,
  stepMs: number
): { readonly firstSec?: number; readonly lastSec?: number } {
  const stepSec = stepMs / MS_PER_SECOND;
  let firstIdx = -1;
  let lastIdx = -1;
  for (let i = 0; i < signal.length; i++) {
    if ((signal[i] ?? 0) > 0) {
      if (firstIdx === -1) {
        firstIdx = i;
      }
      lastIdx = i;
    }
  }
  if (firstIdx === -1) {
    return {};
  }
  return {
    firstSec: Number((firstIdx * stepSec).toFixed(2)),
    lastSec: Number(((lastIdx + 1) * stepSec).toFixed(2))
  };
}

function getSourceWeight(referenceSource: SubtitleSyncReferenceSource): number {
  if (referenceSource === 'direct_audio_fc') {
    return SUBTITLE_SYNC_AUDIO_WEIGHT;
  }
  if (referenceSource === 'external_eng_fallback') {
    return SUBTITLE_SYNC_ENG_FALLBACK_WEIGHT;
  }
  return 1;
}

function composeReviewWarnings(warnings: readonly string[]): string | undefined {
  return warnings.length > 0 ? warnings.join(' ') : undefined;
}

function buildLowConfidenceReport(
  referenceSource: SubtitleSyncReferenceSource,
  checkedAt: string,
  firstVoiceRefSec?: number,
  firstVoiceSubSec?: number,
  lastVoiceRefSec?: number,
  lastVoiceSubSec?: number
): SubtitleSyncReport {
  const reviewWarning =
    referenceSource === 'external_eng_fallback' ? SUBTITLE_SYNC_ENG_FALLBACK_WARNING : undefined;
  return {
    classification: 'LOW_CONFIDENCE',
    confidencePercent: 0,
    meanCorr: 0,
    offsetSec: 0,
    scaleFactor: 1,
    maxMidResSec: 0,
    referenceSource,
    firstVoiceRefSec,
    firstVoiceSubSec,
    lastVoiceRefSec,
    lastVoiceSubSec,
    windows: [],
    repaired: false,
    ignoredByUser: false,
    ...(reviewWarning ? { reviewWarning } : {}),
    checkedAt
  };
}

function evaluateCandidateScale(
  spaCues: readonly SubtitleCue[],
  scaleFactor: number,
  refCoarse: Uint8Array,
  refFine: Uint8Array,
  durationSeconds: number,
  refBounds?: VoiceBounds
): {
  readonly scaleFactor: number;
  readonly windows: readonly SubtitleSyncWindow[];
  readonly meanCorr: number;
} {
  const scaledCues: SubtitleCue[] = spaCues.map((cue) => ({
    startSec: cue.startSec * scaleFactor,
    endSec: cue.endSec * scaleFactor,
    text: cue.text
  }));
  const windowStarts = computeDialogueWindowStarts(scaledCues, durationSeconds, refBounds);
  const subCoarse = buildBinarySpeechSignal(
    scaledCues,
    durationSeconds,
    SUBTITLE_SYNC_COARSE_STEP_MS
  );
  const subFine = buildBinarySpeechSignal(scaledCues, durationSeconds, SUBTITLE_SYNC_FINE_STEP_MS);

  const windows: SubtitleSyncWindow[] = SUBTITLE_SYNC_WINDOW_SLOTS.map((slot, idx) => {
    const srcStartSec = windowStarts[idx] ?? 0;
    const { lagSec, corr } = correlateSingleWindow(
      refCoarse,
      subCoarse,
      refFine,
      subFine,
      srcStartSec
    );
    return { slot, srcStartSec, lagSec, corr };
  });

  const meanCorr = windows.reduce((sum, w) => sum + w.corr, 0) / Math.max(1, windows.length);
  return { scaleFactor, windows, meanCorr };
}

function prepareReferenceSignals(
  refSignalOrCues: Uint8Array | readonly SubtitleCue[],
  durationSeconds: number,
  sampleStepMs?: number
): {
  readonly refCoarse: Uint8Array;
  readonly refFine: Uint8Array;
  readonly refVoice: { readonly firstSec?: number; readonly lastSec?: number };
} {
  const isBinaryRef = refSignalOrCues instanceof Uint8Array;
  const refStepMs = sampleStepMs ?? SUBTITLE_SYNC_COARSE_STEP_MS;
  const refCoarse = isBinaryRef
    ? resampleBinarySignal(refSignalOrCues, refStepMs, SUBTITLE_SYNC_COARSE_STEP_MS)
    : buildBinarySpeechSignal(refSignalOrCues, durationSeconds, SUBTITLE_SYNC_COARSE_STEP_MS);
  const refFine = isBinaryRef
    ? resampleBinarySignal(refSignalOrCues, refStepMs, SUBTITLE_SYNC_FINE_STEP_MS)
    : buildBinarySpeechSignal(refSignalOrCues, durationSeconds, SUBTITLE_SYNC_FINE_STEP_MS);
  const refVoice = isBinaryRef
    ? findFirstAndLastVoice(refCoarse, SUBTITLE_SYNC_COARSE_STEP_MS)
    : {
        firstSec: refSignalOrCues[0]?.startSec,
        lastSec: refSignalOrCues[refSignalOrCues.length - 1]?.endSec
      };
  return { refCoarse, refFine, refVoice };
}

function resolveSyncThresholds(
  referenceSource: SubtitleSyncReferenceSource,
  isStereoAudio = false
): {
  readonly minWindowCorr: number;
  readonly anchorCorr: number;
  readonly minMeanCorr: number;
  readonly lowCorrStereo: boolean;
} {
  const useStereo = referenceSource === 'direct_audio_fc' && isStereoAudio;
  return {
    minWindowCorr: useStereo ? STEREO_AUDIO_MIN_WINDOW_CORR : SUBTITLE_SYNC_MIN_WINDOW_CORR,
    anchorCorr: useStereo ? STEREO_AUDIO_ANCHOR_CORR : SUBTITLE_SYNC_ANCHOR_CORR,
    minMeanCorr:
      referenceSource === 'direct_audio_fc'
        ? useStereo
          ? MIN_STEREO_AUDIO_SRT_CORR
          : MIN_AUDIO_SRT_CORR
        : 0,
    lowCorrStereo: useStereo
  };
}

function tryStereoConsensusOk(
  windows: readonly SubtitleSyncWindow[],
  w0: SubtitleSyncWindow | undefined,
  meanCorr: number
): { offsetSec: number; maxMidResSec: number } | undefined {
  const consensusWindows = windows.filter(
    (w) =>
      w.corr >= STEREO_AUDIO_CONSENSUS_MIN_WINDOW_CORR &&
      Math.abs(w.lagSec) <= STEREO_AUDIO_CONSENSUS_MAX_WINDOW_LAG_SEC
  );
  if (consensusWindows.length < STEREO_AUDIO_MIN_CONSENSUS_ANCHORS || !w0) {
    return undefined;
  }
  const hasStartConsensus =
    w0.corr >= STEREO_AUDIO_CONSENSUS_MIN_WINDOW_CORR &&
    Math.abs(w0.lagSec) <= STEREO_AUDIO_CONSENSUS_MAX_WINDOW_LAG_SEC;
  if (!hasStartConsensus || meanCorr < STEREO_AUDIO_CONSENSUS_MIN_MEAN_CORR) {
    return undefined;
  }
  const consensusLags = consensusWindows.map((w) => w.lagSec);
  const consensusSpread = Math.max(...consensusLags) - Math.min(...consensusLags);
  const consensusMaxAbsLag = Math.max(...consensusLags.map((lag) => Math.abs(lag)));
  const consensusMedianLag = median(consensusLags);
  if (
    consensusSpread > STEREO_AUDIO_CONSENSUS_MAX_SPREAD_SEC ||
    consensusMaxAbsLag > STEREO_AUDIO_CONSENSUS_MAX_WINDOW_LAG_SEC ||
    Math.abs(consensusMedianLag) > SUBTITLE_SYNC_OK_MAX_LAG_SEC
  ) {
    return undefined;
  }
  const consensusFit = fitLinearLagModel(consensusWindows);
  return {
    offsetSec: Number(consensusMedianLag.toFixed(3)),
    maxMidResSec: consensusFit.maxMidResSec
  };
}

function tryTextTailConsensusOk(
  windows: readonly SubtitleSyncWindow[],
  scaleFactor: number,
  referenceSource: SubtitleSyncReferenceSource
): { offsetSec: number; maxMidResSec: number } | undefined {
  const w0 = windows[0];
  if (
    referenceSource === 'direct_audio_fc' ||
    scaleFactor !== 1 ||
    windows.length < SUBTITLE_SYNC_WINDOW_SLOTS.length ||
    !w0
  ) {
    return undefined;
  }
  const prefix = windows.slice(0, TEXT_TAIL_CONSENSUS_MIN_ANCHORS);
  if (prefix.length < TEXT_TAIL_CONSENSUS_MIN_ANCHORS) {
    return undefined;
  }
  if (
    w0.corr < SUBTITLE_SYNC_MIN_WINDOW_CORR ||
    Math.abs(w0.lagSec) > TEXT_TAIL_CONSENSUS_MAX_WINDOW_LAG_SEC
  ) {
    return undefined;
  }
  const allMinCorr = prefix.every((w) => w.corr >= SUBTITLE_SYNC_MIN_WINDOW_CORR);
  const strongCount = prefix.filter((w) => w.corr >= SUBTITLE_SYNC_ANCHOR_CORR).length;
  if (!allMinCorr || strongCount < TEXT_TAIL_CONSENSUS_MIN_STRONG_ANCHORS) {
    return undefined;
  }
  const prefixLags = prefix.map((w) => w.lagSec);
  const spread = Math.max(...prefixLags) - Math.min(...prefixLags);
  const maxAbsLag = Math.max(...prefixLags.map((lag) => Math.abs(lag)));
  const medianLag = median(prefixLags);
  if (
    spread > TEXT_TAIL_CONSENSUS_MAX_SPREAD_SEC ||
    maxAbsLag > TEXT_TAIL_CONSENSUS_MAX_WINDOW_LAG_SEC ||
    Math.abs(medianLag) > SUBTITLE_SYNC_OK_MAX_LAG_SEC
  ) {
    return undefined;
  }
  const prefixFit = fitLinearLagModel(prefix);
  return {
    offsetSec: Number(medianLag.toFixed(3)),
    maxMidResSec: prefixFit.maxMidResSec
  };
}

function hasCueInWindow(cues: readonly SubtitleCue[], winStartSec: number): boolean {
  const winEndSec = winStartSec + SUBTITLE_SYNC_WINDOW_SEC;
  return cues.some((c) => c.endSec >= winStartSec && c.startSec <= winEndSec);
}

function resolveAnchorClassification(
  goodAnchors: readonly SubtitleSyncWindow[],
  w0: SubtitleSyncWindow,
  w4: SubtitleSyncWindow,
  scaleFactor: number,
  minWindowCorr: number,
  lowCorrStereo: boolean
):
  | { classification: SubtitleSyncClassification; offsetSec: number; maxMidResSec: number }
  | undefined {
  const anchorLags = goodAnchors.map((w) => w.lagSec);
  const maxAbsLag = Math.max(...anchorLags.map((lag) => Math.abs(lag)));
  const spread = Math.max(...anchorLags) - Math.min(...anchorLags);
  const medianLag = median(anchorLags);
  const boundaryDrift = Math.abs(w4.lagSec - w0.lagSec);
  const linearFit = fitLinearLagModel(goodAnchors);
  const boundariesOkForOk =
    w0.corr >= minWindowCorr &&
    w4.corr >= minWindowCorr &&
    Math.abs(w0.lagSec) <= SUBTITLE_SYNC_OK_MAX_LAG_SEC &&
    Math.abs(w4.lagSec) <= SUBTITLE_SYNC_OK_MAX_LAG_SEC;
  const boundariesOkForJitter =
    w0.corr >= minWindowCorr &&
    w4.corr >= minWindowCorr &&
    Math.abs(w0.lagSec) <= SUBTITLE_SYNC_OK_MAX_WINDOW_JITTER_SEC &&
    Math.abs(w4.lagSec) <= SUBTITLE_SYNC_OK_MAX_WINDOW_JITTER_SEC &&
    boundaryDrift <= SUBTITLE_SYNC_CONSTANT_MAX_SPREAD_SEC;

  if (
    lowCorrStereo &&
    !(scaleFactor === 1 && spread <= SUBTITLE_SYNC_CONSTANT_MAX_SPREAD_SEC) &&
    linearFit.maxMidResSec > SUBTITLE_SYNC_LINEAR_MAX_MID_RESIDUAL_SEC
  ) {
    return undefined;
  }

  let classification: SubtitleSyncClassification;
  let offsetSec: number;
  if (
    scaleFactor === 1 &&
    ((maxAbsLag <= SUBTITLE_SYNC_OK_MAX_LAG_SEC && boundariesOkForOk) ||
      (Math.abs(medianLag) <= SUBTITLE_SYNC_OK_MAX_LAG_SEC &&
        maxAbsLag <= SUBTITLE_SYNC_OK_MAX_WINDOW_JITTER_SEC &&
        boundariesOkForJitter))
  ) {
    classification = 'OK';
    offsetSec = Number(medianLag.toFixed(3));
  } else if (scaleFactor === 1 && maxAbsLag <= SUBTITLE_SYNC_OK_MAX_LAG_SEC) {
    classification = 'PIECEWISE_SYNC';
    offsetSec = Math.abs(w0.lagSec) >= Math.abs(w4.lagSec) ? w0.lagSec : w4.lagSec;
  } else if (scaleFactor === 1 && spread <= SUBTITLE_SYNC_CONSTANT_MAX_SPREAD_SEC) {
    classification = 'CONSTANT_OFFSET';
    offsetSec = Number(medianLag.toFixed(3));
  } else if (linearFit.maxMidResSec <= SUBTITLE_SYNC_LINEAR_MAX_MID_RESIDUAL_SEC) {
    classification = 'LINEAR_SYNC';
    offsetSec = Number(linearFit.intercept.toFixed(3));
  } else {
    classification = 'PIECEWISE_SYNC';
    offsetSec = w0.lagSec;
  }

  if (lowCorrStereo && classification === 'PIECEWISE_SYNC') {
    return undefined;
  }
  return { classification, offsetSec, maxMidResSec: linearFit.maxMidResSec };
}

function classifyEvaluatedWindows(
  bestEval: {
    readonly scaleFactor: number;
    readonly windows: readonly SubtitleSyncWindow[];
    readonly meanCorr: number;
  },
  referenceSource: SubtitleSyncReferenceSource,
  refVoice: VoiceBounds,
  firstVoiceSubSec: number | undefined,
  lastVoiceSubSec: number | undefined,
  checkedAt: string,
  isStereoAudio = false,
  hasTailCues = false
): SubtitleSyncReport {
  const { windows, meanCorr, scaleFactor } = bestEval;
  const thresholds = resolveSyncThresholds(referenceSource, isStereoAudio);
  const { minWindowCorr, anchorCorr, minMeanCorr } = thresholds;
  const lowCorrStereo = thresholds.lowCorrStereo && meanCorr < MIN_AUDIO_SRT_CORR;
  const minAnchorsRequired = lowCorrStereo ? STEREO_AUDIO_MIN_CONSENSUS_ANCHORS : MIN_CUES_REQUIRED;

  const goodAnchors = windows.filter((w) => w.corr >= anchorCorr);
  const w0 = windows[0];
  const w4 = windows[windows.length - 1];
  const confidencePercent = Math.round(
    Math.min(1, Math.max(0, meanCorr)) * 100 * getSourceWeight(referenceSource)
  );
  const missingBoundaryAnchor = !w0 || !w4 || w0.corr < minWindowCorr || w4.corr < minWindowCorr;

  const baseWarnings: string[] =
    referenceSource === 'external_eng_fallback' ? [SUBTITLE_SYNC_ENG_FALLBACK_WARNING] : [];

  const buildEvaluatedReport = (
    classification: SubtitleSyncClassification,
    offsetSec: number,
    maxMidResSec: number,
    overrideScaleFactor = Number(scaleFactor.toFixed(6)),
    extraWarnings: readonly string[] = []
  ): SubtitleSyncReport => {
    const reviewWarning = composeReviewWarnings([...baseWarnings, ...extraWarnings]);
    return {
      classification,
      confidencePercent,
      meanCorr: Number(meanCorr.toFixed(4)),
      offsetSec,
      scaleFactor: overrideScaleFactor,
      maxMidResSec,
      referenceSource,
      firstVoiceRefSec: refVoice.firstSec,
      firstVoiceSubSec,
      lastVoiceRefSec: refVoice.lastSec,
      lastVoiceSubSec,
      windows: [...windows],
      repaired: false,
      ignoredByUser: false,
      ...(reviewWarning ? { reviewWarning } : {}),
      checkedAt
    };
  };

  const tryBuildTailConsensusReport = (): SubtitleSyncReport | undefined => {
    const tailConsensus = tryTextTailConsensusOk(windows, scaleFactor, referenceSource);
    if (!tailConsensus) {
      return undefined;
    }
    return buildEvaluatedReport(
      'OK',
      tailConsensus.offsetSec,
      tailConsensus.maxMidResSec,
      undefined,
      hasTailCues ? [SUBTITLE_SYNC_TAIL_REVIEW_WARNING] : []
    );
  };

  if (goodAnchors.length < minAnchorsRequired || missingBoundaryAnchor || meanCorr < minMeanCorr) {
    const consensus =
      isStereoAudio && scaleFactor === 1 ? tryStereoConsensusOk(windows, w0, meanCorr) : undefined;
    if (consensus) {
      return buildEvaluatedReport('OK', consensus.offsetSec, consensus.maxMidResSec);
    }
    return (
      tryBuildTailConsensusReport() ?? buildEvaluatedReport('LOW_CONFIDENCE', 0, 0, scaleFactor)
    );
  }

  const resolved = resolveAnchorClassification(
    goodAnchors,
    w0,
    w4,
    scaleFactor,
    minWindowCorr,
    lowCorrStereo
  );
  if (!resolved) {
    return buildEvaluatedReport('LOW_CONFIDENCE', 0, 0, scaleFactor);
  }
  if (resolved.classification === 'PIECEWISE_SYNC') {
    const tailReport = tryBuildTailConsensusReport();
    if (tailReport) {
      return tailReport;
    }
  }
  return buildEvaluatedReport(resolved.classification, resolved.offsetSec, resolved.maxMidResSec);
}

/** Evaluates `.spa.srt` cues against a reference cue list or binary vocal signal. */
export function evaluateSubtitleSyncAgainstReference(
  spaCues: readonly SubtitleCue[],
  refSignalOrCues: Uint8Array | readonly SubtitleCue[],
  options: {
    readonly durationSeconds: number;
    readonly referenceSource: SubtitleSyncReferenceSource;
    readonly sampleStepMs?: number;
    readonly checkedAt?: string;
    readonly isStereoAudio?: boolean;
    readonly isWindowedStage1?: boolean;
  }
): SubtitleSyncReport {
  const checkedAt = options.checkedAt ?? Temporal.Now.instant().toString();
  const durationSeconds = Math.max(0, options.durationSeconds);
  const firstVoiceSubSec = spaCues[0]?.startSec;
  const lastVoiceSubSec = spaCues[spaCues.length - 1]?.endSec;
  const { refCoarse, refFine, refVoice } = prepareReferenceSignals(
    refSignalOrCues,
    durationSeconds,
    options.sampleStepMs
  );

  if (
    options.referenceSource === 'none' ||
    spaCues.length < MIN_CUES_REQUIRED ||
    durationSeconds < SUBTITLE_SYNC_WINDOW_SEC ||
    refCoarse.length === 0
  ) {
    return buildLowConfidenceReport(
      options.referenceSource,
      checkedAt,
      refVoice.firstSec,
      firstVoiceSubSec,
      refVoice.lastSec,
      lastVoiceSubSec
    );
  }

  const subSpan = (lastVoiceSubSec ?? 0) - (firstVoiceSubSec ?? 0);
  const refSpan = (refVoice.lastSec ?? 0) - (refVoice.firstSec ?? 0);
  if (
    refSpan > 0 &&
    subSpan / refSpan < SUBTITLE_SYNC_MIN_COVERAGE_RATIO &&
    refSpan - subSpan > SUBTITLE_SYNC_MAX_LAG_SEC
  ) {
    return buildLowConfidenceReport(
      options.referenceSource,
      checkedAt,
      refVoice.firstSec,
      firstVoiceSubSec,
      refVoice.lastSec,
      lastVoiceSubSec
    );
  }

  const candidateScales = [1, PAL_TO_NTSC_SCALE, NTSC_TO_PAL_SCALE] as const;
  const windowBounds = options.isWindowedStage1 ? undefined : refVoice;
  const { anchorCorr: anchorCorrForScale } = resolveSyncThresholds(
    options.referenceSource,
    options.isStereoAudio
  );

  let bestEval = evaluateCandidateScale(
    spaCues,
    candidateScales[0],
    refCoarse,
    refFine,
    durationSeconds,
    windowBounds
  );
  const scale1Lags = bestEval.windows
    .filter((w) => w.corr >= anchorCorrForScale)
    .map((w) => w.lagSec);
  const scale1Spread =
    scale1Lags.length >= 2 ? Math.max(...scale1Lags) - Math.min(...scale1Lags) : 0;
  if (
    bestEval.meanCorr < EARLY_SCALE_EXIT_CORR ||
    scale1Spread > SUBTITLE_SYNC_CONSTANT_MAX_SPREAD_SEC
  ) {
    for (let i = 1; i < candidateScales.length; i++) {
      const scale = candidateScales[i];
      if (scale === undefined) {
        continue;
      }
      const candidate = evaluateCandidateScale(
        spaCues,
        scale,
        refCoarse,
        refFine,
        durationSeconds,
        windowBounds
      );
      const candidateAnchors = candidate.windows.filter((w) => w.corr >= anchorCorrForScale);
      if (
        candidate.meanCorr > bestEval.meanCorr + SCALE_TIE_BREAK_EPSILON &&
        candidate.meanCorr >= anchorCorrForScale &&
        candidateAnchors.length >= 2
      ) {
        bestEval = candidate;
      }
    }
  }

  const tailWindow = bestEval.windows[bestEval.windows.length - 1];
  const hasTailCues = Boolean(
    tailWindow &&
    Array.isArray(refSignalOrCues) &&
    (hasCueInWindow(spaCues, tailWindow.srcStartSec) ||
      hasCueInWindow(refSignalOrCues, tailWindow.srcStartSec))
  );

  return classifyEvaluatedWindows(
    bestEval,
    options.referenceSource,
    refVoice,
    firstVoiceSubSec,
    lastVoiceSubSec,
    checkedAt,
    options.isStereoAudio,
    hasTailCues
  );
}

const MIN_PIECEWISE_ANCHOR_SPACING_SEC = 1;

function interpolatePiecewiseLag(timeSec: number, anchors: readonly SubtitleSyncWindow[]): number {
  if (anchors.length === 0) {
    return 0;
  }
  const sorted = anchors
    .map((w) => ({ subSec: getSubAnchorSec(w), lagSec: w.lagSec, corr: w.corr }))
    .sort((a, b) => a.subSec - b.subSec);

  const monotonic: { subSec: number; lagSec: number; corr: number }[] = [];
  for (const pt of sorted) {
    const prev = monotonic[monotonic.length - 1];
    if (prev && pt.subSec - prev.subSec < MIN_PIECEWISE_ANCHOR_SPACING_SEC) {
      if (pt.corr > prev.corr) {
        monotonic[monotonic.length - 1] = pt;
      }
      continue;
    }
    monotonic.push(pt);
  }

  const first = monotonic[0];
  const last = monotonic[monotonic.length - 1];
  if (!first || !last) {
    return 0;
  }
  if (timeSec <= first.subSec) {
    return first.lagSec;
  }
  if (timeSec >= last.subSec) {
    return last.lagSec;
  }
  for (let i = 0; i < monotonic.length - 1; i++) {
    const left = monotonic[i];
    const right = monotonic[i + 1];
    if (!left || !right) {
      continue;
    }
    if (timeSec >= left.subSec && timeSec <= right.subSec) {
      const midpoint = (left.subSec + right.subSec) / 2;
      return timeSec <= midpoint ? left.lagSec : right.lagSec;
    }
  }
  return last.lagSec;
}

function transformTimestampSec(timeSec: number, report: SubtitleSyncReport): number {
  if (report.classification === 'CONSTANT_OFFSET') {
    return Math.max(0, timeSec + report.offsetSec);
  }
  if (report.classification === 'LINEAR_SYNC') {
    const scaled = timeSec * report.scaleFactor;
    const anchors = report.windows.filter((w) => w.corr >= SUBTITLE_SYNC_ANCHOR_CORR);
    const fit = fitLinearLagModel(anchors);
    return Math.max(0, scaled + fit.slope * scaled + fit.intercept);
  }
  if (report.classification === 'PIECEWISE_SYNC') {
    const scaled = timeSec * report.scaleFactor;
    const anchors = report.windows.filter((w) => w.corr >= SUBTITLE_SYNC_MIN_WINDOW_CORR);
    const lag = interpolatePiecewiseLag(scaled, anchors.length > 0 ? anchors : report.windows);
    return Math.max(0, scaled + lag);
  }
  return Math.max(0, timeSec);
}

/** Rewrites SRT cue timestamps according to a repairable `SubtitleSyncReport`, clamped to `>= 0`. */
export function rewriteSrtWithSyncReport(rawSrt: string, report: SubtitleSyncReport): string {
  if (report.classification === 'OK' || report.classification === 'LOW_CONFIDENCE') {
    return rawSrt;
  }
  const hadCrLf = rawSrt.includes('\r\n');
  const lines = stripBomAndNormalizeNewlines(rawSrt).split('\n');
  const outLines = lines.map((line) => {
    const trimmed = line.trim();
    const match = SRT_TIMESTAMP_LINE_REGEX.exec(trimmed);
    if (!match) {
      return line;
    }
    const { startSec, endSec } = parseSrtTimestampMatch(match);
    const suffix = match[9] ?? '';
    const newStart = transformTimestampSec(startSec, report);
    const newEnd = Math.max(newStart + MIN_CUE_DURATION_SEC, transformTimestampSec(endSec, report));
    return `${formatSrtTimestampSec(newStart)} --> ${formatSrtTimestampSec(newEnd)}${suffix}`;
  });
  return outLines.join(hadCrLf ? '\r\n' : '\n');
}

/** Returns the effective per-window correlation threshold for UI window rendering. */
export function getMinWindowCorrForReport(report: SubtitleSyncReport | undefined): number {
  if (
    report &&
    report.referenceSource === 'direct_audio_fc' &&
    report.classification !== 'LOW_CONFIDENCE' &&
    report.meanCorr < MIN_AUDIO_SRT_CORR
  ) {
    if (report.classification === 'OK' && report.meanCorr < MIN_STEREO_AUDIO_SRT_CORR) {
      return STEREO_AUDIO_CONSENSUS_MIN_WINDOW_CORR;
    }
    return STEREO_AUDIO_MIN_WINDOW_CORR;
  }
  return SUBTITLE_SYNC_MIN_WINDOW_CORR;
}

/** Returns the effective per-window lag tolerance for UI window rendering. */
export function getMaxOkLagSecForReport(report: SubtitleSyncReport | undefined): number {
  if (report && report.classification === 'OK' && !report.reviewWarning) {
    return SUBTITLE_SYNC_OK_MAX_WINDOW_JITTER_SEC;
  }
  return SUBTITLE_SYNC_OK_MAX_LAG_SEC;
}

/** Classifies a single subtitle-sync evaluation window into `ok`, `warn`, or `bad`. */
export function classifySubtitleSyncWindow(
  win: SubtitleSyncWindow,
  minWindowCorr = SUBTITLE_SYNC_MIN_WINDOW_CORR,
  maxOkLagSec = SUBTITLE_SYNC_OK_MAX_LAG_SEC
): 'ok' | 'warn' | 'bad' {
  if (
    win.corr < minWindowCorr ||
    win.lagSec < SUBTITLE_SYNC_MIN_LAG_SEC ||
    win.lagSec > SUBTITLE_SYNC_MAX_LAG_SEC
  ) {
    return 'bad';
  }
  return Math.abs(win.lagSec) <= maxOkLagSec ? 'ok' : 'warn';
}

/** Returns whether a dialogue window passes correlation (and optional lag tolerance) checks. */
export function isSubtitleSyncWindowAligned(
  win: SubtitleSyncWindow,
  requireOkLag: boolean,
  minWindowCorr = SUBTITLE_SYNC_MIN_WINDOW_CORR,
  maxOkLagSec = SUBTITLE_SYNC_OK_MAX_LAG_SEC
): boolean {
  if (win.corr < minWindowCorr) {
    return false;
  }
  return requireOkLag ? Math.abs(win.lagSec) <= maxOkLagSec : true;
}

/** Returns whether a subtitle-sync classification supports automated timestamp repair. */
export function isRepairableClassification(classification: SubtitleSyncClassification): boolean {
  return (
    classification === 'CONSTANT_OFFSET' ||
    classification === 'LINEAR_SYNC' ||
    classification === 'PIECEWISE_SYNC'
  );
}

/** Returns whether a report lacks a reference track but has parsed dialogue cues (`No ref`). */
export function isUnverifiableNoReference(report: SubtitleSyncReport | undefined): boolean {
  return Boolean(
    report && report.referenceSource === 'none' && typeof report.firstVoiceSubSec === 'number'
  );
}

/** Fail-closed predicate determining whether a `.spa.srt` sync state blocks `Process Queue`. */
export function isSubtitleSyncReportBlocking(report: SubtitleSyncReport | undefined): boolean {
  if (report === undefined) {
    return true;
  }
  if (report.ignoredByUser || report.manualVerified) {
    return false;
  }
  if (report.classification === 'LOW_CONFIDENCE') {
    return true;
  }
  return report.classification !== 'OK' && !report.repaired;
}

/** Formats the canonical normalized `CONFIG_DIR/subtitles/` prefix for shadow `.spa.srt` matching. */
export function formatConfigSubtitlesPrefix(configDir: string): string {
  return `${configDir.replace(/\\/g, '/').replace(/\/+$/, '')}/subtitles/`;
}

/** Resolves whether a subtitle file lives under `CONFIG_DIR/subtitles/` (`config`) or `input`. */
export function resolveSubtitleStorageScope(
  subPath: string,
  configDir: string
): 'config' | 'input' {
  const normalized = subPath.replace(/\\/g, '/');
  return normalized.startsWith(formatConfigSubtitlesPrefix(configDir)) ? 'config' : 'input';
}

/** Selects the active non-forced `.spa.srt` file, preferring writable `CONFIG_DIR/subtitles/` shadows. */
export function selectActiveSpanishSubtitle(
  externalSubtitles: readonly ExternalSubtitleFile[],
  configSubsDirPrefix?: string
): ExternalSubtitleFile | undefined {
  const candidates = externalSubtitles.filter(
    (sub) => sub.language === 'spa' && sub.isForced === false
  );
  if (candidates.length === 0) {
    return undefined;
  }
  if (configSubsDirPrefix) {
    const normalizedPrefix = configSubsDirPrefix.replace(/\\/g, '/');
    const shadow = candidates.find((sub) =>
      sub.path.replace(/\\/g, '/').startsWith(normalizedPrefix)
    );
    if (shadow) {
      return shadow;
    }
  }
  return candidates[0];
}

/** Filters out shadowed non-forced `.spa.srt` files when a `CONFIG_DIR/subtitles/` shadow is active. */
export function deduplicateShadowSpanishSubtitles(
  externalSubtitles: readonly ExternalSubtitleFile[],
  configDir: string
): readonly ExternalSubtitleFile[] {
  const shadowPrefix = formatConfigSubtitlesPrefix(configDir);
  const active = selectActiveSpanishSubtitle(externalSubtitles, shadowPrefix);
  if (!active || !active.path.replace(/\\/g, '/').startsWith(shadowPrefix)) {
    return externalSubtitles;
  }
  const filtered = externalSubtitles.filter(
    (sub) => sub.language !== 'spa' || sub.isForced || sub.path === active.path
  );
  return filtered.length === externalSubtitles.length ? externalSubtitles : filtered;
}
