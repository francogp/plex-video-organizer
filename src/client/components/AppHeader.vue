<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import {
  APP_DEFAULT_TIMEZONE,
  AUDIO_LANGUAGE_CODES,
  AUDIO_LANGUAGE_LABELS,
  METADATA_LANGUAGE_CODES,
  METADATA_LANGUAGE_LABELS
} from '../../domain/constants.ts';
import type {
  AudioLanguageCode,
  JobPhase,
  MetadataLanguageCode,
  MountPaths,
  SubtitleProviderQuotaInfo
} from '../../domain/types.ts';
import {
  animatePanelEnter,
  animatePanelLeave,
  captureFlipState,
  playFlip
} from '../composables/useGsapMotion.ts';
import { useSubtitleCountdownTicker } from '../composables/useSubtitleCountdownTicker.ts';
import { WORKSPACE_TABS, WORKSPACE_TAB_INDEX, type WorkspaceTab } from '../types.ts';
import { computeRemainingSeconds, formatPhaseLabel } from '../utils/formatters.ts';
import AsyncActionButton from './AsyncActionButton.vue';
import LanguageOrderBar from './LanguageOrderBar.vue';
import SubtitleProviderDock, { type SubtitleProviderDockItem } from './SubtitleProviderDock.vue';
import UiIcon, { type UiIconName } from './UiIcon.vue';

export type { WorkspaceTab };

const props = defineProps<{
  appSemver: string;
  ffmpegVersion?: string | null;
  phase: JobPhase;
  clientId: string;
  activeTab: WorkspaceTab;
  queueCount: number;
  verifierCount: number;
  theme: 'dark' | 'light';
  isInitializing: boolean;
  isLockedByOther: boolean;
  isBusy: boolean;
  canProcessQueue: boolean;
  hasUnresolvedConflicts: boolean;
  unresolvedSubtitleSyncCount?: number;
  includedQueueCount: number;
  verifierScanning: boolean;
  verifierFixing: boolean;
  selectedVerifierCount: number;
  selectedVerifierHasMoveToInput?: boolean;
  recalculateVerifierTags: boolean;
  mountPaths: MountPaths | null;
  preferredLanguages: readonly MetadataLanguageCode[];
  audioPreferredLanguages: readonly AudioLanguageCode[];
  subtitleProviders?: readonly SubtitleProviderQuotaInfo[];
  refreshingSubtitleProviders?: boolean;
  appTimeZone?: string;
  pendingScan?: boolean;
  pendingProcess?: boolean;
  showGlobalWaitChrome?: boolean;
  pendingWaitLabel?: string | null;
}>();

const emit = defineEmits<{
  'update:activeTab': [tab: WorkspaceTab];
  'update:recalculateVerifierTags': [value: boolean];
  'toggle-theme': [];
  'scan-input': [];
  'process-queue': [];
  'scan-verifier': [];
  'fix-verifier': [];
  'refresh-subtitle-providers': [];
  'set-preferred-languages': [languages: readonly MetadataLanguageCode[]];
  'set-audio-preferred-languages': [languages: readonly AudioLanguageCode[]];
}>();

const mountsExpanded = ref(false);
const tabsRef = ref<HTMLElement | null>(null);

const subtitleProvidersList = computed<readonly SubtitleProviderQuotaInfo[]>(
  () => props.subtitleProviders ?? []
);

const { nowMs } = useSubtitleCountdownTicker(subtitleProvidersList);

const readySubtitlesCount = computed<number>(
  () => subtitleProvidersList.value.filter((p) => p.status === 'ready').length
);

const subtitlesTabAriaLabel = computed<string>(() => {
  const total = subtitleProvidersList.value.length;
  return total > 0
    ? `Subtitles (${String(readySubtitlesCount.value)} of ${String(total)} providers ready)`
    : 'Subtitles';
});

const formattedTimeZoneLabel = computed<string>(() => {
  const tz = props.appTimeZone ?? APP_DEFAULT_TIMEZONE;
  return tz === APP_DEFAULT_TIMEZONE ? 'Buenos Aires (ART)' : tz;
});

function formatDockBadgeValue(item: SubtitleProviderQuotaInfo): string {
  if (item.status === 'disabled' || item.status === 'unconfigured') {
    return 'OFF';
  }
  if (item.status === 'exhausted') {
    return '0';
  }
  if (item.status === 'cooldown' && item.resetAt) {
    const remSec = computeRemainingSeconds(item.resetAt, nowMs.value);
    if (remSec > 0) {
      return remSec >= 60 ? `${String(Math.ceil(remSec / 60))}m` : `${String(remSec)}s`;
    }
  }
  if (item.remainingDownloads !== null) {
    return String(item.remainingDownloads);
  }
  return '∞';
}

