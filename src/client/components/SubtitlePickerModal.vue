<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import type {
  ScannedItem,
  SubtitleCandidate,
  SubtitleProviderId,
  SubtitleProviderQuotaInfo,
  SubtitleProviderSearchSummary,
  SubtitleProviderStatus
} from '../../domain/types.ts';
import { animateStaggerList } from '../composables/useGsapMotion.ts';
import type { SubtitlePickerViewState } from '../composables/useOrganizerWorkflow.ts';
import BaseModalShell from './BaseModalShell.vue';
import SubtitleProviderDock, { type SubtitleProviderDockItem } from './SubtitleProviderDock.vue';
import SubtitleProviderLogo from './SubtitleProviderLogo.vue';
import UiIcon from './UiIcon.vue';

const props = defineProps<{
  readonly picker: SubtitlePickerViewState | null;
  readonly item: ScannedItem | null;
  readonly subtitleProviders?: readonly SubtitleProviderQuotaInfo[];
  readonly findingBest?: boolean;
}>();

const emit = defineEmits<{
  close: [];
  download: [item: ScannedItem, candidate: SubtitleCandidate];
  'find-best': [item: ScannedItem];
}>();

const filterQuery = ref('');
const selectedProvider = ref<SubtitleProviderId | null>(null);
const listRef = ref<HTMLElement | null>(null);

const providerMetaMap = computed<ReadonlyMap<SubtitleProviderId, SubtitleProviderQuotaInfo>>(
  () => new Map((props.subtitleProviders ?? []).map((p) => [p.provider, p]))
);

function getProviderStatus(provider: SubtitleProviderId): SubtitleProviderStatus {
  return providerMetaMap.value.get(provider)?.status ?? 'ready';
}

function formatSummaryBadgeValue(summary: SubtitleProviderSearchSummary): string {
  switch (summary.outcome) {
    case 'unsupported':
      return 'N/A';
    case 'skipped':
      return 'OFF';
    case 'error':
      return '!';
    case 'ok':
      return String(summary.count);
  }
}

const providerSummaries = computed<readonly SubtitleProviderSearchSummary[]>(
  () => props.picker?.providerSummaries ?? []
);

const matchedServerCount = computed<number>(
  () => providerSummaries.value.filter((s) => s.count > 0).length
);

const summaryDockItems = computed<readonly SubtitleProviderDockItem[]>(() =>
  providerSummaries.value.map((summary) => {
    const meta = providerMetaMap.value.get(summary.provider);
    const label = meta?.displayName ?? summary.provider;
    const status = meta?.status ?? (summary.outcome === 'skipped' ? 'disabled' : 'ready');
    const detail = summary.detail ?? `${String(summary.count)} results`;
    return {
      provider: summary.provider,
      status,
      cooldownKind: meta?.cooldownKind ?? null,
      value: formatSummaryBadgeValue(summary),
      title: `${label} — ${detail}`,
      active: selectedProvider.value === summary.provider,
      clickable: summary.count > 0
    };
  })
);

function toggleProviderFilter(provider: SubtitleProviderId): void {
  selectedProvider.value = selectedProvider.value === provider ? null : provider;
}

const filteredCandidates = computed((): readonly SubtitleCandidate[] => {
  const sorted = (props.picker?.candidates ?? []).toSorted(
    (a, b) => Number(b.hashMatch) - Number(a.hashMatch) || b.score - a.score
  );
  const byProvider = selectedProvider.value
    ? sorted.filter((cand) => cand.provider === selectedProvider.value)
    : sorted;
  const q = filterQuery.value.trim().toLowerCase();
  if (!q) {
    return byProvider;
  }
  return byProvider.filter(
    (cand) =>
      cand.releaseName.toLowerCase().includes(q) ||
      cand.provider.toLowerCase().includes(q) ||
      cand.variant.toLowerCase().includes(q)
  );
});

watch(
  () => props.picker?.itemId,
  () => {
    filterQuery.value = '';
    selectedProvider.value = null;
  }
);

