// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vite-plus/test';

import QueueTable from '../../src/client/components/QueueTable.vue';
import {
  formatLocalTimestamp,
  formatEta,
  formatPlexOutputSegments,
  formatSizeDeltaMb,
  splitRelativePathSegments
} from '../../src/client/utils/formatters.ts';
import {
  asImdbId,
  asIso639_2Code,
  asItemId,
  asTvdbId,
  type ScannedItem
} from '../../src/domain/types.ts';

const SAMPLE_ITEM: ScannedItem = {
  id: asItemId('item-1'),
  sourcePath: '/input/1917.mkv',
  relativePath: '1917/1917.mkv',
  fileName: '1917.mkv',
  mediaKind: 'movie',
  category: 'movies',
  include: true,
  parsedTitle: '1917',
  parsedYear: 2019,
  tags: ['1080p'],
  probe: {
    formatName: 'matroska',
    durationSeconds: 7000,
    sizeBytes: 4_000_000_000,
    bitrateBps: 4_500_000,
    videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }],
    audioStreams: [],
    subtitleStreams: []
  },
  externalSubtitles: [],
  candidates: [{ title: '1917', year: 2019, imdbId: asImdbId('tt8579674'), source: 'imdb' }],
  selectedMetadata: { title: '1917', year: 2019, imdbId: asImdbId('tt8579674'), source: 'imdb' },
  episodeOrder: 'aired',
  trackSelection: {
    audioTracks: [],
    subtitleMergeMode: 'keep-and-add',
    includedInternalSubtitles: [],
    externalSubtitleOrder: [],
    needsUserPrompt: true,
    promptReason: 'Ambiguous subtitle language'
  },
  warnings: []
};

