<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import { SUBTITLE_MERGE_MODES } from '../../domain/constants.ts';
import {
  getMinWindowCorrForReport,
  isRepairableClassification,
  isSubtitleSyncReportBlocking,
  isUnverifiableNoReference,
  selectActiveSpanishSubtitle
} from '../../domain/subtitleSync.ts';
import { resolveIncludedInternalSubtitleOrders } from '../../domain/trackSelection.ts';
import type {
  ExternalSubtitleFile,
  MediaProbeSummary,
  SubtitleMergeMode,
  SubtitleSyncReport
} from '../../domain/types.ts';
import {
  animatePanelEnter,
  animatePanelLeave,
  captureFlipState,
  playFlip
} from '../composables/useGsapMotion.ts';
import OverallProgressBar from './OverallProgressBar.vue';
import SubtitleSyncBars from './SubtitleSyncBars.vue';

const props = defineProps<{
  readonly subtitleStreams: MediaProbeSummary['subtitleStreams'];
  readonly externalSubtitles: readonly ExternalSubtitleFile[];
  readonly needsUserPrompt: boolean;
  readonly promptReason?: string;
  readonly subtitleMergeMode: SubtitleMergeMode;
  readonly includedInternalSubtitles: readonly number[];
  readonly externalSubtitleOrder: readonly string[];
  readonly skipAutoSubtitles: boolean;
  readonly ignoreSyncWarning?: boolean;
  readonly manualVerified?: boolean;
  readonly isBulkMode?: boolean;
  readonly syncBusy?: boolean;
  readonly syncProgress?: number;
}>();

const emit = defineEmits<{
  'set-merge-mode': [mode: SubtitleMergeMode];
  'toggle-internal': [streamOrder: number, checked: boolean];
  'deselect-und-internal': [];
  'move-external': [idx: number, delta: -1 | 1];
  'toggle-external': [extPath: string, checked: boolean];
  'toggle-skip-auto-subtitles': [skip: boolean];
  'update:ignore-sync-warning': [ignored: boolean];
  'update:manual-verified': [manualVerified: boolean];
  'recheck-subtitle-sync': [];
  'repair-subtitle-sync': [];
  'delete-subtitle-shadow': [];
}>();

const activeSpaSub = computed<ExternalSubtitleFile | null>(
  () => selectActiveSpanishSubtitle(props.externalSubtitles) ?? null
);

const activeSpaReport = computed<SubtitleSyncReport | null>(
  () => activeSpaSub.value?.syncReport ?? null
);

const activeSpaFileName = computed<string>(() => {
  const rel = activeSpaSub.value?.relativePath ?? activeSpaSub.value?.path ?? '';
  return rel.split(/[\\/]/).at(-1) ?? rel;
});

const isSyncRepairable = computed<boolean>(() =>
  activeSpaReport.value ? isRepairableClassification(activeSpaReport.value.classification) : false
);

interface DisplayExternalSubtitleRow {
  readonly path: string;
  readonly sub: ExternalSubtitleFile;
  readonly included: boolean;
  readonly includedIndex: number;
}

const internalStreamsExpanded = ref(false);
const extSubsListRef = ref<HTMLElement | null>(null);

watch(
  () => props.subtitleStreams,
  (): void => {
    internalStreamsExpanded.value = false;
  }
);

const canCollapseInternalStreams = computed<boolean>(
  () => props.subtitleMergeMode !== 'selected-only' && !props.promptReason
);

const showInternalSubtitles = computed<boolean>(
  () => !canCollapseInternalStreams.value || internalStreamsExpanded.value
);

const includedUndInternalCount = computed<number>(() => {
  const includedSet = new Set(
    resolveIncludedInternalSubtitleOrders(
      props.subtitleStreams,
      props.subtitleMergeMode,
      props.includedInternalSubtitles
    )
  );
  return props.subtitleStreams.filter(
    (sub) => includedSet.has(sub.streamOrder) && sub.language === 'und'
  ).length;
});

