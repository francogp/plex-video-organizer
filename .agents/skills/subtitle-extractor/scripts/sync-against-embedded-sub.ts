import { execFile as execFileCb } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';

import {
  buildPiecewiseMapper,
  buildWindowStarts,
  exists,
  extractVocalRmsEnvelope,
  formatSrtTime,
  parseDialogCues,
  parseStrictNumber,
  pearsonBestLag,
  rewriteSrtAtomically,
  VIDEO_EXTS,
  WIN_MS,
  type DialogCue,
  type WindowSearchConfig,
  type WindowSlot
} from './_srt-sync-utils.ts';

const execFile = promisify(execFileCb);

interface CadenceAnchor {
  slot: WindowSlot;
  srcStartSec: number;
  lagSec: number;
  corr: number;
}

interface FcValidation {
  voiceRatio: number;
  onsetDeltaSec: number | null;
  usedCenterChannel: boolean;
}

interface SyncEpisodeOptions {
  mediaDir: string;
  refDir: string;
  mkvName: string;
  suffix: string;
  refSuffix: string;
  backupDir: string | undefined;
  searchCfg: WindowSearchConfig;
  minCorr: number;
  validateFc: boolean;
  apply: boolean;
}

function buildActivitySignal(cues: DialogCue[], maxSec: number): Float64Array {
  const n = Math.ceil((maxSec * 1000) / WIN_MS) + 1;
  const sig = new Float64Array(n);
  for (const c of cues) {
    const i0 = Math.max(0, Math.floor((c.start * 1000) / WIN_MS));
    const i1 = Math.min(n - 1, Math.ceil((c.end * 1000) / WIN_MS));
    for (let i = i0; i <= i1; i++) sig[i] = 1;
  }
  return sig;
}

function correlateWindow(
  slot: WindowSlot,
  srcSig: Float64Array,
  refSig: Float64Array,
  srcStartSec: number,
  cfg: WindowSearchConfig
): CadenceAnchor {
  const s0 = Math.max(0, Math.floor((srcStartSec * 1000) / WIN_MS));
  const len = Math.floor((cfg.winSec * 1000) / WIN_MS);
  const minLag = Math.floor((cfg.minLagSec * 1000) / WIN_MS);
  const maxLag = Math.ceil((cfg.maxLagSec * 1000) / WIN_MS);

  const best = pearsonBestLag(srcSig, refSig, minLag, maxLag, s0, len);
  return {
    slot,
    srcStartSec: +srcStartSec.toFixed(2),
    lagSec: +(best.lag * (WIN_MS / 1000)).toFixed(3),
    corr: +best.corr.toFixed(4)
  };
}

async function probeAudioChannels(mkvPath: string): Promise<number> {
  const { stdout } = await execFile(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream=channels',
      '-of',
      'csv=p=0',
      mkvPath
    ],
    { maxBuffer: 1024 * 1024 }
  );
  const ch = Number(stdout.trim());
  return Number.isFinite(ch) && ch > 0 ? ch : 2;
}

async function validateCenterChannelVoice(
  mkvPath: string,
  projStart: number,
  projEnd: number,
  channels: number
): Promise<FcValidation> {
  const winStart = Math.max(0, projStart - 4);
  const usedCenterChannel = channels >= 3;
  const af = usedCenterChannel
    ? 'pan=mono|c0=FC,highpass=f=300,lowpass=f=3400'
    : 'highpass=f=300,lowpass=f=3400';

  const rms = await extractVocalRmsEnvelope(mkvPath, winStart, 16, af);
  const cueI0 = Math.max(0, Math.floor(((projStart - winStart) * 1000) / WIN_MS));
  const cueI1 = Math.min(rms.length - 1, Math.ceil(((projEnd - winStart) * 1000) / WIN_MS));
  const preI0 = Math.max(0, cueI0 - 100);
  const preI1 = Math.max(0, cueI0 - 15);

  let cueSum = 0;
  let cueCnt = 0;
  for (let i = cueI0; i <= cueI1; i++) {
    cueSum += rms[i];
    cueCnt++;
  }
  let preSum = 0;
  let preCnt = 0;
  for (let i = preI0; i < preI1; i++) {
    preSum += rms[i];
    preCnt++;
  }

  const cueRms = cueCnt > 0 ? cueSum / cueCnt : 0;
  const preRms = preCnt > 0 ? preSum / preCnt : 0;
  const voiceRatio = preRms > 0 ? +(cueRms / preRms).toFixed(2) : 99;
  const thresh = Math.max(0.006, preRms * 2.2);

  let onsetDeltaSec: number | null = null;
  for (let i = Math.max(0, cueI0 - 75); i <= Math.min(rms.length - 1, cueI0 + 75); i++) {
    if (rms[i] >= thresh) {
      onsetDeltaSec = +(winStart + i * (WIN_MS / 1000) - projStart).toFixed(3);
      break;
    }
  }

  return { voiceRatio, onsetDeltaSec, usedCenterChannel };
}

