<script setup lang="ts">
import {
  computed,
  nextTick,
  onMounted,
  ref,
  useId,
  watch,
  type ComponentPublicInstance
} from 'vue';

import { APP_DEFAULT_TIMEZONE } from '../../domain/constants.ts';
import type { SseLogEvent } from '../../domain/types.ts';
import {
  animatePanelEnter,
  animatePanelLeave,
  animateStaggerList,
  smoothScrollToBottom
} from '../composables/useGsapMotion.ts';
import { formatLocalTimestamp } from '../utils/formatters.ts';
import { getLogsAutoScrollPreference, saveLogsAutoScrollPreference } from '../utils/storage.ts';

const props = withDefaults(
  defineProps<{
    readonly logs: readonly SseLogEvent[];
    readonly appTimeZone?: string;
  }>(),
  {
    appTimeZone: APP_DEFAULT_TIMEZONE
  }
);

const emit = defineEmits<{
  clear: [];
}>();

type LogFilterMode = 'all' | 'errors';

const autoScrollId = useId();
const autoScroll = ref(getLogsAutoScrollPreference());
const filterMode = ref<LogFilterMode>('all');
const listRef = ref<ComponentPublicInstance | HTMLElement | null>(null);
const errorLogs = computed<readonly SseLogEvent[]>(() =>
  props.logs.filter((entry) => entry.level === 'error')
);
const errorCount = computed<number>(() => errorLogs.value.length);
const filteredLogs = computed<readonly SseLogEvent[]>(() =>
  filterMode.value === 'errors' ? errorLogs.value : props.logs
);
const logKeys = computed<readonly string[]>(() => {
  const seen = new Map<string, number>();
  return filteredLogs.value.map((entry) => {
    const base = `${entry.timestamp}|${entry.level}|${entry.message}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return `${base}#${String(count)}`;
  });
});

function resolveListElement(): HTMLElement | null {
  const target = listRef.value;
  if (!target) {
    return null;
  }
  if (target instanceof HTMLElement) {
    return target;
  }
  return target.$el instanceof HTMLElement ? target.$el : null;
}

async function scrollLogsToLatest(): Promise<void> {
  if (!autoScroll.value || filteredLogs.value.length === 0) {
    return;
  }
  await nextTick();
  smoothScrollToBottom(resolveListElement());
}

function onLogsContainerEnter(el: Element, done: () => void): void {
  animatePanelEnter(el, done);
  if (el instanceof HTMLElement && el.classList.contains('vo-logs__list')) {
    if (autoScroll.value) {
      smoothScrollToBottom(el, true);
    }
    animateStaggerList(el, '.vo-logs__item', true);
  }
}

onMounted((): void => {
  const listEl = resolveListElement();
  if (autoScroll.value && filteredLogs.value.length > 0 && listEl) {
    smoothScrollToBottom(listEl, true);
  }
  animateStaggerList(listEl, '.vo-logs__item', true);
});

watch(
  [
    (): readonly SseLogEvent[] => filteredLogs.value,
    (): number => filteredLogs.value.length,
    (): SseLogEvent | undefined => filteredLogs.value.at(-1),
    (): LogFilterMode => filterMode.value
  ],
  (): void => {
    if (!autoScroll.value || filteredLogs.value.length === 0) {
      return;
    }
    smoothScrollToBottom(resolveListElement(), false);
  },
  { flush: 'post' }
);

watch(autoScroll, (enabled: boolean): void => {
  saveLogsAutoScrollPreference(enabled);
  if (enabled) {
    void scrollLogsToLatest();
  }
});
</script>

