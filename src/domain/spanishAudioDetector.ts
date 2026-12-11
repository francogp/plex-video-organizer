import type { MediaProbeSummary, PlexTagContext, TrackSelection } from './types.ts';

const SPANISH_AUDIO_REGEX = /\b(latino|espa[nñ]ol|castellano|spanish[\s._-]*audio|dual)\b/i;

function hasIncludedSpanishTrack(audioTracks: TrackSelection['audioTracks'] | undefined): boolean {
  return Boolean(audioTracks?.some((track) => track.include && track.language === 'spa'));
}

/** Returns true when Spanish audio is indicated by filename tokens or effective included audio tracks. */
export function hasEffectiveSpanishAudio(
  rawName: string,
  probe?: MediaProbeSummary,
  context?: PlexTagContext
): boolean {
  const selectedTracks = context?.trackSelection?.audioTracks;
  if (
    context?.trackSelection?.audioFilterCustomized &&
    selectedTracks &&
    selectedTracks.length > 0
  ) {
    return hasIncludedSpanishTrack(selectedTracks);
  }
  if (SPANISH_AUDIO_REGEX.test(rawName)) {
    return true;
  }
  if (selectedTracks && selectedTracks.length > 0) {
    return hasIncludedSpanishTrack(selectedTracks);
  }
  return (probe?.audioStreams ?? []).some((stream) => stream.language === 'spa');
}
