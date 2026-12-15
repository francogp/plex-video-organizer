<script setup lang="ts">
import { computed } from 'vue';

import type { ActiveJobProgress, ItemId, JobPhase } from '../../domain/types.ts';
import { animatePanelEnter, animatePanelLeave } from '../composables/useGsapMotion.ts';
import { formatOverallBarLabel, getPhaseFallbackStage } from '../utils/progressDisplay.ts';
import OverallProgressBar from './OverallProgressBar.vue';
import ParallelTasksList from './ParallelTasksList.vue';
import UiIcon from './UiIcon.vue';

const props = withDefaults(
  defineProps<{
    readonly isBusy: boolean;
    readonly activeJob: ActiveJobProgress | null;
    readonly errorMessage: string | null;
    readonly isLockedByOther: boolean;
    readonly isCancellingJob: boolean;
    readonly isCancellingAudio?: boolean;
    readonly isCancellingSubtitles?: boolean;
    readonly isDrainingJob?: boolean;
    readonly canSkipTasks?: boolean;
    readonly canInspectEta?: boolean;
    readonly itemCount: number;
    readonly summaryText: string;
    readonly phase: JobPhase;
  }>(),
  {
    canInspectEta: undefined
  }
);

const emit = defineEmits<{
  cancel: [];
  'cancel-audio': [];
  'cancel-subtitles': [];
  drain: [];
  'dismiss-error': [];
  'open-eta-simulation': [];
  'skip-task': [itemId: ItemId];
}>();

const busy = computed(() => props.isBusy || Boolean(props.activeJob));

const overallBarLabel = computed((): string => {
  const job = props.activeJob;
  const fallbackStage = getPhaseFallbackStage(props.phase);
  if (!job) {
    return formatOverallBarLabel({
      percent: 0,
      completed: 0,
      total: 0,
      fallbackStage
    });
  }
  const hasGroups = (job.activeGroups?.length ?? 0) > 0;
  return formatOverallBarLabel({
    percent: job.currentPercent,
    completed: job.completedItems,
    total: job.totalItems,
    stageLabel: job.stageLabel,
    fallbackStage,
    hideItemCount: hasGroups && job.jobId === 'scan'
  });
});
</script>

<template>
  <section
    class="vo-status-bar vo-panel"
    :class="{
      'vo-status-bar--busy': busy,
      'vo-status-bar--error': Boolean(props.errorMessage)
    }"
    :data-phase="props.phase"
    aria-live="polite"
  >
    <Transition :css="false" mode="out-in" @enter="animatePanelEnter" @leave="animatePanelLeave">
      <div v-if="busy" key="busy" class="vo-progress__stack">
        <div class="vo-progress__row">
          <button
            v-if="!props.isLockedByOther"
            id="status-bar-cancel-btn"
            type="button"
            class="vo-btn vo-btn--danger vo-progress__cancel"
            :disabled="props.isCancellingJob"
            @click="emit('cancel')"
          >
            <span aria-hidden="true">🛑</span>
            {{ props.isCancellingJob ? ' Cancelling...' : ' Cancel Job' }}
          </button>
          <button
            v-if="
              !props.isLockedByOther &&
              props.phase === 'SCANNING' &&
              Boolean(props.activeJob?.audioAnalysisActive)
            "
            id="status-bar-cancel-audio-btn"
            type="button"
            class="vo-btn vo-btn--warn vo-progress__cancel"
            :disabled="props.isCancellingJob || Boolean(props.isCancellingAudio)"
            @click="emit('cancel-audio')"
          >
            {{ props.isCancellingAudio ? 'Cancelling Audio...' : 'Cancel Audio Analysis' }}
          </button>
          <button
            v-if="
              !props.isLockedByOther &&
              props.phase === 'SCANNING' &&
              Boolean(props.activeJob?.subtitlesDownloadActive)
            "
            id="status-bar-cancel-subtitles-btn"
            type="button"
            class="vo-btn vo-btn--warn vo-progress__cancel"
            :disabled="props.isCancellingJob || Boolean(props.isCancellingSubtitles)"
            @click="emit('cancel-subtitles')"
          >
            {{ props.isCancellingSubtitles ? 'Cancelling Subtitles...' : 'Cancel Subtitles' }}
          </button>
          <button
            v-if="
              !props.isLockedByOther &&
              (props.phase === 'PROCESSING' ||
                (Boolean(props.activeJob) && props.activeJob?.jobId !== 'scan'))
            "
            id="status-bar-drain-btn"
            type="button"
            class="vo-btn vo-btn--warn vo-progress__cancel"
            :disabled="
              props.isCancellingJob ||
              props.isDrainingJob ||
              Boolean(props.activeJob?.drainRequested)
            "
            @click="emit('drain')"
          >
            <span aria-hidden="true">⏸️</span>
            {{
              props.isDrainingJob || props.activeJob?.drainRequested
                ? ' Stopping After Current...'
                : ' Stop After Current'
            }}
          </button>
          <div class="vo-progress__meta vo-mono">{{ props.summaryText }}</div>
          <button
            v-if="props.activeJob"
            id="status-bar-eta-busy-btn"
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
          v-if="props.activeJob"
          :tasks="props.activeJob.activeTasks"
          :can-skip="props.canSkipTasks"
          :stage-label="props.activeJob.stageLabel"
          @skip="emit('skip-task', $event)"
        />
        <OverallProgressBar
          v-for="group in props.activeJob?.activeGroups ?? []"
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
          :badge-text="(props.activeJob?.activeGroups?.length ?? 0) > 0 ? 'TOTAL' : undefined"
          badge-tone="total"
          :label="overallBarLabel"
          :percent="props.activeJob?.currentPercent"
          :indeterminate="
            !props.activeJob ||
            (props.activeJob.totalItems <= 0 && (props.activeJob.activeGroups?.length ?? 0) === 0)
          "
        />
      </div>

      <div v-else-if="props.errorMessage" key="error" class="vo-progress__row">
        <span class="vo-status-bar__error" role="alert">{{ props.errorMessage }}</span>
        <button
          id="status-bar-dismiss-error-btn"
          type="button"
          class="vo-btn"
          @click="emit('dismiss-error')"
        >
          <span aria-hidden="true">✖️</span>
          Dismiss
        </button>
      </div>

      <div v-else key="idle" class="vo-progress__row">
        <span class="vo-status-bar__idle vo-mono">
          Ready · {{ String(props.itemCount) }} item(s) in queue
        </span>
        <button
          v-if="props.canInspectEta ?? props.itemCount > 0"
          id="status-bar-eta-idle-btn"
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
</template>

<style scoped lang="scss">
.vo-progress__cancel {
  flex-shrink: 0;
}

.vo-progress__eta-btn {
  flex-shrink: 0;
  margin-inline-start: auto;
}
</style>
