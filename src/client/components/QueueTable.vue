<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import {
  MEDIA_KINDS,
  OUTPUT_CATEGORIES,
  type AudioNormalizationMode
} from '../../domain/constants.ts';
import { needsSpanishSubtitles } from '../../domain/spanishSubtitlePolicy.ts';
import {
  isSubtitleSyncReportBlocking,
  selectActiveSpanishSubtitle
} from '../../domain/subtitleSync.ts';
import {
  hasUnresolvedUndeterminedAudio,
  resolveIncludedInternalSubtitleOrders
} from '../../domain/trackSelection.ts';
import type {
  AudioNormalizationConfig,
  AudioTrackAnalysis,
  ConflictComparison,
  ConflictDecision,
  ItemId,
  JobItemError,
  MediaKind,
  OutputCategory,
  ScannedItem,
  SubtitleSyncBusyState,
  SubtitleSyncFacetValue,
  TrackInspectorMode
} from '../../domain/types.ts';
import type { SubtitlePickerViewState } from '../composables/useOrganizerWorkflow.ts';
import { formatSizeMb } from '../utils/formatters.ts';
import QueueAudioCell from './QueueAudioCell.vue';
import QueueMetadataCell from './QueueMetadataCell.vue';
import QueueSourceCell from './QueueSourceCell.vue';
import QueueSubtitlesCell, { type SubtitlesCellSummary } from './QueueSubtitlesCell.vue';
import QueueToolbar from './QueueToolbar.vue';
import { areAllVisibleRowsSelected } from './table/tableQueryCore.ts';
import type { TableColumnDef, TableWorkerRowInput } from './table/tableTypes.js';
import { useTableWorker } from './table/useTableWorker.js';
import VirtualDataTable from './table/VirtualDataTable.vue';

type QueueColId =
  | 'select'
  | 'include'
  | 'source'
  | 'type'
  | 'category'
  | 'metadata'
  | 'size'
  | 'audio'
  | 'subtitles';

const QUEUE_COLUMNS: readonly TableColumnDef<QueueColId>[] = [
  {
    id: 'select',
    label: '',
    defaultWidthPx: 42,
    minWidthPx: 38,
    sticky: true,
    resizable: false,
    reorderable: false,
    align: 'center'
  },
  {
    id: 'include',
    label: 'Run',
    defaultWidthPx: 60,
    compactWidthPx: 54,
    minWidthPx: 54,
    sticky: true,
    sortable: true,
    align: 'center'
  },
  {
    id: 'source',
    label: 'Source -> Plex Output',
    defaultWidthPx: 360,
    compactWidthPx: 235,
    minWidthPx: 200,
    sortable: true
  },
  {
    id: 'type',
    label: 'Type',
    defaultWidthPx: 112,
    compactWidthPx: 96,
    minWidthPx: 92,
    sortable: true
  },
  {
    id: 'category',
    label: 'Category',
    defaultWidthPx: 158,
    compactWidthPx: 132,
    minWidthPx: 120,
    sortable: true
  },
  {
    id: 'metadata',
    label: 'Metadata Match',
    defaultWidthPx: 270,
    compactWidthPx: 220,
    minWidthPx: 180
  },
  {
    id: 'size',
    label: 'Size',
    defaultWidthPx: 100,
    compactWidthPx: 88,
    minWidthPx: 84,
    sortable: true
  },
  { id: 'audio', label: 'Audio', defaultWidthPx: 290, compactWidthPx: 250, minWidthPx: 230 },
  { id: 'subtitles', label: 'Subtitles', defaultWidthPx: 260, compactWidthPx: 240, minWidthPx: 224 }
];

type SortKey = 'include' | 'title' | 'mediaKind' | 'category' | 'size';
type SortDir = 'ascending' | 'descending';

const props = defineProps<{
  readonly items: readonly ScannedItem[];
  readonly disabled: boolean;
  readonly conflicts?: readonly ConflictComparison[];
  readonly conflictResolutions?: Readonly<Partial<Record<ItemId, ConflictDecision>>>;
  readonly jobErrors?: readonly JobItemError[];
  readonly subtitlePicker?: SubtitlePickerViewState | null;
  readonly subtitleSyncBusyById?: Readonly<Partial<Record<ItemId, SubtitleSyncBusyState>>>;
  readonly subtitleSyncProgressById?: Readonly<Partial<Record<ItemId, number>>>;
}>();

