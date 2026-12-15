<script setup lang="ts">
import { getActivePinia } from 'pinia';
import { computed, nextTick, provide, ref, useId, watch } from 'vue';

import {
  animateModalEnter,
  animateModalLeave,
  useModalVars
} from '../composables/useGsapMotion.ts';
import { useOrganizerStore } from '../stores/organizerStore.ts';
import { MODAL_BUSY_KEY } from '../types.ts';
import OverallProgressBar from './OverallProgressBar.vue';

const props = withDefaults(
  defineProps<{
    readonly open: boolean;
    readonly title: string;
    readonly badge?: string;
    readonly subtitle?: string;
    readonly ariaLabel?: string;
    readonly closeAriaLabel?: string;
    readonly cardClass?: string;
    readonly maxWidth?: string;
    readonly zOffset?: number;
    readonly trackBulkMutations?: boolean;
    readonly busy?: boolean;
  }>(),
  {
    trackBulkMutations: false,
    busy: false
  }
);

const emit = defineEmits<{
  close: [];
}>();

const organizerStore = getActivePinia() ? useOrganizerStore() : null;
const activeBusyLabel = computed<string | null>(() => {
  if (!props.open) {
    return null;
  }
  if (props.trackBulkMutations && organizerStore?.bulkMutationLabel) {
    return organizerStore.bulkMutationLabel;
  }
  return props.busy ? 'Saving changes' : null;
});
const isModalBusy = computed<boolean>(() => activeBusyLabel.value !== null);
provide(MODAL_BUSY_KEY, isModalBusy);

function requestClose(): void {
  if (isModalBusy.value) {
    return;
  }
  emit('close');
}

const modalBaseId = useId();
const modalVars = useModalVars(props.zOffset ?? 0);
const dialogRef = ref<HTMLDialogElement | null>(null);
const cardRef = ref<HTMLElement | null>(null);
let pressedOutside = false;

function isOutsideCard(evt: PointerEvent): boolean {
  const card = cardRef.value;
  if (!card) {
    return evt.target === dialogRef.value;
  }
  const rect = card.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return evt.target === dialogRef.value;
  }
  return (
    evt.clientX < rect.left ||
    evt.clientX > rect.right ||
    evt.clientY < rect.top ||
    evt.clientY > rect.bottom
  );
}

function onBackdropPointerDown(evt: PointerEvent): void {
  pressedOutside = isOutsideCard(evt);
}

function onBackdropPointerUp(evt: PointerEvent): void {
  if (pressedOutside && isOutsideCard(evt)) {
    requestClose();
  }
  pressedOutside = false;
}

function onModalLeave(el: Element, done: () => void): void {
  animateModalLeave(el, (): void => {
    if (el instanceof HTMLDialogElement && el.open && typeof el.close === 'function') {
      el.close();
    }
    done();
  });
}

watch(
  () => props.open,
  async (isOpen) => {
    if (!isOpen) {
      pressedOutside = false;
      return;
    }
    await nextTick();
    const el = dialogRef.value;
    if (!el) {
      return;
    }
    if (typeof el.showModal === 'function' && !el.open) {
      try {
        el.showModal();
      } catch {
        el.setAttribute('open', '');
      }
    } else if (!el.hasAttribute('open')) {
      el.setAttribute('open', '');
    }
    el.focus({ preventScroll: true });
  },
  { immediate: true }
);
</script>

