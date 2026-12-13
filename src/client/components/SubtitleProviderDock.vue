<script setup lang="ts">
import type {
  SubtitleCooldownKind,
  SubtitleProviderId,
  SubtitleProviderStatus
} from '../../domain/types.ts';
import SubtitleProviderLogo from './SubtitleProviderLogo.vue';

export interface SubtitleProviderDockItem {
  readonly provider: SubtitleProviderId;
  readonly status: SubtitleProviderStatus;
  readonly cooldownKind?: SubtitleCooldownKind | null;
  readonly value: string;
  readonly title?: string;
  readonly active?: boolean;
  readonly clickable?: boolean;
}

const props = withDefaults(
  defineProps<{
    readonly items: readonly SubtitleProviderDockItem[];
    readonly interactive?: boolean;
    readonly idPrefix?: string;
    readonly ariaLabel?: string;
  }>(),
  {
    interactive: false,
    idPrefix: 'subtitle-dock-chip',
    ariaLabel: undefined
  }
);

const emit = defineEmits<{
  select: [provider: SubtitleProviderId];
}>();
</script>

<template>
  <span class="vo-sub-dock-list" role="group" :aria-label="props.ariaLabel ?? 'Subtitle providers'">
    <template v-for="item in props.items" :key="item.provider">
      <button
        v-if="props.interactive"
        :id="`${props.idPrefix}-${item.provider}`"
        type="button"
        class="vo-sub-dock__chip vo-sub-dock__chip--btn"
        :data-status="item.status"
        :data-active="Boolean(item.active)"
        :disabled="!item.clickable"
        :aria-pressed="Boolean(item.active)"
        :title="item.title"
        @click="emit('select', item.provider)"
      >
        <SubtitleProviderLogo
          :provider="item.provider"
          :status="item.status"
          :cooldown-kind="item.cooldownKind"
          size="sm"
        />
        <span class="vo-sub-dock__val vo-mono">{{ item.value }}</span>
      </button>
      <span v-else class="vo-sub-dock__chip" :data-status="item.status" :title="item.title">
        <SubtitleProviderLogo
          :provider="item.provider"
          :status="item.status"
          :cooldown-kind="item.cooldownKind"
          size="sm"
        />
        <span class="vo-sub-dock__val vo-mono">{{ item.value }}</span>
      </span>
    </template>
  </span>
</template>

<style scoped lang="scss">
.vo-sub-dock-list {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-sub-dock__chip {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
  border: 1px solid transparent;
  border-radius: var(--vo-radius-sm);
  background: color-mix(in oklch, var(--vo-surface) 78%, transparent);
  color: var(--vo-text);
  font-size: var(--vo-text-xs);
  padding-inline: var(--vo-space-1);
  padding-block: 1px;

  &[data-status='cooldown'] {
    color: var(--vo-warning);
  }

  &[data-status='exhausted'] {
    color: var(--vo-danger);
  }

  &[data-status='disabled'],
  &[data-status='unconfigured'] {
    color: var(--vo-text-muted);
    opacity: 0.65;
  }

  &--btn {
    transition:
      border-color var(--vo-dur-fast) var(--vo-ease-out),
      background var(--vo-dur-fast) var(--vo-ease-out);
    border-color: var(--vo-border);
    cursor: pointer;

    &:hover:not(:disabled) {
      border-color: var(--vo-accent);
    }

    &:disabled {
      opacity: 0.58;
      cursor: not-allowed;
    }

    &[data-active='true'] {
      background: color-mix(in oklch, var(--vo-accent) 18%, var(--vo-surface));
      border-color: var(--vo-accent);
    }
  }
}

.vo-sub-dock__val {
  text-align: center;
  min-inline-size: 2.2ch;
  font-variant-numeric: tabular-nums;
}

@media (prefers-reduced-motion: reduce) {
  .vo-sub-dock__chip--btn {
    transition: none;
  }
}
</style>
