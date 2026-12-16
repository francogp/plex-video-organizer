<script setup lang="ts">
import { computed, ref, toRaw, watch } from 'vue';

import { selectActiveSpanishSubtitle } from '../../domain/subtitleSync.ts';
import {
  ensureValidAudioTrackSelection,
  hasUnresolvedUndeterminedAudio,
  resolveIncludedInternalSubtitleOrders
} from '../../domain/trackSelection.ts';
import {
  asIso639_2Code,
  type ScannedItem,
  type SubtitleMergeMode,
  type TrackInspectorMode,
  type TrackSelection
} from '../../domain/types.ts';
import AsyncActionButton from './AsyncActionButton.vue';
import BaseModalShell from './BaseModalShell.vue';
import TrackInspectorAudioSection from './TrackInspectorAudioSection.vue';
import TrackInspectorSubtitlesSection from './TrackInspectorSubtitlesSection.vue';

const props = defineProps<{
  readonly item: ScannedItem | null;
  readonly bulkCount?: number;
  readonly mode?: TrackInspectorMode;
  readonly syncBusy?: boolean;
  readonly syncProgress?: number;
  readonly saving?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (
    e: 'save',
    selection: TrackSelection,
    syncFlags?: { readonly ignoreSyncWarning?: boolean; readonly manualVerified?: boolean }
  ): void;
  (e: 'recheck-subtitle-sync', item: ScannedItem): void;
  (e: 'repair-subtitle-sync', item: ScannedItem): void;
  (e: 'delete-subtitle-shadow', item: ScannedItem): void;
}>();

const draft = ref<TrackSelection | null>(null);
const draftIgnoreSyncWarning = ref<boolean>(false);
const draftManualVerified = ref<boolean>(false);
const isBulkMode = computed<boolean>(() => (props.bulkCount ?? 0) > 1);
const effectiveMode = computed<TrackInspectorMode>(() =>
  isBulkMode.value ? 'all' : (props.mode ?? 'all')
);
const showAudioSection = computed<boolean>(() => effectiveMode.value !== 'subtitles');
const showSubtitlesSection = computed<boolean>(() => effectiveMode.value !== 'audio');
const modalTitle = computed<string>(() => {
  if (effectiveMode.value === 'audio') {
    return 'Audio Tracks';
  }
  if (effectiveMode.value === 'subtitles') {
    return 'Subtitles & Sync Inspector';
  }
  return 'Track Inspector';
});
const saveButtonLabel = computed<string>(() => 'Save Changes');
const includedAudioCount = computed(
  (): number => draft.value?.audioTracks.filter((t) => t.include).length ?? 0
);
const draftHasUndeterminedAudio = computed<boolean>(() =>
  Boolean(draft.value && hasUnresolvedUndeterminedAudio({ trackSelection: draft.value }))
);

watch(
  () => props.item?.id,
  (nextId, prevId): void => {
    if (nextId !== prevId || !draft.value) {
      draft.value = props.item ? structuredClone(toRaw(props.item.trackSelection)) : null;
      const syncReport = props.item
        ? selectActiveSpanishSubtitle(props.item.externalSubtitles)?.syncReport
        : undefined;
      draftIgnoreSyncWarning.value = Boolean(syncReport?.ignoredByUser);
      draftManualVerified.value = Boolean(syncReport?.manualVerified);
    }
  },
  { immediate: true }
);

watch(
  () => props.item?.externalSubtitles.map((s) => s.path),
  (nextPaths, prevPaths): void => {
    if (!draft.value || !props.item || !nextPaths) {
      return;
    }
    const prevSet = new Set(prevPaths ?? []);
    const nextSet = new Set(nextPaths);
    const kept = draft.value.externalSubtitleOrder.filter((p) => nextSet.has(p));
    const keptSet = new Set(kept);
    const added = nextPaths.filter((p) => !prevSet.has(p) && !keptSet.has(p));
    if (kept.length !== draft.value.externalSubtitleOrder.length || added.length > 0) {
      draft.value = {
        ...draft.value,
        externalSubtitleOrder: [...kept, ...added]
      };
    }
  }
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
  const origTrack = props.item.trackSelection;
  const origAudio = origTrack.audioTracks;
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
  const hasSubtitleChanges =
    draft.value.subtitleMergeMode !== origTrack.subtitleMergeMode ||
    Boolean(draft.value.skipAutoSubtitles) !== Boolean(origTrack.skipAutoSubtitles) ||
    draft.value.includedInternalSubtitles.length !== origTrack.includedInternalSubtitles.length ||
    draft.value.includedInternalSubtitles.some(
      (id, idx) => origTrack.includedInternalSubtitles[idx] !== id
    ) ||
    draft.value.externalSubtitleOrder.length !== origTrack.externalSubtitleOrder.length ||
    draft.value.externalSubtitleOrder.some((p, idx) => origTrack.externalSubtitleOrder[idx] !== p);
  emit(
    'save',
    {
      ...draft.value,
      needsUserPrompt: false,
      audioFilterCustomized: Boolean(origTrack.audioFilterCustomized || hasAudioChanges),
      subtitlesCustomized: Boolean(origTrack.subtitlesCustomized || hasSubtitleChanges),
      skipAutoSubtitles: Boolean(draft.value.skipAutoSubtitles)
    },
    {
      ignoreSyncWarning: draftIgnoreSyncWarning.value,
      manualVerified: draftManualVerified.value
    }
  );
}
</script>

