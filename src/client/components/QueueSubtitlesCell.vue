<script setup lang="ts">
import { computed } from 'vue';

import {
  getMaxOkLagSecForReport,
  getMinWindowCorrForReport,
  isSubtitleSyncReportBlocking,
  isSubtitleSyncWindowAligned,
  isUnverifiableNoReference
} from '../../domain/subtitleSync.ts';
import type { ScannedItem, SubtitleSyncBusyState, SubtitleSyncReport } from '../../domain/types.ts';
import SubtitleSyncBars from './SubtitleSyncBars.vue';
import UiIcon from './UiIcon.vue';

export interface SubtitlesCellSummary {
  readonly subsSummaryText: string;
  readonly addedCount: number;
  readonly addedText: string;
  readonly keptCount: number;
  readonly keptText: string;
  readonly isReplace: boolean;
  readonly hasConflict: boolean;
  readonly conflictText: string;
  readonly missingSpanishSubs: boolean;
  readonly skipAutoSubtitles?: boolean;
  readonly hasAnyExternalSub: boolean;
  readonly hasActiveSpaSub: boolean;
  readonly hasSpanishSub: boolean;
  readonly canFindSubtitles: boolean;
  readonly isSearchingSubtitles: boolean;
  readonly activeSpaOrigin?: 'auto' | 'manual';
  readonly syncReport?: SubtitleSyncReport;
}

const props = defineProps<{
  readonly item: ScannedItem;
  readonly disabled: boolean;
  readonly syncState?: SubtitleSyncBusyState;
  readonly syncProgress?: number;
  readonly summary: SubtitlesCellSummary;
}>();

const emit = defineEmits<{
  'recheck-subtitle-sync': [item: ScannedItem];
  'inspect-tracks': [item: ScannedItem];
  'search-subtitles': [item: ScannedItem];
  'preview-subtitle': [item: ScannedItem];
}>();

interface RefBadgeMeta {
  readonly label: string;
  readonly title: string;
}

const REFERENCE_BADGES: Readonly<
  Record<SubtitleSyncReport['referenceSource'], RefBadgeMeta | null>
> = {
  embedded_text: { label: 'TEXT', title: 'Verified against embedded text subtitle' },
  embedded_pgs: { label: 'PGS', title: 'Verified against embedded PGS subtitle' },
  direct_audio_fc: { label: 'AUDIO', title: 'Verified against audio vocal track' },
  external_eng_fallback: { label: 'ENG SRT', title: 'Verified against external English SRT' },
  none: null
};

const refBadge = computed<RefBadgeMeta | null>(() =>
  props.summary.syncReport ? REFERENCE_BADGES[props.summary.syncReport.referenceSource] : null
);

const isUnverifiableNoRef = computed<boolean>(() =>
  isUnverifiableNoReference(props.summary.syncReport)
);

const isInvalidSrt = computed<boolean>(
  () =>
    props.summary.syncReport?.referenceSource === 'none' &&
    typeof props.summary.syncReport.firstVoiceSubSec !== 'number'
);

const isBlocking = computed<boolean>(() => {
  if (!props.summary.syncReport) {
    return false;
  }
  return isSubtitleSyncReportBlocking(props.summary.syncReport);
});

const syncOptionTone = computed<'good' | 'warning' | 'bad' | 'neutral'>(() => {
  const report = props.summary.syncReport;
  if (!report) {
    return 'neutral';
  }
  if (report.manualVerified) {
    return 'good';
  }
  if (report.ignoredByUser) {
    return 'warning';
  }
  if (isUnverifiableNoRef.value) {
    return 'bad';
  }
  if (report.repaired) {
    return 'good';
  }
  if (report.classification === 'OK' && report.reviewWarning) {
    return 'warning';
  }
  if (report.classification === 'OK') {
    return 'good';
  }
  if (report.classification === 'LOW_CONFIDENCE') {
    return 'bad';
  }
  return 'warning';
});

const SYNC_TONE_CLASSES: Readonly<Record<'good' | 'warning' | 'bad' | 'neutral', string>> = {
  good: 'vo-audio-option--good',
  warning: 'vo-audio-option--warning',
  bad: 'vo-audio-option--bad',
  neutral: 'vo-audio-option--neutral'
};

const syncOptionClass = computed<string>(() => SYNC_TONE_CLASSES[syncOptionTone.value]);

const syncIcon = computed<string>(() => {
  if (syncOptionTone.value === 'good') {
    return '✓';
  }
  if (syncOptionTone.value === 'bad') {
    return '✗';
  }
  return '⚠';
});

