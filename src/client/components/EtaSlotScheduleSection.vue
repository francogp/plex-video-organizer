<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import type { EtaSimulatedSlot, EtaSimulatedSlotItem, EtaWorkType } from '../../domain/types.ts';
import { animateGanttSegments } from '../composables/useGsapMotion.ts';
import { ETA_WORK_TYPE_SHORT_LABELS, formatEtaWorkRate } from '../utils/etaFormatters.ts';
import { formatDurationCompact } from '../utils/formatters.ts';

const PERCENT_SCALE = 100;

const WORK_TYPE_KIND_CLASS: Readonly<Record<EtaWorkType, string>> = {
  loudnorm_p1: 'vo-slot-seg--p1',
  remux_video_transcode: 'vo-slot-seg--p2',
  remux_loudnorm: 'vo-slot-seg--p2',
  remux_peak_gain: 'vo-slot-seg--peak',
  remux_copy: 'vo-slot-seg--peak',
  finalize_io: 'vo-slot-seg--io',
  scan_probe: 'vo-slot-seg--scan',
  volumedetect: 'vo-slot-seg--scan',
  verifier_scan_fs: 'vo-slot-seg--scan',
  verifier_scan_probe: 'vo-slot-seg--scan',
  verifier_fix: 'vo-slot-seg--io'
};

const props = defineProps<{
  readonly slots: readonly EtaSimulatedSlot[];
  readonly generatedAtMs: number;
  readonly open: boolean;
}>();

const slotListRef = ref<HTMLElement | null>(null);

watch(
  () => props.generatedAtMs,
  async (ts) => {
    if (!ts || !props.open) {
      return;
    }
    await nextTick();
    animateGanttSegments(slotListRef.value);
  },
  { immediate: true }
);

const maxSlotSeconds = computed<number>(() => {
  if (props.slots.length === 0) {
    return 1;
  }
  return Math.max(1, ...props.slots.map((s) => s.totalSeconds));
});

interface GanttSegment {
  readonly key: string;
  readonly widthPercent: number;
  readonly kindClass: string;
  readonly tooltip: string;
}

function buildSlotSegments(items: readonly EtaSimulatedSlotItem[]): readonly GanttSegment[] {
  const scale = maxSlotSeconds.value;
  const segments: GanttSegment[] = [];
  for (const item of items) {
    for (let idx = 0; idx < item.steps.length; idx += 1) {
      const step = item.steps[idx]!;
      if (step.remainingSeconds <= 0) {
        continue;
      }
      const label = ETA_WORK_TYPE_SHORT_LABELS[step.workType];
      segments.push({
        key: `${item.itemId}-${step.workType}-${String(idx)}`,
        widthPercent: (step.remainingSeconds / scale) * PERCENT_SCALE,
        kindClass: WORK_TYPE_KIND_CLASS[step.workType],
        tooltip: `${item.fileName} · ${label}: ${formatDurationCompact(step.remainingSeconds)} (${formatEtaWorkRate(step.workType, step.rateUsed)}, ${step.rateSource})`
      });
    }
  }
  return segments;
}
</script>

<template>
  <section class="vo-section">
    <div class="vo-section-head">
      <h3>Slot Schedule (Makespan)</h3>
      <div class="vo-legend">
        <span class="vo-legend-item">
          <span class="vo-legend-swatch vo-slot-seg--p1" /> Pass 1
        </span>
        <span class="vo-legend-item">
          <span class="vo-legend-swatch vo-slot-seg--p2" /> Pass 2
        </span>
        <span class="vo-legend-item">
          <span class="vo-legend-swatch vo-slot-seg--peak" /> Peak / Copy
        </span>
        <span class="vo-legend-item">
          <span class="vo-legend-swatch vo-slot-seg--io" /> Move+Backup
        </span>
      </div>
    </div>

    <div ref="slotListRef" class="vo-slot-list">
      <div v-for="slot in props.slots" :key="slot.slotIndex" class="vo-slot-row">
        <span class="vo-slot-label vo-mono">Slot {{ slot.slotIndex + 1 }}</span>
        <div class="vo-slot-track">
          <div
            v-for="seg in buildSlotSegments(slot.items)"
            :key="seg.key"
            class="vo-slot-seg"
            :class="seg.kindClass"
            :style="{ width: `${seg.widthPercent.toFixed(2)}%` }"
            :title="seg.tooltip"
          />
        </div>
        <span class="vo-slot-total vo-mono">
          {{ formatDurationCompact(slot.totalSeconds) }}
        </span>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.vo-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-3);
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
}

.vo-legend-item {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-legend-swatch {
  display: inline-block;
  border-radius: calc(var(--vo-radius-sm) / 2);
  inline-size: 0.625rem;
  block-size: 0.625rem;
}

.vo-slot-list {
  display: grid;
  gap: var(--vo-space-2);
}

.vo-slot-row {
  display: grid;
  align-items: center;
  gap: var(--vo-space-2);
  grid-template-columns: 3.75rem minmax(0, 1fr) 4.75rem;
}

.vo-slot-label {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
}

.vo-slot-track {
  display: flex;
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background-color: var(--vo-surface-elevated);
  overflow: hidden;
  block-size: 1.125rem;
}

.vo-slot-seg {
  border-inline-end: 1px solid var(--vo-segment-divider);
  block-size: 100%;

  &--p1 {
    background-color: var(--vo-accent);
  }

  &--p2 {
    background-color: var(--vo-warning);
  }

  &--peak {
    background-color: var(--vo-success);
  }

  &--io {
    background-color: color-mix(in oklch, var(--vo-text-muted) 65%, transparent);
  }

  &--scan {
    background-color: var(--vo-accent);
  }
}

.vo-slot-total {
  font-size: var(--vo-text-xs);
  text-align: end;
  font-variant-numeric: tabular-nums;
}
</style>
