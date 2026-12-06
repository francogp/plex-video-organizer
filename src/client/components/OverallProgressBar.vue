<script setup lang="ts">
import { animatePanelEnter, animatePanelLeave } from '../composables/useGsapMotion.ts';

const props = withDefaults(
  defineProps<{
    readonly label: string;
    readonly percent?: number;
    readonly indeterminate?: boolean;
  }>(),
  {
    percent: undefined,
    indeterminate: false
  }
);
</script>

<template>
  <Transition appear :css="false" @enter="animatePanelEnter" @leave="animatePanelLeave">
    <div class="vo-progress__overall-row">
      <span class="vo-progress__bar-tag vo-mono">{{ props.label }}</span>
      <progress
        v-if="!props.indeterminate && props.percent !== undefined"
        class="vo-progress__bar"
        :value="props.percent"
        max="100"
        :aria-label="props.label"
      />
      <progress v-else class="vo-progress__bar" :aria-label="props.label" />
    </div>
  </Transition>
</template>

<style scoped lang="scss">
.vo-progress__overall-row {
  display: flex;
  align-items: center;
  gap: var(--vo-space-2);
  border-block-start: 1px solid var(--vo-border);
  min-inline-size: 0;
  padding-block-start: var(--vo-space-2);
}

.vo-progress__bar-tag {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
  min-inline-size: 20ch;
  white-space: nowrap;
}

.vo-progress__overall-row > .vo-progress__bar {
  flex: 1 1 auto;
  min-inline-size: 0;
}
</style>
