<script setup lang="ts">
import type { OrganizerWorkflow, WorkflowStorePort } from '../composables/useOrganizerWorkflow.ts';
import ConflictResolutionModal from './ConflictResolutionModal.vue';
import EtaSimulationModal from './EtaSimulationModal.vue';
import MetadataSearchModal from './MetadataSearchModal.vue';
import SubtitlePickerModal from './SubtitlePickerModal.vue';
import SubtitlePreviewModal from './SubtitlePreviewModal.vue';
import TrackInspectorModal from './TrackInspectorModal.vue';

defineProps<{
  readonly store: WorkflowStorePort;
  readonly workflow: OrganizerWorkflow;
}>();
</script>

<template>
  <MetadataSearchModal
    :item="workflow.searchingItem.value"
    :bulk-count="workflow.bulkSearchingItems.value?.length"
    :applying="workflow.isApplyingMetadata.value"
    :search-fn="store.searchMetadata"
    @close="workflow.closeSearchModal"
    @apply="workflow.handleApplyMetadata"
    @cache-candidates="workflow.handleCacheMetadataCandidates"
  />

  <TrackInspectorModal
    :item="workflow.inspectingItem.value"
    :bulk-count="workflow.bulkTrackItems.value?.length"
    :mode="workflow.inspectingMode.value"
    :saving="workflow.isSavingTracks.value"
    :sync-busy="
      Boolean(
        workflow.inspectingItem.value &&
        store.subtitleSyncBusyById[workflow.inspectingItem.value.id]
      )
    "
    :sync-progress="
      workflow.inspectingItem.value
        ? store.subtitleSyncProgressById?.[workflow.inspectingItem.value.id]
        : undefined
    "
    @close="workflow.closeTrackModal"
    @save="workflow.handleSaveTracks"
    @recheck-subtitle-sync="
      (item) => void store.recheckItemSubtitleSync(item.id).catch(() => undefined)
    "
    @repair-subtitle-sync="
      (item) => void store.repairItemSubtitleSync(item.id).catch(() => undefined)
    "
    @delete-subtitle-shadow="
      (item) => void store.deleteItemSubtitleShadow(item.id).catch(() => undefined)
    "
  />

  <SubtitlePreviewModal
    :item="workflow.previewingSubtitleItem.value"
    @close="workflow.closePreviewModal"
  />

  <SubtitlePickerModal
    :picker="workflow.subtitlePicker.value"
    :item="workflow.subtitlePickerItem.value"
    :subtitle-providers="store.subtitleProviders"
    :finding-best="
      Boolean(
        workflow.subtitlePickerItem.value &&
        store.subtitleSyncBusyById[workflow.subtitlePickerItem.value.id]
      )
    "
    @close="workflow.closeSubtitlePicker"
    @download="workflow.handleDownloadSubtitle"
    @find-best="(item) => void store.findBestItemSubtitle(item.id).catch(() => undefined)"
  />

  <ConflictResolutionModal
    :open="workflow.conflictsOpen.value"
    :conflicts="workflow.organizerModalConflicts.value"
    :disk-space="store.preflightDiskSpace"
    :initial-resolutions="store.savedConflictResolutions"
    :saving="workflow.isSavingConflicts.value"
    :mode="workflow.isSingleOrganizerConflict.value ? 'save-only' : 'confirm'"
    @close="workflow.closeOrganizerConflicts"
    @save="workflow.handleSaveOrganizerConflicts"
    @confirm="workflow.handleConfirmConflicts"
  />

  <ConflictResolutionModal
    :open="workflow.verifierConflictsOpen.value"
    title="Destination Conflicts"
    :conflicts="workflow.verifierConflictComparisons.value"
    :initial-resolutions="workflow.verifierConflictResolutions.value"
    :saving="workflow.isSavingConflicts.value"
    :mode="workflow.verifierFixAfterResolve.value ? 'save-and-confirm' : 'save-only'"
    @close="workflow.closeVerifierConflicts"
    @save="workflow.handleSaveVerifierConflicts"
    @confirm="workflow.handleConfirmVerifierConflicts"
  />

  <EtaSimulationModal
    :open="workflow.etaSimulationOpen.value"
    :loading="workflow.etaSimulationLoading.value"
    :error="workflow.etaSimulationError.value"
    :data="workflow.etaSimulationData.value"
    @close="workflow.closeEtaSimulation"
    @refresh="workflow.refreshEtaSimulation"
  />
</template>