async function syncEpisode(opts: SyncEpisodeOptions): Promise<void> {
  const base = path.basename(opts.mkvName, path.extname(opts.mkvName));
  const mkvPath = path.join(opts.mediaDir, opts.mkvName);
  const dstSrtPath = path.join(opts.mediaDir, `${base}${opts.suffix}`);
  const refPath = path.join(opts.refDir, `${base}${opts.refSuffix}`);

  if (!(await exists(dstSrtPath)) || !(await exists(refPath))) {
    console.log(`SKIP ${base}: missing target or reference SRT`);
    return;
  }

  let sourcePath = dstSrtPath;
  if (opts.apply && opts.backupDir) {
    const bakPath = path.join(opts.backupDir, `${base}${opts.suffix}`);
    if (!(await exists(bakPath))) {
      await writeFile(bakPath, await readFile(dstSrtPath, 'utf8'), 'utf8');
    }
    sourcePath = bakPath;
  }

  const [srcRaw, refRaw] = await Promise.all([
    readFile(sourcePath, 'utf8'),
    readFile(refPath, 'utf8')
  ]);
  const srcCues = parseDialogCues(srcRaw);
  const refCues = parseDialogCues(refRaw);
  if (srcCues.length < 2 || refCues.length < 2) {
    console.log(`SKIP ${base}: insufficient dialogue cues`);
    return;
  }

  const firstD = srcCues[0];
  const lastD = srcCues[srcCues.length - 1];
  const maxSec = Math.max(
    lastD.end + Math.abs(opts.searchCfg.maxLagSec) + 30,
    refCues[refCues.length - 1].end + 30
  );
  const srcSig = buildActivitySignal(srcCues, maxSec);
  const refSig = buildActivitySignal(refCues, maxSec);

  const winDefs = buildWindowStarts(firstD.start, lastD.start, opts.searchCfg.winSec, 180);
  const windows = winDefs.map(([slot, ws]) =>
    correlateWindow(slot, srcSig, refSig, ws, opts.searchCfg)
  );
  const goodAnchors = windows
    .filter((w) => w.corr >= opts.minCorr)
    .sort((a, b) => a.srcStartSec - b.srcStartSec);

  if (goodAnchors.length < 2) {
    console.log(
      `${base} | LOW_CONFIDENCE (goodAnchors=${goodAnchors.length}/5 < 2; corrs=[${windows.map((w) => w.corr).join(', ')}])`
    );
    return;
  }

  const maxAbsLag = Math.max(...goodAnchors.map((w) => Math.abs(w.lagSec)));
  if (maxAbsLag <= 0.3) {
    console.log(`${base} | OK (lags=[${windows.map((w) => w.lagSec).join(', ')}])`);
    return;
  }

  const mapper = buildPiecewiseMapper(
    goodAnchors.map((a) => ({ srcSec: a.srcStartSec, dstSec: a.srcStartSec + a.lagSec }))
  );

  const projFirstStart = mapper(firstD.start);
  const projLastStart = mapper(lastD.start);
  const refLast = formatSrtTime(refCues[refCues.length - 1].start);

  console.log(
    `${base} | anchors=${goodAnchors.length}/5 | lags=[${windows.map((w) => w.lagSec).join(', ')}] | 1st=${formatSrtTime(firstD.start)}->${formatSrtTime(projFirstStart)} | last=${formatSrtTime(lastD.start)}->${formatSrtTime(projLastStart)} (ref=${refLast})`
  );

  if (opts.validateFc) {
    const channels = await probeAudioChannels(mkvPath);
    const [fcFirst, fcLast] = await Promise.all([
      validateCenterChannelVoice(
        mkvPath,
        projFirstStart,
        projFirstStart + (firstD.end - firstD.start),
        channels
      ),
      validateCenterChannelVoice(
        mkvPath,
        projLastStart,
        projLastStart + (lastD.end - lastD.start),
        channels
      )
    ]);
    const modeTag = fcFirst.usedCenterChannel ? 'FC' : 'mono/stereo fallback';
    console.log(
      `  ${modeTag} 1st: ratio=${fcFirst.voiceRatio}x, onsetDelta=${fcFirst.onsetDeltaSec}s | last: ratio=${fcLast.voiceRatio}x, onsetDelta=${fcLast.onsetDeltaSec}s`
    );
  }

  if (opts.apply) {
    await rewriteSrtAtomically(sourcePath, dstSrtPath, mapper, false);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'media-dir': { type: 'string' },
      'ref-dir': { type: 'string' },
      suffix: { type: 'string', default: '.spa.srt' },
      'ref-suffix': { type: 'string', default: '.ara.srt' },
      'backup-dir': { type: 'string' },
      'min-lag': { type: 'string', default: '-30' },
      'max-lag': { type: 'string', default: '120' },
      'win-sec': { type: 'string', default: '180' },
      'min-corr': { type: 'string', default: '0.55' },
      'validate-fc': { type: 'boolean', default: false },
      apply: { type: 'boolean', default: false }
    }
  });

  const mediaDir = values['media-dir'];
  const refDir = values['ref-dir'];
  const backupDir = values['backup-dir'];
  const apply = Boolean(values.apply);

  if (!mediaDir || !refDir || (apply && !backupDir)) {
    console.error(
      'Usage: node sync-against-embedded-sub.ts --media-dir <dir> --ref-dir <dir> [--suffix .spa.srt] [--ref-suffix .ara.srt] [--validate-fc] [--apply --backup-dir <dir>]'
    );
    process.exit(1);
  }

  const searchCfg: WindowSearchConfig = {
    minLagSec: parseStrictNumber(values['min-lag'], 'min-lag'),
    maxLagSec: parseStrictNumber(values['max-lag'], 'max-lag'),
    winSec: parseStrictNumber(values['win-sec'], 'win-sec')
  };
  const minCorr = parseStrictNumber(values['min-corr'], 'min-corr');
  const validateFc = Boolean(values['validate-fc']);

  if (apply && backupDir) {
    await mkdir(backupDir, { recursive: true });
  }

  const entries = await readdir(mediaDir);
  const mkvs = entries
    .filter((n) => VIDEO_EXTS.has(path.extname(n).toLowerCase()))
    .sort((a, b) => a.localeCompare(b));

  for (const mkvName of mkvs) {
    await syncEpisode({
      mediaDir,
      refDir,
      mkvName,
      suffix: values.suffix,
      refSuffix: values['ref-suffix'],
      backupDir,
      searchCfg,
      minCorr,
      validateFc,
      apply
    });
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
