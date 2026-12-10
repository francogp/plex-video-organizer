<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch, type ComponentPublicInstance } from 'vue';

import type { ActiveParallelTask, ItemId } from '../../domain/types.ts';
import {
  animateFadeEnter,
  animatePanelLeave,
  captureFlipState,
  clearTargetMotion,
  playFlip
} from '../composables/useGsapMotion.ts';
import { parseTaskDisplay, type ParsedTaskDisplay } from '../utils/progressDisplay.ts';

const props = defineProps<{
  readonly tasks: readonly ActiveParallelTask[];
  readonly canSkip?: boolean;
  readonly stageLabel?: string;
}>();

const emit = defineEmits<{
  skip: [itemId: ItemId];
}>();

const skippingIds = ref<ReadonlySet<ItemId>>(new Set());
const listRef = ref<HTMLElement | ComponentPublicInstance | null>(null);
const minHeightPx = ref(0);
let resizeObserver: ResizeObserver | null = null;

function resolveListElement(): HTMLElement | null {
  const val = listRef.value;
  if (!val) {
    return null;
  }
  if (val instanceof HTMLElement) {
    return val;
  }
  return val.$el instanceof HTMLElement ? val.$el : null;
}

function updateMinHeight(): void {
  const el = resolveListElement();
  if (!el) {
    return;
  }
  const nextHeight = el.offsetHeight;
  if (nextHeight > minHeightPx.value) {
    minHeightPx.value = nextHeight;
  }
}

watch(
  listRef,
  (): void => {
    resizeObserver?.disconnect();
    resizeObserver = null;
    const el = resolveListElement();
    if (typeof ResizeObserver !== 'undefined' && el) {
      resizeObserver = new ResizeObserver((): void => {
        updateMinHeight();
      });
      resizeObserver.observe(el);
      updateMinHeight();
    }
  },
  { flush: 'post', immediate: true }
);

onBeforeUnmount((): void => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});

function clearLeavingStyles(el: HTMLElement): void {
  delete el.dataset.leaving;
  el.style.removeProperty('box-sizing');
  el.style.removeProperty('position');
  el.style.removeProperty('top');
  el.style.removeProperty('left');
  el.style.removeProperty('width');
  el.style.removeProperty('pointer-events');
}

function handleTaskLeave(el: Element, done: () => void): void {
  if (!(el instanceof HTMLElement)) {
    done();
    return;
  }
  if (typeof document !== 'undefined' && document.hidden) {
    clearLeavingStyles(el);
    done();
    return;
  }
  el.dataset.leaving = 'true';
  el.style.boxSizing = 'border-box';
  el.style.position = 'absolute';
  el.style.top = `${String(el.offsetTop)}px`;
  el.style.left = `${String(el.offsetLeft)}px`;
  el.style.width = `${String(el.offsetWidth)}px`;
  el.style.pointerEvents = 'none';
  animatePanelLeave(el, (): void => {
    clearLeavingStyles(el);
    done();
  });
}

function handleTaskEnterCancelled(el: Element): void {
  if (el instanceof HTMLElement) {
    clearTargetMotion(el);
  }
}

function handleTaskLeaveCancelled(el: Element): void {
  if (el instanceof HTMLElement) {
    clearLeavingStyles(el);
  }
}

let prevTaskOrderKey = '';

watch(
  () => props.tasks,
  async (tasks) => {
    const nextOrderKey = tasks.map((t) => String(t.itemId ?? t.slot)).join('|');
    const orderChanged = prevTaskOrderKey !== '' && nextOrderKey !== prevTaskOrderKey;
    prevTaskOrderKey = nextOrderKey;
    const el = orderChanged ? resolveListElement() : null;
    const flipState = el
      ? captureFlipState('.vo-progress__file:not([data-leaving="true"])', el)
      : null;
    const activeIds = new Set(tasks.map((t) => t.itemId).filter((id): id is ItemId => Boolean(id)));
    if (skippingIds.value.size > 0) {
      const next = new Set<ItemId>();
      for (const id of skippingIds.value) {
        if (activeIds.has(id)) {
          next.add(id);
        }
      }
      skippingIds.value = next;
    }
    await nextTick();
    if (flipState) {
      playFlip(flipState);
    }
    updateMinHeight();
  }
);

function handleSkip(itemId: ItemId): void {
  const next = new Set(skippingIds.value);
  next.add(itemId);
  skippingIds.value = next;
  emit('skip', itemId);
}

