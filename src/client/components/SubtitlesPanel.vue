<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';

import { APP_DEFAULT_TIMEZONE } from '../../domain/constants.ts';
import type { SubtitleProviderId, SubtitleProviderQuotaInfo } from '../../domain/types.ts';
import { captureFlipState, playFlip } from '../composables/useGsapMotion.ts';
import { useSubtitleCountdownTicker } from '../composables/useSubtitleCountdownTicker.ts';
import {
  computeRemainingSeconds,
  formatCountdownSeconds,
  formatLocalTimeOnly
} from '../utils/formatters.ts';
import SubtitleProviderLogo from './SubtitleProviderLogo.vue';

const COOLDOWN_BAR_PERCENT = 35;

const props = withDefaults(
  defineProps<{
    readonly providers: readonly SubtitleProviderQuotaInfo[];
    readonly appTimeZone?: string;
    readonly disabled?: boolean;
  }>(),
  {
    appTimeZone: APP_DEFAULT_TIMEZONE,
    disabled: false
  }
);

const emit = defineEmits<{
  'toggle-provider': [provider: SubtitleProviderId, enabled: boolean];
  'reorder-providers': [order: readonly SubtitleProviderId[]];
}>();

const flowRef = ref<HTMLElement | null>(null);
const { nowMs } = useSubtitleCountdownTicker(() => props.providers);

const readyCount = computed<number>(
  () => props.providers.filter((p) => p.status === 'ready').length
);

const lastCheckedLabel = computed<string | null>(() => {
  const checked = props.providers
    .map((p) => p.lastCheckedAt)
    .filter((ts): ts is string => Boolean(ts))
    .toSorted()
    .at(-1);
  return checked ? formatLocalTimeOnly(checked, props.appTimeZone) : null;
});

function onToggleProvider(provider: SubtitleProviderId, event: Event): void {
  if (event.currentTarget instanceof HTMLInputElement) {
    emit('toggle-provider', provider, event.currentTarget.checked);
  }
}

async function moveProvider(index: number, delta: -1 | 1): Promise<void> {
  const target = index + delta;
  if (target < 0 || target >= props.providers.length) {
    return;
  }
  const flipState = flowRef.value
    ? captureFlipState('.vo-sub-pipeline__step', flowRef.value)
    : null;
  const nextOrder = props.providers.map((p) => p.provider);
  const current = nextOrder[index];
  const neighbor = nextOrder[target];
  if (!current || !neighbor) {
    return;
  }
  nextOrder[index] = neighbor;
  nextOrder[target] = current;
  emit('reorder-providers', nextOrder);
  if (flipState) {
    await nextTick();
    playFlip(flipState);
  }
}

function remainingSeconds(item: SubtitleProviderQuotaInfo): number {
  return computeRemainingSeconds(item.resetAt, nowMs.value);
}

function formatStatusLabel(item: SubtitleProviderQuotaInfo): string {
  switch (item.status) {
    case 'ready':
      return 'Ready';
    case 'cooldown': {
      const rem = remainingSeconds(item);
      if (item.cooldownKind === 'burst') {
        return rem > 0 ? `Burst ${String(rem)}s` : 'Burst';
      }
      return rem > 0 ? `Cooldown ${formatCountdownSeconds(rem)}` : 'Cooldown';
    }
    case 'exhausted':
      return 'Exhausted';
    case 'disabled':
      return 'Disabled';
    case 'unconfigured':
      return 'No API Key';
  }
}

function formatQuotaPrimary(item: SubtitleProviderQuotaInfo): string {
  if (item.remainingDownloads !== null && item.allowedDownloads !== null) {
    return `${String(item.remainingDownloads)} / ${String(item.allowedDownloads)} remaining`;
  }
  if (item.authMode === 'keyless') {
    return '∞ Keyless';
  }
  return item.configured ? 'API Key · active' : 'API Key missing';
}