const syncStateLabel = computed<string>(() => {
  const report = props.summary.syncReport;
  if (!report) {
    return '';
  }
  if (report.manualVerified) {
    return 'Manual · Verified ✓';
  }
  if (report.ignoredByUser) {
    return 'Ignored';
  }
  if (isUnverifiableNoRef.value) {
    return 'Unverified';
  }
  if (report.repaired) {
    return 'Repaired';
  }
  if (report.classification === 'OK' && report.reviewWarning) {
    return 'Verified · Review';
  }
  if (report.classification === 'OK') {
    return 'Verified';
  }
  if (report.classification === 'LOW_CONFIDENCE') {
    return 'Blocks queue';
  }
  return 'Repairable';
});

const formattedOffset = computed<string>(() => {
  const offset = props.summary.syncReport?.offsetSec ?? 0;
  const sign = offset >= 0 ? '+' : '';
  return `${sign}${offset.toFixed(2)}s`;
});

const alignedWindowSummary = computed<string>(() => {
  const report = props.summary.syncReport;
  if (!report || report.windows.length === 0) {
    return '0/0';
  }
  const minWindowCorr = getMinWindowCorrForReport(report);
  const maxOkLagSec = getMaxOkLagSecForReport(report);
  const matched = report.windows.filter((w) =>
    isSubtitleSyncWindowAligned(w, report.classification === 'OK', minWindowCorr, maxOkLagSec)
  ).length;
  return `${String(matched)}/${String(report.windows.length)}`;
});

const syncTooltip = computed<string | undefined>(() => {
  const report = props.summary.syncReport;
  if (!report) {
    return undefined;
  }
  const base = `${alignedWindowSummary.value} dialogue windows matched · offset ${formattedOffset.value} · cadence correlation r=${report.meanCorr.toFixed(2)}`;
  return report.reviewWarning ? `${base} · ${report.reviewWarning}` : base;
});

const showScaleBadge = computed<boolean>(() => {
  const scale = props.summary.syncReport?.scaleFactor ?? 1;
  return Math.abs(scale - 1) > 0.002;
});

const provenanceBadge = computed<string | null>(() => {
  if (props.summary.syncReport?.repaired) {
    return 'repaired';
  }
  if (props.summary.addedCount > 0) {
    return `+${String(props.summary.addedCount)} new`;
  }
  if (props.summary.activeSpaOrigin === 'manual') {
    return 'manual';
  }
  return null;
});
</script>

