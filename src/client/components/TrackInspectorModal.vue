<script setup lang="ts">
import { computed, ref, toRaw, watch } from 'vue';

import {
  ensureValidAudioTrackSelection,
  hasUnresolvedUndeterminedAudio,
  resolveIncludedInternalSubtitleOrders
} from '../../domain/trackSelection.ts';
import {
  asIso639_2Code,
  type ScannedItem,
  type SubtitleMergeMode,
  type TrackSelection
} from '../../domain/types.ts';
import BaseModalShell from './BaseModalShell.vue';
import TrackInspectorAudioSection from './TrackInspectorAudioSection.vue';
import TrackInspectorSubtitlesSection from './TrackInspectorSubtitlesSection.vue';

const props = defineProps<{
  readonly item: ScannedItem | null;
  readonly bulkCount?: number;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'save', selection: TrackSelection, applySeries: boolean): void;
}>();

const draft = ref<TrackSelection | null>(null);
const applyToSeries = ref(false);
const isBulkMode = computed<boolean>(() => (props.bulkCount ?? 0) > 1);
const includedAudioCount = computed(
  (): number => draft.value?.audioTracks.filter((t) => t.include).length ?? 0
);
const draftHasUndeterminedAudio = computed<boolean>(() =>
  Boolean(draft.value && hasUnresolvedUndeterminedAudio({ trackSelection: draft.value }))
);

watch(
  () => props.item,
  (next): void => {
    draft.value = next ? structuredClone(toRaw(next.trackSelection)) : null;
    applyToSeries.value = false;
  },
  { immediate: true }
);

function updateAudioLang(idx: number, raw: string): void {
  if (!draft.value) {
    return;
  }
  const clean = raw.trim().toLowerCase();
  if (!/^[a-z]{3}$/.test(clean) || clean === 'und') {
    return;
  }
  const nextTracks = draft.value.audioTracks.map((t, i) =>
    i === idx ? { ...t, language: asIso639_2Code(clean) } : t
  );
  draft.value = { ...draft.value, audioTracks: nextTracks };
}

function toggleAudioInclude(idx: number): void {
  if (!draft.value) {
    return;
  }
  const current = draft.value.audioTracks[idx];
  if (!current || (current.include && includedAudioCount.value <= 1)) {
    return;
  }
  const nextTracks = ensureValidAudioTrackSelection(
    draft.value.audioTracks.map((t, i) => (i === idx ? { ...t, include: !current.include } : t))
  );
  draft.value = { ...draft.value, audioTracks: nextTracks };
}

function setDefaultAudio(idx: number): void {
  if (!draft.value) {
    return;
  }
  const nextTracks = draft.value.audioTracks.map((t, i) => ({
    ...t,
    isDefault: i === idx
  }));
  draft.value = { ...draft.value, audioTracks: nextTracks };
}

function setMergeMode(mode: SubtitleMergeMode): void {
  if (!draft.value) {
    return;
  }
  draft.value = { ...draft.value, subtitleMergeMode: mode, needsUserPrompt: false };
}

function setSkipAutoSubtitles(skip: boolean): void {
  if (!draft.value) {
    return;
  }
  draft.value = { ...draft.value, skipAutoSubtitles: skip };
}

function toggleInternalSubtitle(streamOrder: number, checked: boolean): void {
  if (!draft.value) {
    return;
  }
  const current = new Set(draft.value.includedInternalSubtitles);
  if (checked) {
    current.add(streamOrder);
  } else {
    current.delete(streamOrder);
  }
  draft.value = {
    ...draft.value,
    includedInternalSubtitles: [...current].toSorted((a, b): number => a - b)
  };
}

function deselectUndInternalSubtitles(): void {
  if (!draft.value || !props.item) {
    return;
  }
  const currentlyIncluded = new Set(
    resolveIncludedInternalSubtitleOrders(
      props.item.probe.subtitleStreams,
      draft.value.subtitleMergeMode,
      draft.value.includedInternalSubtitles
    )
  );
  const nextIncluded = props.item.probe.subtitleStreams
    .filter((sub) => currentlyIncluded.has(sub.streamOrder) && sub.language !== 'und')
    .map((sub) => sub.streamOrder)
    .toSorted((a, b): number => a - b);
  draft.value = {
    ...draft.value,
    subtitleMergeMode: 'selected-only',
    includedInternalSubtitles: nextIncluded,
    needsUserPrompt: false
  };
}

function moveExternalSubtitle(idx: number, delta: -1 | 1): void {
  if (!draft.value) {
    return;
  }
  const nextIdx = idx + delta;
  const list = [...draft.value.externalSubtitleOrder];
  if (idx < 0 || idx >= list.length || nextIdx < 0 || nextIdx >= list.length) {
    return;
  }
  const current = list[idx]!;
  list[idx] = list[nextIdx]!;
  list[nextIdx] = current;
  draft.value = { ...draft.value, externalSubtitleOrder: list };
}