const dockItems = computed<readonly SubtitleProviderDockItem[]>(() =>
  subtitleProvidersList.value.map((item) => {
    const val = formatDockBadgeValue(item);
    return {
      provider: item.provider,
      status: item.status,
      cooldownKind: item.cooldownKind,
      value: val,
      title: `${item.displayName}: ${val}`
    };
  })
);

const mountsVisible = computed<boolean>(() => mountsExpanded.value && Boolean(props.mountPaths));

watch(
  () => props.activeTab,
  async (next, prev) => {
    if (!tabsRef.value || next === prev) {
      return;
    }
    const pill = tabsRef.value.querySelector<HTMLElement>('.vo-tab__pill');
    if (!pill) {
      return;
    }
    const state = captureFlipState(pill);
    await nextTick();
    playFlip(state);
  },
  { flush: 'pre' }
);

const mountsToggle = computed<{ readonly icon: UiIconName; readonly label: string }>(() =>
  mountsExpanded.value
    ? { icon: 'folder-open', label: 'Hide Mounts' }
    : { icon: 'folder', label: 'Mounts' }
);

const themeToggle = computed<{ readonly icon: UiIconName; readonly label: string }>(() =>
  props.theme === 'dark'
    ? { icon: 'sun', label: 'Light Mode' }
    : { icon: 'moon', label: 'Dark Mode' }
);

const shortFfmpegVersion = computed<string | null>(() => {
  const raw = props.ffmpegVersion?.trim();
  if (!raw) {
    return null;
  }
  return /^([0-9]+(?:\.[0-9]+)*)/.exec(raw)?.[1] ?? raw;
});

const phaseBadgeTitle = computed<string | undefined>(() =>
  props.phase === 'PREFLIGHT_BLOCKED'
    ? 'Pre-flight check found destination conflicts or insufficient disk space'
    : undefined
);

const processQueueTitle = computed<string>(() => {
  if (props.hasUnresolvedConflicts) {
    return 'Resolve all output conflicts in the table first';
  }
  const blockedSubs = props.unresolvedSubtitleSyncCount ?? 0;
  if (blockedSubs > 0) {
    const noun = blockedSubs === 1 ? 'subtitle issue' : 'subtitle issues';
    return `Blocked: ${String(blockedSubs)} ${noun} must be resolved or verified first`;
  }
  return props.canProcessQueue
    ? 'Process included items'
    : 'Resolve Match Candidate and Tracks for all included items first';
});

const controlsDisabled = computed<boolean>(
  () =>
    props.isInitializing ||
    props.isLockedByOther ||
    props.isBusy ||
    props.verifierScanning ||
    props.verifierFixing
);

const verifierScanButton = computed<{ readonly icon: UiIconName; readonly label: string }>(() =>
  props.verifierScanning
    ? { icon: 'spinner', label: 'Scanning Libraries...' }
    : { icon: 'search', label: 'Scan Libraries' }
);

function onTabKeydown(evt: KeyboardEvent): void {
  const currentIdx = WORKSPACE_TAB_INDEX[props.activeTab];
  let nextTab: WorkspaceTab | undefined;
  switch (evt.key) {
    case 'ArrowRight':
      nextTab = WORKSPACE_TABS[(currentIdx + 1) % WORKSPACE_TABS.length];
      break;
    case 'ArrowLeft':
      nextTab = WORKSPACE_TABS[(currentIdx - 1 + WORKSPACE_TABS.length) % WORKSPACE_TABS.length];
      break;
    case 'Home':
      nextTab = 'organizer';
      break;
    case 'End':
      nextTab = 'subtitles';
      break;
    default:
      return;
  }
  evt.preventDefault();
  if (nextTab && nextTab !== props.activeTab) {
    emit('update:activeTab', nextTab);
  }
  const targetId = nextTab ? `${nextTab}-tab` : 'organizer-tab';
  void nextTick().then((): void => {
    const el = tabsRef.value?.querySelector<HTMLButtonElement>(`#${targetId}`);
    el?.focus();
  });
}
</script>