function quotaPercent(item: SubtitleProviderQuotaInfo): number {
  if (item.status === 'disabled' || item.status === 'unconfigured' || item.status === 'exhausted') {
    return 0;
  }
  if (item.remainingDownloads !== null && item.allowedDownloads && item.allowedDownloads > 0) {
    return Math.min(
      100,
      Math.max(0, Math.round((item.remainingDownloads / item.allowedDownloads) * 100))
    );
  }
  return item.status === 'ready' ? 100 : COOLDOWN_BAR_PERCENT;
}

function formatResetDetail(item: SubtitleProviderQuotaInfo): string {
  if (item.status === 'unconfigured') {
    return 'Configure API key in .env to enable';
  }
  if (item.status === 'disabled') {
    return 'Manually disabled';
  }
  const rem = remainingSeconds(item);
  if ((item.status === 'cooldown' || item.status === 'exhausted') && item.resetAt && rem > 0) {
    const clock = formatLocalTimeOnly(item.resetAt, props.appTimeZone);
    if (item.cooldownKind === 'burst') {
      return `Burst 429 · retrying in ${String(rem)}s (${clock})`;
    }
    return `Resets in ${formatCountdownSeconds(rem)} · ${clock}`;
  }
  return item.authMode === 'keyless' ? 'No daily download cap (burst-protected)' : 'Quota active';
}
</script>

<template>
  <section class="vo-subtitles-panel" aria-label="Subtitle API providers">
    <!-- V5 Reorderable Failover Pipeline -->
    <div class="vo-sub-pipeline">
      <div class="vo-sub-pipeline__header">
        <div class="vo-sub-pipeline__title-group">
          <h2 class="vo-sub-pipeline__title">Failover Priority Order</h2>
          <span class="vo-badge vo-badge--compact vo-mono">
            {{ readyCount }}/{{ props.providers.length }} ready
          </span>
          <span class="vo-sub-pipeline__hint">
            Use &lt; / &gt; to prioritize which API downloads first
          </span>
        </div>
        <span v-if="lastCheckedLabel" class="vo-mono vo-sub-pipeline__updated">
          Checked {{ lastCheckedLabel }}
        </span>
      </div>

      <div
        ref="flowRef"
        class="vo-sub-pipeline__flow"
        role="list"
        aria-label="Subtitle failover order"
      >
        <template v-for="(item, idx) in props.providers" :key="item.provider">
          <div
            class="vo-sub-pipeline__step"
            :data-flip-id="`sub-step-${item.provider}`"
            :data-status="item.status"
            role="listitem"
          >
            <span class="vo-sub-pipeline__rank vo-mono">{{ idx + 1 }}</span>
            <SubtitleProviderLogo
              :provider="item.provider"
              :status="item.status"
              :cooldown-kind="item.cooldownKind"
              size="sm"
            />
            <span class="vo-sub-pipeline__code vo-mono">{{ item.shortCode }}</span>
            <span class="vo-sub-pipeline__state vo-mono">{{ formatStatusLabel(item) }}</span>
            <span class="vo-sub-pipeline__move">
              <button
                :id="`subtitle-pipeline-prev-${item.provider}`"
                type="button"
                class="vo-sub-pipeline__btn"
                :disabled="props.disabled || idx === 0"
                :aria-label="`Move ${item.displayName} earlier`"
                title="Move earlier"
                @click="void moveProvider(idx, -1)"
              >
                &lt;
              </button>
              <button
                :id="`subtitle-pipeline-next-${item.provider}`"
                type="button"
                class="vo-sub-pipeline__btn"
                :disabled="props.disabled || idx === props.providers.length - 1"
                :aria-label="`Move ${item.displayName} later`"
                title="Move later"
                @click="void moveProvider(idx, 1)"
              >
                &gt;
              </button>
            </span>
          </div>
          <span
            v-if="idx < props.providers.length - 1"
            class="vo-sub-pipeline__arrow"
            aria-hidden="true"
          >
            →
          </span>
        </template>
      </div>
    </div>

    <!-- 6-Provider 3x2 Grid -->
    <div class="vo-sub-grid">
      <article
        v-for="item in props.providers"
        :key="item.provider"
        class="vo-sub-card"
        :data-status="item.status"
      >
        <div class="vo-sub-card__head">
          <div class="vo-sub-card__identity">
            <SubtitleProviderLogo
              :provider="item.provider"
              :status="item.status"
              :cooldown-kind="item.cooldownKind"
              size="md"
            />
            <div class="vo-sub-card__titles">
              <div class="vo-sub-card__name-row">
                <h3 class="vo-sub-card__name">{{ item.displayName }}</h3>
                <span class="vo-badge vo-badge--compact">
                  {{ item.authMode === 'keyed' ? 'API Key' : 'Keyless' }}
                </span>
              </div>
              <span class="vo-sub-card__status vo-mono" :data-status="item.status">
                {{ formatStatusLabel(item) }}
              </span>
            </div>
          </div>

          <label
            class="vo-sub-switch"
            :title="item.enabled ? 'Disable provider' : 'Enable provider'"
          >
            <input
              :id="`subtitle-provider-toggle-${item.provider}`"
              type="checkbox"
              switch
              :checked="item.enabled"
              :disabled="props.disabled || !item.configured"
              :aria-label="`Toggle ${item.displayName}`"
              @change="onToggleProvider(item.provider, $event)"
            />
            <span class="vo-sub-switch__track" aria-hidden="true" />
          </label>
        </div>

        <div class="vo-sub-card__metrics">
          <div class="vo-sub-card__quota-row">
            <span class="vo-mono vo-sub-card__quota-main">{{ formatQuotaPrimary(item) }}</span>
            <span class="vo-mono vo-sub-card__used">{{ item.usedDownloadsToday }} today</span>
          </div>
          <div class="vo-sub-card__bar">
            <div
              class="vo-sub-card__bar-fill"
              :data-status="item.status"
              :style="{ width: `${String(quotaPercent(item))}%` }"
            />
          </div>
        </div>

        <div class="vo-sub-card__foot">
          <div class="vo-sub-card__timer vo-mono" :data-status="item.status">
            {{ formatResetDetail(item) }}
          </div>
          <div v-if="item.lastError" class="vo-sub-card__error" :title="item.lastError">
            {{ item.lastError }}
          </div>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped lang="scss">
