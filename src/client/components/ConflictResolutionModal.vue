<script setup lang="ts" generic="TId extends ItemId | VerifierEntryId = ItemId">
import { computed, ref, watch } from 'vue';

import type {
  ConflictComparison,
  ConflictDecision,
  ConflictModalMode,
  DiskSpaceCheck,
  ItemId,
  VerifierEntryId
} from '../../domain/types.ts';
import { formatBytesHuman } from '../utils/formatters.ts';
import AsyncActionButton from './AsyncActionButton.vue';
import BaseModalShell from './BaseModalShell.vue';
import ConflictComparisonCard from './ConflictComparisonCard.vue';
import UiIcon from './UiIcon.vue';

const props = withDefaults(
  defineProps<{
    readonly open: boolean;
    readonly conflicts: readonly ConflictComparison<TId>[];
    readonly title?: string;
    readonly diskSpace?: readonly DiskSpaceCheck[];
    readonly initialResolutions?: Readonly<Partial<Record<TId, ConflictDecision>>>;
    readonly mode?: ConflictModalMode;
    readonly saving?: boolean;
  }>(),
  {
    title: 'Pre-Flight Conflicts',
    mode: 'confirm',
    saving: false
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'save', resolutions: Partial<Record<TId, ConflictDecision>>): void;
  (e: 'confirm', resolutions: Partial<Record<TId, ConflictDecision>>): void;
}>();

const decisions = ref<Partial<Record<TId, ConflictDecision>>>({}) as {
  value: Partial<Record<TId, ConflictDecision>>;
};

watch(
  [() => props.conflicts, () => props.open],
  (): void => {
    const next: Partial<Record<TId, ConflictDecision>> = {};
    const initial = (props.initialResolutions ?? {}) as Readonly<
      Partial<Record<TId, ConflictDecision>>
    >;
    for (const conflict of props.conflicts) {
      const saved = initial[conflict.itemId];
      if (saved === 'overwrite' || saved === 'ignore') {
        next[conflict.itemId] = saved;
      }
    }
    decisions.value = next;
  },
  { immediate: true }
);

function setDecision(itemId: TId, decision: ConflictDecision): void {
  decisions.value = {
    ...decisions.value,
    [itemId]: decision
  };
}

function applyToAll(decision: ConflictDecision): void {
  const next: Partial<Record<TId, ConflictDecision>> = {};
  for (const conflict of props.conflicts) {
    next[conflict.itemId] = decision;
  }
  decisions.value = next;
}

const resolvedCount = computed(
  (): number =>
    props.conflicts.filter(
      (c): boolean =>
        decisions.value[c.itemId] === 'overwrite' || decisions.value[c.itemId] === 'ignore'
    ).length
);

const FULL_PERCENT = 100;
const MIN_VISIBLE_BAR_PERCENT = 1;
const PERCENT_TENTH_SCALE = 1000;
const PERCENT_TENTH_DIVISOR = 10;

function getDiskUsagePercent(disk: DiskSpaceCheck): number {
  if (disk.availableBytes <= 0) {
    return FULL_PERCENT;
  }
  if (disk.requiredBytes <= 0) {
    return 0;
  }
  const raw =
    Math.round((disk.requiredBytes / disk.availableBytes) * PERCENT_TENTH_SCALE) /
    PERCENT_TENTH_DIVISOR;
  return Math.min(FULL_PERCENT, Math.max(MIN_VISIBLE_BAR_PERCENT, raw));
}

const diskSpaceRows = computed(() =>
  (props.diskSpace ?? []).map((disk) => ({
    disk,
    usagePercent: getDiskUsagePercent(disk)
  }))
);

const allResolved = computed((): boolean => resolvedCount.value === props.conflicts.length);
</script>