const emit = defineEmits<{
  (e: 'toggle-include', item: ScannedItem, include: boolean): void;
  (e: 'bulk-include', itemIds: readonly ItemId[], include: boolean): void;
  (e: 'change-media-kind', item: ScannedItem, kind: MediaKind): void;
  (e: 'change-category', item: ScannedItem, category: OutputCategory): void;
  (e: 'change-edition', item: ScannedItem, edition: string): void;
  (e: 'change-candidate', item: ScannedItem, idx: number): void;
  (e: 'search-metadata', item: ScannedItem): void;
  (e: 'search-metadata-bulk', items: readonly ScannedItem[]): void;
  (e: 'edit-tracks-bulk', items: readonly ScannedItem[]): void;
  (e: 'bulk-force-audio-order', itemIds: readonly ItemId[]): void;
  (e: 'bulk-media-kind', itemIds: readonly ItemId[], kind: MediaKind): void;
  (e: 'bulk-category', itemIds: readonly ItemId[], category: OutputCategory): void;
  (e: 'inspect-tracks', item: ScannedItem, mode?: TrackInspectorMode): void;
  (e: 'search-subtitles', item: ScannedItem): void;
  (e: 'preview-subtitle', item: ScannedItem): void;
  (e: 'recheck-subtitle-sync', item: ScannedItem): void;
  (e: 'bulk-recheck-subtitle-sync', itemIds: readonly ItemId[]): void;
  (e: 'bulk-repair-subtitle-sync', itemIds: readonly ItemId[]): void;
  (e: 'change-audio-normalization', item: ScannedItem, config: AudioNormalizationConfig): void;
  (e: 'bulk-audio-normalization', itemIds: readonly ItemId[], mode: AudioNormalizationMode): void;
  (e: 'open-conflict-modal', itemId: ItemId): void;
  (e: 'resolve-all-conflicts', decision: ConflictDecision): void;
}>();

const conflictByItemId = computed<ReadonlyMap<ItemId, ConflictComparison>>(() => {
  const map = new Map<ItemId, ConflictComparison>();
  for (const conflict of props.conflicts ?? []) {
    map.set(conflict.itemId, conflict);
  }
  return map;
});

const CATEGORY_LABELS: Readonly<Record<OutputCategory, string>> = {
  movies: 'Movies',
  'animated-movies': 'Animated Movies',
  'tv-shows': 'Series',
  'animated-series': 'Animated Series'
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const searchQuery = ref('');
const kindFilter = ref<'all' | MediaKind>('all');
const categoryFilter = ref<'all' | OutputCategory>('all');
const syncStatusFilter = ref<SubtitleSyncFacetValue>('all');
const sortKey = ref<SortKey | null>(null);
const sortDir = ref<SortDir>('ascending');
const selectedIds = ref<Set<ItemId>>(new Set());

interface FolderSummary {
  readonly prefix: string;
  readonly count: number;
}

function extractFolderPrefixes(relativePath: string): readonly string[] {
  const normalized = relativePath.replace(/\\/gu, '/');
  const parts = normalized.split('/');
  if (parts.length <= 1) {
    return [];
  }
  const prefixes: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    prefixes.push(parts.slice(0, i).join('/'));
  }
  return prefixes;
}

watch(
  () => props.items,
  (items): void => {
    const valid = new Set(items.map((item) => item.id));
    const next = new Set<ItemId>();
    for (const id of selectedIds.value) {
      if (valid.has(id)) {
        next.add(id);
      }
    }
    selectedIds.value = next;
  }
);