<template>
  <div class="vo-dual-rail vo-subs-cell vo-mono">
    <div class="vo-dual-rail__top">
      <div class="vo-audio-panel-head">
        <span class="vo-path-label">SUBS</span>
        <span class="vo-subs-count" :title="props.summary.subsSummaryText">
          {{ props.summary.subsSummaryText }}
        </span>
        <span class="vo-subs-head-pills">
          <span
            v-if="props.summary.hasSpanishSub"
            class="vo-subs-pill vo-subs-pill--ok"
            title="Spanish subtitle present (internal or external)"
          >
            SPA ✓
          </span>
          <span v-if="refBadge" class="vo-subs-pill" :title="refBadge.title">{{
            refBadge.label
          }}</span>
          <span v-if="provenanceBadge" class="vo-subs-pill vo-subs-pill--accent">
            {{ provenanceBadge }}
          </span>
        </span>
      </div>

      <div v-if="props.syncState === 'queued'" class="vo-audio-option vo-audio-option--neutral">
        <span aria-hidden="true">⏳</span>
        <span>Queued for sync check...</span>
      </div>
      <div
        v-else-if="props.syncState === 'running'"
        class="vo-audio-option vo-subs-sync-row vo-audio-option--neutral"
        title="Verifying subtitle sync..."
      >
        <template v-if="props.syncProgress !== undefined">
          <progress
            aria-label="Verifying subtitle sync"
            class="vo-subs-sync-progress"
            :value="props.syncProgress"
            max="100"
          />
          <span class="vo-tabular vo-subs-sync-pct">{{ props.syncProgress }}%</span>
        </template>
        <div
          v-else
          class="vo-subs-sync-indeterminate"
          role="progressbar"
          aria-label="Verifying subtitle sync"
        >
          <span class="vo-subs-sync-indeterminate__fill" />
        </div>
      </div>
      <div
        v-else-if="props.summary.syncReport && props.summary.syncReport.manualVerified"
        class="vo-audio-option vo-subs-sync-row vo-audio-option--good"
        title="Manually verified by user. Future sync checks are skipped."
      >
        <SubtitleSyncBars
          :windows="props.summary.syncReport.windows"
          variant="compact"
          summary-text="Manually verified by user"
        />
        <span class="vo-subs-flag">Manual · Verified ✓</span>
      </div>
      <div
        v-else-if="
          props.summary.syncReport && !props.summary.syncReport.ignoredByUser && isUnverifiableNoRef
        "
        class="vo-audio-option vo-subs-sync-row vo-audio-option--bad"
        title="No embedded subtitle, English SRT, or clean voice track available to verify sync. Blocks queue until manually verified."
      >
        <SubtitleSyncBars
          :windows="[]"
          variant="compact"
          summary-text="No reference track available to verify subtitle sync"
        />
        <span>No ref</span>
        <span class="vo-subs-flag vo-subs-flag--block">Unverified</span>
      </div>
      <div
        v-else-if="props.summary.syncReport && isInvalidSrt"
        class="vo-audio-option vo-subs-sync-row vo-audio-option--bad"
        title="Spanish subtitle contains fewer than 2 valid dialogue cues."
      >
        <span aria-hidden="true">✗</span>
        <span>Invalid SRT</span>
        <span class="vo-subs-flag vo-subs-flag--block">Blocks queue</span>
      </div>
      <div
        v-else-if="props.summary.syncReport"
        class="vo-audio-option vo-subs-sync-row"
        :class="syncOptionClass"
        :title="syncTooltip"
      >
        <SubtitleSyncBars
          :windows="props.summary.syncReport.windows"
          variant="compact"
          :summary-text="syncTooltip"
          :min-window-corr="getMinWindowCorrForReport(props.summary.syncReport)"
          :max-ok-lag-sec="getMaxOkLagSecForReport(props.summary.syncReport)"
        />
        <span class="vo-tabular">{{ formattedOffset }}</span>
        <span v-if="showScaleBadge" class="vo-tabular">
          ×{{ props.summary.syncReport.scaleFactor.toFixed(3) }}
        </span>
        <span class="vo-subs-flag" :class="{ 'vo-subs-flag--block': isBlocking }">
          {{ syncStateLabel }}
        </span>
      </div>

      <div v-if="props.summary.hasConflict" class="vo-audio-option vo-audio-option--bad">
        <span aria-hidden="true">✗</span>
        <span>{{ props.summary.conflictText }}</span>
      </div>
      <div
        v-else-if="props.summary.missingSpanishSubs"
        class="vo-audio-option vo-audio-option--warning"
      >
        <span aria-hidden="true">⚠</span>
        <span>No spa</span>
      </div>
      <div v-else-if="props.summary.skipAutoSubtitles" class="vo-subs-keep">Subs off</div>
      <div
        v-else-if="props.summary.keptCount > 0"
        class="vo-subs-keep"
        :title="props.summary.keptText"
      >
        Keep: {{ props.summary.keptText }}
      </div>
    </div>

    <div class="vo-dual-rail__bottom">
      <div class="vo-subs-actions">
        <button
          :id="`subs-check-${props.item.id}`"
          type="button"
          class="vo-btn vo-btn--secondary vo-sub-tile"
          :disabled="props.disabled || Boolean(props.syncState) || !props.summary.hasActiveSpaSub"
          :title="
            props.summary.hasActiveSpaSub
              ? `Verify subtitle sync for ${props.item.fileName}`
              : 'No external Spanish subtitle available to verify sync'
          "
          @click="emit('recheck-subtitle-sync', props.item)"
        >
          <span v-if="props.syncState === 'queued'" class="vo-sub-tile__icon" aria-hidden="true"
            >⏳</span
          >
          <UiIcon v-else-if="props.syncState === 'running'" name="spinner" :size="12" />
          <span v-else class="vo-sub-tile__icon" aria-hidden="true">↻</span>
          <span class="vo-sub-tile__label">{{
            props.syncState === 'queued'
              ? 'Queued'
              : props.syncState === 'running'
                ? 'Checking'
                : 'Check'
          }}</span>
        </button>
        <button
          :id="`subs-inspect-${props.item.id}`"
          type="button"
          class="vo-btn vo-btn--secondary vo-sub-tile"
          :disabled="props.disabled"
          :title="`Inspect subtitles & sync diagnostics for ${props.item.fileName}`"
          @click="emit('inspect-tracks', props.item)"
        >
          <span class="vo-sub-tile__icon" aria-hidden="true">⚙</span>
          <span class="vo-sub-tile__label">Subs</span>
        </button>
        <button
          :id="`subs-find-${props.item.id}`"
          type="button"
          class="vo-btn vo-btn--secondary vo-sub-tile"
          :disabled="props.disabled || !props.summary.canFindSubtitles"
          :title="
            props.summary.canFindSubtitles
              ? `Find Spanish subtitles for ${props.item.fileName}`
              : 'Identify movie or TV episode metadata first'
          "
          @click="emit('search-subtitles', props.item)"
        >
          <UiIcon name="download" :size="12" />
          <span class="vo-sub-tile__label">{{
            props.summary.isSearchingSubtitles ? '...' : 'Find'
          }}</span>
        </button>
        <button
          :id="`subs-play-${props.item.id}`"
          type="button"
          class="vo-btn vo-btn--secondary vo-sub-tile"
          :disabled="props.disabled || !props.summary.hasAnyExternalSub"
          :title="`Preview subtitle on video for ${props.item.fileName}`"
          @click="emit('preview-subtitle', props.item)"
        >
          <span class="vo-sub-tile__icon" aria-hidden="true">▶</span>
          <span class="vo-sub-tile__label">Play</span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.vo-subs-count {
  color: var(--vo-text);
  font-weight: var(--vo-weight-semibold);
}