const externalSubByPath = computed(() => {
  const map = new Map<string, ExternalSubtitleFile>();
  for (const sub of props.externalSubtitles) {
    map.set(sub.path, sub);
  }
  return map;
});

const displayExternalSubtitles = computed<readonly DisplayExternalSubtitleRow[]>(() => {
  const rows: DisplayExternalSubtitleRow[] = [];
  const includedSet = new Set<string>();

  for (const extPath of props.externalSubtitleOrder) {
    if (includedSet.has(extPath)) {
      continue;
    }
    const sub = externalSubByPath.value.get(extPath);
    if (!sub) {
      continue;
    }
    includedSet.add(extPath);
    rows.push({
      path: extPath,
      sub,
      included: true,
      includedIndex: rows.length
    });
  }

  for (const sub of props.externalSubtitles) {
    if (includedSet.has(sub.path)) {
      continue;
    }
    rows.push({
      path: sub.path,
      sub,
      included: false,
      includedIndex: -1
    });
  }

  return rows;
});

const includedExternalCount = computed<number>(
  () => displayExternalSubtitles.value.filter((row) => row.included).length
);

const externalBadgeLabel = computed<string>(() => {
  const total = displayExternalSubtitles.value.length;
  const included = includedExternalCount.value;
  return included < total
    ? `External: ${String(included)}/${String(total)}`
    : `External: ${String(total)}`;
});

function mergeModeDescription(mode: SubtitleMergeMode): string {
  switch (mode) {
    case 'keep-and-add': {
      return 'Preserves embedded container subtitles and muxes external subtitle files.';
    }
    case 'replace': {
      return 'Replaces embedded subtitles with external subtitle files when available.';
    }
    case 'selected-only': {
      return 'Includes only the embedded and external subtitles you check below.';
    }
  }
}

async function handleMoveExternal(idx: number, delta: -1 | 1): Promise<void> {
  const state = extSubsListRef.value ? captureFlipState('.vo-ext-row', extSubsListRef.value) : null;
  emit('move-external', idx, delta);
  await nextTick();
  playFlip(state);
}
</script>

