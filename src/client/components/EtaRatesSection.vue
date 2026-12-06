<script setup lang="ts">
import { ref } from 'vue';

import type { EtaRateDiagnostic } from '../../domain/types.ts';
import { animatePanelEnter, animatePanelLeave } from '../composables/useGsapMotion.ts';
import { formatEtaWorkRate } from '../utils/etaFormatters.ts';

const props = defineProps<{
  readonly rates: readonly EtaRateDiagnostic[];
}>();

const ratesExpanded = ref(false);

function formatRateTuple(diag: EtaRateDiagnostic): string {
  return `eff ${formatEtaWorkRate(diag.workType, diag.effectiveRate)} · base ${formatEtaWorkRate(diag.workType, diag.baselineRate)} · live ${formatEtaWorkRate(diag.workType, diag.liveRate)}`;
}
</script>

<template>
  <section class="vo-section">
    <div class="vo-section-head">
      <button
        id="eta-rates-toggle-btn"
        type="button"
        class="vo-btn vo-rates-toggle"
        :aria-expanded="ratesExpanded"
        @click="ratesExpanded = !ratesExpanded"
      >
        Calibrator Rates ({{ props.rates.length }})
        <span aria-hidden="true">{{ ratesExpanded ? '▴' : '▾' }}</span>
      </button>
    </div>

    <Transition :css="false" @enter="animatePanelEnter" @leave="animatePanelLeave">
      <div v-if="ratesExpanded" class="vo-operator-list">
        <div
          v-for="diag in props.rates"
          :key="`${diag.workType}:${diag.profile}`"
          class="vo-operator-row vo-rate-row"
        >
          <div class="vo-rate-identity">
            <span class="vo-mono">{{ diag.workType }}:{{ diag.profile }}</span>
            <span class="vo-badge vo-mono">{{ diag.source }} ({{ diag.sampleCount }})</span>
          </div>
          <span class="vo-hint vo-mono vo-rate-values">{{ formatRateTuple(diag) }}</span>
        </div>
      </div>
    </Transition>
  </section>
</template>

<style scoped lang="scss">
.vo-rates-toggle {
  gap: var(--vo-space-2);
  padding: var(--vo-space-1) var(--vo-space-2);
  font-size: var(--vo-text-xs);
  font-variant-numeric: tabular-nums;
}

.vo-rate-row {
  display: grid;
  align-items: center;
  gap: var(--vo-space-2);
  grid-template-columns: minmax(0, 1fr) auto;
}

.vo-rate-values {
  text-align: end;
  white-space: nowrap;
}

@media (width <= 640px) {
  .vo-rate-row {
    grid-template-columns: minmax(0, 1fr);
  }

  .vo-rate-values {
    text-align: start;
    white-space: normal;
  }
}

.vo-rate-identity {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
  font-size: var(--vo-text-xs);
}
</style>
