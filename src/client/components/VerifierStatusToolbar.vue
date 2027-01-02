<script setup lang="ts">
import { computed } from 'vue';

import { OUTPUT_CATEGORIES } from '../../domain/constants.ts';
import type { OutputCategory, VerifierState } from '../../domain/types.ts';
import { animatePanelEnter, animatePanelLeave } from '../composables/useGsapMotion.ts';
import { formatEta } from '../utils/formatters.ts';
import { formatOverallBarLabel } from '../utils/progressDisplay.ts';
import OverallProgressBar from './OverallProgressBar.vue';
import ParallelTasksList from './ParallelTasksList.vue';
import TableResetCount from './table/TableResetCount.vue';
import UiIcon from './UiIcon.vue';

const CATEGORY_LABELS: ReadonlyMap<OutputCategory, string> = new Map([
  ['movies', 'Movies'],
  ['animated-movies', 'Animated Movies'],
  ['tv-shows', 'TV Shows'],
  ['animated-series', 'Animated Series']
]);

function categoryLabel(category: OutputCategory): string {
  return CATEGORY_LABELS.get(category) ?? category;
}

const props = defineProps<{
  state: VerifierState;
  searchQuery: string;
  filterCategory: OutputCategory | 'all';
  filterNonMkvOnly?: boolean;
  canInspectEta?: boolean;
  shownCount: number;
  totalCount: number;
}>();

const emit = defineEmits<{
  'update:searchQuery': [value: string];
  'update:filterCategory': [value: OutputCategory | 'all'];
  'update:filterNonMkvOnly': [value: boolean];
  'dismiss-error': [];
  'reset-columns': [];
  'open-eta-simulation': [];
}>();

const fixSummaryLabel = computed((): string => {
  const res = props.state.lastFixResult;
  if (!res || res.errors.length > 0) {
    return '';
  }
  const parts: string[] = [];
  if ((res.movedToInput ?? 0) > 0) {
    parts.push(`${String(res.movedToInput)} moved to INPUT`);
  }
  if (res.renamedFiles > 0) {
    parts.push(`${String(res.renamedFiles)} files renamed`);
  }
  if (res.renamedDirs > 0) {
    parts.push(`${String(res.renamedDirs)} dirs renamed`);
  }
  return parts.join(' · ');
});

const etaLabel = computed((): string =>
  props.state.progress
    ? formatEta(props.state.progress.etaSeconds, props.state.progress.etaState)
    : ''
);

const overallBarLabel = computed((): string => {
  const progress = props.state.progress;
  return formatOverallBarLabel({
    percent: progress?.percent ?? 0,
    completed: progress?.completed ?? 0,
    total: progress?.total ?? 0,
    stageLabel: progress?.stageLabel,
    fallbackStage: 'Discovering libraries...'
  });
});
</script>