<template>
  <section class="vo-section">
    <div class="vo-section-head">
      <h3>Subtitle Merge Strategy</h3>
      <div class="vo-sub-counts">
        <span class="vo-badge">Internal: {{ props.subtitleStreams.length }}</span>
        <span class="vo-badge">{{ externalBadgeLabel }}</span>
      </div>
    </div>

    <div v-if="props.needsUserPrompt" class="vo-sub-conflict-banner">
      <div class="vo-sub-conflict-banner__text">
        <strong>⚠ Subtitle Conflict</strong>
        <span>{{
          props.promptReason || 'External and embedded subtitles share the same language and flags.'
        }}</span>
      </div>
      <div class="vo-sub-conflict-banner__actions">
        <button
          id="sub-conflict-keep-btn"
          type="button"
          class="vo-btn vo-sub-ctrl-btn"
          :class="{ 'vo-sub-conflict-btn--active': props.subtitleMergeMode === 'keep-and-add' }"
          @click="emit('set-merge-mode', 'keep-and-add')"
        >
          Keep both
        </button>
        <button
          id="sub-conflict-replace-btn"
          type="button"
          class="vo-btn vo-sub-ctrl-btn"
          :class="{ 'vo-sub-conflict-btn--active': props.subtitleMergeMode === 'replace' }"
          @click="emit('set-merge-mode', 'replace')"
        >
          Replace embedded
        </button>
        <button
          id="sub-conflict-manual-btn"
          type="button"
          class="vo-btn vo-sub-ctrl-btn"
          :class="{ 'vo-sub-conflict-btn--active': props.subtitleMergeMode === 'selected-only' }"
          @click="emit('set-merge-mode', 'selected-only')"
        >
          Pick manually
        </button>
      </div>
    </div>

    <div class="vo-operator-list">
      <div class="vo-operator-row vo-sub-merge-top">
        <div class="vo-merge-row">
          <label for="sub-merge-mode" class="vo-control-label">Merge Mode</label>
          <select
            id="sub-merge-mode"
            class="vo-input vo-merge-select"
            :value="props.subtitleMergeMode"
            @change="
              emit(
                'set-merge-mode',
                ($event.target as HTMLSelectElement).value as SubtitleMergeMode
              )
            "
          >
            <option v-for="mode in SUBTITLE_MERGE_MODES" :key="mode" :value="mode">
              {{ mode }}
            </option>
          </select>
        </div>
        <p class="vo-hint">{{ mergeModeDescription(props.subtitleMergeMode) }}</p>
      </div>

      <div class="vo-operator-row vo-sub-merge-top">
        <label class="vo-control-label">
          <input
            id="sub-skip-auto-download"
            type="checkbox"
            aria-label="Skip automatic Spanish subtitle downloads (hardcoded subtitles)"
            :checked="props.skipAutoSubtitles"
            @change="
              emit('toggle-skip-auto-subtitles', ($event.target as HTMLInputElement).checked)
            "
          />
          <span>Skip automatic Spanish subtitle downloads (hardcoded subtitles)</span>
        </label>
        <p class="vo-hint">
          Prevents future scans from auto-downloading Spanish subtitles and removes any previously
          auto-downloaded subtitle (preserves user-created and manually downloaded files).
        </p>
      </div>

      <div
        v-if="props.subtitleStreams.length > 0 || displayExternalSubtitles.length > 0"
        class="vo-operator-row vo-sub-rail-body"
      >
        <div
          v-if="
            (props.subtitleStreams.length > 0 && canCollapseInternalStreams) ||
            (!props.isBulkMode && includedUndInternalCount > 0)
          "
          class="vo-sub-streams-bar"
        >
          <button
            v-if="props.subtitleStreams.length > 0 && canCollapseInternalStreams"
            id="sub-streams-toggle-btn"
            type="button"
            class="vo-btn vo-sub-toggle vo-sub-ctrl-btn"
            :aria-expanded="showInternalSubtitles"
            @click="internalStreamsExpanded = !internalStreamsExpanded"
          >
            Streams ({{ props.subtitleStreams.length }})
            <span aria-hidden="true">{{ showInternalSubtitles ? '▴' : '▾' }}</span>
          </button>
          <button
            v-if="!props.isBulkMode && includedUndInternalCount > 0"
            id="sub-deselect-und-btn"
            type="button"
            class="vo-btn vo-btn--xs vo-sub-ctrl-btn"
            title="Switch to selected-only and deselect all undetermined (und) embedded subtitles"
            @click="emit('deselect-und-internal')"
          >
            Remove und ({{ includedUndInternalCount }})
          </button>
        </div>

        <Transition :css="false" @enter="animatePanelEnter" @leave="animatePanelLeave">
          <div v-if="props.subtitleStreams.length > 0 && showInternalSubtitles" class="vo-sub-list">
            <label
              v-for="sub in props.subtitleStreams"
              :key="sub.streamOrder"
              :for="`sub-int-${String(sub.streamOrder)}`"
              class="vo-sub-check"
            >
              <input
                v-if="props.subtitleMergeMode === 'selected-only'"
                :id="`sub-int-${String(sub.streamOrder)}`"
                type="checkbox"
                :checked="props.includedInternalSubtitles.includes(sub.streamOrder)"
                :aria-label="`Include internal subtitle stream ${String(sub.streamOrder)}`"
                @change="
                  emit(
                    'toggle-internal',
                    sub.streamOrder,
                    ($event.target as HTMLInputElement).checked
                  )
                "
              />
              <span class="vo-mono vo-sub-meta">
                #{{ sub.streamOrder }} · {{ sub.language }} ({{ sub.codecName }})
                <template v-if="sub.title"> · {{ sub.title }}</template>
              </span>
              <span class="vo-sub-flags">
                <span v-if="sub.isDefault" class="vo-badge vo-badge--ok">default</span>
                <span v-if="sub.isForced" class="vo-badge vo-badge--warn">forced</span>
              </span>
            </label>
          </div>
        </Transition>

        <p v-if="props.isBulkMode && displayExternalSubtitles.length > 0" class="vo-hint">
          External subtitle selection and order apply per individual item and are disabled in bulk
          edit mode.
        </p>

        <div v-if="displayExternalSubtitles.length > 0" ref="extSubsListRef" class="vo-sub-list">
          <div
            v-for="(row, rowIdx) in displayExternalSubtitles"
            :key="row.path"
            class="vo-ext-row"
            :class="{ 'vo-ext-row--excluded': !row.included }"
          >
            <div class="vo-actions vo-ext-actions">
              <label :for="`sub-ext-include-${String(rowIdx)}`" class="vo-ext-check-label">
                <input
                  :id="`sub-ext-include-${String(rowIdx)}`"
                  type="checkbox"
                  :checked="row.included"
                  :disabled="Boolean(props.isBulkMode)"
                  :aria-label="`Include external subtitle ${row.path}`"
                  @change="
                    emit('toggle-external', row.path, ($event.target as HTMLInputElement).checked)
                  "
                />
              </label>
              <button
                :id="`sub-ext-up-${String(rowIdx)}`"
                type="button"
                class="vo-btn vo-btn--xs vo-sub-ctrl-btn"
                :disabled="Boolean(props.isBulkMode) || !row.included || row.includedIndex <= 0"
                title="Move up"
                @click="handleMoveExternal(row.includedIndex, -1)"
              >
                <span aria-hidden="true">↑</span> Up
              </button>
              <button
                :id="`sub-ext-down-${String(rowIdx)}`"
                type="button"
                class="vo-btn vo-btn--xs vo-sub-ctrl-btn"
                :disabled="
                  Boolean(props.isBulkMode) ||
                  !row.included ||
                  row.includedIndex >= includedExternalCount - 1
                "
                title="Move down"
                @click="handleMoveExternal(row.includedIndex, 1)"
              >
                <span aria-hidden="true">↓</span> Down
              </button>
            </div>
            <span class="vo-mono vo-ext-path">
              {{ row.included ? `${String(row.includedIndex + 1)}.` : '—' }}
              <span class="vo-badge vo-mono">{{ row.sub.language }}</span>
              <span
                v-if="activeSpaSub && row.path === activeSpaSub.path"
                class="vo-badge vo-badge--accent vo-mono"
              >
                Sync Target
              </span>
              {{ row.path }}
            </span>
          </div>
        </div>
      </div>

      <div v-if="!props.isBulkMode && activeSpaReport" class="vo-sync-diag vo-mono">
        <div class="vo-sync-diag-head">
          <strong>Sync Diagnostics</strong>
          <span>
            {{ activeSpaReport.classification }} · r={{ activeSpaReport.meanCorr.toFixed(2) }} ·
            {{ activeSpaReport.offsetSec >= 0 ? '+' : ''
            }}{{ activeSpaReport.offsetSec.toFixed(2) }}s (scale
            {{ activeSpaReport.scaleFactor.toFixed(4) }})
          </span>
        </div>
        <div v-if="activeSpaFileName" class="vo-sync-target">Target: {{ activeSpaFileName }}</div>
        <div class="vo-sync-voices">
          <span>
            1st voice ref/sub: {{ activeSpaReport.firstVoiceRefSec?.toFixed(1) ?? '—' }}s /
            {{ activeSpaReport.firstVoiceSubSec?.toFixed(1) ?? '—' }}s
          </span>
          <span>
            Last voice ref/sub: {{ activeSpaReport.lastVoiceRefSec?.toFixed(1) ?? '—' }}s /
            {{ activeSpaReport.lastVoiceSubSec?.toFixed(1) ?? '—' }}s
          </span>
        </div>
        <p v-if="isUnverifiableNoReference(activeSpaReport)" class="vo-hint">
          No embedded subtitle, English sidecar, or clean voice track was available to verify sync.
          Preview with Play and check Manual verified below to allow queue processing.
        </p>
        <SubtitleSyncBars
          v-if="activeSpaReport.windows.length > 0"
          :windows="activeSpaReport.windows"
          variant="detailed"
          :min-window-corr="getMinWindowCorrForReport(activeSpaReport)"
        />
        <label
          v-if="
            !isUnverifiableNoReference(activeSpaReport) &&
            (isSubtitleSyncReportBlocking(activeSpaReport) || activeSpaReport.ignoredByUser)
          "
          class="vo-sync-ignore-toggle"
        >
          <input
            id="sub-sync-ignore-checkbox"
            type="checkbox"
            :checked="Boolean(props.ignoreSyncWarning)"
            @change="
              emit('update:ignore-sync-warning', ($event.target as HTMLInputElement).checked)
            "
          />
          <span>Ignore sync warning (allow queue)</span>
        </label>
        <label
          v-if="
            isUnverifiableNoReference(activeSpaReport) ||
            activeSpaReport.classification === 'LOW_CONFIDENCE' ||
            activeSpaReport.manualVerified
          "
          class="vo-sync-ignore-toggle"
        >
          <input
            id="sub-sync-manual-verified-checkbox"
            type="checkbox"
            :checked="Boolean(props.manualVerified)"
            @change="emit('update:manual-verified', ($event.target as HTMLInputElement).checked)"
          />
          <span>Manual verified (skip future sync checks)</span>
        </label>
        <OverallProgressBar
          v-if="props.syncBusy"
          label="Verifying subtitle sync"
          :percent="props.syncProgress"
          :indeterminate="props.syncProgress === undefined"
          badge-text="SYNC"
          badge-tone="sync"
          variant="stage"
        />
        <div class="vo-sync-diag-actions">
          <button
            id="sub-sync-recheck-btn"
            type="button"
            class="vo-btn vo-btn--xs vo-sync-btn--check"
            :disabled="Boolean(props.syncBusy)"
            @click="emit('recheck-subtitle-sync')"
          >
            <span aria-hidden="true">↻</span>
            {{ props.syncBusy ? 'Checking...' : 'Re-check' }}
          </button>
          <button
            id="sub-sync-repair-btn"
            type="button"
            class="vo-btn vo-btn--xs vo-sync-btn--repair"
            :disabled="Boolean(props.syncBusy) || !isSyncRepairable"
            @click="emit('repair-subtitle-sync')"
          >
            <span aria-hidden="true">⚡</span>
            Repair
          </button>
          <button
            id="sub-sync-delete-btn"
            type="button"
            class="vo-btn vo-btn--xs vo-sync-btn--delete"
            :disabled="Boolean(props.syncBusy)"
            @click="emit('delete-subtitle-shadow')"
          >
            <span aria-hidden="true">🗑</span>
            Delete
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.vo-sub-merge-top {
  display: grid;
  gap: var(--vo-space-1);
}