const availableFolders = computed<readonly FolderSummary[]>(() => {
  const counts = new Map<string, number>();
  for (const item of props.items) {
    for (const prefix of extractFolderPrefixes(item.relativePath)) {
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([prefix, count]) => ({ prefix, count }))
    .sort((a, b) => collator.compare(a.prefix, b.prefix));
});

const selectedItems = computed<readonly ScannedItem[]>(() =>
  props.items.filter((item): boolean => selectedIds.value.has(item.id))
);

const selectedCount = computed((): number => selectedIds.value.size);

function toggleSelect(id: ItemId, checked: boolean): void {
  const next = new Set(selectedIds.value);
  if (checked) {
    next.add(id);
  } else {
    next.delete(id);
  }
  selectedIds.value = next;
}

function clearSelection(): void {
  selectedIds.value = new Set();
}

function selectByFolderPrefix(prefix: string): void {
  const normalizedPrefix = `${prefix}/`;
  const next = new Set(selectedIds.value);
  for (const item of props.items) {
    const normalized = item.relativePath.replace(/\\/gu, '/');
    if (normalized.startsWith(normalizedPrefix)) {
      next.add(item.id);
    }
  }
  selectedIds.value = next;
}

const vTableRef = ref<InstanceType<typeof VirtualDataTable> | null>(null);
const { filteredIndices, isQuerying, setRows, runQuery } = useTableWorker();

function buildQueueWorkerRows(items: readonly ScannedItem[]): TableWorkerRowInput[] {
  const rows: TableWorkerRowInput[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) {
      continue;
    }
    const activeSpa = selectActiveSpanishSubtitle(item.externalSubtitles);
    let syncStatus: Exclude<SubtitleSyncFacetValue, 'all'> = 'ok';
    if (activeSpa) {
      if (isSubtitleSyncReportBlocking(activeSpa.syncReport)) {
        syncStatus = 'blocked';
      } else if (
        activeSpa.syncReport &&
        activeSpa.syncReport.classification !== 'OK' &&
        !activeSpa.syncReport.repaired
      ) {
        syncStatus = 'desync';
      }
    }
    rows.push({
      index: i,
      searchText: `${item.parsedTitle} ${item.relativePath} ${item.fileName}`.toLowerCase(),
      facetValues: {
        mediaKind: item.mediaKind,
        category: item.category,
        syncStatus
      },
      sortValues: {
        include: Number(item.include),
        title: item.parsedTitle || item.fileName,
        mediaKind: item.mediaKind,
        category: CATEGORY_LABELS[item.category],
        size: item.probe.sizeBytes
      }
    });
  }
  return rows;
}

function triggerQueueQuery(): void {
  runQuery({
    searchQuery: searchQuery.value,
    facetFilters: {
      mediaKind: kindFilter.value,
      category: categoryFilter.value,
      syncStatus: syncStatusFilter.value
    },
    sortBy: sortKey.value,
    sortDir: sortDir.value === 'descending' ? 'desc' : 'asc'
  });
}

watch(
  () => props.items,
  (nextItems): void => {
    setRows(buildQueueWorkerRows(nextItems));
    triggerQueueQuery();
  },
  { immediate: true }
);

watch([searchQuery, kindFilter, categoryFilter, syncStatusFilter, sortKey, sortDir], (): void => {
  triggerQueueQuery();
});

function toggleSort(key: SortKey): void {
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === 'ascending' ? 'descending' : 'ascending';
    return;
  }
  sortKey.value = key;
  sortDir.value = 'ascending';
}

const allVisibleSelected = computed<boolean>(() =>
  areAllVisibleRowsSelected(filteredIndices.value, props.items, selectedIds.value)
);

const targetIncludeItems = computed<readonly ScannedItem[]>(() => {
  if (selectedIds.value.size > 0) {
    return props.items.filter((item) => selectedIds.value.has(item.id));
  }
  const visible: ScannedItem[] = [];
  for (const rawIdx of filteredIndices.value) {
    const item = props.items[rawIdx];
    if (item) {
      visible.push(item);
    }
  }
  return visible;
});

const allTargetIncluded = computed<boolean>(
  () => targetIncludeItems.value.length > 0 && targetIncludeItems.value.every((i) => i.include)
);

const someTargetIncluded = computed<boolean>(() => targetIncludeItems.value.some((i) => i.include));