<template>
  <header class="vo-header vo-panel">
    <progress
      v-if="props.showGlobalWaitChrome"
      aria-label="Waiting for server response"
      class="vo-header-wait-progress"
    />
    <span role="status" aria-live="polite" class="vo-sr-only">
      {{ props.showGlobalWaitChrome ? 'Waiting for server response' : '' }}
    </span>
    <div class="vo-header-left">
      <div>
        <div class="vo-title-row">
          <img
            :src="'/favicon.svg'"
            alt=""
            width="28"
            height="28"
            decoding="async"
            class="vo-brand-icon"
          />
          <h1>Plex Video Organizer</h1>
          <span class="vo-badge vo-badge--compact vo-mono" title="Application version">
            {{ props.appSemver }}
          </span>
          <span
            class="vo-badge vo-phase-badge"
            :class="{ 'vo-wait-pill vo-mono': Boolean(props.pendingWaitLabel) }"
            :data-phase="props.phase"
            :title="phaseBadgeTitle"
          >
            <UiIcon v-if="props.pendingWaitLabel" name="spinner" :size="12" />
            <span>{{ props.pendingWaitLabel ?? formatPhaseLabel(props.phase) }}</span>
          </span>
        </div>
        <p class="vo-subtitle vo-mono">
          Client: {{ props.clientId }} · TZ: {{ formattedTimeZoneLabel
          }}<template v-if="shortFfmpegVersion">
            ·
            <span class="vo-ffmpeg-chip" :title="props.ffmpegVersion ?? undefined">
              <span class="vo-status-dot" aria-hidden="true" />
              FFmpeg {{ shortFfmpegVersion }}
            </span>
          </template>
        </p>
      </div>
      <nav ref="tabsRef" class="vo-tabs" role="tablist" aria-label="Workspace mode">
        <button
          id="organizer-tab"
          type="button"
          role="tab"
          class="vo-tab"
          aria-controls="organizer-panel"
          :tabindex="props.activeTab === 'organizer' ? 0 : -1"
          :aria-selected="props.activeTab === 'organizer'"
          :data-active="props.activeTab === 'organizer'"
          @click="emit('update:activeTab', 'organizer')"
          @keydown="onTabKeydown"
        >
          <span
            v-if="props.activeTab === 'organizer'"
            data-flip-id="vo-active-tab-pill"
            class="vo-tab__pill"
            aria-hidden="true"
          />
          <span class="vo-tab__label">Organizer</span>
          <span v-if="props.queueCount > 0" class="vo-badge vo-badge--compact vo-tab__badge">
            {{ props.queueCount }}
          </span>
        </button>
        <button
          id="verifier-tab"
          type="button"
          role="tab"
          class="vo-tab"
          aria-controls="verifier-panel"
          :tabindex="props.activeTab === 'verifier' ? 0 : -1"
          :aria-selected="props.activeTab === 'verifier'"
          :data-active="props.activeTab === 'verifier'"
          @click="emit('update:activeTab', 'verifier')"
          @keydown="onTabKeydown"
        >
          <span
            v-if="props.activeTab === 'verifier'"
            data-flip-id="vo-active-tab-pill"
            class="vo-tab__pill"
            aria-hidden="true"
          />
          <span class="vo-tab__label">Verifier</span>
          <span
            v-if="props.verifierCount > 0"
            class="vo-badge vo-badge--danger vo-badge--compact vo-tab__badge"
          >
            {{ props.verifierCount }}
          </span>
        </button>
        <button
          id="subtitles-tab"
          type="button"
          role="tab"
          class="vo-tab vo-tab--subtitles"
          aria-controls="subtitles-panel"
          :title="subtitlesTabAriaLabel"
          :tabindex="props.activeTab === 'subtitles' ? 0 : -1"
          :aria-selected="props.activeTab === 'subtitles'"
          :data-active="props.activeTab === 'subtitles'"
          @click="emit('update:activeTab', 'subtitles')"
          @keydown="onTabKeydown"
        >
          <span
            v-if="props.activeTab === 'subtitles'"
            data-flip-id="vo-active-tab-pill"
            class="vo-tab__pill"
            aria-hidden="true"
          />
          <span class="vo-tab__label">Subtitles</span>
          <span v-if="subtitleProvidersList.length > 0" class="vo-sr-only">
            ({{ readySubtitlesCount }} of {{ subtitleProvidersList.length }} providers ready)
          </span>
          <span
            v-if="subtitleProvidersList.length > 0"
            class="vo-sub-dock vo-tab__badge"
            aria-hidden="true"
          >
            <span class="vo-badge vo-badge--compact vo-sub-dock__summary vo-mono">
              {{ readySubtitlesCount }}/{{ subtitleProvidersList.length }}
            </span>
            <span class="vo-sub-dock__logos">
              <SubtitleProviderDock :items="dockItems" />
            </span>
          </span>
        </button>
      </nav>
    </div>
    <div class="vo-header-actions">
      <button
        type="button"
        class="vo-btn"
        :aria-expanded="mountsVisible"
        aria-controls="header-mounts-drawer"
        @click="mountsExpanded = !mountsExpanded"
      >
        <UiIcon :name="mountsToggle.icon" />
        {{ mountsToggle.label }}
      </button>
      <button type="button" class="vo-btn" @click="emit('toggle-theme')">
        <UiIcon :name="themeToggle.icon" />
        {{ themeToggle.label }}
      </button>
      <template v-if="props.activeTab === 'organizer'">
        <AsyncActionButton
          id="header-scan-input-btn"
          class="vo-btn vo-btn--scan"
          :disabled="controlsDisabled"
          :pending="Boolean(props.pendingScan)"
          pending-label="Starting Scan…"
          @click="emit('scan-input')"
        >
          <UiIcon name="search" />
          Scan Input
        </AsyncActionButton>
        <AsyncActionButton
          id="header-process-queue-btn"
          class="vo-btn vo-btn--primary vo-btn--process-queue"
          :disabled="!props.canProcessQueue || props.hasUnresolvedConflicts"
          :pending="Boolean(props.pendingProcess)"
          pending-label="Starting…"
          :title="processQueueTitle"
          @click="emit('process-queue')"
        >
          <UiIcon name="bolt" />
          <span>Process Queue</span>
          <span
            v-if="(props.unresolvedSubtitleSyncCount ?? 0) > 0"
            class="vo-badge vo-badge--danger vo-badge--compact"
            aria-hidden="true"
          >
            !{{ props.unresolvedSubtitleSyncCount }}
          </span>
          <span v-if="(props.unresolvedSubtitleSyncCount ?? 0) > 0" class="vo-sr-only">
            ({{ props.unresolvedSubtitleSyncCount }} blocking subtitle issues)
          </span>
          <span class="vo-badge vo-badge--compact">{{ props.includedQueueCount }}</span>
        </AsyncActionButton>
      </template>
      <template v-else-if="props.activeTab === 'verifier'">
        <label
          class="vo-btn vo-toggle-pill"
          :data-active="props.recalculateVerifierTags"
          :aria-disabled="controlsDisabled"
          title="Run FFprobe on output movie files to recalculate Plex [tags] (DV, HDR10+, audio channels, Spanish Audio)"
        >
          <input
            id="header-recalculate-tags-checkbox"
            :checked="props.recalculateVerifierTags"
            type="checkbox"
            :disabled="controlsDisabled"
            @change="
              emit('update:recalculateVerifierTags', ($event.target as HTMLInputElement).checked)
            "
          />
          <span>Recalculate [tags]</span>
        </label>
        <button
          type="button"
          class="vo-btn vo-btn--scan"
          :disabled="controlsDisabled"
          @click="emit('scan-verifier')"
        >
          <UiIcon :name="verifierScanButton.icon" />
          {{ verifierScanButton.label }}
        </button>
        <button
          type="button"
          class="vo-btn vo-btn--primary"
          :disabled="controlsDisabled || props.selectedVerifierCount === 0"
          @click="emit('fix-verifier')"
        >
          <template v-if="props.verifierFixing">
            <UiIcon name="spinner" />
            Renaming...
          </template>
          <template v-else>
            <UiIcon name="wrench" />
            <span>Fix Selected (Rename)</span>
            <span v-if="props.selectedVerifierHasMoveToInput" class="vo-badge vo-badge--compact">
              move -> INPUT
            </span>
            <span class="vo-badge vo-badge--compact">{{ props.selectedVerifierCount }}</span>
          </template>
        </button>
      </template>
      <template v-else-if="props.activeTab === 'subtitles'">
        <button
          id="header-refresh-subtitles-btn"
          type="button"
          class="vo-btn vo-btn--scan"
          :disabled="
            props.isInitializing ||
            props.isLockedByOther ||
            Boolean(props.refreshingSubtitleProviders)
          "
          @click="emit('refresh-subtitle-providers')"
        >
          <UiIcon :name="props.refreshingSubtitleProviders ? 'spinner' : 'search'" />
          {{ props.refreshingSubtitleProviders ? 'Refreshing...' : 'Refresh Quotas' }}
        </button>
      </template>
    </div>
  </header>

  <Transition :css="false" @enter="animatePanelEnter" @leave="animatePanelLeave">
    <section
      v-if="mountsVisible && props.mountPaths"
      id="header-mounts-drawer"
      class="vo-mounts vo-panel vo-mono"
    >
      <div>config: {{ props.mountPaths.configDir }}</div>
      <div>input: {{ props.mountPaths.inputDir }}</div>
      <div>backup: {{ props.mountPaths.backupDir }}</div>
      <div>movies: {{ props.mountPaths.movies }}</div>
      <div>animated-movies: {{ props.mountPaths['animated-movies'] }}</div>
      <div>tv-shows: {{ props.mountPaths['tv-shows'] }}</div>
      <div>animated-series: {{ props.mountPaths['animated-series'] }}</div>
    </section>
  </Transition>

  <div class="vo-lang-bars">
    <LanguageOrderBar
      label="Title Language Order"
      aria-label="Preferred Title Language Order"
      add-aria-label="Add preferred title language"
      :languages="props.preferredLanguages"
      :all-codes="METADATA_LANGUAGE_CODES"
      :labels-map="METADATA_LANGUAGE_LABELS"
      :locked-codes="['native']"
      :disabled="props.isInitializing"
      @update="emit('set-preferred-languages', $event)"
    />

    <LanguageOrderBar
      label="Audio Language Order"
      aria-label="Preferred Audio Language Order"
      add-aria-label="Add preferred audio language"
      :languages="props.audioPreferredLanguages"
      :all-codes="AUDIO_LANGUAGE_CODES"
      :labels-map="AUDIO_LANGUAGE_LABELS"
      :locked-codes="['und']"
      :disabled="props.isInitializing"
      @update="emit('set-audio-preferred-languages', $event)"
    />
  </div>
