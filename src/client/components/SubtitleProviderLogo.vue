<script setup lang="ts">
import { computed } from 'vue';

import type {
  SubtitleCooldownKind,
  SubtitleProviderId,
  SubtitleProviderStatus
} from '../../domain/types.ts';

const PROVIDER_LOGO_PATHS: Readonly<Record<SubtitleProviderId, string>> = {
  'opensubtitles-rest': '/logos/opensubtitles-rest.png',
  subdl: '/logos/subdl.png',
  'opensubtitles-stremio': '/logos/opensubtitles-stremio.png',
  yify: '/logos/yify.png',
  gestdown: '/logos/gestdown.png',
  podnapisi: '/logos/podnapisi.png'
};

const LOGO_SIZE_SM_PX = 18;
const LOGO_SIZE_MD_PX = 32;

const props = withDefaults(
  defineProps<{
    readonly provider: SubtitleProviderId;
    readonly status: SubtitleProviderStatus;
    readonly cooldownKind?: SubtitleCooldownKind | null;
    readonly size?: 'sm' | 'md';
    readonly showDot?: boolean;
  }>(),
  {
    cooldownKind: null,
    size: 'md',
    showDot: true
  }
);

const isBurstCooldown = computed<boolean>(
  () => props.status === 'cooldown' && props.cooldownKind === 'burst'
);

const logoSrc = computed<string>(() => PROVIDER_LOGO_PATHS[props.provider]);
const logoPx = computed<number>(() => (props.size === 'sm' ? LOGO_SIZE_SM_PX : LOGO_SIZE_MD_PX));
</script>

<template>
  <span
    class="vo-sub-logo"
    :class="{
      'vo-sub-logo--sm': props.size === 'sm',
      'vo-sub-logo--md': props.size === 'md'
    }"
    :data-status="props.status"
    :data-burst="isBurstCooldown"
    aria-hidden="true"
  >
    <img
      :src="logoSrc"
      alt=""
      :width="logoPx"
      :height="logoPx"
      class="vo-sub-logo__img"
      decoding="async"
    />
    <span v-if="props.showDot" class="vo-sub-logo__dot" />
  </span>
</template>

<style scoped lang="scss">
.vo-sub-logo {
  position: relative;
  display: inline-flex;
  justify-content: center;
  align-items: center;
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background: var(--vo-surface-elevated);
  flex-shrink: 0;

  &--sm {
    inline-size: 22px;
    block-size: 22px;
  }

  &--md {
    inline-size: 40px;
    block-size: 40px;
  }

  &[data-status='disabled'],
  &[data-status='unconfigured'] {
    opacity: 0.52;
    filter: Grayscale(0.8);
  }
}

.vo-sub-logo__img {
  display: block;
  inline-size: 80%;
  block-size: 80%;
  object-fit: contain;
}

.vo-sub-logo__dot {
  position: absolute;
  border: 1px solid var(--vo-surface);
  border-radius: var(--vo-radius-pill);
  background: var(--vo-text-muted);
  inset-block-start: -3px;
  inset-inline-end: -3px;
  inline-size: 8px;
  block-size: 8px;

  .vo-sub-logo--sm & {
    inline-size: 6px;
    block-size: 6px;
    inset-block-start: -2px;
    inset-inline-end: -2px;
  }

  [data-status='ready'] & {
    background: var(--vo-success);
  }

  [data-status='cooldown'] & {
    background: var(--vo-warning);
  }

  [data-status='exhausted'] & {
    background: var(--vo-danger);
  }

  [data-burst='true'] & {
    animation: vo-burst-pulse 1.1s ease-in-out infinite;
  }
}

@media (prefers-reduced-motion: reduce) {
  .vo-sub-logo__dot {
    animation: none;
  }
}

@keyframes vo-burst-pulse {
  0%,
  100% {
    opacity: 1;
    transform: Scale(1);
  }

  50% {
    opacity: 0.45;
    transform: Scale(1.25);
  }
}
</style>