.vo-sub-rail-body {
  display: grid;
  gap: var(--vo-space-2);
}

.vo-ext-actions {
  flex-shrink: 0;
}

.vo-sync-diag {
  display: grid;
  gap: var(--vo-space-2);
  padding: var(--vo-space-2);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background-color: color-mix(in oklch, var(--vo-surface-elevated) 60%, transparent);
  font-size: var(--vo-text-xs);
  margin-block-start: var(--vo-space-2);
  font-variant-numeric: tabular-nums;
}

.vo-sync-diag-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-sync-voices {
  display: flex;
  flex-wrap: wrap;
  gap: var(--vo-space-2);
  color: var(--vo-text-muted);
}

.vo-sync-diag-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--vo-space-2);
  padding-block-start: var(--vo-space-2);
  border-block-start: 1px solid var(--vo-border);
}

.vo-sub-ctrl-btn {
  background-color: color-mix(in oklch, var(--vo-text) 8%, var(--vo-surface-elevated));
  color: var(--vo-text);
  border-color: color-mix(in oklch, var(--vo-text) 20%, var(--vo-border));
}

.vo-sub-ctrl-btn:hover:not(:disabled) {
  background-color: color-mix(in oklch, var(--vo-text) 14%, var(--vo-surface-elevated));
  border-color: var(--vo-border-highlight);
}