<template>
  <BaseModalShell
    :open="open"
    :title="title"
    :badge="String(conflicts.length)"
    :z-offset="1"
    :busy="Boolean(props.saving)"
    @close="emit('close')"
  >
    <template #header-meta>
      <span class="vo-conflict-progress vo-mono">
        {{ resolvedCount }}/{{ conflicts.length }} resolved
      </span>
    </template>

    <div v-if="diskSpaceRows.length > 0" class="vo-disk-list vo-operator-list">
      <div
        v-for="{ disk, usagePercent } in diskSpaceRows"
        :key="disk.category"
        class="vo-disk-item vo-operator-row"
        :class="{ 'vo-disk-item--low': !disk.sufficient }"
      >
        <div class="vo-disk-item__head vo-mono">
          <span class="vo-disk-item__category">{{ disk.category }}</span>
          <span class="vo-disk-item__metrics">
            {{ formatBytesHuman(disk.requiredBytes) }} required /
            {{ formatBytesHuman(disk.availableBytes) }} free ({{ usagePercent }}%)
          </span>
        </div>
        <div
          class="vo-disk-bar"
          role="progressbar"
          :aria-valuenow="usagePercent"
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <div
            class="vo-disk-bar__fill"
            :class="{ 'vo-disk-bar__fill--low': !disk.sufficient }"
            :style="{ width: `${usagePercent}%` }"
          />
        </div>
      </div>
    </div>

    <div v-if="conflicts.length > 1" class="vo-conflict-bulk-actions">
      <span class="vo-bulk-label">Apply to all:</span>
      <button
        id="conflict-overwrite-all-btn"
        type="button"
        class="vo-btn"
        @click="applyToAll('overwrite')"
      >
        <span aria-hidden="true">✅</span> Overwrite All
      </button>
      <button
        id="conflict-ignore-all-btn"
        type="button"
        class="vo-btn"
        @click="applyToAll('ignore')"
      >
        <span aria-hidden="true">⏭️</span> Ignore All
      </button>
    </div>

    <div class="vo-conflict-list">
      <ConflictComparisonCard
        v-for="conflict in conflicts"
        :key="conflict.itemId"
        :conflict="conflict"
        :decision="decisions[conflict.itemId]"
        @decide="setDecision(conflict.itemId, $event)"
      />
    </div>

    <template #footer>
      <button
        id="conflict-back-btn"
        type="button"
        class="vo-btn"
        :disabled="Boolean(props.saving)"
        @click="emit('close')"
      >
        <span aria-hidden="true">⬅️</span> Back
      </button>
      <div class="vo-modal-footer-actions">
        <AsyncActionButton
          v-if="mode !== 'confirm'"
          id="conflict-save-btn"
          class="vo-btn"
          :class="{ 'vo-btn--primary': mode === 'save-only' }"
          :disabled="!allResolved"
          :pending="Boolean(props.saving)"
          pending-label="Saving…"
          @click="emit('save', decisions)"
        >
          <span aria-hidden="true">💾</span>
          {{ conflicts.length === 1 ? 'Save Decision' : 'Save Decisions' }}
        </AsyncActionButton>
        <AsyncActionButton
          v-if="mode !== 'save-only'"
          id="conflict-confirm-btn"
          class="vo-btn vo-btn--primary"
          :disabled="!allResolved"
          :pending="Boolean(props.saving)"
          pending-label="Saving…"
          @click="emit('confirm', decisions)"
        >
          <UiIcon name="bolt" />
          {{ mode === 'save-and-confirm' ? 'Confirm & Apply' : 'Confirm & Process' }}
        </AsyncActionButton>
      </div>
    </template>
  </BaseModalShell>
</template>

<style scoped lang="scss">
.vo-conflict-progress {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  font-variant-numeric: tabular-nums;
}

.vo-conflict-bulk-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
  font-size: var(--vo-text-xs);
  margin-top: var(--vo-space-3);
}

.vo-disk-list {
  display: grid;
  gap: var(--vo-space-2);
  margin-block-start: var(--vo-space-3);
}

.vo-disk-item {
  display: grid;
  gap: var(--vo-space-1);
}

.vo-disk-item--low {
  background: color-mix(in oklch, var(--vo-danger) 8%, var(--vo-surface-elevated));
  border-inline-start: 2px solid var(--vo-danger);
}

.vo-disk-item__head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-2);
  font-size: var(--vo-text-xs);
}

.vo-disk-item__category {
  font-weight: var(--vo-weight-semibold);
}

.vo-disk-item__metrics {
  color: var(--vo-text-muted);
}

.vo-disk-bar {
  width: 100%;
  height: var(--vo-space-2);
  border-radius: var(--vo-radius-sm);
  background: color-mix(in oklch, var(--vo-border) 60%, transparent);
  overflow: hidden;
}

.vo-disk-bar__fill {
  height: 100%;
  border-radius: var(--vo-radius-sm);
  background: var(--vo-success);
}

.vo-disk-bar__fill--low {
  background: var(--vo-danger);
}

.vo-bulk-label {
  color: var(--vo-text-muted);
  font-weight: var(--vo-weight-semibold);
}

.vo-conflict-list {
  display: grid;
  gap: var(--vo-space-3);
}

.vo-modal-footer-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--vo-space-2);
}
</style>
