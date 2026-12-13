// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vite-plus/test';

import SubtitlePickerModal from '../../src/client/components/SubtitlePickerModal.vue';
import SubtitlesPanel from '../../src/client/components/SubtitlesPanel.vue';
import type { ScannedItem, SubtitleProviderQuotaInfo } from '../../src/domain/types.ts';

const PROVIDERS: SubtitleProviderQuotaInfo[] = [
  {
    provider: 'opensubtitles-stremio',
    displayName: 'OpenSubtitles Stremio API',
    shortCode: 'ST',
    authMode: 'keyless',
    configured: true,
    enabled: true,
    status: 'ready',
    remainingDownloads: null,
    allowedDownloads: null,
    usedDownloadsToday: 3,
    resetAt: null,
    cooldownKind: null,
    lastError: null,
    lastCheckedAt: null
  },
  {
    provider: 'opensubtitles-rest',
    displayName: 'OpenSubtitles REST API',
    shortCode: 'OS',
    authMode: 'keyed',
    configured: true,
    enabled: true,
    status: 'exhausted',
    remainingDownloads: 0,
    allowedDownloads: 100,
    usedDownloadsToday: 100,
    resetAt: '2099-12-13T00:00:00Z',
    cooldownKind: 'quota',
    lastError: 'You have downloaded your allowed 100 subtitles for 24h.',
    lastCheckedAt: '2026-12-12T22:00:00Z'
  }
];