<template>
  <BaseModalShell
    :open="Boolean(item && draft)"
    :title="modalTitle"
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
    :busy="Boolean(props.saving)"
    @close="emit('close')"
  >
    <template v-if="isBulkMode" #header-meta>
      <span class="vo-badge">Applying to {{ bulkCount }} selected items</span>
    </template>

    <template v-if="item && draft">
      <div v-if="showAudioSection && draftHasUndeterminedAudio" class="vo-alert">
        Audio language is undetermined (und). Select a valid language from the list to allow
        processing.
      </div>
      <div v-if="showSubtitlesSection && draft.promptReason" class="vo-alert vo-alert--warn">
        {{ draft.promptReason }}
      </div>

      <TrackInspectorAudioSection
        v-if="showAudioSection"
        :audio-streams="item.probe.audioStreams"
        :audio-tracks="draft.audioTracks"
        :included-audio-count="includedAudioCount"
        @update-lang="updateAudioLang"
        @set-default="setDefaultAudio"
        @toggle-include="toggleAudioInclude"
      />

      <TrackInspectorSubtitlesSection
        v-if="showSubtitlesSection"
        :subtitle-streams="item.probe.subtitleStreams"
        :external-subtitles="item.externalSubtitles"
        :needs-user-prompt="item.trackSelection.needsUserPrompt"
        :prompt-reason="item.trackSelection.promptReason"
        :subtitle-merge-mode="draft.subtitleMergeMode"
        :included-internal-subtitles="draft.includedInternalSubtitles"
        :external-subtitle-order="draft.externalSubtitleOrder"
        :skip-auto-subtitles="Boolean(draft.skipAutoSubtitles)"
        :ignore-sync-warning="draftIgnoreSyncWarning"
        :manual-verified="draftManualVerified"
        :is-bulk-mode="isBulkMode"
        :sync-busy="Boolean(props.syncBusy)"
        :sync-progress="props.syncProgress"
        @set-merge-mode="setMergeMode"
        @toggle-internal="toggleInternalSubtitle"
        @deselect-und-internal="deselectUndInternalSubtitles"
        @move-external="moveExternalSubtitle"
        @toggle-external="toggleExternalSubtitle"
        @toggle-skip-auto-subtitles="setSkipAutoSubtitles"
        @update:ignore-sync-warning="draftIgnoreSyncWarning = $event"
        @update:manual-verified="draftManualVerified = $event"
        @recheck-subtitle-sync="item && emit('recheck-subtitle-sync', item)"
        @repair-subtitle-sync="item && emit('repair-subtitle-sync', item)"
        @delete-subtitle-shadow="item && emit('delete-subtitle-shadow', item)"
      />
    </template>

    <template v-if="item && draft" #footer>
      <div class="vo-actions vo-inspector-actions">
        <button
          id="track-inspector-cancel-btn"
          type="button"
          class="vo-btn"
          :disabled="Boolean(props.saving)"
          @click="emit('close')"
        >
          <span aria-hidden="true">✖️</span> Cancel
        </button>
        <AsyncActionButton
          id="track-inspector-save-btn"
          class="vo-btn vo-btn--primary"
          :pending="Boolean(props.saving)"
          pending-label="Saving…"
          @click="handleSave"
        >
          <span aria-hidden="true">💾</span> {{ saveButtonLabel }}
        </AsyncActionButton>
      </div>
    </template>
  </BaseModalShell>
</template>

<style scoped lang="scss">
.vo-inspector-actions {
  flex-shrink: 0;
}
</style>
