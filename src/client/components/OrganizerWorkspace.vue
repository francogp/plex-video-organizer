<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import type {
  ActiveJobProgress,
  AudioLanguageCode,
  AudioNormalizationConfig,
  ClientId,
  ItemId,
  JobItemError,
  JobPhase,
  MediaKind,
  MetadataLanguageCode,
  MountPathsMap,
  OutputCategory,
  ScannedItem,
  SseLogEvent,
  SubtitleProviderId,
  SubtitleProviderQuotaInfo,
  VerifierEntryId,
  VerifierState
} from '../../domain/types.ts';
import {
  animatePanelEnter,
  animatePanelLeave,
  animateTabViewEnter,
  resetTabViewMotion,
  smoothScrollToElement
} from '../composables/useGsapMotion.ts';
import {
  useOrganizerWorkflow,
  type WorkflowStorePort
} from '../composables/useOrganizerWorkflow.ts';
import { WORKSPACE_TAB_INDEX, type ErrorToastState, type WorkspaceTab } from '../types.ts';
import { formatEta, formatPhaseLabel } from '../utils/formatters.ts';
import { getPhaseFallbackStage } from '../utils/progressDisplay.ts';
import { getInitialActiveTab, saveActiveTab } from '../utils/storage.ts';
import AppHeader from './AppHeader.vue';
import ErrorToast from './ErrorToast.vue';
import OrganizerModals from './OrganizerModals.vue';
import OrganizerStatusBar from './OrganizerStatusBar.vue';
import QueueTable from './QueueTable.vue';
import ServerLogsPanel from './ServerLogsPanel.vue';
import SubtitlesPanel from './SubtitlesPanel.vue';
import VerifierView from './VerifierView.vue';

export interface WorkspaceViewStore extends WorkflowStorePort {
  readonly phase: JobPhase;
  readonly clientId: ClientId;
  readonly theme: 'light' | 'dark';
  readonly lockOwnerClientId: ClientId | null;
  readonly mountPaths: MountPathsMap | null;
  readonly preferredLanguages: readonly MetadataLanguageCode[];
  readonly audioPreferredLanguages: readonly AudioLanguageCode[];
  readonly canProcessQueue: boolean;
  readonly connectionStatus: 'connecting' | 'connected' | 'disconnected';
  readonly activeJob: ActiveJobProgress | null;
  readonly errorMessage: string | null;
  readonly lastJobErrors: readonly JobItemError[];
  readonly errorToast: ErrorToastState;
  readonly isInitializing: boolean;
  readonly isLockedByOther: boolean;
  readonly isBusy: boolean;
  readonly isCancellingAudio: boolean;
  readonly isCancellingSubtitles: boolean;
  readonly appTimeZone: string;
  readonly subtitleProviders: readonly SubtitleProviderQuotaInfo[];
  readonly refreshingSubtitleProviders: boolean;
  readonly logs: readonly SseLogEvent[];
  readonly items: readonly ScannedItem[];
  readonly verifierState: VerifierState;
  readonly showGlobalWaitChrome?: boolean;
  readonly pendingWaitLabel?: string | null;
  readonly isWaitingScanStart?: boolean;
  readonly subtitleSyncProgressById?: Readonly<Partial<Record<ItemId, number>>>;
  isActionPending?(key: string): boolean;
  toggleTheme(): void;
  startScan(): Promise<void>;
  scanVerifier(recalculateTags?: boolean): Promise<void>;
  setPreferredLanguages(langs: readonly MetadataLanguageCode[]): Promise<void>;
  setAudioPreferredLanguages(langs: readonly AudioLanguageCode[]): Promise<void>;
  forceAudioLanguageOrder?(itemIds: readonly ItemId[]): Promise<void>;
  clearError(): void;
  dismissErrorToast(): void;
  skipScanTask(itemId: ItemId): Promise<void>;
  cancelAudioAnalysis(): Promise<void>;
  cancelSubtitlesDownload(): Promise<void>;
  refreshSubtitleProviders(): Promise<void>;
  setSubtitleProviderEnabled(provider: SubtitleProviderId, enabled: boolean): Promise<void>;
  setSubtitleProviderOrder(order: readonly SubtitleProviderId[]): Promise<void>;
  clearVerifierErrors(): void;
  clearLogs(): Promise<void>;
}

const props = defineProps<{
  readonly appSemver: string;
  readonly store: WorkspaceViewStore;
}>();

const activeTab = ref<WorkspaceTab>(getInitialActiveTab());
const tabDirection = ref<-1 | 1>(1);
const logsContainerRef = ref<HTMLElement | null>(null);
const organizerPanelRef = ref<HTMLElement | null>(null);
const verifierPanelRef = ref<HTMLElement | null>(null);
const subtitlesPanelRef = ref<HTMLElement | null>(null);
const wf = useOrganizerWorkflow(props.store);