<template>
  <section class="vo-logs vo-panel" aria-label="Server logs">
    <div class="vo-logs__header">
      <div class="vo-logs__title-group">
        <h2>
          Server Logs
          <span class="vo-badge vo-badge--compact">{{ String(props.logs.length) }}</span>
        </h2>
        <div class="vo-logs__filters" role="group" aria-label="Filter server logs">
          <button
            id="server-logs-filter-all-btn"
            type="button"
            class="vo-logs__filter-btn"
            :class="{ 'vo-logs__filter-btn--active': filterMode === 'all' }"
            :aria-pressed="filterMode === 'all'"
            @click="filterMode = 'all'"
          >
            All
          </button>
          <button
            id="server-logs-filter-errors-btn"
            type="button"
            class="vo-logs__filter-btn vo-logs__filter-btn--error"
            :class="{
              'vo-logs__filter-btn--active': filterMode === 'errors',
              'vo-logs__filter-btn--has-errors': errorCount > 0
            }"
            :aria-pressed="filterMode === 'errors'"
            @click="filterMode = 'errors'"
          >
            Errors
            <span class="vo-badge vo-badge--compact">{{ String(errorCount) }}</span>
          </button>
        </div>
      </div>
      <div class="vo-logs__actions">
        <label :for="autoScrollId" class="vo-logs__autoscroll">
          <input
            :id="autoScrollId"
            v-model="autoScroll"
            type="checkbox"
            class="vo-logs__checkbox"
          />
          <span>Auto-scroll</span>
        </label>
        <button
          id="server-logs-clear-btn"
          type="button"
          class="vo-btn"
          :disabled="props.logs.length === 0"
          @click="emit('clear')"
        >
          <span aria-hidden="true">🧹</span>
          Clear
        </button>
      </div>
    </div>
    <Transition mode="out-in" :css="false" @enter="onLogsContainerEnter" @leave="animatePanelLeave">
      <div v-if="filteredLogs.length === 0" key="empty" class="vo-logs__empty vo-mono">
        {{
          props.logs.length === 0
            ? 'No server logs yet. Click Scan Input or Process Queue to see activity.'
            : 'No error logs.'
        }}
      </div>
      <TransitionGroup
        v-else
        key="list"
        ref="listRef"
        tag="div"
        role="list"
        :css="false"
        class="vo-logs__list vo-mono"
        @enter="animatePanelEnter"
        @leave="animatePanelLeave"
      >
        <div
          v-for="(entry, idx) in filteredLogs"
          :key="logKeys[idx]"
          role="listitem"
          class="vo-logs__item"
          :data-level="entry.level"
        >
          <time class="vo-logs__time" :datetime="entry.timestamp">
            {{ formatLocalTimestamp(entry.timestamp, props.appTimeZone) }}
          </time>
          <span class="vo-logs__level">[{{ entry.level.toUpperCase() }}]</span>
          <span class="vo-logs__msg">{{ entry.message }}</span>
        </div>
      </TransitionGroup>
    </Transition>
  </section>
</template>

<style scoped lang="scss">
.vo-logs {
  display: grid;
  gap: var(--vo-space-3);
  padding: var(--vo-space-4);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-lg);
  background: var(--vo-surface-gradient);
  box-shadow: var(--vo-shadow-panel);
}

.vo-logs__header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: var(--vo-space-2);

  h2 {
    margin: 0;
    font-size: var(--vo-text-md);
  }
}

.vo-logs__title-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-3);
}

.vo-logs__filters {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
  padding: var(--vo-space-1);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background: var(--vo-bg);
}

.vo-logs__filter-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
  padding: var(--vo-space-1) var(--vo-space-2);
  border: 1px solid transparent;
  border-radius: var(--vo-radius-sm);
  background: transparent;
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  font-weight: var(--vo-weight-semibold);
  cursor: pointer;

  &--active {
    background: var(--vo-surface-elevated);
    color: var(--vo-text);
    border-color: var(--vo-border-strong);
  }

  &--error.vo-logs__filter-btn--has-errors {
    color: var(--vo-danger);
  }

  &--error.vo-logs__filter-btn--active {
    background: color-mix(in sRGB, var(--vo-danger) 14%, var(--vo-surface-elevated));
    color: var(--vo-danger);
    border-color: color-mix(in sRGB, var(--vo-danger) 55%, var(--vo-border));
  }
}

.vo-logs__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-3);
}

.vo-logs__autoscroll {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  cursor: pointer;
  user-select: none;
}

.vo-logs__checkbox {
  margin: 0;
  cursor: pointer;
}

.vo-logs__empty {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
}

.vo-logs__list {
  display: grid;
  gap: var(--vo-space-1);
  max-height: 240px;
  margin: 0;
  padding: var(--vo-space-2);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background-color: var(--vo-bg);
  font-size: var(--vo-text-xs);
  overflow-y: auto;
  list-style: none;
}

.vo-logs__item {
  display: flex;
  flex-wrap: wrap;
  gap: var(--vo-space-2);
  line-height: 1.4;

  &[data-level='error'] {
    color: var(--vo-danger);
  }

  &[data-level='warn'] {
    color: var(--vo-warning);
  }
}

.vo-logs__time {
  color: var(--vo-text-muted);
}

.vo-logs__level {
  font-weight: var(--vo-weight-semibold);
}

.vo-logs__msg {
  overflow-wrap: anywhere;
}
</style>