function toggleIncludeTarget(include: boolean): void {
  const ids = targetIncludeItems.value
    .filter((item) => item.include !== include)
    .map((item) => item.id);
  if (ids.length > 0) {
    emit('bulk-include', ids, include);
  }
}

function toggleSelectVisible(checked: boolean): void {
  const next = new Set(selectedIds.value);
  const indices = filteredIndices.value;
  for (let i = 0; i < indices.length; i++) {
    const rawIdx = indices[i];
    const item = rawIdx !== undefined ? props.items[rawIdx] : undefined;
    if (!item) {
      continue;
    }
    if (checked) {
      next.add(item.id);
    } else {
      next.delete(item.id);
    }
  }
  selectedIds.value = next;
}

function getQueueRowKey(item: ScannedItem): string {
  return item.id;
}

const errorItemIds = computed<ReadonlySet<ItemId>>(
  () => new Set((props.jobErrors ?? []).map((err) => err.itemId))
);

function getQueueRowClass(item: ScannedItem): readonly string[] {
  const classes: string[] = ['vo-queue-row'];
  if (!item.include) {
    classes.push('vo-row--muted');
  }
  if (selectedIds.value.has(item.id)) {
    classes.push('vo-row--selected');
  }
  const syncReport = getRowSubtitlesSummary(item).syncReport;
  const hasBlockingSubSync = Boolean(syncReport && isSubtitleSyncReportBlocking(syncReport));
  const hasError =
    errorItemIds.value.has(item.id) ||
    (item.include && (hasUnresolvedUndeterminedAudio(item) || hasBlockingSubSync));
  if (hasError) {
    classes.push('vo-row--has-error');
  } else if (item.warnings.length > 0 || item.trackSelection.needsUserPrompt) {
    classes.push('vo-row--has-warning');
  }
  if (conflictByItemId.value.get(item.id)) {
    classes.push('vo-row--has-conflict');
    if (props.conflictResolutions?.[item.id]) {
      classes.push('vo-row--has-conflict-resolved');
    }
  }
  return classes;
}

const COL_TO_SORT_KEY: ReadonlyMap<QueueColId, SortKey> = new Map([
  ['include', 'include'],
  ['source', 'title'],
  ['type', 'mediaKind'],
  ['category', 'category'],
  ['size', 'size']
]);

function getQueueAriaSort(colId: QueueColId): 'ascending' | 'descending' | undefined {
  const key = COL_TO_SORT_KEY.get(colId);
  if (!key || sortKey.value !== key) {
    return undefined;
  }
  return sortDir.value;
}

const DEFAULT_AUDIO_NORM: AudioNormalizationConfig = {
  mode: 'copy',
  codec: 'auto',
  downmixStereo: false
};

function getAudioNorm(item: ScannedItem): AudioNormalizationConfig {
  return item.trackSelection.audioNormalization ?? DEFAULT_AUDIO_NORM;
}

const SURROUND_SIX_CHANNELS = 6;
const SURROUND_EIGHT_CHANNELS = 8;

function formatChannelLayout(channels: number): string {
  if (channels === SURROUND_SIX_CHANNELS) {
    return '5.1';
  }
  if (channels === SURROUND_EIGHT_CHANNELS) {
    return '7.1';
  }
  if (channels === 2) {
    return '2.0';
  }
  return `${String(channels)}ch`;
}

function hasActionableAudioSuggestion(item: ScannedItem): boolean {
  const analysis = getAudioSummary(item).analysis;
  return Boolean(analysis && analysis.suggestion !== 'ok');
}