<template>
  <section
    class="vo-status-bar vo-panel"
    :class="{
      'vo-status-bar--busy': props.state.scanning || props.state.fixing,
      'vo-status-bar--error': Boolean(props.state.lastFixResult?.errors.length)
    }"
    aria-live="polite"
  >
    <Transition :css="false" mode="out-in" @enter="animatePanelEnter" @leave="animatePanelLeave">
      <div v-if="props.state.scanning || props.state.fixing" key="busy" class="vo-progress__stack">
        <div class="vo-progress__row">
          <div class="vo-progress__meta vo-mono">
            <template v-if="props.state.progress && props.state.progress.total > 0">
              {{ props.state.fixing ? 'Fixing' : 'Scanning' }} ·
              {{ props.state.progress.completed }}/{{ props.state.progress.total }} ({{
                props.state.progress.percent
              }}%){{ etaLabel ? ` · ${etaLabel}` : ''
              }}{{ props.state.progress.stageLabel ? ` · ${props.state.progress.stageLabel}` : '' }}
            </template>
            <template v-else>
              {{ props.state.fixing ? 'Fixing' : 'Scanning' }} ·
              {{ props.state.progress?.stageLabel || 'Discovering libraries...' }}
            </template>
          </div>
          <button
            id="verifier-status-bar-eta-btn"
            type="button"
            class="vo-btn vo-progress__eta-btn"
            title="View live ETA simulation & slot breakdown"
            @click="emit('open-eta-simulation')"
          >
            <UiIcon name="chart" />
            ETA Plan
          </button>
        </div>
        <ParallelTasksList
          v-if="props.state.progress"
          :tasks="props.state.progress.activeTasks"
          :stage-label="props.state.progress.stageLabel"
        />
        <OverallProgressBar
          v-for="group in props.state.progress?.activeGroups ?? []"
          :key="group.groupId"
          variant="stage"
          :badge-text="group.badgeText"
          :badge-tone="group.badgeKey"
          :label="`${group.label} (${String(group.completedItems)}/${String(group.totalItems)}) · ${String(group.percent)}%`"
          :percent="group.percent"
          :indeterminate="group.totalItems <= 0"
        />
        <OverallProgressBar
          variant="total"
          :badge-text="(props.state.progress?.activeGroups?.length ?? 0) > 0 ? 'TOTAL' : undefined"
          badge-tone="total"
          :label="overallBarLabel"
          :percent="props.state.progress?.percent"
          :indeterminate="
            !props.state.progress ||
            (props.state.progress.total <= 0 &&
              (props.state.progress.activeGroups?.length ?? 0) === 0)
          "
        />
      </div>
      <div
        v-else-if="props.state.lastFixResult?.errors.length"
        key="error"
        class="vo-progress__row"
      >
        <span class="vo-status-bar__error" role="alert">
          {{ props.state.lastFixResult.errors.join('; ') }}
        </span>
        <button type="button" class="vo-btn" @click="emit('dismiss-error')">
          <span aria-hidden="true">✖️</span> Dismiss
        </button>
        <button
          v-if="props.canInspectEta"
          id="verifier-status-bar-eta-error-btn"
          type="button"
          class="vo-btn vo-progress__eta-btn"
          title="Preview live ETA simulation & slot breakdown"
          @click="emit('open-eta-simulation')"
        >
          <UiIcon name="chart" />
          ETA Plan
        </button>
      </div>
      <div v-else-if="fixSummaryLabel" key="fixed" class="vo-progress__row">
        <span class="vo-status-bar__idle vo-mono"> Fixed · {{ fixSummaryLabel }} </span>
        <button type="button" class="vo-btn" @click="emit('dismiss-error')">
          <span aria-hidden="true">✖️</span> Dismiss
        </button>
        <button
          v-if="props.canInspectEta"
          id="verifier-status-bar-eta-fixed-btn"
          type="button"
          class="vo-btn vo-progress__eta-btn"
          title="Preview live ETA simulation & slot breakdown"
          @click="emit('open-eta-simulation')"
        >
          <UiIcon name="chart" />
          ETA Plan
        </button>
      </div>
      <div v-else key="idle" class="vo-progress__row">
        <span class="vo-status-bar__idle vo-mono">
          <template v-if="props.state.summary">
            Ready · {{ props.state.summary.issueCount }} non-compliant folder(s) across
            {{ props.state.summary.librariesScanned }} libraries
          </template>
          <template v-else>Ready · Click Scan Libraries to verify Plex naming compliance</template>
        </span>
        <button
          v-if="props.canInspectEta"
          id="verifier-status-bar-eta-idle-btn"
          type="button"
          class="vo-btn vo-progress__eta-btn"
          title="Preview live ETA simulation & slot breakdown"
          @click="emit('open-eta-simulation')"
        >
          <UiIcon name="chart" />
          ETA Plan
        </button>
      </div>
    </Transition>
  </section>

  <div class="vo-verifier__toolbar vo-panel">
    <div class="vo-verifier__stats">
      <template v-if="props.state.summary">
        <span class="vo-badge">
          Libraries: <strong>{{ props.state.summary.librariesScanned }}</strong>
        </span>
        <span class="vo-badge">
          Root Folders: <strong>{{ props.state.summary.totalRootsAnalyzed }}</strong>
        </span>
        <span class="vo-badge vo-badge--ok">
          Compliant: <strong>{{ props.state.summary.compliantRoots }}</strong>
        </span>
        <span class="vo-badge vo-badge--danger">
          Non-compliant: <strong>{{ props.state.summary.issueCount }}</strong>
        </span>
        <span class="vo-badge">
          Seasons: <strong>{{ props.state.summary.totalSeasonDirsAnalyzed }}</strong>
        </span>
        <span class="vo-badge">
          Files Analyzed: <strong>{{ props.state.summary.totalFilesAnalyzed }}</strong>
        </span>
      </template>
      <span v-else class="vo-muted">
        No library audit run yet. Click Scan Libraries to verify Plex naming compliance.
      </span>
    </div>

    <div class="vo-verifier__controls">
      <input
        id="verifier-search-input"
        :value="props.searchQuery"
        type="search"
        class="vo-input"
        placeholder="Filter by folder or issue..."
        aria-label="Filter non-compliant entries"
        @input="emit('update:searchQuery', ($event.target as HTMLInputElement).value)"
      />
      <select
        id="verifier-library-filter"
        :value="props.filterCategory"
        class="vo-select"
        aria-label="Filter by library"
        @change="
          emit(
            'update:filterCategory',
            ($event.target as HTMLSelectElement).value as OutputCategory | 'all'
          )
        "
      >
        <option value="all">All libraries</option>
        <option v-for="cat in OUTPUT_CATEGORIES" :key="cat" :value="cat">
          {{ categoryLabel(cat) }}
        </option>
      </select>
      <button
        type="button"
        class="vo-btn"
        :class="{ 'vo-btn--primary': Boolean(props.filterNonMkvOnly) }"
        :aria-pressed="Boolean(props.filterNonMkvOnly)"
        @click="emit('update:filterNonMkvOnly', !props.filterNonMkvOnly)"
      >
        Non-MKV only
      </button>
      <TableResetCount
        :shown-count="props.shownCount"
        :total-count="props.totalCount"
        @reset="emit('reset-columns')"
      />
    </div>
  </div>
</template>

<style scoped lang="scss">
.vo-verifier__toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-3);
  padding: var(--vo-space-3);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-md);
  background: var(--vo-surface-gradient);
  box-shadow: var(--vo-shadow-panel);
}

.vo-verifier__stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
  font-size: var(--vo-text-xs);
}

.vo-verifier__controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-muted {
  color: var(--vo-text-muted);
}

.vo-progress__eta-btn {
  flex-shrink: 0;
  margin-inline-start: auto;
}
</style>
