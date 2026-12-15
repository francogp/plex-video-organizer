<script setup lang="ts">
import type { JobStageBadgeKey } from '../../domain/types.ts';

const props = withDefaults(
  defineProps<{
    readonly label: string;
    readonly percent?: number;
    readonly indeterminate?: boolean;
    readonly badgeText?: string;
    readonly badgeTone?: JobStageBadgeKey | 'total';
    readonly variant?: 'stage' | 'total';
  }>(),
  {
    percent: undefined,
    indeterminate: false,
    badgeText: undefined,
    badgeTone: 'total',
    variant: 'total'
  }
);
const STAGE_BADGE_TONE_CLASSES: Readonly<Record<JobStageBadgeKey | 'total', string>> = {
  probe: 'vo-progress__stage-badge--probe',
  meta: 'vo-progress__stage-badge--meta',
  subs: 'vo-progress__stage-badge--subs',
  audio: 'vo-progress__stage-badge--audio',
  sync: 'vo-progress__stage-badge--sync',
  remux: 'vo-progress__stage-badge--remux',
  move: 'vo-progress__stage-badge--move',
  verify: 'vo-progress__stage-badge--verify',
  cleanup: 'vo-progress__stage-badge--cleanup',
  verifier: 'vo-progress__stage-badge--verifier',
  total: 'vo-progress__stage-badge--total'
};

const BAR_TONE_CLASSES: Readonly<Record<JobStageBadgeKey | 'total', string>> = {
  probe: 'vo-progress__bar--probe',
  meta: 'vo-progress__bar--meta',
  subs: 'vo-progress__bar--subs',
  audio: 'vo-progress__bar--audio',
  sync: 'vo-progress__bar--sync',
  remux: 'vo-progress__bar--remux',
  move: 'vo-progress__bar--move',
  verify: 'vo-progress__bar--verify',
  cleanup: 'vo-progress__bar--cleanup',
  verifier: 'vo-progress__bar--verifier',
  total: 'vo-progress__bar--total'
};
</script>

<template>
  <div
    class="vo-progress__overall-row"
    :class="{
      'vo-progress__overall-row--stage': props.variant === 'stage',
      'vo-progress__overall-row--total': props.variant === 'total'
    }"
  >
    <span
      v-if="props.badgeText"
      class="vo-progress__stage-badge vo-mono"
      :class="STAGE_BADGE_TONE_CLASSES[props.badgeTone]"
    >
      {{ props.badgeText }}
    </span>
    <span class="vo-progress__bar-tag vo-mono">{{ props.label }}</span>
    <progress
      v-if="!props.indeterminate && props.percent !== undefined"
      class="vo-progress__bar"
      :class="BAR_TONE_CLASSES[props.badgeTone]"
      :value="props.percent"
      max="100"
      :aria-label="props.label"
    />
    <progress
      v-else
      class="vo-progress__bar"
      :class="BAR_TONE_CLASSES[props.badgeTone]"
      :aria-label="props.label"
    />
  </div>
</template>

<style scoped lang="scss">
.vo-progress__overall-row {
  display: flex;
  align-items: center;
  gap: var(--vo-space-2);
  min-inline-size: 0;

  &--total {
    border-block-start: 1px dashed var(--vo-border);
    padding-block-start: var(--vo-space-2);
    margin-block-start: var(--vo-space-1);
  }

  &--stage {
    border-block-start: 0;
    padding-block-start: 0;
  }
}

.vo-progress__stage-badge {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  border-radius: var(--vo-radius-sm);
  font-size: var(--vo-text-2xs);
  font-weight: var(--vo-weight-semibold);
  line-height: 1.3;
  flex-shrink: 0;
  padding-block: 0.125rem;
  padding-inline: var(--vo-space-2);
  letter-spacing: 0.04em;
  min-inline-size: 5.5ch;

  &--total,
  &--move,
  &--cleanup {
    background-color: color-mix(in oklch, var(--vo-success) 14%, transparent);
    color: var(--vo-success);
  }

  &--sync,
  &--probe,
  &--verifier {
    background-color: color-mix(in oklch, var(--vo-stage-info) 14%, transparent);
    color: var(--vo-stage-info);
  }

  &--meta {
    background-color: color-mix(in oklch, var(--vo-stage-meta) 14%, transparent);
    color: var(--vo-stage-meta);
  }

  &--subs {
    background-color: color-mix(in oklch, var(--vo-stage-subs) 14%, transparent);
    color: var(--vo-stage-subs);
  }

  &--audio,
  &--remux,
  &--verify {
    background-color: color-mix(in oklch, var(--vo-warning) 14%, transparent);
    color: var(--vo-warning);
  }
}

.vo-progress__bar-tag {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
  min-inline-size: 20ch;
  white-space: nowrap;
}

.vo-progress__overall-row--total > .vo-progress__bar-tag {
  color: var(--vo-text);
  font-weight: var(--vo-weight-semibold);
}

.vo-progress__overall-row > .vo-progress__bar {
  flex: 1 1 auto;
  min-inline-size: 0;
}

.vo-progress__overall-row--stage > .vo-progress__bar {
  block-size: 0.375rem;
}

.vo-progress__overall-row--total > .vo-progress__bar {
  block-size: 0.625rem;
}

.vo-progress__bar {
  &--total,
  &--move,
  &--cleanup {
    accent-color: var(--vo-success);
  }

  &--sync,
  &--probe,
  &--verifier {
    accent-color: var(--vo-stage-info);
  }

  &--meta {
    accent-color: var(--vo-stage-meta);
  }

  &--subs {
    accent-color: var(--vo-stage-subs);
  }

  &--audio,
  &--remux,
  &--verify {
    accent-color: var(--vo-warning);
  }
}
</style>