.vo-sync-btn--check {
  background-color: color-mix(in oklch, var(--vo-text) 10%, var(--vo-surface-elevated));
  color: var(--vo-text);
  border-color: color-mix(in oklch, var(--vo-text) 24%, var(--vo-border));
}

.vo-sync-btn--check:hover:not(:disabled) {
  background-color: color-mix(in oklch, var(--vo-text) 16%, var(--vo-surface-elevated));
  border-color: var(--vo-border-highlight);
}

.vo-sync-btn--repair {
  background-color: color-mix(in oklch, var(--vo-accent) 22%, var(--vo-surface));
  color: var(--vo-accent);
  border-color: color-mix(in oklch, var(--vo-accent) 70%, var(--vo-border));
}

.vo-sync-btn--repair:hover:not(:disabled) {
  background-color: color-mix(in oklch, var(--vo-accent) 32%, var(--vo-surface));
  border-color: var(--vo-accent);
}

.vo-sync-btn--delete {
  background-color: color-mix(in oklch, var(--vo-danger) 20%, var(--vo-surface));
  color: var(--vo-danger);
  margin-inline-start: auto;
  border-color: color-mix(in oklch, var(--vo-danger) 60%, var(--vo-border));
}

.vo-sync-btn--delete:hover:not(:disabled) {
  background-color: color-mix(in oklch, var(--vo-danger) 30%, var(--vo-surface));
}

