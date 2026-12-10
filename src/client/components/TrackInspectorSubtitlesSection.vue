<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import { SUBTITLE_MERGE_MODES } from '../../domain/constants.ts';
import type {
  ExternalSubtitleFile,
  MediaProbeSummary,
  SubtitleMergeMode
} from '../../domain/types.ts';
import {
  animatePanelEnter,
  animatePanelLeave,
  captureFlipState,
  playFlip
} from '../composables/useGsapMotion.ts';

const props = defineProps<{
  readonly subtitleStreams: MediaProbeSummary['subtitleStreams'];
  readonly externalSubtitles: readonly ExternalSubtitleFile[];
  readonly needsUserPrompt: boolean;
  readonly promptReason?: string;
  readonly subtitleMergeMode: SubtitleMergeMode;
  readonly includedInternalSubtitles: readonly number[];
  readonly externalSubtitleOrder: readonly string[];
  readonly skipAutoSubtitles: boolean;
}>();

const emit = defineEmits<{
  'set-merge-mode': [mode: SubtitleMergeMode];
  'toggle-internal': [streamOrder: number, checked: boolean];
  'move-external': [idx: number, delta: -1 | 1];
  'toggle-skip-auto-subtitles': [skip: boolean];
}>();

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

const externalSubByPath = computed(() => {
  const map = new Map<string, ExternalSubtitleFile>();
  for (const sub of props.externalSubtitles) {
    map.set(sub.path, sub);
  }
  return map;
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
      return 'Includes only the embedded subtitles you check below plus external files.';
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
        <span class="vo-badge">External: {{ props.externalSubtitles.length }}</span>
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
          class="vo-btn"
          :class="{ 'vo-sub-conflict-btn--active': props.subtitleMergeMode === 'keep-and-add' }"
          @click="emit('set-merge-mode', 'keep-and-add')"
        >
          Keep both
        </button>
        <button
          id="sub-conflict-replace-btn"
          type="button"
          class="vo-btn"
          :class="{ 'vo-sub-conflict-btn--active': props.subtitleMergeMode === 'replace' }"
          @click="emit('set-merge-mode', 'replace')"
        >
          Replace embedded
        </button>
        <button
          id="sub-conflict-manual-btn"
          type="button"
          class="vo-btn"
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
        v-if="props.subtitleStreams.length > 0 || props.externalSubtitleOrder.length > 0"
        class="vo-operator-row vo-sub-rail-body"
      >
        <div
          v-if="props.subtitleStreams.length > 0 && canCollapseInternalStreams"
          class="vo-sub-streams-bar"
        >
          <button
            id="sub-streams-toggle-btn"
            type="button"
            class="vo-btn vo-sub-toggle"
            :aria-expanded="showInternalSubtitles"
            @click="internalStreamsExpanded = !internalStreamsExpanded"
          >
            Streams ({{ props.subtitleStreams.length }})
            <span aria-hidden="true">{{ showInternalSubtitles ? '▴' : '▾' }}</span>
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

        <div v-if="props.externalSubtitleOrder.length > 0" ref="extSubsListRef" class="vo-sub-list">
          <div
            v-for="(extPath, idx) in props.externalSubtitleOrder"
            :key="extPath"
            class="vo-ext-row"
          >
            <div class="vo-actions vo-ext-actions">
              <button
                :id="`sub-ext-up-${String(idx)}`"
                type="button"
                class="vo-btn vo-btn--xs"
                :disabled="idx === 0"
                title="Move up"
                @click="handleMoveExternal(idx, -1)"
              >
                <span aria-hidden="true">↑</span> Up
              </button>
              <button
                :id="`sub-ext-down-${String(idx)}`"
                type="button"
                class="vo-btn vo-btn--xs"
                :disabled="idx === props.externalSubtitleOrder.length - 1"
                title="Move down"
                @click="handleMoveExternal(idx, 1)"
              >
                <span aria-hidden="true">↓</span> Down
              </button>
            </div>
            <span class="vo-mono vo-ext-path">
              {{ idx + 1 }}.
              <span v-if="externalSubByPath.get(extPath)" class="vo-badge vo-mono">{{
                externalSubByPath.get(extPath)!.language
              }}</span>
              {{ extPath }}
            </span>
          </div>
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
  align-items: center;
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
</style>