.vo-subtitles-panel {
  display: grid;
  gap: var(--vo-space-3);
}

.vo-sub-pipeline {
  display: grid;
  gap: var(--vo-space-2);
  padding: var(--vo-space-3);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-lg);
  background: var(--vo-surface-gradient);
  box-shadow: var(--vo-shadow-panel);
}

.vo-sub-pipeline__header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-sub-pipeline__title-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
}

.vo-sub-pipeline__title {
  margin: 0;
  font-size: var(--vo-text-md);
  font-weight: var(--vo-weight-semibold);
}

.vo-sub-pipeline__hint,
.vo-sub-pipeline__updated {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
}

.vo-sub-pipeline__flow {
  display: flex;
  align-items: center;
  gap: var(--vo-space-2);
  overflow-x: auto;
  padding-block-end: var(--vo-space-1);
}

.vo-sub-pipeline__step {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
  padding: var(--vo-space-1) var(--vo-space-2);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-md);
  background: var(--vo-surface-elevated);
  font-size: var(--vo-text-xs);
  flex-shrink: 0;

  &[data-status='disabled'],
  &[data-status='unconfigured'],
  &[data-status='exhausted'] {
    opacity: 0.68;
  }
}

.vo-sub-pipeline__rank {
  color: var(--vo-text-muted);
  font-weight: var(--vo-weight-semibold);
}

.vo-sub-pipeline__code {
  font-weight: var(--vo-weight-semibold);
}

.vo-sub-pipeline__state {
  color: var(--vo-text-muted);

  .vo-sub-pipeline__step[data-status='ready'] & {
    color: var(--vo-success);
  }

  .vo-sub-pipeline__step[data-status='cooldown'] & {
    color: var(--vo-warning);
  }

  .vo-sub-pipeline__step[data-status='exhausted'] & {
    color: var(--vo-danger);
  }
}

.vo-sub-pipeline__move {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
  margin-inline-start: var(--vo-space-1);
}

.vo-sub-pipeline__btn {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  padding: 0;
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background: var(--vo-surface);
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  line-height: 1.2;
  inline-size: 20px;
  block-size: 20px;
  cursor: pointer;

  &:hover:not(:disabled) {
    color: var(--vo-text);
    border-color: var(--vo-accent);
  }

  &:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
}

