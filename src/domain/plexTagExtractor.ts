import {
  isLegacyTranscodeVideoCodec,
  RESOLUTION_TAG_MAP,
  type ResolutionToken
} from './constants.ts';
import { extractPrimaryAudioTag } from './plexAudioTagExtractor.ts';
import { hasEffectiveSpanishAudio } from './spanishAudioDetector.ts';
import type { MediaProbeSummary, PlexTagContext, VideoStreamInfo } from './types.ts';

const RESOLUTION_REGEX = /\b(480p|720p|1080p|1440p|2160p|4320p|2k|4k|8k)\b/i;
const EXTENDED_REGEX = /\bextended\b/i;
const DIRECTORS_CUT_REGEX = /\bdirector'?s?[\s._-]*cut\b/i;
const UNRATED_REGEX = /\bunrated\b/i;
const DOLBY_VISION_REGEX = /\b(?:dv|dovi|dolby[\s._-]*vision)\b/i;
const HDR10_PLUS_REGEX = /\bhdr10\+/i;
const HDR_REGEX = /\bhdr(?:10)?\b/i;
const TEN_BIT_REGEX = /\b10\s*-?\s*bit\b/i;
const HEVC_REGEX = /\b(?:hevc|[xh][._-]?265)\b/i;
const H264_REGEX = /\b(?:avc|[xh][._-]?264)\b/i;
const AV1_REGEX = /\bav1\b/i;
const REMUX_REGEX = /\bremux\b/i;
const BLURAY_REGEX = /\b(?:blu-?ray|bdrip|brrip)\b/i;
const WEBDL_REGEX = /\bweb-?dl\b/i;
const WEBRIP_REGEX = /\bweb-?rip\b/i;
const HDTV_REGEX = /\bhdtv\b/i;

const LONG_8K_MIN = 7600;
const SHORT_8K_MIN = 4200;
const LONG_4K_MIN = 3800;
const SHORT_4K_MIN = 2000;
const LONG_2K_MIN = 2500;
const SHORT_2K_MIN = 1400;
const LONG_1080_MIN = 1800;
const SHORT_1080_MIN = 1000;
const LONG_720_MIN = 1200;
const SHORT_720_MIN = 700;
const TEN_BIT_DEPTH = 10;

const VIDEO_CODEC_TAG_MAP: ReadonlyMap<string, string> = new Map([
  ['hevc', 'HEVC'],
  ['h265', 'HEVC'],
  ['h264', 'H.264'],
  ['avc', 'H.264'],
  ['av1', 'AV1'],
  ['vp9', 'VP9'],
  ['mpeg2video', 'MPEG2'],
  ['vc1', 'VC-1']
]);

function resolvePrimaryVideoStream(probe?: MediaProbeSummary): VideoStreamInfo | undefined {
  const streams = probe?.videoStreams ?? [];
  if (streams.length === 0) {
    return undefined;
  }
  const defaultStream = streams.find((stream) => stream.isDefault);
  if (defaultStream) {
    return defaultStream;
  }
  return streams.reduce((best, candidate) =>
    candidate.width * candidate.height > best.width * best.height ? candidate : best
  );
}

function parseResolutionFromName(rawName: string): string | undefined {
  const resMatch = RESOLUTION_REGEX.exec(rawName);
  const resToken = resMatch?.[1]?.toLowerCase();
  return resToken && Object.hasOwn(RESOLUTION_TAG_MAP, resToken)
    ? RESOLUTION_TAG_MAP[resToken as ResolutionToken]
    : undefined;
}