</template>

<style scoped lang="scss">
.vo-panel {
  min-width: 0;
  max-width: 100%;
}

.vo-header {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-3);
  padding: var(--vo-space-3) var(--vo-space-4);
  border: 1px solid var(--vo-border-highlight);
  border-radius: var(--vo-radius-lg);
  background: var(--vo-surface-gradient);
  overflow: hidden;
  box-shadow: var(--vo-shadow-panel);

  @media (width <= 1439px) {
    flex-direction: column;
    align-items: stretch;
  }

  h1 {
    margin: 0;
    font-size: var(--vo-text-lg);
  }
}

.vo-header-wait-progress {
  --progress-bar-indeterminate-size: 30%;
  --progress-bar-indeterminate-duration: 1.5s;

  position: absolute;
  border: 0 solid;
  background: color-mix(in oklch, var(--vo-accent) 16%, transparent);
  inset-block-start: 0;
  inset-inline: 0;
  inline-size: 100%;
  block-size: 4px;
  appearance: none;
  overflow: clip;
  container-type: inline-size;

  @media (prefers-reduced-motion: reduce) {
    --progress-bar-indeterminate-duration: 10s;
  }
}

.vo-header-wait-progress::-webkit-progress-bar {
  background: transparent;
}

.vo-header-wait-progress::-webkit-progress-value {
  background: var(--vo-accent);
  animation: vo-header-wait-slide var(--progress-bar-indeterminate-duration) infinite linear;
  inline-size: var(--progress-bar-indeterminate-size);
  margin-inline-end: auto;

  @media (prefers-reduced-motion: reduce) {
    animation-duration: var(--progress-bar-indeterminate-duration);
  }
}