.vo-subs-head-pills {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
  margin-inline-start: auto;
}

.vo-subs-pill {
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background-color: var(--vo-surface-elevated);
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  line-height: 1.25;
  padding-block: calc(var(--vo-space-1) / 4);
  padding-inline: var(--vo-space-1);
  white-space: nowrap;
}

.vo-subs-pill--accent {
  color: var(--vo-accent);
  border-color: color-mix(in oklch, var(--vo-accent) 55%, var(--vo-border));
}

.vo-subs-pill--ok {
  color: var(--vo-success);
  border-color: color-mix(in oklch, var(--vo-success) 55%, var(--vo-border));
}

.vo-subs-sync-row {
  align-items: center;
}

.vo-tabular {
  font-variant-numeric: tabular-nums;
}

.vo-subs-flag {
  font-size: var(--vo-text-xs);
  margin-inline-start: auto;
}

.vo-subs-flag--block {
  font-weight: var(--vo-weight-semibold);
}

.vo-subs-keep {
  color: var(--vo-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.vo-subs-actions {
  display: grid;
  gap: var(--vo-space-1);
  grid-template-columns: repeat(4, minmax(0, 1fr));
  inline-size: 100%;
}

.vo-sub-tile {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: calc(var(--vo-space-1) / 2);
  font-size: var(--vo-text-xs);
  line-height: 1.1;
  min-inline-size: 0;
  padding-block: var(--vo-space-1);
  padding-inline: var(--vo-space-1);
  white-space: nowrap;
}

.vo-sub-tile__icon {
  font-size: var(--vo-text-xs);
  line-height: 1;
}

.vo-sub-tile__label {
  font-size: var(--vo-text-xs);
  line-height: 1.1;
}

.vo-subs-sync-progress {
  display: block;
  border: 0 solid;
  border-radius: var(--vo-radius-pill);
  background: color-mix(in oklch, var(--vo-accent) 18%, transparent);
  accent-color: var(--vo-accent);
  flex: 1 1 0%;
  min-inline-size: 0;
  block-size: 6px;
  appearance: none;
  overflow: clip;
}

.vo-subs-sync-progress::-webkit-progress-bar {
  background: transparent;
}

.vo-subs-sync-progress::-webkit-progress-value {
  border-radius: var(--vo-radius-pill);
  background: var(--vo-accent);
}

.vo-subs-sync-progress::-moz-progress-bar {
  border-radius: var(--vo-radius-pill);
  background: var(--vo-accent);
}

.vo-subs-sync-pct {
  color: var(--vo-text);
  font-size: var(--vo-text-xs);
  flex: none;
}

.vo-subs-sync-indeterminate {
  --progress-bar-indeterminate-duration: 1.4s;

  position: relative;
  border-radius: var(--vo-radius-pill);
  background: color-mix(in oklch, var(--vo-accent) 18%, transparent);
  flex: 1 1 0%;
  min-inline-size: 0;
  block-size: 6px;
  overflow: clip;
  container-type: inline-size;

  @media (prefers-reduced-motion: reduce) {
    --progress-bar-indeterminate-duration: 10s;
  }
}

.vo-subs-sync-indeterminate__fill {
  position: absolute;
  border-radius: var(--vo-radius-pill);
  background: var(--vo-accent);
  animation: vo-subs-sync-slide var(--progress-bar-indeterminate-duration) infinite linear;
  inset-block: 0;
  inset-inline-start: 0;
  inline-size: 35%;

  @media (prefers-reduced-motion: reduce) {
    animation-duration: var(--progress-bar-indeterminate-duration);
  }
}

@keyframes vo-subs-sync-slide {
  from {
    translate: -100%;
  }

  to {
    translate: 100cqi;
  }
}
</style>