function toggleExternalSubtitle(extPath: string, checked: boolean): void {
  if (!draft.value) {
    return;
  }
  const current = draft.value.externalSubtitleOrder;
  const nextOrder = checked
    ? current.includes(extPath)
      ? current
      : [...current, extPath]
    : current.filter((p): boolean => p !== extPath);
  draft.value = { ...draft.value, externalSubtitleOrder: nextOrder };
}

function handleSave(): void {
  if (!draft.value || !props.item) {
    return;
  }
  const origAudio = props.item.trackSelection.audioTracks;
  const nextAudio = draft.value.audioTracks;
  const hasAudioChanges =
    origAudio.length !== nextAudio.length ||
    nextAudio.some((track, idx) => {
      const prev = origAudio[idx];
      return (
        !prev ||
        prev.include !== track.include ||
        prev.language !== track.language ||
        prev.isDefault !== track.isDefault
      );
    });
  emit(
    'save',
    {
      ...draft.value,
      needsUserPrompt: false,
      audioFilterCustomized: Boolean(
        props.item.trackSelection.audioFilterCustomized || hasAudioChanges
      ),
      skipAutoSubtitles: Boolean(draft.value.skipAutoSubtitles)
    },
    applyToSeries.value
  );
}
</script>

<template>
  <BaseModalShell
    :open="Boolean(item && draft)"
    title="Track Inspector"
    :badge="item?.mediaKind === 'tv' ? 'Series' : 'Movie'"
    :subtitle="
      item
        ? isBulkMode
          ? `Template: ${item.fileName} (audio tracks, subtitle merge mode, and auto-subtitle preference apply to all selected)`
          : item.fileName
        : undefined
    "
    :z-offset="1"
    :track-bulk-mutations="true"
    @close="emit('close')"
  >
    <template v-if="isBulkMode" #header-meta>
      <span class="vo-badge">Applying to {{ bulkCount }} selected items</span>
    </template>

    <template v-if="item && draft">
      <div v-if="draftHasUndeterminedAudio" class="vo-alert">
        Audio language is undetermined (und). Select a valid language from the list to allow
        processing.
      </div>
      <div v-if="draft.promptReason" class="vo-alert vo-alert--warn">
        {{ draft.promptReason }}
      </div>

      <TrackInspectorAudioSection
        :audio-streams="item.probe.audioStreams"
        :audio-tracks="draft.audioTracks"
        :included-audio-count="includedAudioCount"
        @update-lang="updateAudioLang"
        @set-default="setDefaultAudio"
        @toggle-include="toggleAudioInclude"
      />

      <TrackInspectorSubtitlesSection
        :subtitle-streams="item.probe.subtitleStreams"
        :external-subtitles="item.externalSubtitles"
        :needs-user-prompt="item.trackSelection.needsUserPrompt"
        :prompt-reason="item.trackSelection.promptReason"
        :subtitle-merge-mode="draft.subtitleMergeMode"
        :included-internal-subtitles="draft.includedInternalSubtitles"
        :external-subtitle-order="draft.externalSubtitleOrder"
        :skip-auto-subtitles="Boolean(draft.skipAutoSubtitles)"
        :is-bulk-mode="isBulkMode"
        @set-merge-mode="setMergeMode"
        @toggle-internal="toggleInternalSubtitle"
        @deselect-und-internal="deselectUndInternalSubtitles"
        @move-external="moveExternalSubtitle"
        @toggle-external="toggleExternalSubtitle"
        @toggle-skip-auto-subtitles="setSkipAutoSubtitles"
      />
    </template>

    <template v-if="item && draft" #footer>
      <label v-if="item.mediaKind === 'tv' && !isBulkMode" class="vo-series-check">
        <input
          id="apply-series"
          v-model="applyToSeries"
          type="checkbox"
          aria-label="Apply track setup to entire series"
        />
        Apply track setup to entire series
      </label>
      <div class="vo-actions vo-inspector-actions">
        <button id="track-inspector-cancel-btn" type="button" class="vo-btn" @click="emit('close')">
          <span aria-hidden="true">✖️</span> Cancel
        </button>
        <button
          id="track-inspector-save-btn"
          type="button"
          class="vo-btn vo-btn--primary"
          @click="handleSave"
        >
          <span aria-hidden="true">💾</span> Save Tracks
        </button>
      </div>
    </template>
  </BaseModalShell>
</template>

<style scoped lang="scss">
.vo-series-check {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-2);
  font-size: var(--vo-text-sm);
  cursor: pointer;
}

.vo-inspector-actions {
  flex-shrink: 0;
}
</style>
