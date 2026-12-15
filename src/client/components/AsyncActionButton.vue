<script setup lang="ts">
import { computed, inject, useId } from 'vue';

import { MODAL_BUSY_KEY } from '../types.ts';
import UiIcon from './UiIcon.vue';

const props = withDefaults(
  defineProps<{
    readonly pending?: boolean;
    readonly pendingLabel?: string;
    readonly disabled?: boolean;
    readonly type?: 'button' | 'submit' | 'reset';
  }>(),
  {
    pending: false,
    disabled: false,
    type: 'button'
  }
);

const emit = defineEmits<{
  click: [event: MouseEvent];
}>();

const buttonId = useId();
const modalBusy = inject(MODAL_BUSY_KEY, null);
const isPendingBlocked = computed<boolean>(() => Boolean(props.pending || modalBusy?.value));
const isNativeDisabled = computed<boolean>(() =>
  Boolean(props.disabled && !isPendingBlocked.value)
);

function handleClick(event: MouseEvent): void {
  if (isNativeDisabled.value || isPendingBlocked.value) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  emit('click', event);
}

function handleBlockedKey(event: KeyboardEvent): void {
  if (isNativeDisabled.value || isPendingBlocked.value) {
    event.preventDefault();
    event.stopPropagation();
  }
}
</script>

<template>
  <button
    :id="buttonId"
    :type="props.type"
    class="vo-async-action-btn"
    :class="{ 'vo-async-action-btn--pending': isPendingBlocked }"
    :disabled="isNativeDisabled"
    :aria-disabled="isPendingBlocked ? 'true' : undefined"
    :aria-busy="props.pending ? 'true' : undefined"
    @click="handleClick"
    @keydown.enter="handleBlockedKey"
    @keydown.space="handleBlockedKey"
  >
    <UiIcon v-if="props.pending" name="spinner" :size="14" />
    <span v-if="props.pending && props.pendingLabel">{{ props.pendingLabel }}</span>
    <slot v-else />
  </button>
</template>

<style scoped lang="scss">
.vo-async-action-btn--pending {
  opacity: 0.78;
  cursor: wait;
}
</style>