function getAudioSummary(item: ScannedItem): {
  readonly codecText: string;
  readonly hasSurround: boolean;
  readonly trackSummaryText: string;
  readonly defaultAudioLang: string | null;
  readonly hasUndeterminedAudio: boolean;
  readonly analysis?: AudioTrackAnalysis;
} {
  const includedAudio = item.trackSelection.audioTracks.filter((t): boolean => t.include);
  const includedOrders = new Set(includedAudio.map((t) => t.streamOrder));
  const includedStreams = item.probe.audioStreams.filter((s): boolean =>
    includedOrders.has(s.streamOrder)
  );
  const defaultTrack = includedAudio.find((t): boolean => t.isDefault) ?? includedAudio[0];
  const orderedAudio = defaultTrack
    ? [defaultTrack, ...includedAudio.filter((t): boolean => t !== defaultTrack)]
    : includedAudio;
  const primaryStream =
    includedStreams.find((s): boolean => s.streamOrder === defaultTrack?.streamOrder) ??
    includedStreams[0] ??
    item.probe.audioStreams[0];
  const codecText = primaryStream
    ? `${primaryStream.codecName.toUpperCase()} ${formatChannelLayout(primaryStream.channels)}`
    : 'No audio';
  const hasSurround = includedStreams.some((s): boolean => s.channels > 2);

  const totalAudio = item.trackSelection.audioTracks.length;
  const audioCountLabel =
    includedAudio.length === totalAudio
      ? String(totalAudio)
      : `${String(includedAudio.length)}/${String(totalAudio)}`;
  const audioLangs = orderedAudio.map((t) => t.language).join(', ');
  const trackSummaryText = audioLangs ? `${audioCountLabel} (${audioLangs})` : audioCountLabel;

  const analyses = (item.probe.audioAnalysis ?? []).filter((a): boolean =>
    includedOrders.has(a.streamOrder)
  );
  const actionable = analyses.find((a): boolean => a.suggestion !== 'ok');
  return {
    codecText,
    hasSurround,
    trackSummaryText,
    defaultAudioLang: defaultTrack ? defaultTrack.language : null,
    hasUndeterminedAudio: item.include && hasUnresolvedUndeterminedAudio(item),
    analysis: actionable ?? analyses[0]
  };
}

function formatSubTag(sub: {
  readonly language: string;
  readonly isForced: boolean;
  readonly isHearingImpaired: boolean;
}): string {
  const flags: string[] = [];
  if (sub.isForced) {
    flags.push('forced');
  }
  if (sub.isHearingImpaired) {
    flags.push('sdh');
  }
  return flags.length > 0 ? `${sub.language} (${flags.join('/')})` : sub.language;
}

function formatCompactSubTags(
  subs: readonly {
    readonly language: string;
    readonly isForced: boolean;
    readonly isHearingImpaired: boolean;
  }[]
): string {
  const counts = new Map<string, number>();
  for (const sub of subs) {
    const label = formatSubTag(sub);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([label, count]) => (count > 1 ? `${String(count)}× ${label}` : label))
    .join(', ');
}

function getSubtitlesSummary(item: ScannedItem): SubtitlesCellSummary {
  const includedPaths = new Set(item.trackSelection.externalSubtitleOrder);
  const addedSubs = item.externalSubtitles.filter((s): boolean => includedPaths.has(s.path));
  const isReplace = item.trackSelection.subtitleMergeMode === 'replace';
  const keptInternalIds = new Set(
    resolveIncludedInternalSubtitleOrders(
      item.probe.subtitleStreams,
      item.trackSelection.subtitleMergeMode,
      item.trackSelection.includedInternalSubtitles
    )
  );
  const keptInternal = item.probe.subtitleStreams.filter((s): boolean =>
    keptInternalIds.has(s.streamOrder)
  );

  const totalInternalSubs = item.probe.subtitleStreams.length;
  const intSubCountLabel =
    keptInternal.length === totalInternalSubs
      ? String(totalInternalSubs)
      : `${String(keptInternal.length)}/${String(totalInternalSubs)}`;
  const subsSummaryText = `${intSubCountLabel} int · ${String(addedSubs.length)} ext`;
  const activeSpa = selectActiveSpanishSubtitle(item.externalSubtitles);
  const isSpanishSubCode = (lang?: string): boolean => {
    const norm = lang?.trim().toLowerCase() ?? '';
    return norm === 'spa' || norm === 'es' || norm === 'esp' || norm.startsWith('es-');
  };
  const hasSpanishSub =
    keptInternal.some((s) => isSpanishSubCode(s.language)) ||
    addedSubs.some((s) => isSpanishSubCode(s.language));
  const isSearchingSubtitles =
    Boolean(props.subtitlePicker?.loading) && props.subtitlePicker?.itemId === item.id;

  return {
    subsSummaryText,
    addedCount: addedSubs.length,
    addedText: formatCompactSubTags(addedSubs),
    keptCount: keptInternal.length,
    keptText: formatCompactSubTags(keptInternal),
    isReplace,
    hasConflict: item.trackSelection.needsUserPrompt,
    conflictText: item.trackSelection.promptReason ?? 'Resolve subtitle conflict',
    missingSpanishSubs: needsSpanishSubtitles(item),
    skipAutoSubtitles: Boolean(item.trackSelection.skipAutoSubtitles),
    hasAnyExternalSub: item.externalSubtitles.length > 0,
    hasActiveSpaSub: Boolean(activeSpa),
    hasSpanishSub,
    canFindSubtitles: Boolean(item.selectedMetadata),
    isSearchingSubtitles,
    activeSpaOrigin: activeSpa?.downloadOrigin,
    syncReport: activeSpa?.syncReport
  };
}