describe('SubtitlesPanel', () => {
  it('renders reorderable failover pipeline, provider cards, ART reset clock, and emits toggle/reorder', async () => {
    const wrapper = mount(SubtitlesPanel, {
      props: {
        providers: PROVIDERS,
        appTimeZone: 'America/Argentina/Buenos_Aires',
        disabled: false
      }
    });

    expect(wrapper.text()).toContain('Failover Priority Order');
    expect(wrapper.text()).toContain('1/2 ready');
    expect(wrapper.text()).toContain('0 / 100 remaining');
    expect(wrapper.text()).toContain('∞ Keyless');

    await wrapper.get('#subtitle-pipeline-next-opensubtitles-stremio').trigger('click');
    expect(wrapper.emitted('reorder-providers')?.[0]).toEqual([
      ['opensubtitles-rest', 'opensubtitles-stremio']
    ]);

    const toggle = wrapper.get('#subtitle-provider-toggle-opensubtitles-stremio');
    await toggle.setValue(false);
    expect(wrapper.emitted('toggle-provider')?.[0]).toEqual(['opensubtitles-stremio', false]);
  });

  it('renders V2 SubtitleProviderDock result badges, Quota 0 badge, and filters on click in SubtitlePickerModal', async () => {
    const item = {
      id: 'item-1',
      fileName: 'Movie (2024).mkv'
    } as unknown as ScannedItem;
    const wrapper = mount(SubtitlePickerModal, {
      props: {
        item,
        subtitleProviders: PROVIDERS,
        picker: {
          itemId: 'item-1',
          loading: false,
          downloadingId: null,
          error: null,
          providerSummaries: [
            { provider: 'opensubtitles-rest', count: 1, outcome: 'ok' },
            { provider: 'opensubtitles-stremio', count: 1, outcome: 'ok' },
            { provider: 'yify', count: 0, outcome: 'unsupported', detail: 'Movies only' }
          ],
          candidates: [
            {
              id: 'cand-1',
              provider: 'opensubtitles-stremio',
              language: 'spa',
              variant: 'neutral',
              releaseName: 'Movie.2024.1080p',
              score: 300,
              hashMatch: false
            },
            {
              id: 'cand-2',
              provider: 'opensubtitles-rest',
              language: 'spa',
              variant: 'latam',
              releaseName: 'Movie.2024.WEB-DL',
              score: 400,
              hashMatch: true
            }
          ]
        }
      },
      global: {
        stubs: {
          teleport: true
        }
      }
    });

    const img = wrapper.get('.vo-subtitle-picker__provider img');
    expect(img.attributes('src')).toBe('/logos/opensubtitles-rest.png');
    expect(wrapper.find('.vo-subtitle-picker__provider .vo-sub-logo__dot').exists()).toBe(false);
    expect(wrapper.text()).toContain('All (2)');
    expect(wrapper.text()).toContain('2/3 servers');
    expect(wrapper.text()).toContain('Quota 0');
    expect(wrapper.get('#subtitle-picker-prov-yify').text()).toContain('N/A');

    await wrapper.get('#subtitle-picker-prov-opensubtitles-stremio').trigger('click');
    expect(wrapper.findAll('.vo-subtitle-picker__row')).toHaveLength(1);
    expect(wrapper.text()).toContain('Movie.2024.1080p');

    await wrapper.get('#subtitle-picker-filter-all').trigger('click');
    expect(wrapper.findAll('.vo-subtitle-picker__row')).toHaveLength(2);
  });

  it('keeps V2 provider dock visible when candidates list is empty', () => {
    const item = {
      id: 'item-2',
      fileName: 'Anime.S01E05.mkv'
    } as unknown as ScannedItem;
    const wrapper = mount(SubtitlePickerModal, {
      props: {
        item,
        subtitleProviders: PROVIDERS,
        picker: {
          itemId: 'item-2',
          loading: false,
          downloadingId: null,
          error: null,
          providerSummaries: [
            { provider: 'opensubtitles-rest', count: 0, outcome: 'ok' },
            { provider: 'opensubtitles-stremio', count: 0, outcome: 'ok' },
            { provider: 'yify', count: 0, outcome: 'unsupported', detail: 'Movies only' }
          ],
          candidates: []
        }
      },
      global: {
        stubs: {
          teleport: true
        }
      }
    });

    expect(wrapper.text()).toContain('All (0)');
    expect(wrapper.text()).toContain('0/3 servers');
    expect(wrapper.get('#subtitle-picker-prov-yify').text()).toContain('N/A');
    expect(wrapper.text()).toContain('No Spanish subtitles found.');
  });

  it('shows reset countdown and local clock even when a provider is ready with remaining downloads', () => {
    const readyWithReset: SubtitleProviderQuotaInfo = {
      provider: 'subdl',
      displayName: 'SubDL API',
      shortCode: 'SD',
      authMode: 'keyed',
      configured: true,
      enabled: true,
      status: 'ready',
      remainingDownloads: 6,
      allowedDownloads: 50,
      usedDownloadsToday: 44,
      resetAt: '2099-12-14T00:00:00.000Z',
      cooldownKind: null,
      lastError: null,
      lastCheckedAt: '2026-12-13T18:00:00Z'
    };

    const wrapper = mount(SubtitlesPanel, {
      props: {
        providers: [readyWithReset],
        appTimeZone: 'America/Argentina/Buenos_Aires',
        disabled: false
      }
    });

    const timerText = wrapper.get('.vo-sub-card__timer').text();
    expect(timerText).toContain('Resets in ');
    expect(timerText).not.toContain('Quota active');
  });

  it('hides reset countdown and shows Quota active when resetAt is in the past', () => {
    const pastReset: SubtitleProviderQuotaInfo = {
      provider: 'subdl',
      displayName: 'SubDL API',
      shortCode: 'SD',
      authMode: 'keyed',
      configured: true,
      enabled: true,
      status: 'ready',
      remainingDownloads: 50,
      allowedDownloads: 50,
      usedDownloadsToday: 0,
      resetAt: '2020-01-01T00:00:00.000Z',
      cooldownKind: null,
      lastError: null,
      lastCheckedAt: '2026-12-13T18:00:00Z'
    };

    const wrapper = mount(SubtitlesPanel, {
      props: {
        providers: [pastReset],
        appTimeZone: 'America/Argentina/Buenos_Aires',
        disabled: false
      }
    });

    const timerText = wrapper.get('.vo-sub-card__timer').text();
    expect(timerText).toBe('Quota active');
  });
});