.vo-sub-conflict-banner {
  display: grid;
  gap: var(--vo-space-2);
  padding: var(--vo-space-2) var(--vo-space-3);
  border: 1px solid color-mix(in oklch, var(--vo-danger) 48%, var(--vo-border));
  border-radius: var(--vo-radius-md);
  background-color: color-mix(in oklch, var(--vo-danger) 10%, var(--vo-surface-elevated));
}

.vo-sub-conflict-banner__text {
  display: grid;
  gap: calc(var(--vo-space-1) / 2);
  color: var(--vo-text);
  font-size: var(--vo-text-xs);

  strong {
    color: var(--vo-danger);
  }
}

.vo-sub-conflict-banner__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--vo-space-1);
}

.vo-sub-conflict-btn--active {
  background-color: color-mix(in oklch, var(--vo-accent) 16%, transparent);
  color: var(--vo-text);
  border-color: var(--vo-accent);
}

.vo-merge-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-3);
}

.vo-merge-select {
  min-width: 12rem;
}

.vo-sub-counts {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-sub-streams-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-sub-toggle {
  gap: var(--vo-space-2);
  padding: var(--vo-space-1) var(--vo-space-2);
  font-size: var(--vo-text-xs);
  font-variant-numeric: tabular-nums;
}

.vo-sub-list {
  display: grid;
  gap: var(--vo-space-2);
  max-block-size: 13rem;
  overflow-y: auto;
}

.vo-sub-check,
.vo-ext-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-sub-meta {
  font-size: var(--vo-text-xs);
  flex: 1 1 200px;
  overflow-wrap: anywhere;
}

.vo-sub-flags {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-ext-path {
  font-size: var(--vo-text-xs);
  flex: 1 1 200px;
  overflow-wrap: anywhere;
}

.vo-ext-check-label {
  display: inline-flex;
  align-items: center;
  cursor: pointer;
}

.vo-ext-row--excluded {
  opacity: 0.55;
}

.vo-sync-ignore-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-2);
  color: var(--vo-warning);
  font-size: var(--vo-text-xs);
  cursor: pointer;
}

.vo-sync-target {
  color: var(--vo-accent);
  font-size: var(--vo-text-xs);
  overflow-wrap: anywhere;
}
</style>
