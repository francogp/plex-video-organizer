import { execFile as execFileCb } from 'node:child_process';
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

export const SR = 8000;
export const WIN_MS = 20;
export const WIN_SAMPLES = (SR * WIN_MS) / 1000;
export const MIN_AUDIO_CORR = 0.75;
export const AUDIO_PCM_MAX_BUFFER = 50 * 1024 * 1024;
export const VIDEO_EXTS = new Set(['.mkv', '.mp4', '.avi', '.m4v', '.mov']);
export const PAL_TO_NTSC_FACTOR = 25.0 / (24000.0 / 1001.0);

export const CREDIT_RX =
  /(argenteam|opensubtitles|subt[ií]tulos?\s+por|subtitled\s+by|synced\s+by|traducci[oó]n|www\.|http|best\s+watched|encoded\s+by|captioned\s+by|subdivx|tusubtitulo|addic7ed)/i;
export const TS_LINE_RX =
  /^(\d{2}):(\d{2}):(\d{2}),(\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2}),(\d{3})(.*)$/;

export type SyncClassification = 'OK' | 'LINEAR_SYNC' | 'PIECEWISE_SYNC' | 'LOW_CONFIDENCE';
export type WindowSlot = 'w0_start' | 'w1_25' | 'w2_50' | 'w3_75' | 'w4_end';

export interface DialogCue {
  start: number;
  end: number;
  text: string;
}

export interface AnchorPoint {
  srcSec: number;
  dstSec: number;
}

export interface WindowSearchConfig {
  winSec: number;
  minLagSec: number;
  maxLagSec: number;
}

export function toSec(h: string, m: string, s: string, ms: string): number {
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
}

export function formatSrtTime(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const ms = totalMs % 1000;
  const totalSec = (totalMs - ms) / 1000;
  const s = totalSec % 60;
  const totalMin = (totalSec - s) / 60;
  const m = totalMin % 60;
  const h = (totalMin - m) / 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function parseDialogCues(rawText: string): DialogCue[] {
  const clean = rawText.replace(/^\uFEFF/, '');
  const blocks = clean.split(/\r?\n\r?\n+/);
  const cues: DialogCue[] = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).filter((l) => l.trim() !== '');
    if (lines.length < 2) continue;
    const tsIdx = lines.findIndex((l) => TS_LINE_RX.test(l));
    if (tsIdx === -1) continue;
    const m = lines[tsIdx].match(TS_LINE_RX);
    if (!m) continue;
    const text = lines
      .slice(tsIdx + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (!text || CREDIT_RX.test(text)) continue;
    cues.push({
      start: toSec(m[1], m[2], m[3], m[4]),
      end: toSec(m[5], m[6], m[7], m[8]),
      text
    });
  }
  return cues;
}

export function buildWindowStarts(
  firstSec: number,
  lastSec: number,
  winSec: number,
  minSpanSec: number
): Array<[WindowSlot, number]> {
  const span = Math.max(minSpanSec, lastSec - firstSec);
  const halfWin = winSec / 2;
  return [
    ['w0_start', Math.max(0, firstSec - 5)],
    ['w1_25', Math.max(0, firstSec + 0.25 * span - halfWin)],
    ['w2_50', Math.max(0, firstSec + 0.5 * span - halfWin)],
    ['w3_75', Math.max(0, firstSec + 0.75 * span - halfWin)],
    ['w4_end', Math.max(0, lastSec - Math.max(0, winSec - 10))]
  ];
}

export function computeRmsEnvelope(pcmBuffer: Buffer): Float64Array {
  const n = Math.floor(pcmBuffer.length / 2 / WIN_SAMPLES);
  const env = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    const base = i * WIN_SAMPLES;
    for (let j = 0; j < WIN_SAMPLES; j++) {
      const v = pcmBuffer.readInt16LE((base + j) * 2) / 32768;
      sum += v * v;
    }
    env[i] = Math.sqrt(sum / WIN_SAMPLES);
  }
  return env;
}

export async function extractVocalRmsEnvelope(
  filePath: string,
  ssSec: number,
  durSec: number,
  audioFilter: string
): Promise<Float64Array> {
  const { stdout } = await execFile(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-ss',
      ssSec.toFixed(3),
      '-t',
      durSec.toFixed(3),
      '-i',
      filePath,
      '-vn',
      '-sn',
      '-dn',
      '-af',
      audioFilter,
      '-ac',
      '1',
      '-ar',
      String(SR),
      '-f',
      's16le',
      'pipe:1'
    ],
    { encoding: 'buffer', maxBuffer: AUDIO_PCM_MAX_BUFFER }
  );
  return computeRmsEnvelope(stdout);
}