describe('QueueTable', () => {
  it('renders queue items and emits category and track inspector events', async () => {
    const wrapper = mount(QueueTable, {
      props: { items: [SAMPLE_ITEM], disabled: false }
    });

    expect(wrapper.text()).toContain('1917');
    expect(wrapper.text()).toContain('Ambiguous subtitle language');

    const select = wrapper.find('select#cat-item-1');
    await select.setValue('animated-movies');
    expect(wrapper.emitted('change-category')?.[0]?.[1]).toBe('animated-movies');

    const resizer = wrapper.find('.vo-col-resizer');
    await resizer.trigger('keydown.left');
    await resizer.trigger('keydown.right');

    const kindSelect = wrapper.find('select#kind-item-1');
    await kindSelect.setValue('tv');
    expect(wrapper.emitted('change-media-kind')?.[0]?.[1]).toBe('tv');

    await wrapper.find('.vo-edition-toggle').trigger('click');
    const editionInput = wrapper.find('input#ed-item-1');
    await editionInput.setValue('Extended');
    expect(wrapper.emitted('change-edition')?.[0]?.[1]).toBe('Extended');

    const rowButtons = wrapper.findAll('tbody button');
    await rowButtons[0]!.trigger('click');
    expect(wrapper.emitted('search-metadata')?.[0]?.[0]).toEqual(SAMPLE_ITEM);

    await rowButtons[1]!.trigger('click');
    expect(wrapper.emitted('inspect-tracks')?.[0]?.[0]).toEqual(SAMPLE_ITEM);
  });

  it('shows added subtitle summary card without conflict when adding a new subtitle language', () => {
    const newSubItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('item-new-sub'),
      probe: {
        ...SAMPLE_ITEM.probe,
        subtitleStreams: [
          {
            index: 2,
            streamOrder: 0,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            isForced: false,
            isHearingImpaired: false
          }
        ]
      },
      externalSubtitles: [
        {
          path: '/input/1917 (2019).es.srt',
          relativePath: '1917 (2019).es.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        }
      ],
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [0],
        externalSubtitleOrder: ['/input/1917 (2019).es.srt'],
        needsUserPrompt: false
      }
    };

    const wrapper = mount(QueueTable, {
      props: { items: [newSubItem], disabled: false }
    });

    expect(wrapper.text()).toContain('+1 new');
    expect(wrapper.text()).toContain('Keep:');
    expect(wrapper.text()).toContain('eng');
    expect(wrapper.text()).toContain('Subtitles');
    expect(wrapper.text()).not.toContain('Ambiguous subtitle language');
  });

  it('filters by query/type/library, sorts columns with aria-sort, and formats Buenos Aires time', async () => {
    const secondItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('item-2'),
      fileName: 'Andor.S01E01.mkv',
      relativePath: 'Andor/Andor.S01E01.mkv',
      parsedTitle: 'Andor',
      mediaKind: 'tv',
      category: 'tv-shows',
      include: false,
      probe: { ...SAMPLE_ITEM.probe, sizeBytes: 1_000_000_000 }
    };

    const wrapper = mount(QueueTable, {
      props: { items: [SAMPLE_ITEM, secondItem], disabled: false }
    });

    expect(wrapper.findAll('tbody tr.vo-queue-row')).toHaveLength(2);

    await wrapper.find('.vo-table-search').setValue('Andor');
    expect(wrapper.findAll('tbody tr.vo-queue-row')).toHaveLength(1);
    expect(wrapper.text()).toContain('Showing 1 of 2');

    await wrapper.find('.vo-table-search').setValue('');
    const sortButtons = wrapper.findAll('thead .vo-sort-btn');
    await sortButtons[1]!.trigger('click'); // Source File ascending -> Andor before 1917? 1917 < Andor
    const titleHeader = wrapper.findAll('thead th')[2]!;
    expect(titleHeader.attributes('aria-sort')).toBe('ascending');

    await sortButtons[1]!.trigger('click');
    expect(titleHeader.attributes('aria-sort')).toBe('descending');
    expect(wrapper.findAll('tbody .vo-file-title')[0]!.text()).toBe('Andor');

    const baTime = formatLocalTimestamp('2026-11-13T00:34:15.000Z');
    expect(baTime).toContain('21:34:15');
    expect(formatEta(undefined)).toBe('');
    expect(formatEta(45)).toMatch(/^ETA 45s \(\d{2}:\d{2}\)$/);
    expect(formatEta(3665)).toMatch(/^ETA 1h 1m \((?:\+\d+d )?\d{2}:\d{2}\)$/);
    expect(splitRelativePathSegments('')).toEqual({ folders: [], fileName: '' });
    expect(formatSizeDeltaMb(0, 1_048_576)).toContain('-');

    const formatPlexOutputPreview = (
      item: Parameters<typeof formatPlexOutputSegments>[0]
    ): string | null => {
      const seg = formatPlexOutputSegments(item);
      return seg ? [...seg.folders, seg.fileName].join('/') : null;
    };

    expect(formatPlexOutputPreview(SAMPLE_ITEM)).toContain('1917 (2019) {imdb-tt8579674}');
    expect(
      formatPlexOutputPreview({
        ...secondItem,
        edition: 'Uncut',
        selectedMetadata: {
          title: 'Andor',
          year: 2022,
          tvdbId: asTvdbId('387373'),
          source: 'tvdb'
        },
        episode: { seasonNumber: 1, episodeStart: 2, episodeTitle: 'That Would Be Me' }
      })
    ).toContain(
      'Andor (2022) {tvdb-387373} {edition-Uncut}/Season 01/Andor (2022) - s01e02 - That Would Be Me.mkv'
    );
    expect(
      formatPlexOutputPreview({
        ...SAMPLE_ITEM,
        splitPart: 'pt1',
        selectedMetadata: { title: 'Dune', tmdbId: '438631' as never, source: 'manual' }
      })
    ).toContain('{tmdb-438631}');
    expect(
      formatPlexOutputPreview({
        ...secondItem,
        selectedMetadata: { title: 'Andor', tmdbId: '387373' as never, source: 'tvdb' },
        episode: { seasonNumber: 0, episodeStart: 1 }
      })
    ).toContain('Season 00/Andor - s00e01.mkv');
    expect(formatPlexOutputPreview({ ...secondItem, selectedMetadata: undefined })).toBeNull();
    expect(
      formatPlexOutputPreview({
        ...secondItem,
        selectedMetadata: {
          title: 'There Is Also a Hole in the Student Organization',
          year: 2026,
          tvdbId: asTvdbId('463051'),
          source: 'tvdb'
        },
        episode: {
          seasonNumber: 1,
          episodeStart: 1,
          episodeTitle:
            'Even High School Boys Have Their Holes... Ume Takes Responsibility And Extra Words To Force Budget Trimming'
        }
      })?.length
    ).toBeLessThanOrEqual(180);
    expect(splitRelativePathSegments('Show.s01e01.mkv')).toEqual({
      folders: [],
      fileName: 'Show.s01e01.mkv'
    });
    expect(splitRelativePathSegments('Subdir/Movie.mkv')).toEqual({
      folders: ['Subdir'],
      fileName: 'Movie.mkv'
    });
    expect(splitRelativePathSegments('Standalone.mkv')).toEqual({
      folders: [],
      fileName: 'Standalone.mkv'
    });
  });

  it('supports folder selection and bulk assignment bar actions', async () => {
    const ep1: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('ep-1'),
      fileName: 'Show.S01E01.mkv',
      relativePath: 'ShowDir/Season 01/Show.S01E01.mkv',
      parsedTitle: 'Show',
      mediaKind: 'tv',
      category: 'tv-shows'
    };
    const ep2: ScannedItem = {
      ...ep1,
      id: asItemId('ep-2'),
      fileName: 'Show.S01E02.mkv',
      relativePath: 'ShowDir/Season 01/Show.S01E02.mkv'
    };

    const wrapper = mount(QueueTable, {
      props: { items: [SAMPLE_ITEM, ep1, ep2], disabled: false }
    });

    const toolbarText = wrapper.find('.vo-table-toolbar').text();
    expect(toolbarText).not.toContain('Select Visible');
    expect(toolbarText).not.toContain('Deselect Visible');

    const headerSelectAll = wrapper.find('#vo-select-all-visible');
    await headerSelectAll.setValue(true);
    expect(wrapper.find('.vo-bulk-bar').text()).toContain('3 selected');
    await headerSelectAll.setValue(false);
    expect(wrapper.find('.vo-bulk-bar').exists()).toBe(false);

    const folderSelect = wrapper.find('select#vo-select-folder');
    await folderSelect.setValue('ShowDir');

    expect(wrapper.find('.vo-bulk-bar').text()).toContain('2 selected');

    await wrapper.find('select[aria-label="Bulk set type"]').setValue('tv');
    expect(wrapper.emitted('bulk-media-kind')?.[0]).toEqual([['ep-1', 'ep-2'], 'tv']);

    await wrapper.find('select[aria-label="Bulk set library"]').setValue('animated-series');
    expect(wrapper.emitted('bulk-category')?.[0]).toEqual([['ep-1', 'ep-2'], 'animated-series']);

    await wrapper.find('select[aria-label="Bulk set audio normalization"]').setValue('peak');
    expect(wrapper.emitted('bulk-audio-normalization')?.[0]).toEqual([['ep-1', 'ep-2'], 'peak']);

    const editTracksBtn = wrapper.find('#toolbar-edit-tracks-bulk-btn');
    await editTracksBtn.trigger('click');
    expect(wrapper.emitted('edit-tracks-bulk')?.[0]?.[0]).toHaveLength(2);

    const recheckBtn = wrapper.find('#toolbar-recheck-sync-bulk-btn');
    await recheckBtn.trigger('click');
    expect(wrapper.emitted('bulk-recheck-subtitle-sync')?.[0]?.[0]).toHaveLength(2);

    const repairBtn = wrapper.find('#toolbar-repair-sync-bulk-btn');
    await repairBtn.trigger('click');
    expect(wrapper.emitted('bulk-repair-subtitle-sync')?.[0]?.[0]).toHaveLength(2);

    const searchBtn = wrapper.find('#toolbar-search-metadata-bulk-btn');
    await searchBtn.trigger('click');
    expect(wrapper.emitted('search-metadata-bulk')?.[0]?.[0]).toHaveLength(2);

    const clearBtn = wrapper.find('#toolbar-clear-selection-btn');
    await clearBtn.trigger('click');
    expect(wrapper.find('.vo-bulk-bar').exists()).toBe(false);
  });

  it('renders inline conflict comparison and resolution controls inside the table row', async () => {
    const wrapper = mount(QueueTable, {
      props: {
        items: [SAMPLE_ITEM],
        disabled: false,
        conflicts: [
          {
            itemId: SAMPLE_ITEM.id,
            sourceFileName: SAMPLE_ITEM.fileName,
            kind: 'existing-file',
            destinationPath: '/output/movies/1917 (2019)/1917 (2019).mkv',
            existingPath: '/output/movies/1917 (2019)/1917 (2019).mkv',
            incoming: SAMPLE_ITEM.probe,
            existing: {
              ...SAMPLE_ITEM.probe,
              sizeBytes: 2_000_000_000,
              bitrateBps: 2_250_000
            }
          }
        ],
        conflictResolutions: {}
      }
    });

    expect(wrapper.text()).toContain('Exists in output');
    expect(wrapper.find('tr.vo-row--has-conflict').exists()).toBe(true);

    const resolveBtn = wrapper
      .findAll('.vo-cell-conflict button')
      .find((b) => b.text().includes('Resolve conflict'));
    expect(resolveBtn).toBeDefined();
    await resolveBtn!.trigger('click');
    expect(wrapper.emitted('open-conflict-modal')?.[0]).toEqual(['item-1']);

    await wrapper.setProps({ conflictResolutions: { 'item-1': 'overwrite' } } as never);
    expect(wrapper.find('tr.vo-row--has-conflict-resolved').exists()).toBe(true);
    expect(wrapper.find('.vo-cell-conflict button').text()).toContain('Overwrite');

    const bannerBtns = wrapper.findAll('.vo-conflict-banner-actions button');
    await bannerBtns[0]!.trigger('click');
    expect(wrapper.emitted('resolve-all-conflicts')?.[0]).toEqual(['overwrite']);

    // Intra-batch conflict without an existing file
    const intraWrapper = mount(QueueTable, {
      props: {
        items: [SAMPLE_ITEM],
        disabled: false,
        conflicts: [
          {
            itemId: SAMPLE_ITEM.id,
            kind: 'intra-batch',
            destinationPath: '/output/movies/1917 (2019)/1917 (2019).mkv',
            incoming: SAMPLE_ITEM.probe
          }
        ],
        conflictResolutions: { [SAMPLE_ITEM.id]: 'ignore' }
      }
    });
    expect(intraWrapper.text()).toContain('Duplicate destination');
    expect(intraWrapper.find('.vo-cell-conflict button').text()).toContain('Ignore');
  });

  it('renders audio analysis suggestion and emits audio normalization updates', async () => {
    const analyzedItem: ScannedItem = {
      ...SAMPLE_ITEM,
      probe: {
        ...SAMPLE_ITEM.probe,
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'eac3',
            language: asIso639_2Code('eng'),
            channels: 6,
            isDefault: true
          }
        ],
        audioAnalysis: [
          {
            streamOrder: 0,
            meanVolumeDb: -18.5,
            maxVolumeDb: -5.0,
            suggestion: 'peak-gain',
            recommendedGainDb: 4.0
          }
        ]
      },
      trackSelection: {
        ...SAMPLE_ITEM.trackSelection,
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true }
        ]
      }
    };

    const wrapper = mount(QueueTable, {
      props: { items: [analyzedItem], disabled: false }
    });

    expect(wrapper.text()).toContain('EAC3 5.1');
    expect(wrapper.text()).toContain('Copy:Avg -18.5 · Peak -5.0 dB');
    expect(wrapper.text()).toContain('Peak +4.0:Avg -14.5 · Peak -1.0 dB');
    expect(wrapper.text()).toContain('Loudnorm:Avg ~-16.0 · Peak -1.5 dB');
    expect((wrapper.find('select#aud-mode-item-1').element as HTMLSelectElement).value).toBe(
      'copy'
    );

    await wrapper.find('select#aud-mode-item-1').setValue('peak');
    expect(wrapper.emitted('change-audio-normalization')?.[0]).toEqual([
      analyzedItem,
      { mode: 'peak', codec: 'auto', downmixStereo: false }
    ]);

    const loudnormItem: ScannedItem = {
      ...analyzedItem,
      probe: {
        ...analyzedItem.probe,
        audioAnalysis: [
          {
            streamOrder: 0,
            meanVolumeDb: -25.0,
            maxVolumeDb: -4.0,
            suggestion: 'loudnorm',
            recommendedGainDb: 3.0
          }
        ]
      },
      trackSelection: {
        ...analyzedItem.trackSelection,
        audioNormalization: { mode: 'loudnorm', codec: 'auto', downmixStereo: false }
      }
    };
    const loudWrapper = mount(QueueTable, {
      props: { items: [loudnormItem], disabled: false }
    });
    expect(loudWrapper.text()).toContain('Copy:Avg -25.0 · Peak -4.0 dB');
    expect(loudWrapper.text()).toContain('Peak +3.0:Avg -22.0 · Peak -1.0 dB');
    expect(loudWrapper.text()).toContain('Loudnorm:Avg ~-16.0 · Peak -1.5 dB');
    await loudWrapper.find('select#aud-codec-item-1').setValue('flac');
    expect(loudWrapper.emitted('change-audio-normalization')?.[0]).toEqual([
      loudnormItem,
      { mode: 'loudnorm', codec: 'flac', downmixStereo: false }
    ]);
    await loudWrapper.find('.vo-audio-downmix input').setValue(true);
    expect(loudWrapper.emitted('change-audio-normalization')?.[1]).toEqual([
      loudnormItem,
      { mode: 'loudnorm', codec: 'auto', downmixStereo: true }
    ]);

    const okItem: ScannedItem = {
      ...analyzedItem,
      probe: {
        ...analyzedItem.probe,
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'opus',
            language: asIso639_2Code('jpn'),
            channels: 8,
            isDefault: true
          }
        ],
        audioAnalysis: [
          {
            streamOrder: 0,
            meanVolumeDb: -15.0,
            maxVolumeDb: -0.5,
            suggestion: 'ok',
            recommendedGainDb: 0
          }
        ]
      }
    };
    const okWrapper = mount(QueueTable, {
      props: { items: [okItem], disabled: false }
    });
    expect(okWrapper.text()).toContain('OPUS 7.1');
    expect(okWrapper.text()).toContain('Copy:Avg -15.0 · Peak -0.5 dB');
    expect(okWrapper.text()).toContain('Peak:No headroom (peak ~0 dB)');

    const monoAndSilentWrapper = mount(QueueTable, {
      props: {
        items: [
          {
            ...okItem,
            id: asItemId('mono-1'),
            probe: {
              ...okItem.probe,
              audioStreams: [
                {
                  index: 1,
                  streamOrder: 0,
                  codecName: 'mp3',
                  language: asIso639_2Code('eng'),
                  channels: 1,
                  isDefault: true
                }
              ],
              audioAnalysis: []
            }
          },
          {
            ...okItem,
            id: asItemId('silent-1'),
            include: false,
            probe: { ...okItem.probe, audioStreams: [], audioAnalysis: [] },
            trackSelection: { ...okItem.trackSelection, audioTracks: [] }
          }
        ],
        disabled: false
      }
    });
    expect(monoAndSilentWrapper.text()).toContain('MP3 1ch');
    expect(monoAndSilentWrapper.text()).toContain('No audio');

    await monoAndSilentWrapper.find('#sel-mono-1').setValue(true);
    await monoAndSilentWrapper
      .find('select[aria-label="Bulk set audio normalization"]')
      .setValue('loudnorm');
    expect(monoAndSilentWrapper.emitted('bulk-audio-normalization')?.[0]).toEqual([
      [asItemId('mono-1')],
      'loudnorm'
    ]);

    const { formatLocalTimestamp, formatSizeDeltaMb, formatSizeMb } =
      await import('../../src/client/utils/formatters.ts');
    expect(formatLocalTimestamp('invalid-date')).toBe('invalid-date');
    expect(formatLocalTimestamp('')).toBe('');
    expect(formatSizeMb(1_234_567_890)).toBe('1.177,4 MB');
    expect(formatSizeDeltaMb(2_097_152, 1_048_576)).toBe('+1,0 MB');
    expect(formatSizeDeltaMb(1_048_576, 2_097_152)).toBe('-1,0 MB');

    // Bulk include checkbox acts on selected rows when selection is non-empty
    await monoAndSilentWrapper.find('#vo-include-all').setValue(false);
    expect(monoAndSilentWrapper.emitted('bulk-include')?.[0]).toEqual([
      [asItemId('mono-1')],
      false
    ]);

    // Clearing selection makes #vo-include-all act on all visible rows (silent-1 has include=false)
    await monoAndSilentWrapper.find('#sel-mono-1').setValue(false);
    await monoAndSilentWrapper.find('#vo-include-all').setValue(true);
    expect(monoAndSilentWrapper.emitted('bulk-include')?.[1]).toEqual([
      [asItemId('silent-1')],
      true
    ]);
  });

  it('shows No spa subtitle warning in Tracks column only when neither external nor embedded spa subtitles exist', () => {
    const noSpaItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('no-spa-1'),
      externalSubtitles: [],
      probe: {
        ...SAMPLE_ITEM.probe,
        subtitleStreams: [
          {
            index: 2,
            streamOrder: 0,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            isForced: false,
            isHearingImpaired: false
          }
        ]
      },
      trackSelection: {
        ...SAMPLE_ITEM.trackSelection,
        includedInternalSubtitles: [0],
        externalSubtitleOrder: [],
        needsUserPrompt: false,
        promptReason: undefined
      }
    };

    const withExternalSpaItem: ScannedItem = {
      ...noSpaItem,
      id: asItemId('ext-spa-1'),
      externalSubtitles: [
        {
          path: '/input/Movie.spa.srt',
          relativePath: 'Movie.spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        }
      ],
      trackSelection: {
        ...noSpaItem.trackSelection,
        externalSubtitleOrder: ['/input/Movie.spa.srt']
      }
    };

    const withEmbeddedSpaItem: ScannedItem = {
      ...noSpaItem,
      id: asItemId('int-spa-1'),
      probe: {
        ...noSpaItem.probe,
        subtitleStreams: [
          {
            index: 2,
            streamOrder: 0,
            codecName: 'subrip',
            language: asIso639_2Code('spa'),
            isForced: false,
            isHearingImpaired: false
          }
        ]
      }
    };

    const noSpaWrapper = mount(QueueTable, {
      props: { items: [noSpaItem], disabled: false }
    });
    expect(noSpaWrapper.text()).toContain('No spa');
    expect(noSpaWrapper.find('.vo-subs-cell .vo-audio-option--warning').exists()).toBe(true);
    expect(noSpaWrapper.find('.vo-subs-pill--ok').exists()).toBe(false);

    const extSpaWrapper = mount(QueueTable, {
      props: { items: [withExternalSpaItem], disabled: false }
    });
    expect(extSpaWrapper.text()).not.toContain('No spa');
    expect(extSpaWrapper.find('.vo-subs-cell .vo-audio-option--warning').exists()).toBe(false);
    expect(extSpaWrapper.find('.vo-subs-pill--ok').text()).toBe('SPA ✓');

    const intSpaWrapper = mount(QueueTable, {
      props: { items: [withEmbeddedSpaItem], disabled: false }
    });
    expect(intSpaWrapper.text()).not.toContain('No spa');
    expect(intSpaWrapper.find('.vo-subs-cell .vo-audio-option--warning').exists()).toBe(false);
    expect(intSpaWrapper.find('.vo-subs-pill--ok').text()).toBe('SPA ✓');
  });

  it('emits subtitle search, download, close, and preview events declaratively', async () => {
    const candidate = {
      id: 'c1',
      provider: 'opensubtitles-stremio' as const,
      language: asIso639_2Code('spa'),
      variant: 'latam' as const,
      releaseName: 'Movie.Latino.WEB-DL.srt',
      downloadUrl: 'https://subs.example/1.srt',
      hashMatch: true,
      score: 1080
    };

    const item: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('sub-picker-1'),
      externalSubtitles: [
        {
          path: '/data/input/Movie.2026.spa.srt',
          relativePath: 'Movie.2026.spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        }
      ],
      trackSelection: {
        ...SAMPLE_ITEM.trackSelection,
        externalSubtitleOrder: ['/data/input/Movie.2026.spa.srt']
      }
    };

    const wrapper = mount(QueueTable, {
      props: {
        items: [item],
        disabled: false,
        subtitlePicker: {
          itemId: item.id,
          loading: true,
          downloadingId: null,
          error: null,
          candidates: [candidate]
        }
      }
    });

    const loadingSubBtn = wrapper
      .findAll('.vo-subs-actions button')
      .find((b) => b.text().includes('...'));
    expect(loadingSubBtn).toBeDefined();

    const playBtn = wrapper
      .findAll('.vo-subs-actions button')
      .find((b) => b.text().includes('Play'));
    expect(playBtn).toBeDefined();
    await playBtn!.trigger('click');
    expect(wrapper.emitted('preview-subtitle')?.[0]?.[0]).toEqual(item);

    const checkBtn = wrapper
      .findAll('.vo-subs-actions button')
      .find((b) => b.text().includes('Check'));
    expect(checkBtn).toBeDefined();
    await checkBtn!.trigger('click');
    expect(wrapper.emitted('recheck-subtitle-sync')?.[0]?.[0]).toEqual(item);

    const closedWrapper = mount(QueueTable, {
      props: {
        items: [item],
        disabled: false,
        subtitlePicker: null
      }
    });
    const findBtn = closedWrapper
      .findAll('.vo-subs-actions button')
      .find((b) => b.text().includes('Find'));
    expect(findBtn).toBeDefined();
    await findBtn!.trigger('click');
    expect(closedWrapper.emitted('search-subtitles')?.[0]?.[0]).toEqual(item);
  });

  it('renders clickable provider links in Metadata Match using shared ProviderLinks', () => {
    const wrapper = mount(QueueTable, {
      props: {
        items: [SAMPLE_ITEM],
        disabled: false
      }
    });
    const providerLink = wrapper.find('.vo-provider-link--imdb');
    expect(providerLink.exists()).toBe(true);
    expect(providerLink.attributes('href')).toBe('https://www.imdb.com/title/tt8579674/');
    expect(providerLink.attributes('target')).toBe('_blank');
  });

  it('renders quick audio and subtitle track counts in Tracks column including skipped audio', () => {
    const dualAudioItem: ScannedItem = {
      ...SAMPLE_ITEM,
      probe: {
        ...SAMPLE_ITEM.probe,
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'eac3',
            language: asIso639_2Code('spa'),
            channels: 6,
            isDefault: true
          },
          {
            index: 2,
            streamOrder: 1,
            codecName: 'eac3',
            language: asIso639_2Code('zho'),
            channels: 6,
            isDefault: false
          }
        ],
        subtitleStreams: [
          {
            index: 3,
            streamOrder: 0,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            isForced: false,
            isHearingImpaired: false
          }
        ]
      },
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('spa'), isDefault: true },
          { streamOrder: 1, include: false, language: asIso639_2Code('zho'), isDefault: false }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [0],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      }
    };

    const wrapper = mount(QueueTable, {
      props: {
        items: [dualAudioItem],
        disabled: false
      }
    });
    const audioPanel = wrapper.find('.vo-audio-tracks-text');
    expect(audioPanel.exists()).toBe(true);
    expect(audioPanel.text()).toContain('1/2 (spa)');
    const subsCell = wrapper.find('.vo-subs-cell');
    expect(subsCell.text()).toContain('SUBS');
    expect(subsCell.text()).toContain('1 int · 0 ext');
  });

  it('selects the matching candidate in metadata dropdown even when selectedMetadata is a deserialized clone', () => {
    const cand0 = {
      source: 'tvdb' as const,
      title: 'Foundation',
      year: 2011,
      tvdbId: asTvdbId('248041'),
      score: 90
    };
    const cand1 = {
      source: 'tvdb' as const,
      title: 'Foundation',
      year: 2021,
      tvdbId: asTvdbId('366972'),
      presentInLibrary: 'tv-shows' as const
    };
    const reloadedItem: ScannedItem = {
      ...SAMPLE_ITEM,
      mediaKind: 'tv',
      category: 'tv-shows',
      candidates: [cand0, cand1],
      // Cloned object simulating JSON.parse from /api/state after page refresh
      selectedMetadata: { ...cand1 }
    };

    const wrapper = mount(QueueTable, {
      props: {
        items: [reloadedItem],
        disabled: false
      }
    });

    const selectEl = wrapper.find(`select#meta-${reloadedItem.id}`).element as HTMLSelectElement;
    expect(selectEl.value).toBe('1');
    expect(selectEl.options[1]?.textContent).toContain('💾 Foundation (2021)');
    expect(wrapper.find('.vo-mount-badge').text()).toBe('💾 Series');
  });

  it('applies full-row error/warning/conflict classes and expands + Edition inline', async () => {
    const errorItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('row-err'),
      warnings: ['Subtitle mismatch']
    };

    const warningOnlyItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('row-warn'),
      warnings: ['Subtitle mismatch']
    };

    const wrapper = mount(QueueTable, {
      props: {
        items: [errorItem, warningOnlyItem],
        disabled: false,
        jobErrors: [
          {
            itemId: errorItem.id,
            fileName: errorItem.fileName,
            attempt: 2,
            message: 'ffprobe exited with code 1',
            timestamp: '2026-11-17T20:00:00Z'
          }
        ]
      }
    });

    const rows = wrapper.findAll('tr.vo-queue-row');
    expect(rows[0]?.classes()).toContain('vo-row--has-error');
    expect(rows[0]?.classes()).not.toContain('vo-row--has-warning');
    expect(rows[1]?.classes()).toContain('vo-row--has-warning');
    expect(rows[1]?.classes()).not.toContain('vo-row--has-error');
    expect(wrapper.find(`input#ed-${errorItem.id}`).exists()).toBe(false);

    await wrapper.find('.vo-edition-toggle').trigger('click');
    expect(wrapper.find(`input#ed-${errorItem.id}`).exists()).toBe(true);
  });

  it('always renders preview button even without external subtitles and hides No spa when audio is Spanish', () => {
    const spaAudioNoSubs: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('spa-audio-only'),
      externalSubtitles: [],
      probe: {
        ...SAMPLE_ITEM.probe,
        subtitleStreams: []
      },
      trackSelection: {
        ...SAMPLE_ITEM.trackSelection,
        audioFilterCustomized: true,
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('spa'), isDefault: true }
        ]
      }
    };

    const wrapper = mount(QueueTable, {
      props: {
        items: [spaAudioNoSubs],
        disabled: false
      }
    });

    const playBtn = wrapper
      .findAll('.vo-subs-actions button')
      .find((b) => b.text().includes('Play'));
    expect(playBtn?.exists()).toBe(true);
    expect(playBtn?.attributes('disabled')).toBeDefined();
    expect(wrapper.text()).not.toContain('No spa');
  });

  it('displays Subs off badge and hides No spa when skipAutoSubtitles is enabled', () => {
    const skippedItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('skip-subs-row'),
      externalSubtitles: [],
      probe: {
        ...SAMPLE_ITEM.probe,
        subtitleStreams: []
      },
      trackSelection: {
        ...SAMPLE_ITEM.trackSelection,
        needsUserPrompt: false,
        skipAutoSubtitles: true
      }
    };

    const wrapper = mount(QueueTable, {
      props: {
        items: [skippedItem],
        disabled: false
      }
    });

    expect(wrapper.text()).toContain('Subs off');
    expect(wrapper.text()).not.toContain('No spa');
  });

  it('marks included und audio rows as errors, hides error when excluded, and compacts repeated subtitle tags', () => {
    const undSubs = Array.from({ length: 48 }, (_, idx) => ({
      index: idx + 3,
      streamOrder: idx + 2,
      codecName: 'hdmv_pgs_subtitle',
      language: asIso639_2Code('und'),
      isDefault: false,
      isForced: false,
      isHearingImpaired: false
    }));
    const includedUndItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('identity-und'),
      include: true,
      externalSubtitles: [
        {
          path: '/in/Identity.2003.spa.srt',
          relativePath: 'Identity.2003.spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        }
      ],
      probe: {
        ...SAMPLE_ITEM.probe,
        subtitleStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'subrip',
            language: asIso639_2Code('eng'),
            isDefault: false,
            isForced: false,
            isHearingImpaired: false
          },
          {
            index: 2,
            streamOrder: 1,
            codecName: 'subrip',
            language: asIso639_2Code('rus'),
            isDefault: false,
            isForced: false,
            isHearingImpaired: true
          },
          ...undSubs
        ]
      },
      trackSelection: {
        ...SAMPLE_ITEM.trackSelection,
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('und'), isDefault: true }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: ['/in/Identity.2003.spa.srt'],
        needsUserPrompt: false
      }
    };
    const excludedUndItem: ScannedItem = {
      ...includedUndItem,
      id: asItemId('identity-excluded'),
      include: false
    };

    const wrapper = mount(QueueTable, {
      props: {
        items: [includedUndItem, excludedUndItem],
        disabled: false
      }
    });

    const rows = wrapper.findAll('tr.vo-queue-row');
    expect(rows[0]?.classes()).toContain('vo-row--has-error');
    expect(rows[0]?.text()).toContain('1 (und)');
    expect(rows[0]?.text()).toContain('Keep: eng, rus (sdh), 48× und');
    expect(rows[0]?.find('.vo-btn--danger-text').exists()).toBe(true);

    expect(rows[1]?.classes()).not.toContain('vo-row--has-error');
  });

  it('renders dynamic <EXT> → MKV badge for any non-MKV source container and hides it for MKV', () => {
    const mkvItem: ScannedItem = { ...SAMPLE_ITEM, id: asItemId('mkv-1'), fileName: 'Movie.mkv' };
    const mp4Item: ScannedItem = { ...SAMPLE_ITEM, id: asItemId('mp4-1'), fileName: 'Movie.mp4' };
    const aviItem: ScannedItem = { ...SAMPLE_ITEM, id: asItemId('avi-1'), fileName: 'Movie.AVI' };
    const m2tsItem: ScannedItem = { ...SAMPLE_ITEM, id: asItemId('ts-1'), fileName: 'Movie.m2ts' };
    const webmItem: ScannedItem = { ...SAMPLE_ITEM, id: asItemId('wb-1'), fileName: 'Movie.webm' };

    const wrapper = mount(QueueTable, {
      props: {
        items: [mkvItem, mp4Item, aviItem, m2tsItem, webmItem],
        disabled: false
      }
    });

    const rows = wrapper.findAll('tr.vo-queue-row');
    expect(rows[0]?.text()).not.toContain('→ MKV');
    expect(rows[1]?.text()).toContain('MP4 → MKV');
    expect(rows[2]?.text()).toContain('AVI → MKV');
    expect(rows[3]?.text()).toContain('M2TS → MKV');
    expect(rows[4]?.text()).toContain('WEBM → MKV');
  });

  it('renders 5-bar compact visualizer in QueueSubtitlesCell for verified and no-ref reports', () => {
    const syncedItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('synced-bars-1'),
      externalSubtitles: [
        {
          path: '/in/Movie.spa.srt',
          relativePath: 'Movie.spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false,
          syncReport: {
            referenceSource: 'embedded_text',
            classification: 'PIECEWISE_SYNC',
            confidencePercent: 78,
            offsetSec: 5.78,
            scaleFactor: 1,
            maxMidResSec: 0.05,
            meanCorr: 0.78,
            firstVoiceRefSec: 7.0,
            firstVoiceSubSec: 1.2,
            lastVoiceRefSec: 3000.0,
            lastVoiceSubSec: 3000.0,
            windows: [
              { slot: 'w0_start', srcStartSec: 7, lagSec: 5.78, corr: 0.72 },
              { slot: 'w1_25', srcStartSec: 750, lagSec: 0.05, corr: 0.91 },
              { slot: 'w2_50', srcStartSec: 1500, lagSec: 0.02, corr: 0.94 },
              { slot: 'w3_75', srcStartSec: 2250, lagSec: 0.0, corr: 0.95 },
              { slot: 'w4_end', srcStartSec: 2950, lagSec: 0.01, corr: 0.89 }
            ],
            repaired: false,
            ignoredByUser: false,
            checkedAt: '2026-12-14T00:00:00.000Z'
          }
        }
      ]
    };

    const noRefItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('noref-bars-1'),
      externalSubtitles: [
        {
          path: '/in/Anime.spa.srt',
          relativePath: 'Anime.spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false,
          syncReport: {
            referenceSource: 'none',
            classification: 'LOW_CONFIDENCE',
            confidencePercent: 0,
            offsetSec: 0,
            scaleFactor: 1,
            maxMidResSec: 0,
            meanCorr: 0,
            firstVoiceSubSec: 12.5,
            windows: [],
            repaired: false,
            ignoredByUser: false,
            checkedAt: '2026-12-14T00:00:00.000Z'
          }
        }
      ]
    };

    const wrapper = mount(QueueTable, {
      props: {
        items: [syncedItem, noRefItem],
        disabled: false
      }
    });

    const rows = wrapper.findAll('tr.vo-queue-row');
    expect(rows[0]?.find('.vo-sync-bars--compact').exists()).toBe(true);
    expect(rows[0]?.findAll('.vo-sync-bar__fill--warn')).toHaveLength(1);
    expect(rows[0]?.findAll('.vo-sync-bar__fill--ok')).toHaveLength(4);
    expect(rows[0]?.text()).toContain('+5.78s');
    expect(rows[0]?.text()).toContain('Repairable');

    expect(rows[1]?.find('.vo-sync-bars--compact').exists()).toBe(true);
    expect(rows[1]?.findAll('.vo-sync-bar__fill--none')).toHaveLength(5);
    expect(rows[1]?.text()).toContain('Unverified');

    const checkWithSpa = rows[0]?.find('#subs-check-synced-bars-1');
    expect((checkWithSpa?.element as HTMLButtonElement | undefined)?.disabled).toBe(false);

    const noSpaWrapper = mount(QueueTable, {
      props: {
        items: [SAMPLE_ITEM],
        disabled: false
      }
    });
    const checkWithoutSpa = noSpaWrapper.find('#subs-check-item-1');
    expect((checkWithoutSpa.element as HTMLButtonElement).disabled).toBe(true);
    expect(checkWithoutSpa.attributes('title')).toBe(
      'No external Spanish subtitle available to verify sync'
    );
  });

  it('applies vo-row--has-error only when included row has blocking external subtitle syncReport', () => {
    const blockingItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('blocking-sync-row'),
      include: true,
      externalSubtitles: [
        {
          path: '/input/1917.spa.srt',
          relativePath: '1917/1917.spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false,
          syncReport: {
            referenceSource: 'none',
            classification: 'LOW_CONFIDENCE',
            confidencePercent: 0,
            offsetSec: 0,
            scaleFactor: 1,
            maxMidResSec: 0,
            meanCorr: 0,
            windows: [],
            repaired: false,
            ignoredByUser: false,
            checkedAt: '2026-12-14T00:00:00.000Z'
          }
        }
      ]
    };
    const excludedBlockingItem: ScannedItem = {
      ...blockingItem,
      id: asItemId('excluded-blocking-row'),
      include: false
    };
    const unverifiedWithoutReport: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('no-sync-report-row'),
      include: true,
      externalSubtitles: [
        {
          path: '/input/1917.spa.srt',
          relativePath: '1917/1917.spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        }
      ]
    };

    const wrapper = mount(QueueTable, {
      props: {
        items: [blockingItem, excludedBlockingItem, unverifiedWithoutReport],
        disabled: false
      }
    });

    const rows = wrapper.findAll('tr.vo-queue-row');
    expect(rows[0]?.classes()).toContain('vo-row--has-error');

    expect(rows[1]?.classes()).not.toContain('vo-row--has-error');
    expect(rows[2]?.classes()).not.toContain('vo-row--has-error');
  });

  it('renders inline progress bar with real percentage when subtitle sync is running', async () => {
    const runningItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('sync-running-row')
    };

    const wrapper = mount(QueueTable, {
      props: {
        items: [runningItem],
        disabled: false,
        subtitleSyncBusyById: { [runningItem.id]: 'running' },
        subtitleSyncProgressById: {}
      }
    });

    expect(wrapper.find('.vo-subs-sync-indeterminate').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('Verifying subtitle sync...');
    expect(wrapper.find(`#subs-check-${runningItem.id}`).text()).toContain('Checking');

    await (
      wrapper.setProps as (p: { subtitleSyncProgressById: Record<string, number> }) => Promise<void>
    )({
      subtitleSyncProgressById: { [runningItem.id]: 42 }
    });
    const bar = wrapper.find('progress.vo-subs-sync-progress');
    expect(bar.exists()).toBe(true);
    expect(bar.attributes('value')).toBe('42');
    expect(wrapper.find('.vo-subs-sync-pct').text()).toBe('42%');
  });

  it('orders audio tracks with default first and renders default audio pill badge', () => {
    const dualAudioItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('dual-audio-default'),
      probe: {
        ...SAMPLE_ITEM.probe,
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'flac',
            channels: 6,
            language: asIso639_2Code('eng'),
            isDefault: false
          },
          {
            index: 2,
            streamOrder: 1,
            codecName: 'ac3',
            channels: 2,
            language: asIso639_2Code('jpn'),
            isDefault: true
          }
        ]
      },
      trackSelection: {
        ...SAMPLE_ITEM.trackSelection,
        needsUserPrompt: false,
        promptReason: undefined,
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: false },
          { streamOrder: 1, include: true, language: asIso639_2Code('jpn'), isDefault: true }
        ]
      }
    };

    const undDefaultItem: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('und-audio-default'),
      probe: {
        ...SAMPLE_ITEM.probe,
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'aac',
            channels: 2,
            language: asIso639_2Code('und'),
            isDefault: true
          }
        ]
      },
      trackSelection: {
        ...SAMPLE_ITEM.trackSelection,
        needsUserPrompt: false,
        promptReason: undefined,
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('und'), isDefault: true }
        ]
      }
    };

    const wrapper = mount(QueueTable, {
      props: { items: [dualAudioItem, undDefaultItem], disabled: false }
    });

    const rows = wrapper.findAll('tr.vo-queue-row');
    expect(rows[0]?.find('.vo-audio-tracks-text').text()).toBe('2 (jpn, eng)');
    expect(rows[0]?.find('.vo-audio-default-pill').text()).toBe('★ JPN');
    expect(rows[0]?.find('.vo-audio-default-pill').classes()).toContain(
      'vo-audio-default-pill--ok'
    );
    expect(rows[0]?.find('.vo-audio-codec-pill').text()).toBe('AC3 2.0');

    expect(rows[1]?.find('.vo-audio-default-pill').text()).toBe('★ UND');
    expect(rows[1]?.find('.vo-audio-default-pill').classes()).toContain(
      'vo-audio-default-pill--danger'
    );
  });

  it('emits bulk-force-audio-order with selected item IDs from the bulk selection toolbar', async () => {
    const wrapper = mount(QueueTable, {
      props: { items: [SAMPLE_ITEM], disabled: false }
    });

    expect(wrapper.find('#toolbar-force-audio-order-bulk-btn').exists()).toBe(false);

    const rowCheckbox = wrapper.get('tr.vo-queue-row input[type="checkbox"]');
    await rowCheckbox.setValue(true);

    const bulkBtn = wrapper.get('#toolbar-force-audio-order-bulk-btn');
    await bulkBtn.trigger('click');

    expect(wrapper.emitted('bulk-force-audio-order')).toEqual([[[SAMPLE_ITEM.id]]]);
  });

  it('renders OK report with reviewWarning as non-blocking Verified · Review with warning tone and tooltip', () => {
    const warningMsg =
      'Tail window (w4_end) diverged or had low correlation while w0–w3 matched. Spot-check the ending manually.';
    const item: ScannedItem = {
      ...SAMPLE_ITEM,
      id: asItemId('tail-review-item'),
      externalSubtitles: [
        {
          path: '/in/Movie.spa.srt',
          relativePath: 'Movie.spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false,
          syncReport: {
            classification: 'OK',
            confidencePercent: 75,
            meanCorr: 0.75,
            offsetSec: 0,
            scaleFactor: 1,
            maxMidResSec: 0.02,
            referenceSource: 'embedded_text',
            windows: [
              { slot: 'w0_start', srcStartSec: 15, lagSec: 0, corr: 0.85 },
              { slot: 'w1_25', srcStartSec: 300, lagSec: 0, corr: 0.9 },
              { slot: 'w2_50', srcStartSec: 600, lagSec: 0.02, corr: 0.84 },
              { slot: 'w3_75', srcStartSec: 900, lagSec: 0, corr: 0.9 },
              { slot: 'w4_end', srcStartSec: 1200, lagSec: -110.68, corr: 0.17 }
            ],
            repaired: false,
            ignoredByUser: false,
            reviewWarning: warningMsg,
            checkedAt: '2027-01-01T00:00:00Z'
          }
        }
      ],
      trackSelection: {
        ...SAMPLE_ITEM.trackSelection,
        needsUserPrompt: false,
        externalSubtitleOrder: ['/in/Movie.spa.srt']
      }
    };

    const wrapper = mount(QueueTable, {
      props: { items: [item], disabled: false }
    });

    const syncRow = wrapper.get('.vo-subs-sync-row');
    expect(syncRow.classes()).toContain('vo-audio-option--warning');
    expect(syncRow.text()).toContain('Verified · Review');
    expect(syncRow.attributes('title')).toContain(warningMsg);
    expect(syncRow.find('.vo-subs-flag--block').exists()).toBe(false);
  });
});
