import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import {
  buildPiecewiseMapper,
  MIN_AUDIO_CORR,
  rewriteSrtAtomically,
  type AnchorPoint
} from './_srt-sync-utils.ts';
import type { EpisodeAnalysis } from './analyze-audio-sync.ts';

interface SyncReport {
  episodes: EpisodeAnalysis[];
}

function parseReport(rawJson: string): SyncReport {
  const parsed: unknown = JSON.parse(rawJson);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('episodes' in parsed) ||
    !Array.isArray(parsed.episodes)
  ) {
    throw new Error('Invalid sync report JSON: expected { episodes: EpisodeAnalysis[] }');
  }
  return parsed as SyncReport;
}

function buildMapper(ep: EpisodeAnalysis): (t: number) => number {
  if (ep.classification === 'LINEAR_SYNC') {
    return (t: number) => Math.max(0, ep.slope * t + ep.intercept);
  }
  const anchors: AnchorPoint[] = ep.windows
    .filter((w) => w.corr >= MIN_AUDIO_CORR)
    .map((w) => ({ srcSec: w.srcStart, dstSec: w.dstMatched }));
  if (anchors.length < 2) {
    throw new Error(
      `Episode ${ep.episode} has fewer than 2 anchors with corr >= ${MIN_AUDIO_CORR}`
    );
  }
  return buildPiecewiseMapper(anchors);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      report: { type: 'string' },
      'dry-run': { type: 'boolean', default: false }
    }
  });

  if (!values.report) {
    console.error('Usage: node apply-audio-sync.ts --report <audio-sync-report.json> [--dry-run]');
    process.exit(1);
  }

  const dryRun = Boolean(values['dry-run']);
  const report = parseReport(await readFile(values.report, 'utf8'));

  let updatedLinear = 0;
  let updatedPiecewise = 0;
  let skippedOk = 0;
  let skippedLow = 0;
  const errors: string[] = [];

  for (const ep of report.episodes) {
    switch (ep.classification) {
      case 'OK':
        skippedOk++;
        break;
      case 'LOW_CONFIDENCE':
        skippedLow++;
        break;
      case 'LINEAR_SYNC':
      case 'PIECEWISE_SYNC': {
        try {
          const mapper = buildMapper(ep);
          await rewriteSrtAtomically(ep.srcSrt, ep.dstSrt, mapper, dryRun);
          if (ep.classification === 'LINEAR_SYNC') updatedLinear++;
          else updatedPiecewise++;
        } catch (err: unknown) {
          errors.push(`${ep.episode}: ${err instanceof Error ? err.message : String(err)}`);
        }
        break;
      }
      default: {
        const exhaustive: never = ep.classification;
        throw new Error(`Unknown sync classification for ${ep.episode}: ${String(exhaustive)}`);
      }
    }
  }

  console.log(`=== APPLY AUDIO SYNC SUMMARY${dryRun ? ' (DRY RUN)' : ''} ===`);
  console.log(`Updated LINEAR_SYNC: ${updatedLinear}`);
  console.log(`Updated PIECEWISE_SYNC: ${updatedPiecewise}`);
  console.log(`Total updated: ${updatedLinear + updatedPiecewise}`);
  console.log(`Skipped OK: ${skippedOk}`);
  console.log(`Skipped LOW_CONFIDENCE: ${skippedLow}`);
  console.log(`Errors: ${errors.length}`);
  if (errors.length > 0) {
    errors.forEach((e) => console.error(e));
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
