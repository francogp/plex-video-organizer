<script setup lang="ts">
import { computed } from 'vue';

import type {
  EtaSimulationMode,
  EtaSimulationSnapshot,
  EtaSimulatedSlotItem,
  EtaSimulatedStep
} from '../../domain/types.ts';
import { ETA_WORK_TYPE_SHORT_LABELS, formatEtaWorkRate } from '../utils/etaFormatters.ts';
import {
  formatDurationCompact,
  formatFinishClockTime,
  formatLocalTimeWithSeconds
} from '../utils/formatters.ts';
import BaseModalShell from './BaseModalShell.vue';
import EtaRatesSection from './EtaRatesSection.vue';
import EtaSlotScheduleSection from './EtaSlotScheduleSection.vue';
import UiIcon from './UiIcon.vue';

const PERCENT_SCALE = 100;

const MODE_LABELS: Readonly<Record<EtaSimulationMode, string>> = {
  processing: 'Live Job',
  scanning: 'Scanning',
  preview: 'Queue Preview'
};

const props = defineProps<{
  readonly open: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly data: EtaSimulationSnapshot | null;
}>();

const emit = defineEmits<{
  close: [];
  refresh: [];
}>();

const modeBadge = computed<string | undefined>(() =>
  props.data ? MODE_LABELS[props.data.mode] : undefined
);

const hostSubtitle = computed<string | undefined>(() => {
  if (!props.data) {
    return undefined;
  }
  return `host=${props.data.hostKey} · ${String(props.data.workerCount)} worker slot(s)`;
});

const updatedClockLabel = computed<string>(() =>
  props.data ? formatLocalTimeWithSeconds(props.data.generatedAtMs) : ''
);

interface FlatSimulatedItem {
  readonly slotIndex: number;
  readonly item: EtaSimulatedSlotItem;
}

const flatItems = computed<readonly FlatSimulatedItem[]>(() => {
  if (!props.data) {
    return [];
  }
  const rows: FlatSimulatedItem[] = [];
  for (const slot of props.data.slots) {
    for (const item of slot.items) {
      rows.push({ slotIndex: slot.slotIndex, item });
    }
  }
  return rows.toSorted((a, b) => {
    const aActive = a.item.status === 'active' ? 0 : 1;
    const bActive = b.item.status === 'active' ? 0 : 1;
    if (aActive !== bActive) {
      return aActive - bActive;
    }
    return a.slotIndex - b.slotIndex;
  });
});

function formatStepSummary(step: EtaSimulatedStep, isActiveItem: boolean): string {
  const label = ETA_WORK_TYPE_SHORT_LABELS[step.workType];
  if (isActiveItem && step.totalUnits > 0 && step.completedUnits > 0) {
    if (step.remainingUnits <= 0) {
      return `${label} (${String(PERCENT_SCALE)}%)`;
    }
    const pct = Math.min(
      PERCENT_SCALE,
      Math.max(0, Math.round((step.completedUnits / step.totalUnits) * PERCENT_SCALE))
    );
    return `${label} (${String(pct)}%): ${formatDurationCompact(step.remainingSeconds)}`;
  }
  return `${label}: ${formatDurationCompact(step.remainingSeconds)}`;
}
</script>

