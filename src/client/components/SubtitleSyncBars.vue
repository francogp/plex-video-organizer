<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';

import { SUBTITLE_SYNC_WINDOW_SLOTS } from '../../domain/constants.ts';
import { classifySubtitleSyncWindow } from '../../domain/subtitleSync.ts';
import type { SubtitleSyncWindow, SubtitleSyncWindowSlot } from '../../domain/types.ts';
import { animateSyncBars, killSyncBarTweens } from '../composables/useGsapMotion.ts';

type SyncBarTone = 'ok' | 'warn' | 'bad' | 'none';

interface SyncBarEntry {
  readonly slot: SubtitleSyncWindowSlot;
  readonly shortLabel: string;
  readonly tone: SyncBarTone;
  readonly secText: string;
  readonly lagText: string;
  readonly corrText: string;
  readonly title: string;
}

const props = defineProps<{
  readonly windows: readonly SubtitleSyncWindow[];
  readonly variant: 'compact' | 'detailed';
  readonly summaryText?: string;
  readonly minWindowCorr?: number;
  readonly maxOkLagSec?: number;
}>();

const SLOT_SHORT_LABELS: Readonly<Record<SubtitleSyncWindowSlot, string>> = {
  w0_start: 'Start',
  w1_25: '25%',
  w2_50: '50%',
  w3_75: '75%',
  w4_end: 'End'
};

const FILL_TONE_CLASSES: Readonly<Record<SyncBarTone, string>> = {
  ok: 'vo-sync-bar__fill--ok',
  warn: 'vo-sync-bar__fill--warn',
  bad: 'vo-sync-bar__fill--bad',
  none: 'vo-sync-bar__fill--none'
};

const CARD_TONE_CLASSES: Readonly<Record<SyncBarTone, string>> = {
  ok: 'vo-sync-win-card--ok',
  warn: 'vo-sync-win-card--warn',
  bad: 'vo-sync-win-card--bad',
  none: 'vo-sync-win-card--none'
};

const barEntries = computed<readonly SyncBarEntry[]>(() => {
  if (props.windows.length === 0) {
    return SUBTITLE_SYNC_WINDOW_SLOTS.map((slot) => {
      const shortLabel = SLOT_SHORT_LABELS[slot];
      return {
        slot,
        shortLabel,
        tone: 'none',
        secText: '',
        lagText: '—',
        corrText: '—',
        title: `${shortLabel}: no reference`
      };
    });
  }

  return props.windows.map((win) => {
    const shortLabel = SLOT_SHORT_LABELS[win.slot];
    const tone = classifySubtitleSyncWindow(win, props.minWindowCorr, props.maxOkLagSec);
    const sign = win.lagSec >= 0 ? '+' : '';
    const lagText = `${sign}${win.lagSec.toFixed(2)}s`;
    const corrText = `r=${win.corr.toFixed(2)}`;
    const secText = `@${String(Math.round(win.srcStartSec))}s`;
    return {
      slot: win.slot,
      shortLabel,
      tone,
      secText,
      lagText,
      corrText,
      title: `${win.slot} ${secText}: ${lagText} · ${corrText}`
    };
  });
});

const ariaLabel = computed<string>(() => {
  if (props.summaryText) {
    return props.summaryText;
  }
  if (props.windows.length === 0) {
    return '5 subtitle sync windows: no reference available';
  }
  const okCount = barEntries.value.filter((entry) => entry.tone === 'ok').length;
  const details = barEntries.value
    .map((entry) => `${entry.shortLabel} ${entry.lagText} (${entry.corrText})`)
    .join(', ');
  return `${String(okCount)} of ${String(barEntries.value.length)} windows aligned: ${details}`;
});

const windowsSignature = computed<string>(() =>
  props.windows
    .map((win) => `${win.slot}:${win.lagSec.toFixed(2)}:${win.corr.toFixed(2)}`)
    .join('|')
);

const rootRef = ref<HTMLElement | null>(null);

async function replayBarAnimation(): Promise<void> {
  await nextTick();
  animateSyncBars(rootRef.value);
}

onMounted((): void => {
  animateSyncBars(rootRef.value);
});

watch(windowsSignature, (): void => {
  void replayBarAnimation();
});

onUnmounted((): void => {
  killSyncBarTweens(rootRef.value);
});
</script>