function getTabPanelEl(tab: WorkspaceTab): HTMLElement | null {
  if (tab === 'organizer') {
    return organizerPanelRef.value;
  }
  if (tab === 'verifier') {
    return verifierPanelRef.value;
  }
  return subtitlesPanelRef.value;
}

watch(
  activeTab,
  (next, prev) => {
    saveActiveTab(next);
    if (!prev || next === prev || activeTab.value !== next) {
      return;
    }
    tabDirection.value = WORKSPACE_TAB_INDEX[next] > WORKSPACE_TAB_INDEX[prev] ? 1 : -1;
    resetTabViewMotion(getTabPanelEl(prev));
    const incomingEl = getTabPanelEl(next);
    if (incomingEl) {
      animateTabViewEnter(incomingEl, undefined, tabDirection.value);
    }
  },
  { flush: 'post' }
);

function scrollToLogs(): void {
  smoothScrollToElement(logsContainerRef.value);
}

const initBannerText = computed((): string =>
  props.store.connectionStatus === 'connecting'
    ? 'Connecting to backend server... Controls will unlock automatically once ready.'
    : 'Server is initializing mounts, cache, and workspace cleanup... Controls will unlock automatically when ready.'
);

const tablesDisabled = computed<boolean>(
  () =>
    props.store.isInitializing ||
    props.store.isLockedByOther ||
    props.store.isBusy ||
    props.store.verifierState.scanning ||
    props.store.verifierState.fixing
);

const selectedVerifierHasMoveToInput = computed<boolean>(() => {
  const selected = new Set(wf.selectedVerifierIds.value);
  if (selected.size === 0) {
    return false;
  }
  return props.store.verifierState.entries.some(
    (entry) => selected.has(entry.id) && entry.steps.some((step) => step.kind === 'move-to-input')
  );
});

const selectedExecutableVerifierIds = computed<readonly VerifierEntryId[]>(() => {
  const entryById = new Map(props.store.verifierState.entries.map((entry) => [entry.id, entry]));
  return wf.selectedVerifierIds.value.filter((id) => {
    const entry = entryById.get(id);
    if (!entry) {
      return false;
    }
    return !(
      entry.issues.includes('DESTINATION_COLLISION') &&
      wf.verifierConflictResolutions.value[id] === 'ignore'
    );
  });
});

const activeJobSummaryText = computed<string>(() => {
  const job = props.store.activeJob;
  const label = formatPhaseLabel(props.store.phase);
  if (!job || job.totalItems <= 0) {
    const fallbackStage = getPhaseFallbackStage(props.store.phase);
    return `${label} · ${job?.stageLabel || fallbackStage}`;
  }
  const etaText = formatEta(job.etaSeconds, job.etaState);
  const etaPart = etaText ? ` · ${etaText}` : '';
  const cleanStage = job.stageLabel ? job.stageLabel.replace(/\s+\(\d+\/\d+\)$/, '').trim() : '';
  const stagePart = cleanStage ? ` · ${cleanStage}` : '';
  return `${label} (${job.jobId})${etaPart}${stagePart}`;
});
</script>

