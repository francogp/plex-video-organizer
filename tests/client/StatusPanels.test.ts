// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vite-plus/test';
import { defineComponent, h, nextTick, ref } from 'vue';

import AppHeader from '../../src/client/components/AppHeader.vue';
import OrganizerStatusBar from '../../src/client/components/OrganizerStatusBar.vue';
import OrganizerWorkspace from '../../src/client/components/OrganizerWorkspace.vue';
import OverallProgressBar from '../../src/client/components/OverallProgressBar.vue';
import ParallelTasksList from '../../src/client/components/ParallelTasksList.vue';
import ServerLogsPanel from '../../src/client/components/ServerLogsPanel.vue';
import {
  formatOverallBarLabel,
  getPhaseFallbackStage,
  parseTaskDisplay
} from '../../src/client/utils/progressDisplay.ts';
import {
  asClientId,
  asItemId,
  asJobId,
  type ActiveParallelTask,
  type ScannedItem
} from '../../src/domain/types.ts';

describe('StatusPanels', () => {
  it('ParallelTasksList renders nothing when empty and renders task rows with percentages', () => {
    const emptyWrapper = mount(ParallelTasksList, { props: { tasks: [] } });
    expect(emptyWrapper.find('ul').exists()).toBe(false);

    const wrapper = mount(ParallelTasksList, {
      props: {
        tasks: [
          { slot: 0, fileName: 'Movie A.mkv', percent: 45 },
          { slot: 1, fileName: 'Movie B.mkv' }
        ]
      }
    });
    const rows = wrapper.findAll('.vo-progress__file');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text()).toContain('Movie A.mkv');
    expect(rows[0]!.text()).toContain('45%');
    expect(rows[0]!.find('.vo-progress__file-pct').text()).toBe('45%');
    expect(rows[0]!.find('.vo-progress__file-name').text()).toBe('Movie A.mkv');
    expect(rows[1]!.text()).toContain('Movie B.mkv');
  });

  it('OrganizerStatusBar renders idle, error, and busy states and emits events', async () => {
    const idleWrapper = mount(OrganizerStatusBar, {
      props: {
        isBusy: false,
        activeJob: null,
        errorMessage: null,
        isLockedByOther: false,
        isCancellingJob: false,
        itemCount: 3,
        summaryText: '',
        phase: 'IDLE'
      }
    });
    expect(idleWrapper.text()).toContain('Ready · 3 item(s) in queue');
    const idleEtaBtn = idleWrapper.find('.vo-progress__eta-btn');
    expect(idleEtaBtn.exists()).toBe(true);
    await idleEtaBtn.trigger('click');
    expect(idleWrapper.emitted('open-eta-simulation')).toHaveLength(1);

    const noInspectWrapper = mount(OrganizerStatusBar, {
      props: {
        isBusy: false,
        activeJob: null,
        errorMessage: null,
        isLockedByOther: false,
        isCancellingJob: false,
        canInspectEta: false,
        itemCount: 3,
        summaryText: '',
        phase: 'IDLE'
      }
    });
    expect(noInspectWrapper.find('.vo-progress__eta-btn').exists()).toBe(false);

    const errorWrapper = mount(OrganizerStatusBar, {
      props: {
        isBusy: false,
        activeJob: null,
        errorMessage: 'Scan failed',
        isLockedByOther: false,
        isCancellingJob: false,
        itemCount: 0,
        summaryText: '',
        phase: 'IDLE'
      }
    });
    expect(errorWrapper.find('.vo-status-bar__error').text()).toBe('Scan failed');
    await errorWrapper.find('button').trigger('click');
    expect(errorWrapper.emitted('dismiss-error')).toHaveLength(1);

    const busyWrapper = mount(OrganizerStatusBar, {
      props: {
        isBusy: true,
        activeJob: {
          jobId: asJobId('job-1'),
          phase: 'PROCESSING',
          totalItems: 2,
          completedItems: 1,
          currentPercent: 50,
          activeTasks: [{ slot: 0, fileName: 'Clip.mkv', percent: 50 }]
        },
        errorMessage: null,
        isLockedByOther: false,
        isCancellingJob: false,
        itemCount: 2,
        summaryText: 'Processing 1/2',
        phase: 'PROCESSING'
      }
    });
    expect(busyWrapper.text()).toContain('Processing 1/2');
    expect(busyWrapper.text()).toContain('Clip.mkv');
    const actionButtons = busyWrapper.findAll('.vo-progress__cancel');
    expect(actionButtons).toHaveLength(2);
    await actionButtons[0]!.trigger('click');
    expect(busyWrapper.emitted('cancel')).toHaveLength(1);
    await actionButtons[1]!.trigger('click');
    expect(busyWrapper.emitted('drain')).toHaveLength(1);
    await busyWrapper.find('.vo-progress__eta-btn').trigger('click');
    expect(busyWrapper.emitted('open-eta-simulation')).toHaveLength(1);

    const drainingWrapper = mount(OrganizerStatusBar, {
      props: {
        isBusy: true,
        activeJob: {
          jobId: asJobId('job-1'),
          totalItems: 2,
          completedItems: 1,
          currentPercent: 50,
          activeTasks: [],
          drainRequested: true
        },
        errorMessage: null,
        isLockedByOther: false,
        isCancellingJob: false,
        itemCount: 2,
        summaryText: 'Processing 1/2',
        phase: 'PROCESSING'
      }
    });
    expect(drainingWrapper.text()).toContain('Stopping After Current...');
    expect(
      (drainingWrapper.findAll('.vo-progress__cancel')[1]!.element as HTMLButtonElement).disabled
    ).toBe(true);

    const desyncedProcessingWrapper = mount(OrganizerStatusBar, {
      props: {
        isBusy: true,
        activeJob: {
          jobId: asJobId('b04e90cd'),
          totalItems: 31,
          completedItems: 24,
          currentPercent: 84,
          activeTasks: []
        },
        errorMessage: null,
        isLockedByOther: false,
        isCancellingJob: false,
        itemCount: 7,
        summaryText: 'Processing',
        phase: 'PREFLIGHT_BLOCKED'
      }
    });
    expect(desyncedProcessingWrapper.findAll('.vo-progress__cancel')).toHaveLength(2);
    expect(desyncedProcessingWrapper.text()).toContain('Stop After Current');

    const scanWrapper = mount(OrganizerStatusBar, {
      props: {
        isBusy: true,
        activeJob: {
          jobId: asJobId('scan'),
          totalItems: 10,
          completedItems: 2,
          currentPercent: 20,
          activeTasks: []
        },
        errorMessage: null,
        isLockedByOther: false,
        isCancellingJob: false,
        itemCount: 10,
        summaryText: 'Scanning',
        phase: 'SCANNING'
      }
    });
    expect(scanWrapper.findAll('.vo-progress__cancel')).toHaveLength(1);
    expect(scanWrapper.text()).not.toContain('Stop After Current');
  });

  it('ServerLogsPanel renders empty state, log items, and emits clear', async () => {
    const emptyWrapper = mount(ServerLogsPanel, { props: { logs: [] } });
    expect(emptyWrapper.text()).toContain('No server logs yet');
    expect(
      (emptyWrapper.find('#server-logs-clear-btn').element as HTMLButtonElement).disabled
    ).toBe(true);

    const wrapper = mount(ServerLogsPanel, {
      props: {
        logs: [
          {
            timestamp: '2026-11-14T12:00:00.000Z',
            level: 'info',
            message: 'Scan started'
          }
        ]
      }
    });
    expect(wrapper.text()).toContain('[INFO]');
    expect(wrapper.text()).toContain('Scan started');
    const autoScrollCheckbox = wrapper.find<HTMLInputElement>('.vo-logs__checkbox');
    expect(autoScrollCheckbox.element.checked).toBe(true);
    await wrapper.find('#server-logs-clear-btn').trigger('click');
    expect(wrapper.emitted('clear')).toHaveLength(1);
  });

  it('ServerLogsPanel auto-scrolls to newest entry only while Auto-scroll checkbox is enabled and persists to localStorage', async () => {
    globalThis.localStorage.removeItem('vo_logs_auto_scroll_v1');
    const firstLog = {
      timestamp: '2026-11-14T12:00:00.000Z',
      level: 'info' as const,
      message: 'Entry 1'
    };
    const logs = ref([firstLog]);
    const Host = defineComponent({
      setup: () => () => h(ServerLogsPanel, { logs: logs.value })
    });
    const wrapper = mount(Host);
    const listEl = wrapper.find('.vo-logs__list').element as HTMLElement;
    Object.defineProperty(listEl, 'scrollHeight', { value: 420, configurable: true });
    const checkbox = wrapper.find<HTMLInputElement>('.vo-logs__checkbox');
    expect(checkbox.element.checked).toBe(true);

    // Disable auto-scroll, verify persistence, and append a new entry: scrollTop remains untouched.
    await checkbox.setValue(false);
    expect(globalThis.localStorage.getItem('vo_logs_auto_scroll_v1')).toBe('false');
    const secondWrapper = mount(Host);
    expect(secondWrapper.find<HTMLInputElement>('.vo-logs__checkbox').element.checked).toBe(false);

    listEl.scrollTop = 10;
    const secondLog = {
      timestamp: '2026-11-14T12:00:01.000Z',
      level: 'info' as const,
      message: 'Entry 2'
    };
    logs.value = [firstLog, secondLog];
    await nextTick();
    expect(listEl.scrollTop).toBe(10);

    // Re-enable auto-scroll: persists true and triggers smooth scroll toward the latest entry.
    await checkbox.setValue(true);
    await nextTick();
    expect(globalThis.localStorage.getItem('vo_logs_auto_scroll_v1')).toBe('true');
    expect(wrapper.findAll('.vo-logs__item')).toHaveLength(2);
  });

  it('ServerLogsPanel starts scrolled to the last log entry on initial load and when transitioning from empty', async () => {
    globalThis.localStorage.removeItem('vo_logs_auto_scroll_v1');
    const logs = ref([
      {
        timestamp: '2026-11-14T12:00:00.000Z',
        level: 'info' as const,
        message: 'Oldest entry'
      },
      {
        timestamp: '2026-11-14T12:00:01.000Z',
        level: 'info' as const,
        message: 'Newest entry'
      }
    ]);

    const scrollHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return 640;
      }
    });

    try {
      const Host = defineComponent({
        setup: () => () => h(ServerLogsPanel, { logs: logs.value })
      });
      const mountedWithLogs = mount(Host);
      await nextTick();
      const mountedList = mountedWithLogs.find('.vo-logs__list').element as HTMLElement;
      expect(mountedList.scrollTop).toBe(640);
      mountedWithLogs.unmount();

      // Simulate initial page load: mounts empty, then /api/state populates logs via <Transition mode="out-in">
      const emptyFirstLogs = ref<typeof logs.value>([]);
      const EmptyFirstHost = defineComponent({
        setup: () => () => h(ServerLogsPanel, { logs: emptyFirstLogs.value })
      });
      const transitionWrapper = mount(EmptyFirstHost);
      await nextTick();
      expect(transitionWrapper.find('.vo-logs__empty').exists()).toBe(true);

      emptyFirstLogs.value = logs.value;
      await nextTick();
      const { default: gsap } = await import('gsap');
      gsap.globalTimeline.progress(1);
      await nextTick();

      const { vi } = await import('vite-plus/test');
      await vi.waitFor(
        () => {
          gsap.globalTimeline.progress(1);
          const listEl = transitionWrapper.find('.vo-logs__list');
          expect(listEl.exists()).toBe(true);
          expect((listEl.element as HTMLElement).scrollTop).toBe(640);
        },
        { timeout: 2000 }
      );
      transitionWrapper.unmount();
    } finally {
      if (scrollHeightDesc) {
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scrollHeightDesc);
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
      }
    }
  });

  it('ServerLogsPanel reuses existing DOM nodes when SSE state sends cloned log objects', async () => {
    const initialLogs = Array.from({ length: 40 }, (_, idx) => ({
      timestamp: `2026-11-21T16:00:${String(idx).padStart(2, '0')}.000Z`,
      level: 'info' as const,
      message: `Log line ${String(idx)}`
    }));
    const logs = ref(initialLogs);
    const Host = defineComponent({
      setup: () => () => h(ServerLogsPanel, { logs: logs.value })
    });
    const wrapper = mount(Host);
    await nextTick();
    const initialElements = wrapper.findAll('.vo-logs__item').map((node) => node.element);
    expect(initialElements).toHaveLength(40);

    logs.value = structuredClone(initialLogs);
    await nextTick();

    const updatedElements = wrapper.findAll('.vo-logs__item').map((node) => node.element);
    expect(updatedElements).toHaveLength(40);
    expect(updatedElements[0]).toBe(initialElements[0]);
    expect(updatedElements[39]).toBe(initialElements[39]);
    wrapper.unmount();
  });

  it('ServerLogsPanel filters errors via All / Errors toggles next to Server Logs', async () => {
    const logs = ref<
      readonly {
        readonly timestamp: string;
        readonly level: 'info' | 'warn' | 'error';
        readonly message: string;
      }[]
    >([
      { timestamp: '2026-01-01T00:00:00.000Z', level: 'info', message: 'Scan started' },
      { timestamp: '2026-01-01T00:00:01.000Z', level: 'warn', message: 'Skipped item' },
      {
        timestamp: '2026-01-01T00:00:02.000Z',
        level: 'error',
        message: '[API Limit: OpenSubtitles REST API] Quota reached.'
      }
    ]);
    const Host = defineComponent({
      setup: () => () => h(ServerLogsPanel, { logs: logs.value })
    });
    const wrapper = mount(Host);

    const allBtn = wrapper.find('#server-logs-filter-all-btn');
    const errorsBtn = wrapper.find('#server-logs-filter-errors-btn');
    expect(allBtn.exists()).toBe(true);
    expect(errorsBtn.exists()).toBe(true);
    expect(errorsBtn.text()).toContain('1');
    expect(wrapper.findAll('.vo-logs__item')).toHaveLength(3);

    await errorsBtn.trigger('click');
    const errorRows = wrapper.findAll('.vo-logs__item');
    expect(errorRows).toHaveLength(1);
    expect(errorRows[0]?.text()).toContain('[API Limit: OpenSubtitles REST API]');

    logs.value = [{ timestamp: '2026-01-01T00:00:00.000Z', level: 'info', message: 'Only info' }];
    await nextTick();
    expect(wrapper.find('.vo-logs__empty').text()).toContain('No error logs.');

    await allBtn.trigger('click');
    expect(wrapper.findAll('.vo-logs__item')).toHaveLength(1);
    wrapper.unmount();
  });

  it('ParallelTasksList renders Skip button when canSkip and itemId are present and emits skip', async () => {
    const wrapper = mount(ParallelTasksList, {
      props: {
        canSkip: true,
        tasks: [
          { slot: 0, itemId: asItemId('item-supergirl'), fileName: 'Supergirl.mp4', percent: 1 }
        ]
      }
    });
    const skipBtn = wrapper.find('.vo-progress__skip');
    expect(skipBtn.exists()).toBe(true);
    expect(skipBtn.text()).toBe('Skip');

    await skipBtn.trigger('click');
    expect(wrapper.emitted('skip')).toEqual([[asItemId('item-supergirl')]]);
    expect(skipBtn.text()).toBe('Skipping...');
    expect((skipBtn.element as HTMLButtonElement).disabled).toBe(true);
  });

  it('AppHeader renders Title Language Order and Audio Language Order bars and emits updates', async () => {
    const wrapper = mount(AppHeader, {
      props: {
        appSemver: '1.2.0',
        phase: 'READY',
        clientId: 'c1:t1',
        activeTab: 'organizer',
        queueCount: 0,
        verifierCount: 0,
        theme: 'dark',
        isInitializing: false,
        isLockedByOther: false,
        isBusy: false,
        canProcessQueue: false,
        hasUnresolvedConflicts: false,
        includedQueueCount: 0,
        verifierScanning: false,
        verifierFixing: false,
        selectedVerifierCount: 0,
        recalculateVerifierTags: false,
        mountPaths: null,
        preferredLanguages: ['eng', 'spa', 'native'],
        audioPreferredLanguages: ['eng', 'spa', 'zho', 'jpn', 'und']
      }
    });

    expect(wrapper.text()).toContain('Title Language Order');
    expect(wrapper.text()).toContain('Audio Language Order');

    const titleBar = wrapper.find('section[aria-label="Preferred Title Language Order"]');
    expect(titleBar.find('button[aria-label="Remove native"]').exists()).toBe(false);

    const audioBar = wrapper.find('section[aria-label="Preferred Audio Language Order"]');
    expect(audioBar.find('button[aria-label="Remove und"]').exists()).toBe(false);
    const removeEngBtn = audioBar.find('button[aria-label="Remove eng"]');
    await removeEngBtn.trigger('click');
    expect(wrapper.emitted('set-audio-preferred-languages')?.[0]).toEqual([
      ['spa', 'zho', 'jpn', 'und']
    ]);

    const moveSpaEarlierBtn = audioBar.find('button[aria-label="Move spa earlier"]');
    await moveSpaEarlierBtn.trigger('click');
    expect(wrapper.emitted('set-audio-preferred-languages')?.[1]).toEqual([
      ['spa', 'eng', 'zho', 'jpn', 'und']
    ]);

    const addBtn = audioBar.find('button[aria-label="Add preferred audio language"]');
    await addBtn.trigger('click');
    const searchInput = audioBar.find('input[type="search"]');
    await searchInput.setValue('kor');
    const korOption = audioBar.find('button[role="option"]');
    expect(korOption.text()).toContain('kor');
    await korOption.trigger('click');
    expect(wrapper.emitted('set-audio-preferred-languages')?.[2]).toEqual([
      ['eng', 'spa', 'zho', 'jpn', 'und', 'kor']
    ]);

    // Re-open menu and verify Escape dismisses it cleanly, then toggle closed via + Add button
    await addBtn.trigger('click');
    expect(addBtn.attributes('aria-expanded')).toBe('true');
    const reopenedSearch = audioBar.find('input[type="search"]');
    expect(reopenedSearch.exists()).toBe(true);
    await reopenedSearch.trigger('keydown.escape');
    expect(addBtn.attributes('aria-expanded')).toBe('false');

    await addBtn.trigger('click');
    expect(addBtn.attributes('aria-expanded')).toBe('true');
    await addBtn.trigger('click');
    expect(addBtn.attributes('aria-expanded')).toBe('false');
  });

  it('AppHeader enforces cross-tab mutual exclusion on Scan Input and Verifier buttons', () => {
    const queueBusyVerifierWrapper = mount(AppHeader, {
      props: {
        appSemver: '1.2.0',
        phase: 'PROCESSING',
        clientId: 'c1:t1',
        activeTab: 'verifier',
        queueCount: 1,
        verifierCount: 1,
        theme: 'dark',
        isInitializing: false,
        isLockedByOther: false,
        isBusy: true,
        canProcessQueue: false,
        hasUnresolvedConflicts: false,
        includedQueueCount: 1,
        verifierScanning: false,
        verifierFixing: false,
        selectedVerifierCount: 1,
        recalculateVerifierTags: false,
        mountPaths: null,
        preferredLanguages: ['eng'],
        audioPreferredLanguages: ['eng']
      }
    });
    const scanLibsBtn = queueBusyVerifierWrapper
      .findAll('button')
      .find((b) => b.text().includes('Scan Libraries'));
    const fixLibsBtn = queueBusyVerifierWrapper
      .findAll('button')
      .find((b) => b.text().includes('Fix Selected (Rename)'));
    const recalcInput = queueBusyVerifierWrapper.find('input[type="checkbox"]');
    expect((scanLibsBtn!.element as HTMLButtonElement).disabled).toBe(true);
    expect((fixLibsBtn!.element as HTMLButtonElement).disabled).toBe(true);
    expect((recalcInput.element as HTMLInputElement).disabled).toBe(true);

    const verifierBusyOrganizerWrapper = mount(AppHeader, {
      props: {
        appSemver: '1.2.0',
        phase: 'READY',
        clientId: 'c1:t1',
        activeTab: 'organizer',
        queueCount: 1,
        verifierCount: 0,
        theme: 'dark',
        isInitializing: false,
        isLockedByOther: false,
        isBusy: false,
        canProcessQueue: false,
        hasUnresolvedConflicts: false,
        includedQueueCount: 1,
        verifierScanning: true,
        verifierFixing: false,
        selectedVerifierCount: 0,
        recalculateVerifierTags: false,
        mountPaths: null,
        preferredLanguages: ['eng'],
        audioPreferredLanguages: ['eng']
      }
    });
    const scanInputBtn = verifierBusyOrganizerWrapper
      .findAll('button')
      .find((b) => b.text().includes('Scan Input'));
    expect((scanInputBtn!.element as HTMLButtonElement).disabled).toBe(true);

    const initVerifierWrapper = mount(AppHeader, {
      props: {
        appSemver: '1.2.0',
        phase: 'READY',
        clientId: 'c1:t1',
        activeTab: 'verifier',
        queueCount: 0,
        verifierCount: 0,
        theme: 'dark',
        isInitializing: true,
        isLockedByOther: false,
        isBusy: false,
        canProcessQueue: false,
        hasUnresolvedConflicts: false,
        includedQueueCount: 0,
        verifierScanning: false,
        verifierFixing: false,
        selectedVerifierCount: 0,
        recalculateVerifierTags: false,
        mountPaths: null,
        preferredLanguages: ['eng'],
        audioPreferredLanguages: ['eng']
      }
    });
    expect(
      (initVerifierWrapper.find('input[type="checkbox"]').element as HTMLInputElement).disabled
    ).toBe(true);
    expect(initVerifierWrapper.find('label.vo-toggle-pill').attributes('aria-disabled')).toBe(
      'true'
    );
  });

  it('ParallelTasksList renders determinate progress with value and indeterminate progress without value and labels every bar', () => {
    const wrapper = mount(ParallelTasksList, {
      props: {
        stageLabel: 'Fetching metadata',
        tasks: [
          {
            slot: 0,
            itemId: asItemId('task-det'),
            fileName: 'Determinate.mkv · Remuxing',
            percent: 45
          },
          {
            slot: 1,
            itemId: asItemId('task-indet'),
            fileName: 'Indeterminate.mkv'
          }
        ]
      }
    });

    const bars = wrapper.findAll('progress.vo-progress__task-bar');
    expect(bars).toHaveLength(2);
    expect(bars[0]?.attributes('value')).toBe('45');
    expect(bars[0]?.attributes('max')).toBe('100');
    expect(bars[1]?.attributes('value')).toBeUndefined();

    const slotBadges = wrapper.findAll('.vo-progress__slot-badge').map((el) => el.text());
    expect(slotBadges).toEqual(['Slot 1', 'Slot 2']);
    const stageBadges = wrapper.findAll('.vo-progress__stage-badge').map((el) => el.text());
    expect(stageBadges).toEqual(['Remuxing', 'Fetching metadata']);
    const names = wrapper.findAll('.vo-progress__file-name').map((el) => el.text());
    expect(names).toEqual(['Determinate.mkv', 'Indeterminate.mkv']);

    const texts = wrapper.findAll('.vo-progress__file-pct').map((el) => el.text());
    expect(texts).toEqual(['45%', '…']);

    const statusBar = mount(OrganizerStatusBar, {
      props: {
        isBusy: true,
        activeJob: {
          jobId: asJobId('scan'),
          totalItems: 4,
          completedItems: 1,
          activeTasks: [{ slot: 0, itemId: asItemId('t1'), fileName: 'Movie.mkv' }],
          currentPercent: 25,
          stageLabel: 'Fetching metadata (1/4)',
          etaState: 'calibrating'
        },
        errorMessage: null,
        isLockedByOther: false,
        isCancellingJob: false,
        itemCount: 4,
        summaryText: 'Scanning...',
        phase: 'SCANNING'
      }
    });
    expect(statusBar.find('.vo-progress__slot-badge').text()).toBe('Slot 1');
    expect(statusBar.find('.vo-progress__stage-badge').text()).toBe('Fetching metadata');
    expect(statusBar.find('.vo-progress__bar-tag').text()).toBe('Overall · 25% (1/4)');
  });

  it('progressDisplay helpers and OverallProgressBar handle determinate and indeterminate states', () => {
    expect(getPhaseFallbackStage('SCANNING')).toBe('Discovering media files');
    expect(getPhaseFallbackStage('PROCESSING')).toBe('Preparing job');

    expect(
      parseTaskDisplay({ slot: 2, fileName: 'Episode.mkv · Remuxing (1/3)' }, 'Ignored')
    ).toEqual({
      slotLabel: 'Slot 3',
      stageText: 'Remuxing',
      displayName: 'Episode.mkv'
    });
    expect(parseTaskDisplay({ slot: 0, fileName: 'Movie.mkv' }, 'Analyzing audio (2/5)')).toEqual({
      slotLabel: 'Slot 1',
      stageText: 'Analyzing audio',
      displayName: 'Movie.mkv'
    });
    expect(
      parseTaskDisplay(
        { slot: 0, fileName: 'Episode.mpg', stageLabel: 'Analyzing audio' },
        'Fetching Spanish subtitles (32/249)'
      )
    ).toEqual({
      slotLabel: 'Slot 1',
      stageText: 'Analyzing audio',
      displayName: 'Episode.mpg'
    });

    expect(
      formatOverallBarLabel({
        percent: 44,
        completed: 0,
        total: 9,
        stageLabel: 'Verifying subtitle sync',
        fallbackStage: 'Discovering media files',
        hideItemCount: true
      })
    ).toBe('Overall · 44%');
    expect(
      formatOverallBarLabel({
        percent: 40,
        completed: 2,
        total: 5,
        stageLabel: 'Remuxing',
        fallbackStage: 'Preparing job'
      })
    ).toBe('Overall · 40% (2/5)');
    expect(
      formatOverallBarLabel({
        percent: 0,
        completed: 0,
        total: 0,
        stageLabel: '   ',
        fallbackStage: 'Discovering media files'
      })
    ).toBe('Overall · Discovering media files');

    const detBar = mount(OverallProgressBar, {
      props: { label: 'Overall · 60% (3/5)', percent: 60 }
    });
    expect(detBar.find('.vo-progress__bar-tag').text()).toBe('Overall · 60% (3/5)');
    expect(detBar.find('progress').attributes('value')).toBe('60');
    expect(detBar.find('progress').attributes('max')).toBe('100');

    const indetBar = mount(OverallProgressBar, {
      props: { label: 'Overall · Discovering media files' }
    });
    expect(indetBar.find('.vo-progress__bar-tag').text()).toBe('Overall · Discovering media files');
    expect(indetBar.find('progress').attributes('value')).toBeUndefined();
  });

  it('AppHeader exposes roving tabindex, aria-controls, mounts aria-expanded, and ArrowRight tab navigation', async () => {
    const wrapper = mount(AppHeader, {
      props: {
        appSemver: '1.2.0',
        phase: 'READY',
        clientId: 'c1:t1',
        activeTab: 'organizer',
        queueCount: 1,
        verifierCount: 2,
        theme: 'dark',
        isInitializing: false,
        isLockedByOther: false,
        isBusy: false,
        canProcessQueue: true,
        hasUnresolvedConflicts: false,
        includedQueueCount: 1,
        verifierScanning: false,
        verifierFixing: false,
        selectedVerifierCount: 0,
        recalculateVerifierTags: false,
        mountPaths: null,
        preferredLanguages: ['eng', 'spa', 'native'],
        audioPreferredLanguages: ['eng', 'spa', 'zho', 'jpn', 'und']
      }
    });

    const orgTab = wrapper.find('#organizer-tab');
    const verTab = wrapper.find('#verifier-tab');
    expect(orgTab.attributes('tabindex')).toBe('0');
    expect(orgTab.attributes('aria-controls')).toBe('organizer-panel');
    expect(verTab.attributes('tabindex')).toBe('-1');
    expect(verTab.attributes('aria-controls')).toBe('verifier-panel');

    const mountsBtn = wrapper.find('button[aria-controls="header-mounts-drawer"]');
    expect(mountsBtn.exists()).toBe(true);
    expect(mountsBtn.attributes('aria-expanded')).toBe('false');

    await orgTab.trigger('keydown', { key: 'ArrowRight' });
    expect(wrapper.emitted('update:activeTab')?.[0]).toEqual(['verifier']);
  });

  it('ParallelTasksList reuses slot DOM nodes across fast updates and resets minHeight when drained', async () => {
    try {
      const tasks = ref<ActiveParallelTask[]>([
        { slot: 0, itemId: asItemId('h-0'), fileName: 'A0.mkv', percent: 10 },
        { slot: 1, itemId: asItemId('h-1'), fileName: 'B0.mkv', percent: 20 }
      ]);
      const Host = defineComponent({
        setup() {
          return () => h(ParallelTasksList, { tasks: tasks.value });
        }
      });
      const wrapper = mount(Host, { attachTo: document.body });
      await nextTick();

      const firstSlotNode = wrapper.findAll('.vo-progress__file')[0]?.element;
      for (let i = 1; i <= 10; i += 1) {
        tasks.value = [
          {
            slot: 0,
            itemId: asItemId(`h-a-${String(i)}`),
            fileName: `A${String(i)}.mkv`,
            percent: 10
          },
          {
            slot: 1,
            itemId: asItemId(`h-b-${String(i)}`),
            fileName: `B${String(i)}.mkv`,
            percent: 20
          }
        ];
        await nextTick();
      }

      expect(wrapper.findAll('.vo-progress__file')).toHaveLength(2);
      expect(wrapper.findAll('.vo-progress__file')[0]?.element).toBe(firstSlotNode);

      tasks.value = [];
      await nextTick();
      expect(wrapper.find('.vo-progress__files').exists()).toBe(false);
      wrapper.unmount();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('ParallelTasksList hides Skip when canSkip is false and uses stable slot taskKey', () => {
    const wrapper = mount(ParallelTasksList, {
      props: {
        canSkip: true,
        stageLabel: 'Fetching Spanish subtitles (32/249)',
        tasks: [
          {
            slot: 0,
            itemId: asItemId('audio-1'),
            taskKey: 'audio:0',
            canSkip: true,
            fileName: 'Audio.mkv',
            percent: 40,
            stageLabel: 'Analyzing audio'
          },
          {
            slot: 0,
            itemId: asItemId('meta-1'),
            taskKey: 'meta:0',
            canSkip: false,
            fileName: 'Meta.mkv',
            stageLabel: 'Fetching metadata'
          }
        ]
      }
    });

    expect(wrapper.findAll('.vo-progress__file')).toHaveLength(2);
    const stageBadges = wrapper.findAll('.vo-progress__stage-badge');
    expect(stageBadges).toHaveLength(2);
    expect(stageBadges[0]?.text()).toBe('Analyzing audio');
    expect(stageBadges[1]?.text()).toBe('Fetching metadata');
    expect(wrapper.find('#parallel-task-skip-audio-1').exists()).toBe(true);
    expect(wrapper.find('#parallel-task-skip-meta-1').exists()).toBe(false);
    wrapper.unmount();
  });

  it('OrganizerStatusBar renders Cancel Audio Analysis button and secondary progress bar during concurrent scan', async () => {
    const wrapper = mount(OrganizerStatusBar, {
      props: {
        isBusy: true,
        phase: 'SCANNING',
        errorMessage: null,
        isLockedByOther: false,
        isCancellingJob: false,
        isCancellingAudio: false,
        itemCount: 0,
        summaryText: 'Scanning (scan)',
        activeJob: {
          jobId: asJobId('scan'),
          totalItems: 10,
          completedItems: 4,
          currentPercent: 44,
          stageLabel: 'Verifying subtitle sync (0/9)',
          audioAnalysisActive: true,
          activeGroups: [
            {
              groupId: 'sync',
              badgeKey: 'sync',
              badgeText: 'SYNC',
              label: 'Verifying subtitle sync',
              completedItems: 0,
              totalItems: 9,
              percent: 0
            },
            {
              groupId: 'audio',
              badgeKey: 'audio',
              badgeText: 'AUDIO',
              label: 'Analyzing audio',
              completedItems: 2,
              totalItems: 10,
              percent: 20
            }
          ],
          activeTasks: []
        }
      }
    });

    const bars = wrapper.findAll('.vo-progress__bar');
    expect(bars).toHaveLength(3);
    expect(wrapper.text()).toContain('SYNC');
    expect(wrapper.text()).toContain('AUDIO');
    expect(wrapper.text()).toContain('Analyzing audio (2/10)');
    expect(wrapper.text()).toContain('TOTAL');
    expect(wrapper.text()).toContain('Overall · 44%');
    const tags = wrapper.findAll('.vo-progress__bar-tag');
    expect(tags.at(-1)?.text()).toBe('Overall · 44%');
    const cancelAudioBtn = wrapper.find('#status-bar-cancel-audio-btn');
    expect(cancelAudioBtn.exists()).toBe(true);
    await cancelAudioBtn.trigger('click');
    expect(wrapper.emitted('cancel-audio')).toHaveLength(1);
    wrapper.unmount();
  });

  it('OrganizerWorkspace keeps tabpanels persistent with inert and preserves Showing 1 of 1 across tab switches', async () => {
    const item: ScannedItem = {
      id: asItemId('item-1'),
      sourcePath: '/input/Movie.2024.mkv',
      relativePath: 'Movie.2024.mkv',
      fileName: 'Movie.2024.mkv',
      mediaKind: 'movie',
      category: 'movies',
      parsedTitle: 'Movie',
      parsedYear: 2024,
      episodeOrder: 'aired',
      include: true,
      tags: [],
      probe: {
        formatName: 'matroska',
        durationSeconds: 120,
        sizeBytes: 1024,
        bitrateBps: 500000,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [],
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      candidates: [],
      warnings: []
    };

    const store = {
      phase: 'PROCESSING',
      clientId: asClientId('c1'),
      theme: 'dark',
      lockOwnerClientId: asClientId('c1'),
      mountPaths: {
        moviesDir: '/movies',
        documentariesDir: '/docs',
        animatedMoviesDir: '/anim-movies',
        tvShowsDir: '/tv',
        animatedSeriesDir: '/anim-tv'
      },
      preferredLanguages: ['eng', 'spa'],
      audioPreferredLanguages: ['spa', 'eng'],
      canProcessQueue: true,
      connectionStatus: 'connected',
      activeJob: {
        jobId: asJobId('job-1'),
        totalItems: 1,
        completedItems: 0,
        currentPercent: 50,
        stageLabel: 'Processing',
        activeTasks: []
      },
      errorMessage: null,
      lastJobErrors: [],
      errorToast: { visible: false, message: '' },
      isInitializing: false,
      isLockedByOther: false,
      isBusy: true,
      isCancellingAudio: false,
      isCancellingSubtitles: false,
      appTimeZone: 'UTC',
      subtitleProviders: [],
      refreshingSubtitleProviders: false,
      logs: [],
      items: [item],
      verifierState: {
        scanning: false,
        fixing: false,
        scannedAt: null,
        entries: [],
        summary: { total: 0, issues: 0, compliant: 0, fixable: 0, skipped: 0 },
        lastError: null
      },
      toggleTheme: vi.fn(),
      startScan: vi.fn(async () => {}),
      scanVerifier: vi.fn(async () => {}),
      setPreferredLanguages: vi.fn(async () => {}),
      setAudioPreferredLanguages: vi.fn(async () => {}),
      clearError: vi.fn(),
      dismissErrorToast: vi.fn(),
      skipScanTask: vi.fn(async () => {}),
      cancelAudioAnalysis: vi.fn(async () => {}),
      cancelSubtitlesDownload: vi.fn(async () => {}),
      refreshSubtitleProviders: vi.fn(async () => {}),
      setSubtitleProviderEnabled: vi.fn(async () => {}),
      setSubtitleProviderOrder: vi.fn(async () => {}),
      clearVerifierErrors: vi.fn(),
      clearLogs: vi.fn(async () => {}),
      patchItem: vi.fn(async () => {}),
      bulkPatchItems: vi.fn(async () => {}),
      cancelJob: vi.fn(async () => {}),
      drainJob: vi.fn(async () => {}),
      resolveConflicts: vi.fn(async () => {}),
      searchMetadata: vi.fn(async () => []),
      searchSubtitles: vi.fn(async () => []),
      downloadSubtitle: vi.fn(async () => ({}) as never),
      deleteSubtitle: vi.fn(async () => {}),
      recheckItemSubtitleSync: vi.fn(async () => {}),
      repairItemSubtitleSync: vi.fn(async () => {}),
      bulkRecheckSubtitleSync: vi.fn(async () => {}),
      bulkRepairSubtitleSync: vi.fn(async () => {}),
      ignoreItemSubtitleSync: vi.fn(async () => {}),
      resolveVerifierConflicts: vi.fn(async () => {}),
      fixVerifier: vi.fn(async () => {}),
      refreshQueue: vi.fn(async () => {}),
      fetchEtaSimulation: vi.fn(async () => ({}) as never)
    };

    const wrapper = mount(OrganizerWorkspace, {
      props: { appSemver: '1.12.1', store },
      global: {
        stubs: {
          AppHeader: true,
          OrganizerModals: true,
          ServerLogsPanel: true,
          ErrorToast: true,
          SubtitlesPanel: true,
          VerifierView: true
        }
      }
    });

    await nextTick();
    const orgPanel = wrapper.find('#organizer-panel');
    const subPanel = wrapper.find('#subtitles-panel');
    expect(orgPanel.exists()).toBe(true);
    expect(subPanel.exists()).toBe(true);
    expect(orgPanel.attributes('inert')).toBeUndefined();
    expect(subPanel.attributes('inert')).toBeDefined();
    expect(wrapper.text()).toContain('Showing 1 of 1');
    expect(wrapper.find('.vo-progress__overall-row').exists()).toBe(true);

    const scroller = wrapper.find('.vo-vtable-scroll').element as HTMLElement;
    scroller.scrollTop = 240;

    const matchMediaSpy = vi
      .spyOn(globalThis, 'matchMedia')
      .mockImplementation((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }));

    try {
      const vm = wrapper.vm as unknown as { activeTab: 'organizer' | 'verifier' | 'subtitles' };
      vm.activeTab = 'subtitles';
      await nextTick();
      expect(orgPanel.classes()).toContain('vo-tabpanel--inactive');
      expect(orgPanel.attributes('inert')).toBeDefined();
      expect(subPanel.classes()).not.toContain('vo-tabpanel--inactive');

      vm.activeTab = 'organizer';
      await nextTick();
      expect(orgPanel.classes()).not.toContain('vo-tabpanel--inactive');
      expect(scroller.scrollTop).toBe(240);
      expect((orgPanel.element as HTMLElement).style.transform).toBe('');
      expect((orgPanel.element as HTMLElement).style.opacity).toBe('');
      expect(wrapper.text()).toContain('Showing 1 of 1');
      expect(wrapper.find('.vo-progress__overall-row').exists()).toBe(true);
      wrapper.unmount();
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it('AppHeader renders 4px indeterminate progress bar, Waiting server pill, and Starting Scan button state', () => {
    const wrapper = mount(AppHeader, {
      props: {
        appSemver: '1.12.5',
        phase: 'IDLE',
        clientId: 'c1:t1',
        activeTab: 'organizer',
        queueCount: 0,
        verifierCount: 0,
        theme: 'dark',
        isInitializing: false,
        isLockedByOther: false,
        isBusy: false,
        canProcessQueue: false,
        hasUnresolvedConflicts: false,
        includedQueueCount: 0,
        verifierScanning: false,
        verifierFixing: false,
        selectedVerifierCount: 0,
        recalculateVerifierTags: false,
        mountPaths: null,
        preferredLanguages: ['eng', 'spa'],
        audioPreferredLanguages: ['spa', 'eng'],
        pendingScan: true,
        showGlobalWaitChrome: true,
        pendingWaitLabel: 'Waiting server · 4s'
      }
    });

    expect(wrapper.find('progress.vo-header-wait-progress').exists()).toBe(true);
    expect(wrapper.find('.vo-wait-pill').text()).toContain('Waiting server · 4s');
    const scanBtn = wrapper.find('.vo-btn--scan');
    expect(scanBtn.text()).toContain('Starting Scan…');
    expect(scanBtn.attributes('aria-disabled')).toBe('true');
    expect(scanBtn.attributes('aria-busy')).toBe('true');
    wrapper.unmount();
  });
});
