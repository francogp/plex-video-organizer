import type { SubtitleCandidate, SubtitleVariant } from '../../../domain/types.ts';

const SCORE_HASH_MATCH = 1000;
const SCORE_EPISODE_MATCH = 120;
const SCORE_EPISODE_MISMATCH_PENALTY = -500;
const SCORE_SEASON_PACK_PENALTY = -40;
const SCORE_SOURCE_FAMILY_MATCH = 90;
const SCORE_RESOLUTION_MATCH = 70;
const SCORE_SOURCE_MISMATCH_PENALTY = -80;
const SCORE_RELEASE_TOKEN = 40;
const SCORE_MAX_RELEASE_BONUS = 240;
const SCORE_LATAM_VARIANT = 80;
const SCORE_NEUTRAL_VARIANT = 60;
const SCORE_SPAIN_VARIANT = 30;
const SCORE_DOWNLOAD_LOG_WEIGHT = 3;
const SCORE_MAX_DOWNLOAD_BONUS = 15;

const LATAM_REGEX = /\b(?:latino|latam|latin[\s._-]*america|es-419|la|l\.a\.?)\b/i;
const SPAIN_REGEX = /\b(?:castellano|espa[nñ]a|spain|ib[eé]rico|es-es)\b/i;
const SXXEXX_EPISODE_REGEX = /\bS(\d{1,2})[\s._-]*E(\d{1,3})\b/i;
const NXNN_EPISODE_REGEX = /\b(\d{1,2})x(\d{1,3})\b/i;
const SEASON_EPISODE_REGEX = /\bSeason[\s._-]*(\d{1,2})[\s._-]+Episode[\s._-]*(\d{1,3})\b/i;
const SEASON_PACK_REGEX = /\b(?:full[\s._-]*season|complete|season[\s._-]*\d+|s\d{2})\b/i;

const RESOLUTION_TOKENS = new Set(['2160p', '1080p', '720p', '480p']);
const WEB_SOURCE_TOKENS = new Set([
  'web',
  'webdl',
  'webrip',
  'amz',
  'amzn',
  'nf',
  'netflix',
  'dsnp',
  'hmax',
  'atvp',
  'hulu'
]);
const BLURAY_SOURCE_TOKENS = new Set(['bluray', 'blur', 'bdrip', 'brrip', 'remux']);
const HDTV_SOURCE_TOKENS = new Set(['hdtv', 'pdtv', 'dsr']);
const LOW_QUALITY_TOKENS = new Set(['cam', 'hdcam', 'ts', 'telesync']);

type SourceFamily = 'web' | 'bluray' | 'hdtv' | 'cam';

interface ReleaseSignals {
  readonly resolutions: ReadonlySet<string>;
  readonly families: ReadonlySet<SourceFamily>;
}

/** Infers Spanish subtitle regional variant from release title or language hint. */
export function detectSpanishVariant(text: string): SubtitleVariant {
  if (LATAM_REGEX.test(text)) {
    return 'latam';
  }
  if (SPAIN_REGEX.test(text)) {
    return 'spain';
  }
  return 'neutral';
}

function tokenizeRelease(raw: string): Set<string> {
  return new Set(
    raw
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 2)
  );
}

function extractReleaseSignals(tokens: ReadonlySet<string>): ReleaseSignals {
  const resolutions = new Set<string>();
  const families = new Set<SourceFamily>();
  for (const token of tokens) {
    if (RESOLUTION_TOKENS.has(token)) {
      resolutions.add(token);
    }
    if (WEB_SOURCE_TOKENS.has(token)) {
      families.add('web');
    }
    if (BLURAY_SOURCE_TOKENS.has(token)) {
      families.add('bluray');
    }
    if (HDTV_SOURCE_TOKENS.has(token)) {
      families.add('hdtv');
    }
    if (LOW_QUALITY_TOKENS.has(token)) {
      families.add('cam');
    }
  }
  return { resolutions, families };
}

function hasAnyMatch<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  for (const value of a) {
    if (b.has(value)) {
      return true;
    }
  }
  return false;
}

