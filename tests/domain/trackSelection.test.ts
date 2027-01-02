import { describe, expect, it } from 'vite-plus/test';

import { DEFAULT_AUDIO_PREFERRED_LANGUAGES } from '../../src/domain/constants.ts';
import { hasEffectiveSpanishAudio } from '../../src/domain/spanishAudioDetector.ts';
import { needsSpanishSubtitles } from '../../src/domain/spanishSubtitlePolicy.ts';
import {
  buildFilteredAudioTracks,
  buildMergedTrackSelection,
  forceAudioOrderOnItem
} from '../../src/domain/trackSelection.ts';
import {
  asIso639_2Code,
  asItemId,
  type AudioStreamInfo,
  type ScannedItem,
  type TrackSelection
} from '../../src/domain/types.ts';

function makeAudioStream(
  streamOrder: number,
  language: string,
  options: { readonly isDefault?: boolean; readonly title?: string } = {}
): AudioStreamInfo {
  return {
    index: streamOrder,
    streamOrder,
    codecName: 'eac3',
    language: asIso639_2Code(language),
    title: options.title,
    channels: 6,
    isDefault: options.isDefault ?? false
  };
}

describe('buildFilteredAudioTracks', () => {
  it('never filters single-track audio files even when language is outside preferences', () => {
    const tracks = buildFilteredAudioTracks([makeAudioStream(1, 'fra', { isDefault: false })]);
    expect(tracks).toEqual([
      {
        streamOrder: 1,
        include: true,
        language: asIso639_2Code('fra'),
        isDefault: true
      }
    ]);
  });

  it('filters non-preferred languages and prefers Latin American Spanish over Spain Spanish', () => {
    const streams = [
      makeAudioStream(1, 'eng', { isDefault: true, title: 'English' }),
      makeAudioStream(2, 'fre', { title: 'French (France)' }),
      makeAudioStream(3, 'ger', { title: 'German' }),
      makeAudioStream(4, 'ita', { title: 'Italian' }),
      makeAudioStream(5, 'rus', { title: 'Russian' }),
      makeAudioStream(6, 'spa', { title: 'Spanish (Spain)' }),
      makeAudioStream(7, 'spa', { title: 'Spanish (Latin America)' })
    ];

    const tracks = buildFilteredAudioTracks(streams, DEFAULT_AUDIO_PREFERRED_LANGUAGES);
    expect(
      tracks.map((t) => ({ order: t.streamOrder, include: t.include, def: t.isDefault }))
    ).toEqual([
      { order: 1, include: true, def: true },
      { order: 2, include: false, def: false },
      { order: 3, include: false, def: false },
      { order: 4, include: false, def: false },
      { order: 5, include: false, def: false },
      { order: 6, include: false, def: false },
      { order: 7, include: true, def: false }
    ]);
  });

  it('keeps Spain Spanish when no Latin American Spanish track exists', () => {
    const streams = [
      makeAudioStream(1, 'eng', { isDefault: true }),
      makeAudioStream(2, 'spa', { title: 'Spanish (Spain)' })
    ];

    const tracks = buildFilteredAudioTracks(streams, DEFAULT_AUDIO_PREFERRED_LANGUAGES);
    expect(tracks.map((t) => t.include)).toEqual([true, true]);
  });

  it('falls back to original default track when zero tracks match preferences', () => {
    const streams = [
      makeAudioStream(1, 'fre', { isDefault: false }),
      makeAudioStream(2, 'ger', { isDefault: true })
    ];

    const tracks = buildFilteredAudioTracks(streams, ['eng', 'spa']);
    expect(
      tracks.map((t) => ({ order: t.streamOrder, include: t.include, def: t.isDefault }))
    ).toEqual([
      { order: 1, include: false, def: false },
      { order: 2, include: true, def: true }
    ]);
  });

  it('assigns default by audio preference order when original default was filtered out', () => {
    const streams = [
      makeAudioStream(1, 'fre', { isDefault: true }),
      makeAudioStream(2, 'jpn', { isDefault: false }),
      makeAudioStream(3, 'chi', { isDefault: false }),
      makeAudioStream(4, 'spa', { isDefault: false })
    ];

    const tracks = buildFilteredAudioTracks(streams, ['eng', 'spa', 'zho', 'jpn', 'und']);
    expect(
      tracks.map((t) => ({ order: t.streamOrder, include: t.include, def: t.isDefault }))
    ).toEqual([
      { order: 1, include: false, def: false },
      { order: 2, include: true, def: false },
      { order: 3, include: true, def: false },
      { order: 4, include: true, def: true }
    ]);
  });

  it('merges template tracks by index and prioritizes customized tracks over Dual regex in needsSpanishSubtitles', () => {
    const merged = buildMergedTrackSelection(
      {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true },
          { streamOrder: 1, include: true, language: asIso639_2Code('jpn'), isDefault: false }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [2],
        externalSubtitleOrder: [],
        needsUserPrompt: true
      },
      {
        audioTracks: [
          { streamOrder: 5, include: true, language: asIso639_2Code('spa'), isDefault: true }
        ],
        subtitleMergeMode: 'replace',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      }
    );
    expect(merged.audioFilterCustomized).toBe(true);
    expect(merged.needsUserPrompt).toBe(false);
    expect(merged.subtitleMergeMode).toBe('replace');
    expect(merged.audioTracks[0]?.language).toBe(asIso639_2Code('spa'));

    const dualEnglishItem: ScannedItem = {
      id: asItemId('dual-1'),
      sourcePath: '/input/Movie.Dual.mkv',
      relativePath: 'Movie.Dual.mkv',
      fileName: 'Movie.Dual.mkv',
      mediaKind: 'movie',
      category: 'movies',
      parsedTitle: 'Movie',
      include: true,
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 1024,
        bitrateBps: 1000,
        videoStreams: [],
        audioStreams: [makeAudioStream(0, 'eng', { isDefault: true })],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false,
        audioFilterCustomized: true
      },
      warnings: []
    };

    expect(
      hasEffectiveSpanishAudio(dualEnglishItem.fileName, dualEnglishItem.probe, {
        trackSelection: dualEnglishItem.trackSelection
      })
    ).toBe(false);
    expect(needsSpanishSubtitles(dualEnglishItem)).toBe(true);

    const spaAudioItem: ScannedItem = {
      ...dualEnglishItem,
      trackSelection: {
        ...dualEnglishItem.trackSelection,
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('spa'), isDefault: true }
        ]
      }
    };
    expect(needsSpanishSubtitles(spaAudioItem)).toBe(false);

    const skipSubsItem: ScannedItem = {
      ...dualEnglishItem,
      trackSelection: {
        ...dualEnglishItem.trackSelection,
        skipAutoSubtitles: true
      }
    };
    expect(needsSpanishSubtitles(skipSubsItem)).toBe(false);
  });

  it('propagates skipAutoSubtitles in buildMergedTrackSelection without clobbering when omitted', () => {
    const target: TrackSelection = {
      audioTracks: [
        { streamOrder: 0, include: true, language: asIso639_2Code('und'), isDefault: true }
      ],
      subtitleMergeMode: 'keep-and-add',
      includedInternalSubtitles: [],
      externalSubtitleOrder: [],
      needsUserPrompt: false,
      skipAutoSubtitles: true
    };
    const omitTemplate: TrackSelection = {
      ...target,
      skipAutoSubtitles: undefined
    };
    expect(buildMergedTrackSelection(target, omitTemplate).skipAutoSubtitles).toBe(true);

    const clearTemplate: TrackSelection = {
      ...target,
      skipAutoSubtitles: false
    };
    expect(buildMergedTrackSelection(target, clearTemplate).skipAutoSubtitles).toBe(false);
  });

  it('overrides original container default when forcePriorityDefault is true', () => {
    const engAndJpn = [
      makeAudioStream(0, 'eng', { isDefault: true }),
      makeAudioStream(1, 'jpn', { isDefault: false })
    ];
    const order = ['spa', 'jpn', 'eng', 'zho', 'und'] as const;

    // Default behavior preserves container default (`eng`)
    const defaultTracks = buildFilteredAudioTracks(engAndJpn, order);
    expect(defaultTracks.map((t) => ({ lang: t.language, def: t.isDefault }))).toEqual([
      { lang: asIso639_2Code('eng'), def: true },
      { lang: asIso639_2Code('jpn'), def: false }
    ]);

    // Force priority default selects `jpn` because `spa` is absent
    const forcedJpn = buildFilteredAudioTracks(engAndJpn, order, { forcePriorityDefault: true });
    expect(forcedJpn.map((t) => ({ lang: t.language, def: t.isDefault }))).toEqual([
      { lang: asIso639_2Code('eng'), def: false },
      { lang: asIso639_2Code('jpn'), def: true }
    ]);

    // With `spa` present (LatAm + Spain), LatAm `spa` becomes default and Spain `spa` is excluded
    const withSpa = [
      makeAudioStream(0, 'eng', { isDefault: true }),
      makeAudioStream(1, 'jpn', { isDefault: false }),
      makeAudioStream(2, 'spa', { isDefault: false, title: 'Spanish (Spain)' }),
      makeAudioStream(3, 'spa', { isDefault: false, title: 'Spanish (Latin America)' })
    ];
    const forcedSpa = buildFilteredAudioTracks(withSpa, order, { forcePriorityDefault: true });
    expect(
      forcedSpa.map((t) => ({ order: t.streamOrder, include: t.include, def: t.isDefault }))
    ).toEqual([
      { order: 0, include: true, def: false },
      { order: 1, include: true, def: false },
      { order: 2, include: false, def: false },
      { order: 3, include: true, def: true }
    ]);
  });

  it('forceAudioOrderOnItem overrides audioFilterCustomized and returns same ref when already compliant', () => {
    const item: ScannedItem = {
      id: asItemId('force-1'),
      sourcePath: '/input/Anime.S01E01.mkv',
      relativePath: 'Anime.S01E01.mkv',
      fileName: 'Anime.S01E01.mkv',
      mediaKind: 'tv',
      category: 'animated-series',
      parsedTitle: 'Anime',
      include: true,
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 1024,
        bitrateBps: 1000,
        videoStreams: [],
        audioStreams: [
          makeAudioStream(0, 'eng', { isDefault: true }),
          makeAudioStream(1, 'jpn', { isDefault: false })
        ],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true },
          { streamOrder: 1, include: true, language: asIso639_2Code('jpn'), isDefault: false }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false,
        audioFilterCustomized: true
      },
      warnings: []
    };

    const order = ['spa', 'jpn', 'eng', 'und'] as const;
    const updated = forceAudioOrderOnItem(item, 'Anime.S01E01', order);
    expect(updated).not.toBe(item);
    expect(updated.trackSelection.audioFilterCustomized).toBe(false);
    expect(updated.trackSelection.audioTracks.map((t) => t.isDefault)).toEqual([false, true]);

    // Running again on the already-compliant item preserves referential equality
    const unchanged = forceAudioOrderOnItem(updated, 'Anime.S01E01', order);
    expect(unchanged).toBe(updated);
  });
});