.vo-sub-pipeline__arrow {
  color: var(--vo-text-muted);
  flex-shrink: 0;
}

.vo-sub-grid {
  display: grid;
  gap: var(--vo-space-3);
  grid-template-columns: minmax(0, 1fr);

  @media (width >= 720px) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  @media (width >= 1120px) {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

.vo-sub-card {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: var(--vo-space-3);
  padding: var(--vo-space-3);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-lg);
  background: var(--vo-surface-gradient);
  box-shadow: var(--vo-shadow-panel);
}

.vo-sub-card__head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--vo-space-2);
}

.vo-sub-card__identity {
  display: flex;
  align-items: center;
  gap: var(--vo-space-2);
  min-inline-size: 0;
}

.vo-sub-card__titles {
  display: grid;
  gap: var(--vo-space-1);
  min-inline-size: 0;
}

.vo-sub-card__name-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-sub-card__name {
  margin: 0;
  font-size: var(--vo-text-sm);
  font-weight: var(--vo-weight-semibold);
}

.vo-sub-card__status {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  font-weight: var(--vo-weight-semibold);

  &[data-status='ready'] {
    color: var(--vo-success);
  }

  &[data-status='cooldown'] {
    color: var(--vo-warning);
  }

  &[data-status='exhausted'] {
    color: var(--vo-danger);
  }
}

.vo-sub-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  cursor: pointer;

  input {
    position: absolute;
    opacity: 0;
    inline-size: 1px;
    block-size: 1px;
  }
}

.vo-sub-switch__track {
  position: relative;
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-pill);
  background: var(--vo-surface-elevated);
  transition: background-color var(--vo-dur-fast) var(--vo-ease-out);
  inline-size: 34px;
  block-size: 18px;

  &::after {
    position: absolute;
    border-radius: var(--vo-radius-pill);
    background: var(--vo-text);
    transition: transform var(--vo-dur-fast) var(--vo-ease-out);
    content: '';
    inset-block-start: 2px;
    inset-inline-start: 2px;
    inline-size: 12px;
    block-size: 12px;
  }

  input:checked + & {
    background: var(--vo-accent);
  }

  input:checked + &::after {
    transform: translateX(16px);
  }

  input:disabled + & {
    opacity: 0.45;
    cursor: not-allowed;
  }
}

.vo-sub-card__metrics {
  display: grid;
  gap: var(--vo-space-1);
}

.vo-sub-card__quota-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-2);
  font-size: var(--vo-text-xs);
}

.vo-sub-card__quota-main {
  font-weight: var(--vo-weight-semibold);
  font-variant-numeric: tabular-nums;
}

.vo-sub-card__used {
  color: var(--vo-text-muted);
  font-variant-numeric: tabular-nums;
}

.vo-sub-card__bar {
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-pill);
  background: var(--vo-surface-elevated);
  block-size: 6px;
  overflow: hidden;
}

.vo-sub-card__bar-fill {
  border-radius: var(--vo-radius-pill);
  background: var(--vo-text-muted);
  block-size: 100%;

  &[data-status='ready'] {
    background: var(--vo-success);
  }

  &[data-status='cooldown'] {
    background: var(--vo-warning);
  }

  &[data-status='exhausted'] {
    background: var(--vo-danger);
  }
}

.vo-sub-card__foot {
  display: grid;
  gap: var(--vo-space-1);
  font-size: var(--vo-text-xs);
  padding-block-start: var(--vo-space-2);
  border-block-start: 1px solid var(--vo-border);
}

.vo-sub-card__timer {
  color: var(--vo-text-muted);
  font-variant-numeric: tabular-nums;

  &[data-status='cooldown'] {
    color: var(--vo-warning);
  }

  &[data-status='exhausted'] {
    color: var(--vo-danger);
  }
}

.vo-sub-card__error {
  color: var(--vo-danger);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
  .vo-sub-switch__track,
  .vo-sub-switch__track::after {
    transition: none;
  }
}
</style>
