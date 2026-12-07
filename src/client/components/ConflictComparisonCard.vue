<script setup lang="ts" generic="TId extends ItemId | VerifierEntryId = ItemId">
import { computed } from 'vue';

import type {
  ConflictComparison,
  ConflictDecision,
  ItemId,
  VerifierEntryId
} from '../../domain/types.ts';
import { formatProbeSpecRows, formatSizeDeltaMb } from '../utils/formatters.ts';

interface ComparisonSideView {
  readonly key: 'incoming' | 'existing';
  readonly title: string;
  readonly cardClass: string;
  readonly badgeText?: string;
  readonly badgeClass?: string;
  readonly subtitle?: string;
  readonly rows: ReturnType<typeof formatProbeSpecRows>;
}

const props = defineProps<{
  readonly conflict: ConflictComparison<TId>;
  readonly decision?: ConflictDecision;
}>();

const emit = defineEmits<{
  decide: [decision: ConflictDecision];
}>();

const sides = computed<readonly ComparisonSideView[]>(() => {
  const incomingSide: ComparisonSideView = {
    key: 'incoming',
    title: 'Incoming',
    cardClass: 'vo-spec-card--incoming',
    ...(props.conflict.existing
      ? {
          badgeText: formatSizeDeltaMb(
            props.conflict.incoming.sizeBytes,
            props.conflict.existing.sizeBytes
          ),
          badgeClass:
            props.conflict.incoming.sizeBytes >= props.conflict.existing.sizeBytes
              ? 'vo-delta-pill vo-mono vo-delta-pill--up'
              : 'vo-delta-pill vo-mono vo-delta-pill--down'
        }
      : {}),
    rows: formatProbeSpecRows(props.conflict.incoming)
  };
  if (!props.conflict.existing) {
    return [incomingSide];
  }
  return [
    incomingSide,
    {
      key: 'existing',
      title: 'Existing',
      cardClass: 'vo-spec-card--existing',
      subtitle: 'At destination',
      rows: formatProbeSpecRows(props.conflict.existing)
    }
  ];
});
</script>

<template>
  <article class="vo-operator-list vo-conflict-item">
    <div class="vo-operator-row vo-path-panel">
      <div v-if="props.conflict.sourceFileName" class="vo-path-row">
        <span class="vo-path-tag vo-path-tag--incoming">Source</span>
        <span class="vo-path-value vo-mono">{{ props.conflict.sourceFileName }}</span>
      </div>
      <div class="vo-path-row">
        <span class="vo-path-tag vo-path-tag--target">Target</span>
        <span class="vo-path-value vo-mono">{{ props.conflict.destinationPath }}</span>
      </div>
      <div
        v-if="
          props.conflict.existingPath &&
          props.conflict.existingPath !== props.conflict.destinationPath
        "
        class="vo-path-row"
      >
        <span class="vo-path-tag vo-path-tag--warn">Existing</span>
        <span class="vo-path-value vo-mono">{{ props.conflict.existingPath }}</span>
      </div>
    </div>

    <div class="vo-compare-grid">
      <section v-for="side in sides" :key="side.key" class="vo-spec-card" :class="side.cardClass">
        <header class="vo-spec-card-header">
          <span class="vo-spec-title">{{ side.title }}</span>
          <span v-if="side.badgeText" :class="side.badgeClass">{{ side.badgeText }}</span>
          <span v-else-if="side.subtitle" class="vo-existing-tag">{{ side.subtitle }}</span>
        </header>
        <dl class="vo-spec-dl">
          <div v-for="row in side.rows" :key="row.label" class="vo-spec-row">
            <dt class="vo-spec-dt">{{ row.label }}</dt>
            <dd class="vo-spec-dd" :class="{ 'vo-mono': row.mono }">{{ row.value }}</dd>
          </div>
        </dl>
      </section>

      <section v-if="!props.conflict.existing" class="vo-spec-card vo-spec-card--existing">
        <header class="vo-spec-card-header">
          <span class="vo-spec-title">Intra-batch collision</span>
        </header>
        <p class="vo-batch-note">Multiple queue items map to the same destination.</p>
      </section>
    </div>

    <div class="vo-operator-row vo-decision-bar">
      <span class="vo-decision-label">Resolution</span>
      <div class="vo-decision-group" role="group" aria-label="Conflict resolution decision">
        <button
          :id="`conflict-overwrite-${String(props.conflict.itemId)}`"
          type="button"
          class="vo-decision-btn vo-decision-btn--overwrite"
          :class="{ 'is-active': props.decision === 'overwrite' }"
          :aria-pressed="props.decision === 'overwrite'"
          data-decision="overwrite"
          @click="emit('decide', 'overwrite')"
        >
          Overwrite destination
        </button>
        <button
          :id="`conflict-ignore-${String(props.conflict.itemId)}`"
          type="button"
          class="vo-decision-btn vo-decision-btn--ignore"
          :class="{ 'is-active': props.decision === 'ignore' }"
          :aria-pressed="props.decision === 'ignore'"
          data-decision="ignore"
          @click="emit('decide', 'ignore')"
        >
          Ignore (keep existing)
        </button>
      </div>
    </div>
  </article>