const subtitlesSummaryByItemId = computed<Map<ItemId, SubtitlesCellSummary>>(() => {
  const map = new Map<ItemId, SubtitlesCellSummary>();
  for (const item of props.items) {
    map.set(item.id, getSubtitlesSummary(item));
  }
  return map;
});

function getRowSubtitlesSummary(item: ScannedItem): SubtitlesCellSummary {
  return subtitlesSummaryByItemId.value.get(item.id) ?? getSubtitlesSummary(item);
}
</script>

<template>
  <div class="vo-table-wrap">
    <QueueToolbar
      v-model:search-query="searchQuery"
      v-model:kind-filter="kindFilter"
      v-model:category-filter="categoryFilter"
      v-model:sync-status-filter="syncStatusFilter"
      :available-folders="availableFolders"
      :shown-count="filteredIndices.length"
      :total-count="props.items.length"
      :selected-count="selectedCount"
      :conflict-count="props.conflicts?.length ?? 0"
      :disabled="disabled"
      @select-folder="selectByFolderPrefix"
      @reset-columns="vTableRef?.resetColumns()"
      @bulk-media-kind="emit('bulk-media-kind', [...selectedIds], $event)"
      @bulk-category="emit('bulk-category', [...selectedIds], $event)"
      @bulk-audio-normalization="
        emit(
          'bulk-audio-normalization',
          selectedItems.map((i) => i.id),
          $event
        )
      "
      @search-metadata-bulk="emit('search-metadata-bulk', selectedItems)"
      @edit-tracks-bulk="emit('edit-tracks-bulk', selectedItems)"
      @bulk-force-audio-order="emit('bulk-force-audio-order', [...selectedIds])"
      @bulk-recheck-subtitle-sync="emit('bulk-recheck-subtitle-sync', [...selectedIds])"
      @bulk-repair-subtitle-sync="emit('bulk-repair-subtitle-sync', [...selectedIds])"
      @clear-selection="clearSelection"
      @resolve-all-conflicts="emit('resolve-all-conflicts', $event)"
    />

    <VirtualDataTable
      ref="vTableRef"
      table-id="queue"
      :columns="QUEUE_COLUMNS"
      :rows="props.items"
      :indices="filteredIndices"
      :get-row-key="getQueueRowKey"
      :get-row-class="getQueueRowClass"
      :get-aria-sort="getQueueAriaSort"
      :estimated-row-height="136"
      :empty-message="
        isQuerying
          ? 'Filtering queue...'
          : props.items.length === 0
            ? 'Queue is empty. Click Scan Input to discover media files.'
            : 'No media items match the current filters.'
      "
    >
      <template #header-select>
        <label for="vo-select-all-visible" class="vo-sr-only">Select all visible</label>
        <input
          id="vo-select-all-visible"
          type="checkbox"
          :checked="allVisibleSelected"
          :disabled="disabled || filteredIndices.length === 0"
          @change="toggleSelectVisible(($event.target as HTMLInputElement).checked)"
        />
      </template>

      <template #header-include>
        <div class="vo-include-header">
          <button
            type="button"
            class="vo-sort-btn vo-include-sort"
            title="Include in processing queue (click to sort)"
            @click="toggleSort('include')"
          >
            Run
            <span class="vo-sort-indicator" aria-hidden="true" />
          </button>
          <label for="vo-include-all" class="vo-sr-only">
            {{ selectedIds.size > 0 ? 'Include selected items' : 'Include all visible items' }}
          </label>
          <input
            id="vo-include-all"
            type="checkbox"
            :checked="allTargetIncluded"
            :indeterminate.prop="someTargetIncluded && !allTargetIncluded"
            :disabled="disabled || targetIncludeItems.length === 0"
            :title="
              selectedIds.size > 0
                ? 'Toggle Include for selected items'
                : 'Toggle Include for all visible items'
            "
            @change="toggleIncludeTarget(($event.target as HTMLInputElement).checked)"
          />
        </div>
      </template>

      <template #header-source>
        <button type="button" class="vo-sort-btn" @click="toggleSort('title')">
          Source File
          <span class="vo-sort-indicator" aria-hidden="true" />
        </button>
      </template>

      <template #header-type>
        <button type="button" class="vo-sort-btn" @click="toggleSort('mediaKind')">
          Type
          <span class="vo-sort-indicator" aria-hidden="true" />
        </button>
      </template>

      <template #header-category>
        <button type="button" class="vo-sort-btn" @click="toggleSort('category')">
          Library
          <span class="vo-sort-indicator" aria-hidden="true" />
        </button>
      </template>

      <template #header-size>
        <button type="button" class="vo-sort-btn" @click="toggleSort('size')">
          Size
          <span class="vo-sort-indicator" aria-hidden="true" />
        </button>
      </template>

      <template #cell-select="{ row }">
        <label :for="`sel-${row.id}`" class="vo-sr-only">Select {{ row.fileName }}</label>
        <input
          :id="`sel-${row.id}`"
          type="checkbox"
          :checked="selectedIds.has(row.id)"
          :disabled="disabled"
          @change="toggleSelect(row.id, ($event.target as HTMLInputElement).checked)"
        />
      </template>

      <template #cell-include="{ row }">
        <label :for="`inc-${row.id}`" class="vo-sr-only">Include {{ row.fileName }}</label>
        <input
          :id="`inc-${row.id}`"
          type="checkbox"
          switch
          role="switch"
          class="vo-switch"
          :checked="row.include"
          :disabled="disabled"
          @change="emit('toggle-include', row, ($event.target as HTMLInputElement).checked)"
        />
      </template>

      <template #cell-source="{ row }">
        <QueueSourceCell
          :item="row"
          :disabled="disabled"
          :conflict="conflictByItemId.get(row.id)"
          :decision="props.conflictResolutions?.[row.id]"
          @change-edition="emit('change-edition', row, $event)"
          @open-conflict-modal="emit('open-conflict-modal', row.id)"
        />
      </template>

      <template #cell-type="{ row }">
        <label :for="`kind-${row.id}`" class="vo-sr-only">Media kind for {{ row.fileName }}</label>
        <select
          :id="`kind-${row.id}`"
          class="vo-select"
          :value="row.mediaKind"
          :disabled="disabled"
          @change="
            emit('change-media-kind', row, ($event.target as HTMLSelectElement).value as MediaKind)
          "
        >
          <option v-for="kind in MEDIA_KINDS" :key="kind" :value="kind">
            {{ kind === 'tv' ? 'Series' : 'Movie' }}
          </option>
        </select>
      </template>

      <template #cell-category="{ row }">
        <label :for="`cat-${row.id}`" class="vo-sr-only">Category for {{ row.fileName }}</label>
        <select
          :id="`cat-${row.id}`"
          class="vo-select"
          :value="row.category"
          :disabled="disabled"
          @change="
            emit(
              'change-category',
              row,
              ($event.target as HTMLSelectElement).value as OutputCategory
            )
          "
        >
          <option v-for="cat in OUTPUT_CATEGORIES" :key="cat" :value="cat">
            {{ CATEGORY_LABELS[cat] }}
          </option>
        </select>
      </template>

      <template #cell-metadata="{ row }">
        <QueueMetadataCell
          :item="row"
          :disabled="disabled"
          @change-candidate="emit('change-candidate', row, $event)"
          @search-metadata="emit('search-metadata', row)"
        />
      </template>

      <template #cell-size="{ row }">
        <span class="vo-mono vo-size-cell">{{ formatSizeMb(row.probe.sizeBytes) }}</span>
      </template>

      <template #cell-audio="{ row }">
        <QueueAudioCell
          :item="row"
          :disabled="disabled"
          :summary="getAudioSummary(row)"
          :audio-norm="getAudioNorm(row)"
          @change-audio-normalization="emit('change-audio-normalization', row, $event)"
          @inspect-tracks="emit('inspect-tracks', row, 'audio')"
        />
      </template>

      <template #cell-subtitles="{ row }">
        <QueueSubtitlesCell
          :item="row"
          :disabled="disabled"
          :sync-state="props.subtitleSyncBusyById?.[row.id]"
          :sync-progress="props.subtitleSyncProgressById?.[row.id]"
          :summary="getRowSubtitlesSummary(row)"
          @recheck-subtitle-sync="emit('recheck-subtitle-sync', row)"
          @inspect-tracks="emit('inspect-tracks', row, 'subtitles')"
          @search-subtitles="emit('search-subtitles', row)"
          @preview-subtitle="emit('preview-subtitle', row)"
        />
      </template>
    </VirtualDataTable>
  </div>