watch(
  () => filteredCandidates.value.length,
  async (len) => {
    if (len === 0) {
      return;
    }
    await nextTick();
    animateStaggerList(listRef.value, '.vo-subtitle-picker__row');
  },
  { immediate: true }
);
</script>

<template>
  <BaseModalShell
    :open="Boolean(props.picker && props.item)"
    title="Spanish Subtitles"
    :subtitle="props.item?.fileName"
    aria-label="Spanish Subtitle Candidates"
    close-aria-label="Close subtitle picker"
    :z-offset="1"
    @close="emit('close')"
  >
    <div v-if="props.picker?.loading" class="vo-subtitle-picker__status vo-mono">
      Searching subtitle providers...
    </div>
    <div v-else-if="props.picker?.error" class="vo-subtitle-picker__error vo-mono">
      {{ props.picker.error }}
    </div>
    <template v-else-if="props.picker && props.item">
      <div v-if="providerSummaries.length > 0" class="vo-subtitle-picker__summary-bar">
        <div class="vo-subtitle-picker__summary-chips">
          <button
            id="subtitle-picker-filter-all"
            type="button"
            class="vo-subtitle-picker__all-btn vo-mono"
            :data-active="selectedProvider === null"
            :aria-pressed="selectedProvider === null"
            @click="selectedProvider = null"
          >
            All ({{ props.picker.candidates.length }})
          </button>
          <SubtitleProviderDock
            :items="summaryDockItems"
            :interactive="true"
            id-prefix="subtitle-picker-prov"
            aria-label="Results per subtitle provider"
            @select="toggleProviderFilter"
          />
        </div>
        <span class="vo-mono vo-subtitle-picker__servers">
          {{ matchedServerCount }}/{{ providerSummaries.length }} servers
        </span>
      </div>

      <div class="vo-subtitle-picker__toolbar">
        <label for="vo-subtitle-filter" class="vo-sr-only">Filter subtitle candidates</label>
        <input
          id="vo-subtitle-filter"
          v-model="filterQuery"
          type="search"
          class="vo-input vo-subtitle-picker__search"
          placeholder="Filter release, provider, or variant..."
        />
        <span class="vo-mono vo-subtitle-picker__count">
          {{ filteredCandidates.length }} / {{ props.picker.candidates.length }}
        </span>
      </div>
      <div class="vo-subtitle-picker__find-best-bar">
        <span class="vo-mono vo-subtitle-picker__find-best-hint">
          Keyless providers first · max 8 candidates
        </span>
        <button
          id="subtitle-picker-find-best-btn"
          type="button"
          class="vo-btn vo-btn--primary"
          :disabled="Boolean(props.findingBest) || filteredCandidates.length === 0"
          @click="emit('find-best', props.item)"
        >
          {{
            props.findingBest
              ? 'Analyzing candidates...'
              : 'Download and analyze until finding the best subtitle'
          }}
        </button>
      </div>

      <div v-if="filteredCandidates.length === 0" class="vo-subtitle-picker__empty vo-mono">
        No Spanish subtitles found.
      </div>
      <div v-else ref="listRef" class="vo-subtitle-picker__list vo-operator-list">
        <div
          v-for="(cand, idx) in filteredCandidates"
          :key="cand.id"
          class="vo-subtitle-picker__row vo-operator-row"
          :class="{ 'vo-operator-row--active': cand.hashMatch || idx === 0 }"
        >
          <button
            :id="`subtitle-picker-dl-${cand.id}`"
            type="button"
            class="vo-btn vo-subtitle-picker__dl"
            :class="{ 'vo-btn--primary': cand.hashMatch || idx === 0 }"
            :disabled="props.picker.downloadingId === cand.id"
            @click="emit('download', props.item, cand)"
          >
            <UiIcon :name="props.picker.downloadingId === cand.id ? 'spinner' : 'download'" />
            {{ props.picker.downloadingId === cand.id ? 'Downloading' : 'Download' }}
          </button>
          <div class="vo-subtitle-picker__info">
            <div class="vo-subtitle-picker__release vo-mono" :title="cand.releaseName">
              {{ cand.releaseName }}
            </div>
            <div class="vo-subtitle-picker__meta vo-mono">
              <span class="vo-badge" :class="cand.hashMatch ? 'vo-badge--ok' : 'vo-badge--neutral'">
                {{ cand.hashMatch ? 'Hash match' : cand.variant }}
              </span>
              <span class="vo-subtitle-picker__provider">
                <SubtitleProviderLogo
                  :provider="cand.provider"
                  :status="getProviderStatus(cand.provider)"
                  size="sm"
                  :show-dot="false"
                />
                <span>{{ cand.provider }}</span>
              </span>
              <span
                v-if="getProviderStatus(cand.provider) === 'exhausted'"
                class="vo-badge vo-badge--danger"
              >
                Quota 0
              </span>
              <span v-if="cand.downloadCount !== undefined">{{ cand.downloadCount }} dl</span>
              <span class="vo-subtitle-picker__score">score {{ cand.score }}</span>
            </div>
          </div>
        </div>
      </div>
    </template>
  </BaseModalShell>