<template>
  <span
    v-if="props.variant === 'compact'"
    ref="rootRef"
    class="vo-sync-bars vo-sync-bars--compact"
    role="img"
    :aria-label="ariaLabel"
  >
    <span
      v-for="entry in barEntries"
      :key="entry.slot"
      class="vo-sync-bar__slot"
      :title="entry.title"
    >
      <span class="vo-sync-bar__fill" :class="FILL_TONE_CLASSES[entry.tone]" />
    </span>
  </span>

  <div
    v-else
    ref="rootRef"
    class="vo-sync-bars vo-sync-bars--detailed"
    role="img"
    :aria-label="ariaLabel"
  >
    <div
      v-for="entry in barEntries"
      :key="entry.slot"
      class="vo-sync-win-card"
      :class="CARD_TONE_CLASSES[entry.tone]"
      :title="entry.title"
    >
      <div class="vo-sync-bar__slot vo-sync-bar__slot--detailed" aria-hidden="true">
        <span class="vo-sync-bar__fill" :class="FILL_TONE_CLASSES[entry.tone]" />
      </div>
      <div class="vo-sync-win-card__meta">
        <span class="vo-sync-win-card__slot">
          {{ entry.shortLabel }}
          <span v-if="entry.secText" class="vo-sync-win-card__sec">{{ entry.secText }}</span>
        </span>
        <span class="vo-sync-win-card__lag">{{ entry.lagText }}</span>
        <span class="vo-sync-win-card__corr">{{ entry.corrText }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.vo-sync-bars--compact {
  display: inline-flex;
  align-items: flex-end;
  gap: calc(var(--vo-space-1) / 2);
  border-radius: var(--vo-radius-sm);
  background-color: color-mix(in oklch, var(--vo-bg) 55%, transparent);
  padding-block: calc(var(--vo-space-1) / 2);
  padding-inline: var(--vo-space-1);
  flex-shrink: 0;
}

.vo-sync-bar__slot {
  display: inline-flex;
  align-items: flex-end;
  border-radius: calc(var(--vo-radius-sm) / 2);
  background-color: color-mix(in oklch, var(--vo-border) 32%, transparent);
  inline-size: var(--vo-space-1);
  block-size: calc(var(--vo-space-1) * 3.5);
  overflow: hidden;
}

.vo-sync-bar__slot--detailed {
  inline-size: calc(var(--vo-space-1) * 1.5);
  block-size: calc(var(--vo-space-1) * 6.5);
  flex-shrink: 0;
}

.vo-sync-bar__fill {
  display: block;
  border-radius: calc(var(--vo-radius-sm) / 2);
  inline-size: 100%;
}

.vo-sync-bar__fill--ok {
  background-color: var(--vo-success);
  block-size: 100%;
}

.vo-sync-bar__fill--warn {
  background-color: var(--vo-warning);
  block-size: 62%;
}

.vo-sync-bar__fill--bad {
  background-color: var(--vo-danger);
  block-size: 28%;
}

.vo-sync-bar__fill--none {
  border: 1px dashed var(--vo-border);
  background-color: transparent;
  block-size: 100%;
}

.vo-sync-bars--detailed {
  display: grid;
  gap: var(--vo-space-1);
  grid-template-columns: repeat(5, minmax(0, 1fr));
}

.vo-sync-win-card {
  display: flex;
  align-items: center;
  gap: var(--vo-space-2);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background-color: var(--vo-surface);
  padding-block: var(--vo-space-1);
  padding-inline: var(--vo-space-2);
  min-inline-size: 0;
  font-variant-numeric: tabular-nums;
}

.vo-sync-win-card--ok {
  border-color: color-mix(in oklch, var(--vo-success) 38%, var(--vo-border));
}

.vo-sync-win-card--warn {
  border-color: color-mix(in oklch, var(--vo-warning) 45%, var(--vo-border));
}

.vo-sync-win-card--bad {
  border-color: color-mix(in oklch, var(--vo-danger) 48%, var(--vo-border));
}

.vo-sync-win-card--none {
  border-style: dashed;
}

.vo-sync-win-card__meta {
  display: grid;
  gap: calc(var(--vo-space-1) / 4);
  min-inline-size: 0;
}

.vo-sync-win-card__slot {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-2xs);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.vo-sync-win-card__sec {
  color: var(--vo-text-muted);
}

.vo-sync-win-card__lag {
  color: var(--vo-text);
  font-size: var(--vo-text-xs);
  font-weight: var(--vo-weight-semibold);
}

.vo-sync-win-card__corr {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-2xs);
}

@media (width <= 640px) {
  .vo-sync-bars--detailed {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