/** Extracts normalized season and episode numbers from a release or file name. */
export function parseEpisodeCodeFromName(
  fileName: string
): { readonly season: number; readonly episode: number } | null {
  const sxx = fileName.match(SXXEXX_EPISODE_REGEX);
  if (sxx) {
    return { season: Number(sxx[1]), episode: Number(sxx[2]) };
  }
  const nxn = fileName.match(NXNN_EPISODE_REGEX);
  if (nxn) {
    return { season: Number(nxn[1]), episode: Number(nxn[2]) };
  }
  const verbose = fileName.match(SEASON_EPISODE_REGEX);
  if (verbose) {
    return { season: Number(verbose[1]), episode: Number(verbose[2]) };
  }
  return null;
}

/** Computes a deterministic quality score for a Spanish subtitle candidate. */
function scoreSubtitleCandidate(
  candidate: Omit<SubtitleCandidate, 'score'>,
  sourceFileName: string
): number {
  let score = 0;
  if (candidate.hashMatch) {
    score += SCORE_HASH_MATCH;
  }

  const sourceEp = parseEpisodeCodeFromName(sourceFileName);
  const releaseEp = parseEpisodeCodeFromName(candidate.releaseName);
  if (sourceEp) {
    if (releaseEp) {
      score +=
        sourceEp.season === releaseEp.season && sourceEp.episode === releaseEp.episode
          ? SCORE_EPISODE_MATCH
          : SCORE_EPISODE_MISMATCH_PENALTY;
    } else if (SEASON_PACK_REGEX.test(candidate.releaseName)) {
      score += SCORE_SEASON_PACK_PENALTY;
    }
  }

  const sourceTokens = tokenizeRelease(sourceFileName);
  const releaseTokens = tokenizeRelease(candidate.releaseName);
  let overlapCount = 0;
  for (const token of releaseTokens) {
    if (sourceTokens.has(token)) {
      overlapCount += 1;
    }
  }
  score += Math.min(SCORE_MAX_RELEASE_BONUS, overlapCount * SCORE_RELEASE_TOKEN);

  const sourceSignals = extractReleaseSignals(sourceTokens);
  const releaseSignals = extractReleaseSignals(releaseTokens);
  if (hasAnyMatch(sourceSignals.resolutions, releaseSignals.resolutions)) {
    score += SCORE_RESOLUTION_MATCH;
  }
  if (hasAnyMatch(sourceSignals.families, releaseSignals.families)) {
    score += SCORE_SOURCE_FAMILY_MATCH;
  } else if (
    (sourceSignals.families.has('web') || sourceSignals.families.has('bluray')) &&
    (releaseSignals.families.has('hdtv') || releaseSignals.families.has('cam'))
  ) {
    score += SCORE_SOURCE_MISMATCH_PENALTY;
  }

  if (candidate.variant === 'latam') {
    score += SCORE_LATAM_VARIANT;
  } else if (candidate.variant === 'neutral') {
    score += SCORE_NEUTRAL_VARIANT;
  } else {
    score += SCORE_SPAIN_VARIANT;
  }

  if (candidate.downloadCount && candidate.downloadCount > 0) {
    score += Math.min(
      SCORE_MAX_DOWNLOAD_BONUS,
      Math.round(Math.log10(candidate.downloadCount + 1) * SCORE_DOWNLOAD_LOG_WEIGHT)
    );
  }

  return score;
}

/** Scores and sorts subtitle candidates in descending order of relevance. */
export function rankSubtitleCandidates(
  candidates: readonly Omit<SubtitleCandidate, 'score'>[],
  sourceFileName: string
): readonly SubtitleCandidate[] {
  const seenUrls = new Set<string>();
  const scored: SubtitleCandidate[] = [];

  for (const item of candidates) {
    if (!item.downloadUrl || seenUrls.has(item.downloadUrl)) {
      continue;
    }
    seenUrls.add(item.downloadUrl);
    scored.push({
      ...item,
      score: scoreSubtitleCandidate(item, sourceFileName)
    });
  }

  return scored.sort((a, b) => b.score - a.score);
}
