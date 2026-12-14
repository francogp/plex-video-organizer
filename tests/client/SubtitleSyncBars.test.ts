// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vite-plus/test';
import { nextTick } from 'vue';

import SubtitleSyncBars from '../../src/client/components/SubtitleSyncBars.vue';
import type { SubtitleSyncWindow } from '../../src/domain/types.ts';

const MIXED_WINDOWS: readonly SubtitleSyncWindow[] = [
  { slot: 'w0_start', srcStartSec: 7, lagSec: 0.04, corr: 0.88 },
  { slot: 'w1_25', srcStartSec: 720, lagSec: 9.8, corr: 0.65 },
  { slot: 'w2_50', srcStartSec: 1450, lagSec: -0.2, corr: 0.91 },
  { slot: 'w3_75', srcStartSec: 2180, lagSec: 1.5, corr: 0.25 },
  { slot: 'w4_end', srcStartSec: 2900, lagSec: 0.0, corr: 0.84 }
];

describe('SubtitleSyncBars', () => {
  it('renders compact 5-bar sparkline classifying ok, warn, and bad tones', async () => {
    const wrapper = mount(SubtitleSyncBars, {
      props: {
        windows: MIXED_WINDOWS,
        variant: 'compact',
        summaryText: '3/5 windows aligned'
      }
    });

    const root = wrapper.get('[role="img"]');
    expect(root.attributes('aria-label')).toBe('3/5 windows aligned');
    expect(root.classes()).toContain('vo-sync-bars--compact');

    const fills = wrapper.findAll('.vo-sync-bar__fill');
    expect(fills).toHaveLength(5);
    expect(fills[0]?.classes()).toContain('vo-sync-bar__fill--ok');
    expect(fills[1]?.classes()).toContain('vo-sync-bar__fill--warn');
    expect(fills[2]?.classes()).toContain('vo-sync-bar__fill--ok');
    expect(fills[3]?.classes()).toContain('vo-sync-bar__fill--bad');
    expect(fills[4]?.classes()).toContain('vo-sync-bar__fill--ok');

    await wrapper.setProps({
      windows: MIXED_WINDOWS.map((win) => ({ ...win, lagSec: 0.05, corr: 0.95 }))
    } as Record<string, unknown>);
    await nextTick();
    expect(wrapper.findAll('.vo-sync-bar__fill--ok')).toHaveLength(5);
    wrapper.unmount();
  });

  it('renders 5 neutral dashed slots when windows are empty', () => {
    const wrapper = mount(SubtitleSyncBars, {
      props: {
        windows: [],
        variant: 'compact'
      }
    });

    expect(wrapper.get('[role="img"]').attributes('aria-label')).toContain('no reference');
    expect(wrapper.findAll('.vo-sync-bar__fill--none')).toHaveLength(5);
    wrapper.unmount();
  });

  it('renders detailed 5-window grid with signed lags, correlations, and accessible titles', () => {
    const wrapper = mount(SubtitleSyncBars, {
      props: {
        windows: MIXED_WINDOWS,
        variant: 'detailed'
      }
    });

    const cards = wrapper.findAll('.vo-sync-win-card');
    expect(cards).toHaveLength(5);
    expect(cards[0]?.classes()).toContain('vo-sync-win-card--ok');
    expect(cards[1]?.classes()).toContain('vo-sync-win-card--warn');
    expect(cards[3]?.classes()).toContain('vo-sync-win-card--bad');
    expect(cards[1]?.text()).toContain('25%');
    expect(cards[1]?.text()).toContain('+9.80s');
    expect(cards[1]?.text()).toContain('r=0.65');
    expect(cards[1]?.attributes('title')).toContain('w1_25 @720s: +9.80s · r=0.65');
    wrapper.unmount();
  });
});
