// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vite-plus/test';

import AppHeader from '../../src/client/components/AppHeader.vue';
import OrganizerStatusBar from '../../src/client/components/OrganizerStatusBar.vue';
import type { SubtitleProviderQuotaInfo } from '../../src/domain/types.ts';

const SAMPLE_PROVIDERS: SubtitleProviderQuotaInfo[] = [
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
    usedDownloadsToday: 2,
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
    status: 'ready',
    remainingDownloads: 82,
    allowedDownloads: 100,
    usedDownloadsToday: 18,
    resetAt: null,
    cooldownKind: null,
    lastError: null,
    lastCheckedAt: null
  },
  {
    provider: 'subdl',
    displayName: 'SubDL API',
    shortCode: 'SD',
    authMode: 'keyed',
    configured: true,
    enabled: true,
    status: 'cooldown',
    remainingDownloads: null,
    allowedDownloads: null,
    usedDownloadsToday: 4,
    resetAt: Temporal.Now.instant().add({ seconds: 5 }).toString(),
    cooldownKind: 'burst',
    lastError: 'HTTP 429',
    lastCheckedAt: null
  }
];

describe('AppHeader Subtitles Tab & V5 Logo Dock', () => {
  it('renders #subtitles-tab with V5 mini-logos, quota counts, and Refresh Quotas button when active', async () => {
    const wrapper = mount(AppHeader, {
      props: {
        appSemver: 'v1.10.14',
        phase: 'READY',
        clientId: 'abc:123',
        activeTab: 'subtitles',
        queueCount: 5,
        verifierCount: 1,
        theme: 'dark',
        isInitializing: false,
        isLockedByOther: false,
        isBusy: false,
        canProcessQueue: true,
        hasUnresolvedConflicts: false,
        includedQueueCount: 5,
        verifierScanning: false,
        verifierFixing: false,
        selectedVerifierCount: 0,
        recalculateVerifierTags: false,
        mountPaths: null,
        preferredLanguages: ['eng', 'spa'],
        audioPreferredLanguages: ['spa', 'eng'],
        subtitleProviders: SAMPLE_PROVIDERS,
        appTimeZone: 'America/Argentina/Buenos_Aires'
      }
    });

    const subTab = wrapper.get('#subtitles-tab');
    expect(subTab.attributes('aria-selected')).toBe('true');
    expect(subTab.text()).toContain('82');
    expect(subTab.text()).toContain('∞');
    expect(subTab.findAll('.vo-sub-dock__chip')).toHaveLength(3);

    const refreshBtn = wrapper.get('#header-refresh-subtitles-btn');
    await refreshBtn.trigger('click');
    expect(wrapper.emitted('refresh-subtitle-providers')).toHaveLength(1);
  });

  it('renders #status-bar-cancel-subtitles-btn when subtitle download is active and emits cancel-subtitles', async () => {
    const wrapper = mount(OrganizerStatusBar, {
      props: {
        phase: 'SCANNING',
        isLockedByOther: false,
        isBusy: true,
        itemCount: 5,
        summaryText: 'Scanning...',
        errorMessage: null,
        isCancellingJob: false,
        activeJob: {
          jobId: 'scan',
          total: 5,
          completed: 1,
          failed: 0,
          progressPercent: 20,
          activeTasks: [],
          subtitlesDownloadActive: true
        },
        isCancellingAudio: false,
        isCancellingSubtitles: false
      }
    });

    const cancelSubBtn = wrapper.get('#status-bar-cancel-subtitles-btn');
    await cancelSubBtn.trigger('click');
    expect(wrapper.emitted('cancel-subtitles')).toHaveLength(1);
  });
});
