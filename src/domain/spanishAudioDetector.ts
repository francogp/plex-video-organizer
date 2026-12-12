import type { MediaProbeSummary, PlexTagContext } from './types.ts';

const SPANISH_AUDIO_REGEX = /\b(latino|espa[nñ]ol|castellano|spanish[\s._-]*audio|dual)\b/i;

function resolveSpanishFromTracks(
  tracks: readonly { readonly language: string }[],
  rawName: string,
  allowFilenameFallback: boolean
): boolean {
  if (tracks.some((track) => track.language === 'spa')) {
    return true;
  }
  return (
    allowFilenameFallback &&
    tracks.some((track) => track.language === 'und') &&
    SPANISH_AUDIO_REGEX.test(rawName)
  );
}

/** Returns true when Spanish audio is indicated by real stream/track languages, falling back to filename hints only when tracks are `und` or no probe exists. */
export function hasEffectiveSpanishAudio(
  rawName: string,
  probe?: MediaProbeSummary,
  context?: PlexTagContext
): boolean {
  const selectedTracks = context?.trackSelection?.audioTracks;
  if (selectedTracks && selectedTracks.length > 0) {
    return resolveSpanishFromTracks(
      selectedTracks.filter((track) => track.include),
      rawName,
      !context?.trackSelection?.audioFilterCustomized
    );
  }
  const audioStreams = probe?.audioStreams ?? [];
  if (audioStreams.length > 0) {
    return resolveSpanishFromTracks(audioStreams, rawName, true);
  }
  return SPANISH_AUDIO_REGEX.test(rawName);
}