function inferResolutionFromProbe(video?: VideoStreamInfo): string | undefined {
  if (!video || (video.width <= 0 && video.height <= 0)) {
    return undefined;
  }
  const longSide = Math.max(video.width, video.height);
  const shortSide = Math.min(video.width, video.height);
  if (longSide >= LONG_8K_MIN || shortSide >= SHORT_8K_MIN) {
    return '8k';
  }
  if (longSide >= LONG_4K_MIN || shortSide >= SHORT_4K_MIN) {
    return '4k';
  }
  if (longSide >= LONG_2K_MIN || shortSide >= SHORT_2K_MIN) {
    return '2k';
  }
  if (longSide >= LONG_1080_MIN || shortSide >= SHORT_1080_MIN) {
    return '1080p';
  }
  if (longSide >= LONG_720_MIN || shortSide >= SHORT_720_MIN) {
    return '720p';
  }
  return '480p';
}

function extractVideoCodecTag(rawName: string, video?: VideoStreamInfo): string | undefined {
  const codecName = video?.codecName.toLowerCase();
  if (codecName) {
    if (isLegacyTranscodeVideoCodec(codecName)) {
      return 'H.264';
    }
    const mapped = VIDEO_CODEC_TAG_MAP.get(codecName);
    if (mapped) {
      return mapped;
    }
  }
  if (HEVC_REGEX.test(rawName)) {
    return 'HEVC';
  }
  if (H264_REGEX.test(rawName)) {
    return 'H.264';
  }
  if (AV1_REGEX.test(rawName)) {
    return 'AV1';
  }
  return undefined;
}

function extractSourceTag(rawName: string): string | undefined {
  if (REMUX_REGEX.test(rawName)) {
    return 'Remux';
  }
  if (BLURAY_REGEX.test(rawName)) {
    return 'BluRay';
  }
  if (WEBDL_REGEX.test(rawName)) {
    return 'WEB-DL';
  }
  if (WEBRIP_REGEX.test(rawName)) {
    return 'WEBRip';
  }
  if (HDTV_REGEX.test(rawName)) {
    return 'HDTV';
  }
  return undefined;
}

/** Extracts deterministic Plex bracket tags from filename, FFprobe metadata, and effective track settings. */
export function extractPlexTags(
  rawName: string,
  probe?: MediaProbeSummary,
  context?: PlexTagContext
): readonly string[] {
  const tags: string[] = [];
  const video = resolvePrimaryVideoStream(probe);

  const resTag = inferResolutionFromProbe(video) ?? parseResolutionFromName(rawName);
  if (resTag) {
    tags.push(resTag);
  }

  const isDv = video ? Boolean(video.hasDolbyVision) : DOLBY_VISION_REGEX.test(rawName);
  const isHdr10Plus = video ? Boolean(video.hasHdr10Plus) : HDR10_PLUS_REGEX.test(rawName);
  const isHdr = video
    ? video.colorTransfer === 'smpte2084' || video.colorTransfer === 'arib-std-b67'
    : HDR_REGEX.test(rawName);
  if (isDv) {
    tags.push('DV');
  }
  if (isHdr10Plus) {
    tags.push('HDR10+');
  } else if (isHdr) {
    tags.push('HDR');
  }

  const videoCodecTag = extractVideoCodecTag(rawName, video);
  if (videoCodecTag) {
    tags.push(videoCodecTag);
  }

  const primaryAudioTag = extractPrimaryAudioTag(probe, context);
  if (primaryAudioTag) {
    tags.push(primaryAudioTag);
  }

  const isTenBit = video ? video.bitDepth === TEN_BIT_DEPTH : TEN_BIT_REGEX.test(rawName);
  if (isTenBit) {
    tags.push('10bit');
  }

  const sourceTag = extractSourceTag(rawName);
  if (sourceTag) {
    tags.push(sourceTag);
  }

  if (EXTENDED_REGEX.test(rawName)) {
    tags.push('Extended');
  }
  if (DIRECTORS_CUT_REGEX.test(rawName)) {
    tags.push('Directors Cut');
  }
  if (UNRATED_REGEX.test(rawName)) {
    tags.push('Unrated');
  }
  if (hasEffectiveSpanishAudio(rawName, probe, context)) {
    tags.push('Spanish Audio');
  }

  return tags;
}
