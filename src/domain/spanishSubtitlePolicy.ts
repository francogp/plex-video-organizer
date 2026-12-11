import { hasEffectiveSpanishAudio } from './spanishAudioDetector.ts';
import type { ScannedItem } from './types.ts';

/** Returns true when an item has neither Spanish subtitles nor effective Spanish audio. */
export function needsSpanishSubtitles(item: ScannedItem): boolean {
  if (item.trackSelection.skipAutoSubtitles) {
    return false;
  }
  const hasInternalSpa = item.probe.subtitleStreams.some((s) => s.language === 'spa');
  const hasExternalSpa = item.externalSubtitles.some((s) => s.language === 'spa');
  if (hasInternalSpa || hasExternalSpa) {
    return false;
  }
  return !hasEffectiveSpanishAudio(item.fileName, item.probe, {
    trackSelection: item.trackSelection
  });
}