<template>
  <BaseModalShell
    :open="props.open"
    title="ETA Simulation"
    :badge="modeBadge"
    :subtitle="hostSubtitle"
    max-width="58rem"
    :z-offset="1"
    @close="emit('close')"
  >
    <template #header-meta>
      <span v-if="updatedClockLabel" class="vo-hint vo-mono vo-eta-updated">
        Updated {{ updatedClockLabel }}
      </span>
    </template>

    <template #header-actions>
      <button
        id="eta-sim-refresh-btn"
        type="button"
        class="vo-btn vo-eta-refresh"
        :disabled="props.loading"
        @click="emit('refresh')"
      >
        <UiIcon :name="props.loading ? 'spinner' : 'refresh'" />
        {{ props.loading ? 'Refreshing...' : 'Refresh' }}
      </button>
    </template>

    <div v-if="props.error" class="vo-alert">{{ props.error }}</div>

    <div v-else-if="!props.data && props.loading" class="vo-muted">
      Calculating live queue ETA simulation...
    </div>

    <template v-else-if="props.data">
      <div class="vo-kpi-grid">
        <div class="vo-kpi-card">
          <span class="vo-kpi-label">Estimated Completion</span>
          <strong class="vo-kpi-value vo-mono">
            {{
              props.data.etaSeconds !== undefined
                ? `${props.data.etaState === 'calibrating' ? '~' : ''}${formatDurationCompact(props.data.etaSeconds)}`
                : flatItems.length > 0 || props.data.mode === 'scanning'
                  ? 'Calibrating...'
                  : 'No pending work'
            }}
          </strong>
          <span v-if="props.data.etaSeconds !== undefined" class="vo-hint vo-mono">
            Finish at
            {{ formatFinishClockTime(props.data.etaSeconds, props.data.generatedAtMs) }}
          </span>
        </div>

        <div class="vo-kpi-card">
          <span class="vo-kpi-label">Weighted Progress</span>
          <strong class="vo-kpi-value vo-mono">
            {{ Math.round(props.data.weightedFraction * PERCENT_SCALE) }}%
          </strong>
          <span class="vo-hint">By estimated step duration</span>
        </div>

        <div class="vo-kpi-card">
          <span class="vo-kpi-label">Parallel Slots</span>
          <strong class="vo-kpi-value vo-mono">
            {{ props.data.workerCount }} worker{{ props.data.workerCount === 1 ? '' : 's' }}
          </strong>
          <span class="vo-hint vo-mono">{{ flatItems.length }} pending/active item(s)</span>
        </div>

        <div class="vo-kpi-card">
          <span class="vo-kpi-label">Calibration</span>
          <strong class="vo-kpi-value vo-mono">{{ props.data.etaState }}</strong>
          <span class="vo-hint vo-mono">
            {{ Math.round(props.data.fallbackShare * PERCENT_SCALE) }}% fallback
          </span>
        </div>
      </div>

      <EtaSlotScheduleSection
        v-if="props.data.slots.length > 0 && flatItems.length > 0"
        :slots="props.data.slots"
        :generated-at-ms="props.data.generatedAtMs"
        :mode="props.data.mode"
        :open="props.open"
      />

      <section v-else class="vo-muted">No pending or active items in this simulation.</section>

      <section v-if="flatItems.length > 0" class="vo-section">
        <div class="vo-section-head">
          <h3>Queue Step Breakdown ({{ flatItems.length }})</h3>
        </div>
        <div class="vo-operator-list vo-eta-items-list">
          <div
            v-for="row in flatItems"
            :key="`${String(row.slotIndex)}-${row.item.itemId}`"
            class="vo-operator-row vo-eta-item-row"
            :class="{ 'vo-operator-row--active': row.item.status === 'active' }"
          >
            <div class="vo-eta-item-main">
              <div class="vo-eta-item-head">
                <span
                  class="vo-badge vo-mono"
                  :class="{ 'vo-badge--ok': row.item.status === 'active' }"
                >
                  Slot {{ row.slotIndex + 1 }}{{ row.item.status === 'active' ? ' · Active' : '' }}
                </span>
                <strong class="vo-eta-item-name" :title="row.item.fileName">
                  {{ row.item.fileName }}
                </strong>
              </div>
              <div class="vo-eta-step-chips">
                <span
                  v-for="(step, sIdx) in row.item.steps"
                  :key="`${row.item.itemId}-${step.workType}-${String(sIdx)}`"
                  class="vo-badge vo-mono vo-eta-step-chip"
                  :class="{ 'vo-badge--warn': step.rateSource === 'cold_default' }"
                  :title="`${step.workType} (${step.profile}) · ${formatEtaWorkRate(step.workType, step.rateUsed)} [${step.rateSource}]`"
                >
                  {{ formatStepSummary(step, row.item.status === 'active') }}
                </span>
              </div>
            </div>
            <span class="vo-eta-item-total vo-mono">
              {{ formatDurationCompact(row.item.remainingSeconds) }}
            </span>
          </div>
        </div>
      </section>

      <EtaRatesSection v-if="props.data.rates.length > 0" :rates="props.data.rates" />
    </template>
  </BaseModalShell>
</template>

<style scoped lang="scss">
.vo-eta-updated {
  line-height: 1;
  white-space: nowrap;
}

.vo-eta-refresh {
  flex-shrink: 0;
}

.vo-kpi-grid {
  display: grid;
  gap: var(--vo-space-2);
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.vo-kpi-card {
  display: grid;
  align-content: start;
  gap: calc(var(--vo-space-1) / 2);
  padding: var(--vo-space-2) var(--vo-space-3);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background-color: var(--vo-surface-elevated);
  min-inline-size: 0;
}

@media (width <= 680px) {
  .vo-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (width <= 420px) {
  .vo-kpi-grid {
    grid-template-columns: 1fr;
  }
}

.vo-kpi-label {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-2xs);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.vo-kpi-value {
  font-size: var(--vo-text-sm);
  font-variant-numeric: tabular-nums;
}

.vo-eta-items-list {
  max-block-size: 16rem;
  overflow-y: auto;
}

.vo-eta-item-row {
  display: grid;
  align-items: center;
  gap: var(--vo-space-3);
  grid-template-columns: minmax(0, 1fr) auto;
}

.vo-eta-item-main {
  display: grid;
  gap: var(--vo-space-1);
  min-inline-size: 0;
}

.vo-eta-item-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
  min-inline-size: 0;
}

.vo-eta-item-name {
  font-size: var(--vo-text-xs);
  min-inline-size: 0;
  overflow-wrap: anywhere;
}

.vo-eta-step-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--vo-space-1);
}

.vo-eta-step-chip {
  font-variant-numeric: tabular-nums;
}

.vo-eta-item-total {
  font-size: var(--vo-text-sm);
  font-weight: var(--vo-weight-semibold);
  text-align: end;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
</style>