</template>

<style scoped lang="scss">
.vo-table-wrap {
  width: 100%;
  max-width: 100%;
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-md);
  background: var(--vo-surface-gradient);
  box-shadow: var(--vo-shadow-panel);
  min-block-size: 760px;
}

.vo-table-count {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  margin-inline-start: auto;
}

.vo-sort-btn {
  display: inline-flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-1);
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--vo-text-muted);
  font: inherit;
  text-transform: inherit;
  letter-spacing: inherit;
  cursor: pointer;

  &:hover {
    color: var(--vo-text);
  }

  &:focus-visible {
    outline: 2px solid var(--vo-accent);
    outline-offset: -2px;
  }
}

.vo-include-header {
  display: grid;
  gap: var(--vo-space-1);
  width: 100%;
  justify-items: center;

  input[type='checkbox'] {
    margin: 4px;
    inline-size: 16px;
    block-size: 16px;
  }
}

.vo-include-sort {
  justify-content: center;
  font-size: var(--vo-text-2xs);
  min-inline-size: 24px;
  min-block-size: 24px;
}

.vo-switch {
  position: relative;
  display: inline-grid;
  padding: calc(var(--vo-space-1) / 2);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-pill);
  background-color: var(--vo-surface-elevated);
  transition:
    background-color 120ms ease,
    border-color 120ms ease;
  place-items: center start;
  inline-size: calc(var(--vo-space-4) * 1.75);
  block-size: var(--vo-space-4);
  appearance: none;
  cursor: pointer;

  &:checked {
    background-color: var(--vo-accent);
    border-color: var(--vo-accent);

    &::before {
      background-color: var(--vo-surface);
      transform: translateX(calc(var(--vo-space-4) * 0.75));
    }
  }

  &:focus-visible {
    outline: 2px solid var(--vo-accent);
    outline-offset: 2px;
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  &::before {
    border-radius: 50%;
    background-color: var(--vo-text-muted);
    transition:
      transform 120ms ease,
      background-color 120ms ease;
    content: '';
    inline-size: calc(var(--vo-space-4) - var(--vo-space-1) - 2px);
    block-size: calc(var(--vo-space-4) - var(--vo-space-1) - 2px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .vo-switch,
  .vo-switch::before {
    transition: none;
  }
}

.vo-sort-indicator::after {
  opacity: 0.4;
  content: '⇅';
}

th[aria-sort='ascending'] .vo-sort-indicator::after {
  color: var(--vo-accent);
  opacity: 1;
  content: '▲';
}

th[aria-sort='descending'] .vo-sort-indicator::after {
  color: var(--vo-accent);
  opacity: 1;
  content: '▼';
}

.vo-file-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-file-title {
  font-weight: var(--vo-weight-semibold);
}

.vo-size-cell {
  text-align: end;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
</style>