.vo-header-wait-progress::-moz-progress-bar {
  background: var(--vo-accent);
  animation: vo-header-wait-slide var(--progress-bar-indeterminate-duration) infinite linear;
  inline-size: var(--progress-bar-indeterminate-size);
  margin-inline-end: auto;

  @media (prefers-reduced-motion: reduce) {
    animation-duration: var(--progress-bar-indeterminate-duration);
  }
}

@keyframes vo-header-wait-slide {
  from {
    translate: -100%;
  }

  to {
    translate: 100cqi;
  }
}

.vo-wait-pill {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
  background-color: color-mix(in oklch, var(--vo-accent) 14%, var(--vo-surface));
  color: var(--vo-accent);
  min-inline-size: 19ch;
  font-variant-numeric: tabular-nums;
  border-color: color-mix(in oklch, var(--vo-accent) 45%, var(--vo-border));
}

.vo-sr-only {
  position: absolute;
  margin: -1px;
  padding: 0;
  border: 0;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.vo-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-brand-icon {
  border-radius: var(--vo-radius-sm);
  flex: none;
  inline-size: 1.75rem;
  block-size: 1.75rem;
}

.vo-phase-badge {
  &[data-phase='READY'],
  &[data-phase='DONE'] {
    background-color: color-mix(in oklch, var(--vo-success) 14%, var(--vo-surface));
    color: var(--vo-success);
    border-color: color-mix(in oklch, var(--vo-success) 50%, var(--vo-border));
  }

  &[data-phase='SCANNING'],
  &[data-phase='PROCESSING'] {
    background-color: color-mix(in oklch, var(--vo-accent) 14%, var(--vo-surface));
    color: var(--vo-accent);
    border-color: color-mix(in oklch, var(--vo-accent) 50%, var(--vo-border));
  }

  &[data-phase='PREFLIGHT_BLOCKED'] {
    background-color: color-mix(in oklch, var(--vo-warning) 14%, var(--vo-surface));
    color: var(--vo-warning);
    border-color: color-mix(in oklch, var(--vo-warning) 50%, var(--vo-border));
  }

  &[data-phase='ERROR'] {
    background-color: color-mix(in oklch, var(--vo-danger) 14%, var(--vo-surface));
    color: var(--vo-danger);
    border-color: color-mix(in oklch, var(--vo-danger) 50%, var(--vo-border));
  }
}

.vo-subtitle {
  margin: var(--vo-space-1) 0 0;
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  min-block-size: 1lh;
}

.vo-ffmpeg-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-status-dot {
  border-radius: var(--vo-radius-pill);
  background-color: var(--vo-success);
  inline-size: 6px;
  block-size: 6px;
  flex: none;
}

.vo-lang-bars {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-1) var(--vo-space-4);
  min-block-size: 36px;
}