</template>

<style scoped lang="scss">
.vo-subtitle-picker__find-best-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-2);
  padding: var(--vo-space-2);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background-color: color-mix(in oklch, var(--vo-surface-elevated) 60%, transparent);
}

.vo-subtitle-picker__find-best-hint {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
}

.vo-subtitle-picker__status {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
}

.vo-subtitle-picker__error {
  color: var(--vo-danger);
  font-size: var(--vo-text-xs);
}

.vo-subtitle-picker__summary-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-2);
  padding-block-end: var(--vo-space-2);
  border-block-end: 1px solid var(--vo-border);
}

.vo-subtitle-picker__summary-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-subtitle-picker__all-btn {
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background: var(--vo-surface);
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  padding-inline: var(--vo-space-2);
  padding-block: 3px;
  cursor: pointer;

  &[data-active='true'] {
    background: color-mix(in oklch, var(--vo-accent) 16%, var(--vo-surface));
    color: var(--vo-text);
    border-color: var(--vo-accent);
  }
}

.vo-subtitle-picker__servers {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.vo-subtitle-picker__empty {
  color: var(--vo-danger);
  font-size: var(--vo-text-xs);
}

.vo-subtitle-picker__toolbar {
  display: flex;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-subtitle-picker__search {
  flex: 1;
}

.vo-subtitle-picker__count {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.vo-subtitle-picker__list {
  max-block-size: 58dvh;
  overflow: hidden auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}

.vo-subtitle-picker__row {
  display: grid;
  align-items: center;
  gap: var(--vo-space-3);
  grid-template-columns: 7.25rem minmax(0, 1fr);
  min-inline-size: 0;

  @media (width <= 600px) {
    gap: var(--vo-space-2);
    grid-template-columns: minmax(0, 1fr);
  }
}

.vo-subtitle-picker__info {
  display: flex;
  flex-direction: column;
  gap: calc(var(--vo-space-1) / 2);
  min-inline-size: 0;
  overflow: hidden;
}

.vo-subtitle-picker__release {
  font-size: var(--vo-text-xs);
  font-weight: var(--vo-weight-medium);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;

  @media (width <= 600px) {
    white-space: normal;
    overflow-wrap: anywhere;
  }
}

.vo-subtitle-picker__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
  color: var(--vo-text-muted);
  font-size: var(--vo-text-2xs);
  font-variant-numeric: tabular-nums;
}

.vo-subtitle-picker__score {
  color: var(--vo-success);
  font-weight: var(--vo-weight-medium);
}

.vo-subtitle-picker__provider {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-subtitle-picker__dl {
  justify-content: center;
  inline-size: 100%;

  @media (width <= 600px) {
    order: 2;
  }
}
</style>