<template>
  <Transition :css="false" @enter="animateModalEnter" @leave="onModalLeave">
    <dialog
      v-if="props.open"
      :id="`${modalBaseId}-dialog`"
      ref="dialogRef"
      class="vo-modal-backdrop vo-native-dialog"
      :style="modalVars"
      :aria-label="props.ariaLabel ?? props.title"
      tabindex="-1"
      @pointerdown="onBackdropPointerDown"
      @pointerup="onBackdropPointerUp"
      @cancel.prevent="requestClose"
      @keydown.esc.prevent.stop="requestClose"
    >
      <div
        ref="cardRef"
        class="vo-modal-card vo-operator-modal"
        :class="props.cardClass"
        :style="props.maxWidth ? { maxInlineSize: props.maxWidth } : undefined"
      >
        <header class="vo-modal-header vo-operator-modal__header">
          <div class="vo-operator-modal__heading">
            <div class="vo-operator-modal__title-row">
              <h2 class="vo-modal__title">{{ props.title }}</h2>
              <span v-if="props.badge" class="vo-badge vo-mono">{{ props.badge }}</span>
              <slot name="header-meta" />
            </div>
            <p v-if="props.subtitle" class="vo-operator-modal__sub vo-mono" :title="props.subtitle">
              {{ props.subtitle }}
            </p>
          </div>
          <div
            class="vo-operator-modal__header-actions"
            :class="{ 'vo-operator-modal__section--busy': isModalBusy }"
            :inert="isModalBusy"
            :aria-busy="isModalBusy"
          >
            <slot name="header-actions" />
            <button
              :id="`${modalBaseId}-close`"
              type="button"
              class="vo-btn vo-operator-modal__close"
              :aria-label="props.closeAriaLabel ?? `Close ${props.title}`"
              :disabled="isModalBusy"
              title="Close (Esc)"
              @click="requestClose"
            >
              <span aria-hidden="true">✕</span>
            </button>
          </div>
        </header>

        <div
          class="vo-operator-modal__body"
          :class="{ 'vo-operator-modal__section--busy': isModalBusy }"
          :inert="isModalBusy"
          :aria-busy="isModalBusy"
        >
          <slot />
        </div>

        <div
          v-if="activeBusyLabel"
          class="vo-operator-modal__progress"
          role="status"
          aria-live="polite"
        >
          <OverallProgressBar :label="`${activeBusyLabel}…`" :indeterminate="true" />
        </div>

        <footer
          v-if="$slots.footer"
          class="vo-modal-footer vo-operator-modal__footer"
          :aria-busy="isModalBusy"
        >
          <slot name="footer" />
        </footer>
      </div>
    </dialog>
  </Transition>
</template>

<style scoped lang="scss">
.vo-operator-modal {
  display: grid;
  gap: 0;
  grid-template-rows: auto minmax(0, 1fr) auto auto;
  padding: 0;
  overflow: hidden;
}

.vo-operator-modal__header {
  display: flex;
  flex-wrap: nowrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--vo-space-3);
  padding: var(--vo-space-3) var(--vo-space-4);
  background-color: var(--vo-surface-elevated);
  border-block-end: 1px solid var(--vo-border);
}

.vo-operator-modal__heading {
  display: grid;
  gap: calc(var(--vo-space-1) / 2);
  min-inline-size: 0;
  flex: 1 1 0;
}

.vo-operator-modal__title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);

  h2 {
    margin: 0;
    font-size: var(--vo-text-md);
    font-weight: var(--vo-weight-semibold);
    flex: 0 1 auto;
  }
}

.vo-operator-modal__sub {
  margin: 0;
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vo-operator-modal__header-actions {
  display: inline-flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: var(--vo-space-2);
  flex-shrink: 0;
}

.vo-operator-modal__close {
  justify-content: center;
  padding: var(--vo-space-1) var(--vo-space-2);
  line-height: 1;
  min-inline-size: 2.375rem;
}

.vo-operator-modal__body {
  display: grid;
  align-content: start;
  gap: var(--vo-space-3);
  padding: var(--vo-space-3) var(--vo-space-4);
  grid-auto-rows: max-content;
  min-block-size: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}

.vo-operator-modal__progress {
  padding: var(--vo-space-2) var(--vo-space-4);
  background-color: var(--vo-surface-elevated);
  border-block-start: 1px solid var(--vo-border);
}

.vo-operator-modal__section--busy {
  opacity: 0.65;
  pointer-events: none;
}

.vo-operator-modal__footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: var(--vo-space-2);
  padding: var(--vo-space-3) var(--vo-space-4);
  background-color: var(--vo-surface-elevated);
  border-block-start: 1px solid var(--vo-border);
}

@media (width <= 600px) {
  .vo-operator-modal__header,
  .vo-operator-modal__body,
  .vo-operator-modal__progress,
  .vo-operator-modal__footer {
    padding-inline: var(--vo-space-3);
  }
}
</style>