<template>
  <AppHeader
    v-model:active-tab="activeTab"
    v-model:recalculate-verifier-tags="wf.recalculateVerifierTags.value"
    :app-semver="appSemver"
    :ffmpeg-version="store.ffmpegVersion"
    :phase="store.phase"
    :client-id="store.clientId"
    :queue-count="store.items.length"
    :verifier-count="store.verifierState.entries.length"
    :theme="store.theme"
    :is-initializing="store.isInitializing"
    :is-locked-by-other="store.isLockedByOther"
    :is-busy="store.isBusy"
    :can-process-queue="store.canProcessQueue"
    :has-unresolved-conflicts="store.hasUnresolvedConflicts"
    :unresolved-subtitle-sync-count="store.unresolvedSubtitleSyncCount"
    :included-queue-count="wf.includedQueueCount.value"
    :verifier-scanning="store.verifierState.scanning"
    :verifier-fixing="store.verifierState.fixing"
    :selected-verifier-count="wf.selectedVerifierIds.value.length"
    :selected-verifier-has-move-to-input="selectedVerifierHasMoveToInput"
    :mount-paths="store.mountPaths"
    :preferred-languages="store.preferredLanguages"
    :audio-preferred-languages="store.audioPreferredLanguages"
    :subtitle-providers="store.subtitleProviders"
    :refreshing-subtitle-providers="store.refreshingSubtitleProviders"
    :app-time-zone="store.appTimeZone"
    :pending-scan="Boolean(store.isWaitingScanStart || store.isActionPending?.('scan-input'))"
    :pending-process="Boolean(store.isActionPending?.('process-queue'))"
    :show-global-wait-chrome="Boolean(store.showGlobalWaitChrome)"
    :pending-wait-label="wf.hasOpenModal.value ? null : (store.pendingWaitLabel ?? null)"
    @toggle-theme="store.toggleTheme()"
    @scan-input="void store.startScan().catch(() => undefined)"
    @process-queue="wf.handleProcess()"
    @scan-verifier="store.scanVerifier(wf.recalculateVerifierTags.value)"
    @fix-verifier="wf.handleFixVerifierSelected()"
    @refresh-subtitle-providers="void store.refreshSubtitleProviders()"
    @set-preferred-languages="(langs) => void store.setPreferredLanguages(langs)"
    @set-audio-preferred-languages="(langs) => void store.setAudioPreferredLanguages(langs)"
  />

  <Transition :css="false" @enter="animatePanelEnter" @leave="animatePanelLeave">
    <section
      v-if="store.isInitializing"
      class="vo-banner vo-banner--initializing vo-panel"
      role="status"
      aria-live="polite"
    >
      <span>
        <span aria-hidden="true">⏳</span>
        {{ initBannerText }}
      </span>
    </section>
  </Transition>

  <Transition :css="false" @enter="animatePanelEnter" @leave="animatePanelLeave">
    <section v-if="store.isLockedByOther" class="vo-banner vo-panel">
      <span>
        Active session locked by <strong class="vo-mono">{{ store.lockOwnerClientId }}</strong>.
      </span>
      <div v-if="!wf.confirmUnlockOpen.value">
        <button
          id="workspace-force-unlock-btn"
          type="button"
          class="vo-btn vo-btn--danger"
          @click="wf.confirmUnlockOpen.value = true"
        >
          <span aria-hidden="true">🔓</span> Force Unlock
        </button>
      </div>
      <div v-else class="vo-header-actions">
        <span>Confirm overriding active session lock?</span>
        <button
          id="workspace-confirm-unlock-btn"
          type="button"
          class="vo-btn vo-btn--danger"
          @click="wf.handleForceUnlock()"
        >
          <span aria-hidden="true">🔓</span> Confirm Unlock
        </button>
        <button
          id="workspace-cancel-unlock-btn"
          type="button"
          class="vo-btn"
          @click="wf.confirmUnlockOpen.value = false"
        >
          <span aria-hidden="true">✖️</span> Cancel
        </button>
      </div>
    </section>
  </Transition>

  <div class="vo-workspace-tabs-stage">
    <div
      id="organizer-panel"
      ref="organizerPanelRef"
      class="vo-workspace-tab"
      :class="{ 'vo-tabpanel--inactive': activeTab !== 'organizer' }"
      role="tabpanel"
      aria-labelledby="organizer-tab"
      :inert="activeTab !== 'organizer'"
      :aria-hidden="activeTab !== 'organizer' || undefined"
    >
      <OrganizerStatusBar
        :is-busy="store.isBusy"
        :active-job="store.activeJob"
        :error-message="store.errorMessage"
        :is-locked-by-other="store.isLockedByOther"
        :is-cancelling-job="wf.isCancellingJob.value"
        :is-cancelling-audio="store.isCancellingAudio"
        :is-cancelling-subtitles="store.isCancellingSubtitles"
        :is-draining-job="wf.isDrainingJob.value"
        :can-skip-tasks="store.activeJob?.jobId === 'scan' && !store.isLockedByOther"
        :can-inspect-eta="wf.includedQueueCount.value > 0"
        :item-count="store.items.length"
        :summary-text="activeJobSummaryText"
        :phase="store.phase"
        @cancel="wf.handleCancelJob"
        @cancel-audio="() => void store.cancelAudioAnalysis().catch(() => undefined)"
        @cancel-subtitles="() => void store.cancelSubtitlesDownload().catch(() => undefined)"
        @drain="wf.handleDrainJob"
        @dismiss-error="store.clearError()"
        @open-eta-simulation="() => wf.openEtaSimulation()"
        @skip-task="void store.skipScanTask($event).catch(() => undefined)"
      />

      <section class="vo-panel">
        <QueueTable
          id="organizer-queue-table"
          :items="store.items"
          :disabled="tablesDisabled"
          :conflicts="store.preflightConflicts"
          :conflict-resolutions="store.savedConflictResolutions"
          :job-errors="store.lastJobErrors"
          :subtitle-picker="wf.subtitlePicker.value"
          :subtitle-sync-busy-by-id="store.subtitleSyncBusyById"
          :subtitle-sync-progress-by-id="store.subtitleSyncProgressById"
          @recheck-subtitle-sync="
            (item) => void store.recheckItemSubtitleSync(item.id).catch(() => undefined)
          "
          @bulk-recheck-subtitle-sync="
            (ids) => void store.bulkRecheckSubtitleSync(ids).catch(() => undefined)
          "
          @bulk-repair-subtitle-sync="
            (ids) => void store.bulkRepairSubtitleSync(ids).catch(() => undefined)
          "
          @search-subtitles="wf.handleSearchSubtitles"
          @preview-subtitle="wf.handleTestSubtitleInPlayer"
          @toggle-include="(item, inc) => wf.patchItemAndRefresh(item.id, { include: inc })"
          @change-media-kind="
            (item, kind: MediaKind) => wf.patchItemAndRefresh(item.id, { mediaKind: kind })
          "
          @change-category="
            (item, cat: OutputCategory) => wf.patchItemAndRefresh(item.id, { category: cat })
          "
          @change-edition="(item, ed: string) => wf.patchItemAndRefresh(item.id, { edition: ed })"
          @change-candidate="
            (item, idx) =>
              item.candidates[idx] &&
              wf.patchItemAndRefresh(item.id, { selectedMetadata: item.candidates[idx] })
          "
          @search-metadata="wf.openSingleMetadataSearch"
          @search-metadata-bulk="wf.handleOpenBulkMetadata"
          @edit-tracks-bulk="wf.handleOpenBulkTracks"
          @bulk-force-audio-order="
            (ids) => void store.forceAudioLanguageOrder?.(ids).catch(() => undefined)
          "
          @bulk-include="wf.handleBulkInclude"
          @bulk-media-kind="wf.handleBulkMediaKind"
          @bulk-category="wf.handleBulkCategory"
          @change-audio-normalization="
            (item, audioNormalization: AudioNormalizationConfig) =>
              store.patchItem(item.id, { audioNormalization })
          "
          @bulk-audio-normalization="wf.handleBulkAudioNormalization"
          @inspect-tracks="(item, mode) => wf.openSingleTrackInspector(item, mode)"
          @open-conflict-modal="wf.handleOpenOrganizerConflictModal"
          @resolve-all-conflicts="wf.handleResolveAllConflicts"
        />
      </section>
    </div>

    <div
      id="verifier-panel"
      ref="verifierPanelRef"
      class="vo-workspace-tab"
      :class="{ 'vo-tabpanel--inactive': activeTab !== 'verifier' }"
      role="tabpanel"
      aria-labelledby="verifier-tab"
      :inert="activeTab !== 'verifier'"
      :aria-hidden="activeTab !== 'verifier' || undefined"
    >
      <VerifierView
        :state="store.verifierState"
        :disabled="tablesDisabled"
        :conflict-resolutions="wf.verifierConflictResolutions.value"
        @update:selected-ids="
          (ids: readonly VerifierEntryId[]) => (wf.selectedVerifierIds.value = ids)
        "
        @dismiss-error="store.clearVerifierErrors()"
        @resolve-conflict="wf.handleResolveVerifierConflict"
        @open-eta-simulation="() => wf.openEtaSimulation(selectedExecutableVerifierIds)"
      />
    </div>

    <div
      id="subtitles-panel"
      ref="subtitlesPanelRef"
      class="vo-workspace-tab"
      :class="{ 'vo-tabpanel--inactive': activeTab !== 'subtitles' }"
      role="tabpanel"
      aria-labelledby="subtitles-tab"
      :inert="activeTab !== 'subtitles'"
      :aria-hidden="activeTab !== 'subtitles' || undefined"
    >
      <SubtitlesPanel
        :providers="store.subtitleProviders"
        :app-time-zone="store.appTimeZone"
        :disabled="store.isInitializing || store.isLockedByOther"
        @toggle-provider="
          (provider, enabled) =>
            void store.setSubtitleProviderEnabled(provider, enabled).catch(() => undefined)
        "
        @reorder-providers="
          (order) => void store.setSubtitleProviderOrder(order).catch(() => undefined)
        "
      />
    </div>
  </div>

  <div ref="logsContainerRef">
    <ServerLogsPanel
      :logs="store.logs"
      :app-time-zone="store.appTimeZone"
      @clear="store.clearLogs()"
    />
  </div>

  <ErrorToast
    :state="store.errorToast"
    @dismiss="store.dismissErrorToast()"
    @view-logs="scrollToLogs()"
  />

  <OrganizerModals :store="store" :workflow="wf" />
</template>

<style scoped lang="scss">
.vo-workspace-tabs-stage {
  display: grid;
  min-inline-size: 0;
}

.vo-workspace-tab {
  display: grid;
  align-content: start;
  gap: var(--vo-space-3);
  grid-area: 1 / 1;
  min-inline-size: 0;
}

.vo-tabpanel--inactive {
  visibility: hidden;
  pointer-events: none;
  content-visibility: hidden;
}

.vo-panel {
  min-width: 0;
  max-width: 100%;
}

.vo-header-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
  margin-inline-start: auto;
}
</style>