</template>

<style scoped lang="scss">
.vo-conflict-item {
  gap: 0;
}

.vo-path-panel {
  display: grid;
  gap: var(--vo-space-1);
}

.vo-path-row {
  display: grid;
  align-items: baseline;
  gap: var(--vo-space-2);
  grid-template-columns: auto minmax(0, 1fr);
}

.vo-path-tag {
  padding: var(--vo-space-1) var(--vo-space-2);
  border-radius: var(--vo-radius-sm);
  font-size: var(--vo-text-xs);
  font-weight: var(--vo-weight-semibold);
  text-align: center;
}

.vo-path-tag--incoming {
  background-color: color-mix(in oklch, var(--vo-accent) 16%, transparent);
  color: var(--vo-accent);
}

.vo-path-tag--target {
  background-color: color-mix(in oklch, var(--vo-warning) 16%, transparent);
  color: var(--vo-warning);
}

.vo-path-tag--warn {
  background-color: color-mix(in oklch, var(--vo-danger) 16%, transparent);
  color: var(--vo-danger);
}

.vo-path-value {
  color: var(--vo-text);
  font-size: var(--vo-text-xs);
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.vo-compare-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr));
  border-block-start: 1px solid var(--vo-border);
}

.vo-spec-card {
  display: grid;
  align-content: start;
  gap: var(--vo-space-2);
  padding: var(--vo-space-2) var(--vo-space-3);
  background-color: var(--vo-surface);

  & + & {
    border-inline-start: 1px solid var(--vo-border);
  }
}

.vo-spec-card--incoming {
  border-top: 2px solid var(--vo-accent);
}

.vo-spec-card--existing {
  border-top: 2px solid var(--vo-warning);
}

.vo-spec-card-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-spec-title {
  color: var(--vo-text);
  font-size: var(--vo-text-sm);
  font-weight: var(--vo-weight-semibold);
}

.vo-delta-pill {
  padding: var(--vo-space-1) var(--vo-space-2);
  border-radius: var(--vo-radius-pill);
  font-size: var(--vo-text-xs);
  font-variant-numeric: tabular-nums;
}

.vo-delta-pill--up {
  background-color: color-mix(in oklch, var(--vo-success) 16%, transparent);
  color: var(--vo-success);
}

.vo-delta-pill--down {
  background-color: color-mix(in oklch, var(--vo-warning) 16%, transparent);
  color: var(--vo-warning);
}

.vo-existing-tag {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
}

.vo-spec-dl {
  display: grid;
  margin: 0;
}

.vo-spec-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: var(--vo-space-3);
  padding: var(--vo-space-1) 0;
  border-top: 1px solid color-mix(in oklch, var(--vo-border) 55%, transparent);
}

.vo-spec-dt {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  white-space: nowrap;
}

.vo-spec-dd {
  margin: 0;
  color: var(--vo-text);
  font-size: var(--vo-text-xs);
  text-align: right;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.vo-batch-note {
  margin: 0;
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
}

.vo-decision-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-2);
  background-color: var(--vo-surface-elevated);
}

.vo-decision-label {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  font-weight: var(--vo-weight-semibold);
}

.vo-decision-group {
  display: flex;
  flex-wrap: wrap;
  gap: var(--vo-space-2);
}

.vo-decision-btn {
  padding: var(--vo-space-1) var(--vo-space-3);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background-color: var(--vo-surface);
  color: var(--vo-text);
  font-size: var(--vo-text-xs);
  font-weight: var(--vo-weight-semibold);
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease,
    color 0.15s ease;
  cursor: pointer;

  &:hover {
    border-color: var(--vo-border-highlight);
  }
}

@media (prefers-reduced-motion: reduce) {
  .vo-decision-btn {
    transition: none;
  }
}

.vo-decision-btn--overwrite.is-active {
  background-color: color-mix(in oklch, var(--vo-warning) 18%, var(--vo-surface));
  color: var(--vo-warning);
  border-color: var(--vo-warning);
}

.vo-decision-btn--ignore.is-active {
  background-color: color-mix(in oklch, var(--vo-accent) 18%, var(--vo-surface));
  color: var(--vo-accent);
  border-color: var(--vo-accent);
}
</style>