.vo-header-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-3);

  > div:first-child {
    @media (width >= 1024px) {
      min-inline-size: 430px;
    }
  }
}

.vo-header-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: var(--vo-space-2);
  margin-inline-start: auto;

  @media (width <= 600px) {
    margin-inline-start: 0;
  }
}

.vo-btn--process-queue {
  @media (width >= 1024px) {
    justify-content: center;
    min-inline-size: 212px;
  }
}

.vo-tabs {
  display: inline-flex;
  gap: var(--vo-space-1);
  padding: var(--vo-space-1);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-md);
  background: var(--vo-surface-elevated);
}

.vo-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
  border: 1px solid transparent;
  border-radius: var(--vo-radius-sm);
  background: transparent;
  color: var(--vo-text-muted);
  font-size: var(--vo-text-sm);
  font-weight: var(--vo-weight-semibold);
  padding-block: var(--vo-space-1);
  padding-inline: var(--vo-space-3);
  min-block-size: 30px;
  cursor: pointer;

  &[data-active='true'] {
    color: var(--vo-accent-contrast);
  }
}

.vo-tab--subtitles {
  justify-content: center;
  min-inline-size: 124px;
}

.vo-tab__pill {
  position: absolute;
  z-index: var(--vo-z-pill, 0);
  border-radius: var(--vo-radius-sm);
  background: var(--vo-accent-gradient);
  inset: 0;
}

.vo-tab__label,
.vo-tab__badge {
  position: relative;
  z-index: var(--vo-z-pill-label, 1);
}

.vo-sub-dock {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-sub-dock__summary {
  display: none;

  @media (width <= 1679px) {
    display: inline-flex;
  }
}

.vo-sub-dock__logos {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);

  @media (width <= 1679px) {
    display: none;
  }
}

.vo-mounts {
  display: grid;
  gap: var(--vo-space-2);
  padding: var(--vo-space-3) var(--vo-space-4);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-md);
  background-color: var(--vo-surface);
  font-size: var(--vo-text-xs);
}

.vo-toggle-pill {
  user-select: none;

  input[type='checkbox'] {
    margin: 0;
    accent-color: var(--vo-accent);
    cursor: inherit;
  }

  &[data-active='true'] {
    background-color: color-mix(in oklch, var(--vo-accent) 14%, var(--vo-surface-elevated));
    border-color: var(--vo-accent);
  }

  &[aria-disabled='true'] {
    color: var(--vo-text-muted);
    cursor: not-allowed;
  }
}
</style>
