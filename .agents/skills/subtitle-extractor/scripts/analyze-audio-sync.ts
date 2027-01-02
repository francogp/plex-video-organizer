import { execFile as execFileCb } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';

import {
  buildWindowStarts,
  extractVocalRmsEnvelope,
  MIN_AUDIO_CORR,
  PAL_TO_NTSC_FACTOR,
  parseDialogCues,
  parseStrictNumber,
  pearsonBestLag,
  VIDEO_EXTS,
  WIN_MS,
  type SyncClassification,
  type WindowSlot
} from './_srt-sync-utils.ts';

const execFile = promisify(execFileCb);

const SRC_WIN_SEC = 45;
const SEARCH_MARGIN_SEC = 25;
const DST_WIN_SEC = SRC_WIN_SEC + 2 * SEARCH_MARGIN_SEC;
const SEASON_RX = /season\s*0*(\d+)/i;

export interface WindowMatch {
  slot: WindowSlot;
  srcStart: number;
  dstNom: number;
  dstMatched: number;
  lagVsNom: number;
  rawErr: number;
  corr: number;
}

export interface EpisodeAnalysis {
  season: number | null;
  idx: number;
  episode: string;
  srcMkv: string;
  srcSrt: string;
  dstMkv: string;
  dstSrt: string;
  srcFps: string;
  dstFps: string;
  srcDur: number;
  dstDur: number;
  baseScale: number;
  tFirstDialog: number;
  tLastDialog: number;
  slope: number;
  intercept: number;
  maxMidResidualSec: number;
  classification: SyncClassification;
  windows: WindowMatch[];
}

interface EpisodePair {
  season: number | null;
  idx: number;
  episode: string;
  srcMkv: string;
  srcSrt: string;
  dstMkv: string;
  dstSrt: string;
}

function parseFps(rateStr: string): number {
  if (!rateStr) return 0;
  const parts = rateStr.split('/').map(Number);
  if (parts.length === 2 && parts[0] > 0 && parts[1] > 0) {
    return parts[0] / parts[1];
  }
  return Number(rateStr) || 0;
}

function computeBaseScale(srcFps: number, dstFps: number): number {
  const isSrcPal = srcFps > 24.5 && srcFps < 25.5;
  const isDstPal = dstFps > 24.5 && dstFps < 25.5;
  const isSrcNtsc = srcFps > 23.5 && srcFps < 24.1;
  const isDstNtsc = dstFps > 23.5 && dstFps < 24.1;

  if (isSrcPal && isDstNtsc) return PAL_TO_NTSC_FACTOR;
  if (isSrcNtsc && isDstPal) return 1.0 / PAL_TO_NTSC_FACTOR;
  return 1.0;
}