function formatTaskDisplay(task: ActiveParallelTask): ParsedTaskDisplay {
  return parseTaskDisplay(task, props.stageLabel);
}

function formatTaskAriaLabel(task: ActiveParallelTask): string {
  const info = formatTaskDisplay(task);
  return info.stageText
    ? `${info.slotLabel} · ${info.stageText}: ${info.displayName}`
    : `${info.slotLabel}: ${info.displayName}`;
}
</script>

<template>
  <TransitionGroup
    v-if="props.tasks.length > 0 || minHeightPx > 0"
    ref="listRef"
    appear
    tag="div"
    role="list"
    :css="false"
    class="vo-progress__files vo-mono"
    :style="minHeightPx > 0 ? { minBlockSize: `${String(minHeightPx)}px` } : undefined"
    @enter="animateFadeEnter"
    @enter-cancelled="handleTaskEnterCancelled"
    @leave="handleTaskLeave"
    @leave-cancelled="handleTaskLeaveCancelled"
  >
    <div
      v-for="task in props.tasks"
      :key="task.taskKey ?? task.itemId ?? task.slot"
      role="listitem"
      class="vo-progress__file"
    >
      <div class="vo-progress__task-head">
        <span class="vo-progress__slot-badge">{{ formatTaskDisplay(task).slotLabel }}</span>
        <span v-if="formatTaskDisplay(task).stageText" class="vo-progress__stage-badge">
          {{ formatTaskDisplay(task).stageText }}
        </span>
        <span class="vo-progress__file-name" :title="task.fileName">
          {{ formatTaskDisplay(task).displayName }}
        </span>
        <span v-if="task.percent !== undefined" class="vo-progress__file-pct">
          {{ String(task.percent) }}%
        </span>
        <span v-else class="vo-progress__file-pct" aria-hidden="true">…</span>
        <button
          v-if="props.canSkip && task.itemId && task.canSkip !== false"
          :id="`parallel-task-skip-${task.itemId}`"
          type="button"
          class="vo-btn vo-progress__skip"
          :disabled="skippingIds.has(task.itemId)"
          @click="handleSkip(task.itemId)"
        >
          {{ skippingIds.has(task.itemId) ? 'Skipping...' : 'Skip' }}
        </button>
      </div>
      <progress
        v-if="task.percent !== undefined"
        class="vo-progress__task-bar"
        :value="task.percent"
        max="100"
        :aria-label="formatTaskAriaLabel(task)"
      />
      <progress v-else class="vo-progress__task-bar" :aria-label="formatTaskAriaLabel(task)" />
    </div>
  </TransitionGroup>
</template>

<style scoped lang="scss">
.vo-progress__files {
  position: relative;
  display: grid;
  align-content: start;
  gap: var(--vo-space-2);
  grid-auto-rows: max-content;
  inline-size: 100%;
  min-inline-size: 0;
  margin-block: 0;
  padding-inline-start: 0;
  list-style: none;
}

.vo-progress__file {
  display: grid;
  gap: var(--vo-space-2);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-md);
  background: color-mix(in oklch, var(--vo-surface-elevated) 40%, var(--vo-surface));
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  min-inline-size: 0;
  padding-block: var(--vo-space-2);
  padding-inline: var(--vo-space-3);
}

.vo-progress__task-head {
  display: flex;
  align-items: center;
  gap: var(--vo-space-2);
  min-inline-size: 0;
}

@mixin progress-badge($text-color) {
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background: var(--vo-surface);
  color: $text-color;
  font-size: var(--vo-text-xs);
  flex-shrink: 0;
  padding-block: 0.125rem;
  padding-inline: var(--vo-space-2);
  white-space: nowrap;
}

.vo-progress__slot-badge {
  @include progress-badge(var(--vo-text-muted));
}

.vo-progress__stage-badge {
  @include progress-badge(var(--vo-accent));
}

.vo-progress__file-name {
  color: var(--vo-text);
  flex: 1 1 0%;
  overflow: hidden;
  min-inline-size: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vo-progress__file-pct {
  color: var(--vo-accent);
  text-align: end;
  flex-shrink: 0;
  inline-size: 4.5ch;
  font-variant-numeric: tabular-nums;
}

.vo-progress__skip {
  font-size: var(--vo-text-xs);
  flex-shrink: 0;
  padding-block: var(--vo-space-1);
  padding-inline: var(--vo-space-2);
}

.vo-progress__task-bar {
  block-size: 6px;
  inline-size: 100%;
  accent-color: var(--vo-accent);
}
</style>