export function pearsonBestLag(
  sigA: Float64Array,
  sigB: Float64Array,
  minLag: number,
  maxLag: number,
  startA = 0,
  lenA = sigA.length
): { lag: number; corr: number } {
  let best = { lag: 0, corr: -1 };
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sumA = 0;
    let sumB = 0;
    let n = 0;
    for (let k = 0; k < lenA; k++) {
      const ia = startA + k;
      const ib = ia + lag;
      if (ia >= 0 && ia < sigA.length && ib >= 0 && ib < sigB.length) {
        sumA += sigA[ia];
        sumB += sigB[ib];
        n++;
      }
    }
    if (n < 1000) continue;
    const meanA = sumA / n;
    const meanB = sumB / n;
    let num = 0;
    let dA = 0;
    let dB = 0;
    for (let k = 0; k < lenA; k++) {
      const ia = startA + k;
      const ib = ia + lag;
      if (ia >= 0 && ia < sigA.length && ib >= 0 && ib < sigB.length) {
        const x = sigA[ia] - meanA;
        const y = sigB[ib] - meanB;
        num += x * y;
        dA += x * x;
        dB += y * y;
      }
    }
    const corr = dA > 0 && dB > 0 ? num / Math.sqrt(dA * dB) : 0;
    if (corr > best.corr) {
      best = { lag, corr };
    }
  }
  return best;
}

export function buildPiecewiseMapper(anchors: AnchorPoint[]): (t: number) => number {
  if (anchors.length < 2) {
    throw new Error(`Piecewise mapping requires at least 2 anchors (got ${anchors.length})`);
  }
  const sorted = [...anchors].sort((a, b) => a.srcSec - b.srcSec);
  return (t: number) => {
    let a0 = sorted[0];
    let a1 = sorted[1];
    if (t <= sorted[0].srcSec) {
      a0 = sorted[0];
      a1 = sorted[1];
    } else if (t >= sorted[sorted.length - 1].srcSec) {
      a0 = sorted[sorted.length - 2];
      a1 = sorted[sorted.length - 1];
    } else {
      for (let i = 0; i < sorted.length - 1; i++) {
        if (t >= sorted[i].srcSec && t <= sorted[i + 1].srcSec) {
          a0 = sorted[i];
          a1 = sorted[i + 1];
          break;
        }
      }
    }
    const span = a1.srcSec - a0.srcSec;
    if (span <= 0) return Math.max(0, t + (a0.dstSec - a0.srcSec));
    const ratio = (t - a0.srcSec) / span;
    return Math.max(0, a0.dstSec + ratio * (a1.dstSec - a0.dstSec));
  };
}

export async function rewriteSrtAtomically(
  srcSrtPath: string,
  dstSrtPath: string,
  mapper: (t: number) => number,
  dryRun = false
): Promise<void> {
  const raw = await readFile(srcSrtPath, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(TS_LINE_RX);
    if (!m) continue;
    const origStart = toSec(m[1], m[2], m[3], m[4]);
    const origEnd = toSec(m[5], m[6], m[7], m[8]);
    const newStart = mapper(origStart);
    const newEnd = Math.max(newStart + 0.05, mapper(origEnd));
    lines[i] = `${formatSrtTime(newStart)} --> ${formatSrtTime(newEnd)}${m[9] ?? ''}`;
  }

  if (dryRun) return;

  const tmpPath = `${dstSrtPath}.tmp`;
  try {
    await writeFile(tmpPath, lines.join(eol), 'utf8');
    const info = await stat(tmpPath);
    if (info.size === 0) {
      throw new Error(`Generated empty .tmp file for ${dstSrtPath}`);
    }
    await rename(tmpPath, dstSrtPath);
  } catch (err: unknown) {
    try {
      await unlink(tmpPath);
    } catch {
      // Ignore cleanup errors when temp file does not exist.
    }
    throw err;
  }
}

export async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

export function parseStrictNumber(raw: string | undefined, flagName: string): number {
  if (raw === undefined || raw.trim() === '') {
    throw new Error(`Missing required numeric value for --${flagName}`);
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for --${flagName}: "${raw}"`);
  }
  return num;
}