async function probeVideo(
  filePath: string
): Promise<{ fpsStr: string; fps: number; duration: number }> {
  const { stdout } = await execFile(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'format=duration:stream=r_frame_rate',
      '-of',
      'json',
      filePath
    ],
    { maxBuffer: 5 * 1024 * 1024 }
  );
  const data = JSON.parse(stdout) as {
    streams?: Array<{ r_frame_rate?: string }>;
    format?: { duration?: string };
  };
  const fpsStr = data.streams?.[0]?.r_frame_rate ?? '';
  const duration = Number(data.format?.duration ?? 0);
  if (!fpsStr || !Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Invalid ffprobe video metadata for ${filePath}`);
  }
  return { fpsStr, fps: parseFps(fpsStr), duration };
}

async function getVocalEnvelope(
  filePath: string,
  ssSec: number,
  durSec: number,
  atempo: string | null
): Promise<Float64Array> {
  const af = ['highpass=f=300,lowpass=f=3400', atempo ? `atempo=${atempo}` : null]
    .filter(Boolean)
    .join(',');
  return extractVocalRmsEnvelope(filePath, ssSec, durSec, af);
}

async function analyzeWindow(
  slot: WindowSlot,
  srcStart: number,
  srcFile: string,
  dstFile: string,
  baseScale: number
): Promise<WindowMatch> {
  const dstNom = srcStart * baseScale;
  const dstWinStart = Math.max(0, dstNom - SEARCH_MARGIN_SEC);
  const atempo = baseScale !== 1.0 ? (1.0 / baseScale).toFixed(8) : null;
  const [envSrc, envDst] = await Promise.all([
    getVocalEnvelope(srcFile, srcStart, SRC_WIN_SEC, atempo),
    getVocalEnvelope(dstFile, dstWinStart, DST_WIN_SEC, null)
  ]);
  const { lag, corr } = pearsonBestLag(envSrc, envDst, -500, envDst.length - envSrc.length + 250);
  const dstMatched = dstWinStart + lag * (WIN_MS / 1000);
  return {
    slot,
    srcStart: +srcStart.toFixed(3),
    dstNom: +dstNom.toFixed(3),
    dstMatched: +dstMatched.toFixed(3),
    lagVsNom: +(dstMatched - dstNom).toFixed(3),
    rawErr: +(dstMatched - srcStart).toFixed(3),
    corr: +corr.toFixed(4)
  };
}

function findWindow(windows: WindowMatch[], slot: WindowSlot): WindowMatch {
  const found = windows.find((w) => w.slot === slot);
  if (!found) {
    throw new Error(`Missing window slot "${slot}"`);
  }
  return found;
}

async function collectDirPairs(
  srcDir: string,
  dstDir: string,
  suffix: string,
  season: number | null
): Promise<EpisodePair[]> {
  const [srcEntries, dstEntries] = await Promise.all([readdir(srcDir), readdir(dstDir)]);
  const srcVideos = srcEntries
    .filter((n) => VIDEO_EXTS.has(path.extname(n).toLowerCase()))
    .sort((a, b) => a.localeCompare(b));
  const dstVideos = dstEntries
    .filter((n) => VIDEO_EXTS.has(path.extname(n).toLowerCase()))
    .sort((a, b) => a.localeCompare(b));
  if (srcVideos.length !== dstVideos.length) {
    throw new Error(
      `Count mismatch in ${srcDir} (${srcVideos.length}) vs ${dstDir} (${dstVideos.length})`
    );
  }
  const pairs: EpisodePair[] = [];
  for (let i = 0; i < srcVideos.length; i++) {
    const srcBase = path.basename(srcVideos[i], path.extname(srcVideos[i]));
    const dstBase = path.basename(dstVideos[i], path.extname(dstVideos[i]));
    const srcSrt = path.join(srcDir, `${srcBase}${suffix}`);
    await stat(srcSrt);
    pairs.push({
      season,
      idx: i + 1,
      episode: dstBase,
      srcMkv: path.join(srcDir, srcVideos[i]),
      srcSrt,
      dstMkv: path.join(dstDir, dstVideos[i]),
      dstSrt: path.join(dstDir, `${dstBase}${suffix}`)
    });
  }
  return pairs;
}

async function collectPairs(
  srcRoot: string,
  dstRoot: string,
  suffix: string
): Promise<EpisodePair[]> {
  const [srcEntries, dstEntries] = await Promise.all([
    readdir(srcRoot, { withFileTypes: true }),
    readdir(dstRoot, { withFileTypes: true })
  ]);
  const srcDirs = srcEntries.filter((d) => d.isDirectory());
  const dstDirs = dstEntries.filter((d) => d.isDirectory());

  if (srcDirs.length === 0 && dstDirs.length === 0) {
    return collectDirPairs(srcRoot, dstRoot, suffix, null);
  }

  const dstBySeason = new Map<number, string>();
  const dstByName = new Map<string, string>();
  for (const d of dstDirs) {
    dstByName.set(d.name.toLowerCase(), path.join(dstRoot, d.name));
    const m = d.name.match(SEASON_RX);
    if (m) dstBySeason.set(Number(m[1]), path.join(dstRoot, d.name));
  }

  const pairs: EpisodePair[] = [];
  const sortedSrcDirs = srcDirs.sort((a, b) => a.name.localeCompare(b.name));
  for (const sd of sortedSrcDirs) {
    const m = sd.name.match(SEASON_RX);
    const season = m ? Number(m[1]) : null;
    const dstDir = season !== null ? dstBySeason.get(season) : dstByName.get(sd.name.toLowerCase());
    if (!dstDir) {
      throw new Error(`Destination subfolder missing for "${sd.name}" under ${dstRoot}`);
    }
    pairs.push(...(await collectDirPairs(path.join(srcRoot, sd.name), dstDir, suffix, season)));
  }

  if (pairs.length === 0) {
    throw new Error(`No video pairs found between ${srcRoot} and ${dstRoot}`);
  }
  return pairs;
}

async function analyzeEpisode(pair: EpisodePair): Promise<EpisodeAnalysis> {
  const [srcInfo, dstInfo, srcSrtRaw] = await Promise.all([
    probeVideo(pair.srcMkv),
    probeVideo(pair.dstMkv),
    readFile(pair.srcSrt, 'utf8')
  ]);

  const srcCues = parseDialogCues(srcSrtRaw);
  if (srcCues.length < 2) {
    throw new Error(`Insufficient dialogue cues in ${pair.srcSrt} (found ${srcCues.length})`);
  }
  const tFirstDialog = srcCues[0].start;
  const tLastDialog = srcCues[srcCues.length - 1].start;
  const baseScale = computeBaseScale(srcInfo.fps, dstInfo.fps);
  const winDefs = buildWindowStarts(tFirstDialog, tLastDialog, SRC_WIN_SEC, 120);

  const windows: WindowMatch[] = [];
  for (const [slot, srcStart] of winDefs) {
    windows.push(await analyzeWindow(slot, srcStart, pair.srcMkv, pair.dstMkv, baseScale));
  }

  const w0 = findWindow(windows, 'w0_start');
  const w4 = findWindow(windows, 'w4_end');
  const mids = (['w1_25', 'w2_50', 'w3_75'] as const)
    .map((slot) => findWindow(windows, slot))
    .filter((w) => w.corr >= MIN_AUDIO_CORR);

  let slope = baseScale;
  let intercept = w0.dstMatched - slope * w0.srcStart;
  let maxMidResidualSec = 0;

  if (w0.corr >= MIN_AUDIO_CORR && w4.corr >= MIN_AUDIO_CORR && w4.srcStart > w0.srcStart) {
    slope = (w4.dstMatched - w0.dstMatched) / (w4.srcStart - w0.srcStart);
    intercept = w0.dstMatched - slope * w0.srcStart;
    for (const mw of mids) {
      const res = Math.abs(mw.dstMatched - (slope * mw.srcStart + intercept));
      if (res > maxMidResidualSec) maxMidResidualSec = res;
    }
  }
  maxMidResidualSec = +maxMidResidualSec.toFixed(3);

  let classification: SyncClassification;
  if (w0.corr < MIN_AUDIO_CORR || w4.corr < MIN_AUDIO_CORR) {
    classification = 'LOW_CONFIDENCE';
  } else if (Math.abs(w0.rawErr) <= 0.3 && Math.abs(w4.rawErr) <= 0.3 && maxMidResidualSec <= 0.3) {
    classification = 'OK';
  } else if (maxMidResidualSec <= 0.35) {
    classification = 'LINEAR_SYNC';
  } else {
    classification = 'PIECEWISE_SYNC';
  }

  return {
    season: pair.season,
    idx: pair.idx,
    episode: pair.episode,
    srcMkv: pair.srcMkv,
    srcSrt: pair.srcSrt,
    dstMkv: pair.dstMkv,
    dstSrt: pair.dstSrt,
    srcFps: srcInfo.fpsStr,
    dstFps: dstInfo.fpsStr,
    srcDur: +srcInfo.duration.toFixed(2),
    dstDur: +dstInfo.duration.toFixed(2),
    baseScale: +baseScale.toFixed(6),
    tFirstDialog: +tFirstDialog.toFixed(3),
    tLastDialog: +tLastDialog.toFixed(3),
    slope: +slope.toFixed(7),
    intercept: +intercept.toFixed(3),
    maxMidResidualSec,
    classification,
    windows
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      src: { type: 'string' },
      dst: { type: 'string' },
      out: { type: 'string' },
      suffix: { type: 'string', default: '.spa.srt' },
      concurrency: { type: 'string', default: '4' }
    }
  });

  if (!values.src || !values.dst || !values.out) {
    console.error(
      'Usage: node analyze-audio-sync.ts --src <dir> --dst <dir> --out <report.json> [--suffix .spa.srt] [--concurrency 4]'
    );
    process.exit(1);
  }

  const concurrency = parseStrictNumber(values.concurrency, 'concurrency');
  if (concurrency < 1 || !Number.isInteger(concurrency)) {
    throw new Error(`--concurrency must be a positive integer (got ${concurrency})`);
  }

  const t0 = Date.now();
  const pairs = await collectPairs(values.src, values.dst, values.suffix);
  console.log(
    `Analyzing real audio across ${pairs.length} episodes (concurrency=${concurrency})...`
  );

  const results = new Array<EpisodeAnalysis>(pairs.length);
  let nextIdx = 0;
  let done = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= pairs.length) return;
      results[idx] = await analyzeEpisode(pairs[idx]);
      done++;
      if (done % 16 === 0 || done === pairs.length) {
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`Progress: ${done}/${pairs.length} (${elapsed}s)`);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const counts: Partial<Record<SyncClassification, number>> = {};
  for (const r of results) {
    counts[r.classification] = (counts[r.classification] ?? 0) + 1;
  }

  const report = {
    generatedAt: new Date().toISOString(),
    totalEpisodes: results.length,
    elapsedSec: +((Date.now() - t0) / 1000).toFixed(1),
    counts,
    episodes: results
  };

  await mkdir(path.dirname(values.out), { recursive: true });
  await writeFile(values.out, JSON.stringify(report, null, 2), 'utf8');
  console.log('=== AUDIO SYNC ANALYSIS SUMMARY ===');
  console.log(`Elapsed: ${report.elapsedSec}s`);
  console.log('Counts:', counts);
  console.log(`Saved JSON: ${values.out}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
