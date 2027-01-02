<script setup lang="ts" generic="T extends string">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';

import {
  animatePanelEnter,
  animatePanelLeave,
  captureFlipState,
  playFlip
} from '../composables/useGsapMotion.ts';

const MENU_MIN_WIDTH_PX = 228;

const props = defineProps<{
  label: string;
  ariaLabel: string;
  addAriaLabel: string;
  languages: readonly T[];
  allCodes: readonly T[];
  labelsMap: Readonly<Partial<Record<T, string>>>;
  lockedCodes?: readonly T[];
  disabled?: boolean;
}>();

const emit = defineEmits<{
  update: [languages: readonly T[]];
}>();

const searchInputId = useId();
const anchorName = `--vo-lang-${searchInputId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
const menuId = `${searchInputId}-menu`;
const supportsNativePopover =
  typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;
const menuOpen = ref(false);
const alignEnd = ref(false);
const searchQuery = ref('');
const chipsContainerRef = ref<HTMLElement | null>(null);
const pickerRef = ref<HTMLElement | null>(null);
const menuRef = ref<HTMLElement | null>(null);
const searchInputRef = ref<HTMLInputElement | null>(null);

watch(
  () => props.languages,
  async (next, prev) => {
    if (!chipsContainerRef.value || next.join(',') === prev.join(',')) {
      return;
    }
    const state = captureFlipState('.vo-lang-chip', chipsContainerRef.value);
    await nextTick();
    playFlip(state);
  },
  { flush: 'pre' }
);

const availableExtraLanguages = computed<readonly T[]>(() =>
  props.allCodes.filter((code) => !props.languages.includes(code))
);

const filteredExtraLanguages = computed<readonly T[]>(() => {
  const query = searchQuery.value.trim().toLowerCase();
  if (!query) {
    return availableExtraLanguages.value;
  }
  return availableExtraLanguages.value.filter((code) => {
    const label = (props.labelsMap[code] ?? code).toLowerCase();
    return code.toLowerCase().includes(query) || label.includes(query);
  });
});

function moveLanguage(index: number, delta: -1 | 1): void {
  const nextIndex = index + delta;
  if (nextIndex < 0 || nextIndex >= props.languages.length) {
    return;
  }
  const next = [...props.languages];
  const current = next[index];
  const target = next[nextIndex];
  if (!current || !target) {
    return;
  }
  next[index] = target;
  next[nextIndex] = current;
  emit('update', next);
}

const lockedCodeSet = computed<ReadonlySet<T>>(() => new Set(props.lockedCodes ?? []));

function canRemove(code: T): boolean {
  return props.languages.length > 1 && !lockedCodeSet.value.has(code);
}

function removeLanguage(code: T): void {
  if (!canRemove(code)) {
    return;
  }
  emit(
    'update',
    props.languages.filter((c) => c !== code)
  );
}

function closeMenu(): void {
  const menuEl = menuRef.value;
  if (menuEl && typeof menuEl.hidePopover === 'function') {
    try {
      if (menuEl.matches(':popover-open')) {
        menuEl.hidePopover();
      }
    } catch {
      // Ignore in environments where :popover-open or hidePopover is partial
    }
  }
  menuOpen.value = false;
  searchQuery.value = '';
}

function onPopoverToggle(evt: Event): void {
  const toggleEvt = evt as Event & { newState?: string };
  if (toggleEvt.newState === 'closed' && menuOpen.value) {
    menuOpen.value = false;
    searchQuery.value = '';
  }
}

async function toggleMenu(): Promise<void> {
  if (props.disabled) {
    return;
  }
  if (menuOpen.value) {
    closeMenu();
    return;
  }
  searchQuery.value = '';
  const supportsAnchor =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('anchor-name', '--a');
  if (!supportsAnchor) {
    const rect = pickerRef.value?.getBoundingClientRect();
    alignEnd.value = Boolean(
      rect && typeof window !== 'undefined' && rect.left + MENU_MIN_WIDTH_PX > window.innerWidth
    );
  }
  menuOpen.value = true;
  await nextTick();
  const menuEl = menuRef.value;
  if (menuEl && typeof menuEl.showPopover === 'function') {
    try {
      menuEl.showPopover();
    } catch {
      // Fallback to absolute positioning when top-layer popover is unavailable (e.g. happy-dom)
    }
  }
  searchInputRef.value?.focus();
}

function selectLanguage(code: T): void {
  if (!props.languages.includes(code)) {
    emit('update', [...props.languages, code]);
  }
  closeMenu();
}

function selectFirstMatch(): void {
  const first = filteredExtraLanguages.value[0];
  if (first) {
    selectLanguage(first);
  }
}

function handleOutsidePointerDown(evt: PointerEvent): void {
  if (!menuOpen.value) {
    return;
  }
  const root = pickerRef.value;
  if (root && evt.target instanceof Node && !root.contains(evt.target)) {
    closeMenu();
  }
}

onMounted(() => {
  if (!supportsNativePopover) {
    document.addEventListener('pointerdown', handleOutsidePointerDown);
  }
});

onBeforeUnmount(() => {
  if (!supportsNativePopover) {
    document.removeEventListener('pointerdown', handleOutsidePointerDown);
  }
});
</script>

<template>
  <section class="vo-lang-bar vo-panel" :aria-label="props.ariaLabel">
    <span class="vo-lang-bar__label">{{ props.label }}</span>
    <div ref="chipsContainerRef" class="vo-lang-bar__chips">
      <span
        v-for="(lang, idx) in props.languages"
        :key="lang"
        class="vo-lang-chip vo-mono"
        :title="props.labelsMap[lang] ?? lang"
      >
        <span class="vo-lang-chip__rank">{{ idx + 1 }}</span>
        <span>{{ lang }}</span>
        <span class="vo-lang-chip__actions">
          <button
            :id="`${searchInputId}-move-left-${lang}`"
            type="button"
            class="vo-lang-chip__btn"
            :disabled="Boolean(props.disabled) || idx === 0"
            :aria-label="`Move ${lang} earlier`"
            @click="moveLanguage(idx, -1)"
          >
            ‹
          </button>
          <button
            :id="`${searchInputId}-move-right-${lang}`"
            type="button"
            class="vo-lang-chip__btn"
            :disabled="Boolean(props.disabled) || idx === props.languages.length - 1"
            :aria-label="`Move ${lang} later`"
            @click="moveLanguage(idx, 1)"
          >
            ›
          </button>
          <button
            v-if="canRemove(lang)"
            :id="`${searchInputId}-remove-${lang}`"
            type="button"
            class="vo-lang-chip__btn vo-lang-chip__btn--remove"
            :disabled="Boolean(props.disabled)"
            :aria-label="`Remove ${lang}`"
            @click="removeLanguage(lang)"
          >
            ×
          </button>
        </span>
      </span>
      <div v-if="availableExtraLanguages.length > 0" ref="pickerRef" class="vo-lang-picker">
        <button
          :id="`${searchInputId}-add-btn`"
          type="button"
          class="vo-lang-bar__add-btn"
          :style="{ anchorName } as Record<string, string>"
          :aria-label="props.addAriaLabel"
          :aria-expanded="menuOpen"
          :aria-controls="menuId"
          :disabled="props.disabled"
          @click="void toggleMenu()"
        >
          + Add
        </button>
        <Transition :css="false" @enter="animatePanelEnter" @leave="animatePanelLeave">
          <div
            v-if="menuOpen"
            :id="menuId"
            ref="menuRef"
            popover="auto"
            class="vo-lang-picker__menu"
            :class="{ 'vo-lang-picker__menu--end': alignEnd }"
            :style="{ positionAnchor: anchorName } as Record<string, string>"
            @toggle="onPopoverToggle"
          >
            <label :for="searchInputId" class="vo-sr-only">Filter languages</label>
            <input
              :id="searchInputId"
              ref="searchInputRef"
              v-model="searchQuery"
              type="search"
              class="vo-lang-picker__search"
              placeholder="Filter (e.g. kor, spanish)..."
              @keydown.enter.prevent="selectFirstMatch"
              @keydown.escape.prevent="closeMenu"
            />
            <div class="vo-lang-picker__list" role="listbox" :aria-label="props.addAriaLabel">
              <button
                v-for="code in filteredExtraLanguages"
                :id="`${searchInputId}-opt-${code}`"
                :key="code"
                type="button"
                role="option"
                aria-selected="false"
                class="vo-lang-picker__option"
                @click="selectLanguage(code)"
              >
                {{ props.labelsMap[code] ?? code }}
              </button>
              <div v-if="filteredExtraLanguages.length === 0" class="vo-lang-picker__empty">
                No matching languages
              </div>
            </div>
          </div>
        </Transition>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.vo-lang-bar {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-2);
  padding: 4px var(--vo-space-3);

  @media (width >= 1024px) {
    flex-wrap: nowrap;
  }
}

.vo-lang-bar__label {
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  font-weight: var(--vo-weight-semibold);
  white-space: nowrap;
  flex-shrink: 0;
}

.vo-lang-bar__chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--vo-space-1);
}

.vo-lang-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--vo-space-1);
  padding: 0 2px 0 var(--vo-space-2);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background: color-mix(in oklch, var(--vo-accent) 8%, var(--vo-surface));
  font-size: var(--vo-text-xs);
  block-size: 26px;
}

.vo-lang-chip__actions {
  display: inline-flex;
  align-items: center;
  gap: 0;
}

.vo-lang-chip__rank {
  color: var(--vo-text-muted);
}

.vo-lang-chip__btn {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  padding: 0;
  border: none;
  border-radius: var(--vo-radius-sm);
  background: transparent;
  color: var(--vo-text-muted);
  inline-size: 24px;
  block-size: 24px;
  cursor: pointer;

  &:disabled {
    opacity: 0.35;
    cursor: default;
  }

  &:hover:not(:disabled) {
    color: var(--vo-text);
  }
}

.vo-lang-chip__btn--remove:hover:not(:disabled) {
  color: var(--vo-danger);
}

.vo-lang-picker {
  position: relative;
}

.vo-lang-bar__add-btn {
  display: inline-flex;
  align-items: center;
  border: 1px dashed var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background: var(--vo-surface);
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  padding-block: 0;
  padding-inline: var(--vo-space-2);
  block-size: 26px;
  cursor: pointer;

  &:hover:not(:disabled) {
    color: var(--vo-text);
    border-color: var(--vo-border-highlight);
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
}

.vo-lang-picker__menu {
  position: absolute;
  z-index: var(--vo-z-dropdown, 20);
  display: flex;
  flex-direction: column;
  gap: var(--vo-space-1);
  margin: 0;
  padding: var(--vo-space-2);
  border: 1px solid var(--vo-border-highlight);
  border-radius: var(--vo-radius-md);
  background: var(--vo-surface-elevated);
  color: var(--vo-text);
  inset-block-start: calc(100% + var(--vo-space-1));
  inset-inline-start: 0;
  min-inline-size: 220px;
  max-inline-size: calc(100dvw - 2rem);
  box-shadow: var(--vo-shadow-panel);
}

@supports (anchor-name: --vo-anchor) {
  .vo-lang-picker__menu {
    position: fixed;
    inset: auto;
    inset-block-start: anchor(bottom);
    inset-inline-start: anchor(start);
    margin-block-start: var(--vo-space-1);
    position-try-fallbacks: flip-block flip-inline;
  }
}

.vo-lang-picker__menu--end {
  inset-inline: auto 0;
}

@media (width <= 600px) {
  .vo-lang-picker {
    position: static;
  }

  .vo-lang-picker__menu {
    inset-block-start: calc(100% + var(--vo-space-1));
    inset-inline: 0;
    inline-size: 100%;
    min-inline-size: 0;
    max-inline-size: none;
  }
}

.vo-lang-picker__search {
  padding: var(--vo-space-1) var(--vo-space-2);
  border: 1px solid var(--vo-border);
  border-radius: var(--vo-radius-sm);
  background: var(--vo-surface);
  color: var(--vo-text);
  font-size: var(--vo-text-xs);
  inline-size: 100%;

  &:focus {
    outline: 2px solid var(--vo-accent);
    outline-offset: -1px;
  }
}

.vo-lang-picker__list {
  display: flex;
  flex-direction: column;
  max-block-size: 220px;
  overflow-y: auto;
}

.vo-lang-picker__option {
  padding: var(--vo-space-1) var(--vo-space-2);
  border: 0;
  border-radius: var(--vo-radius-sm);
  background: transparent;
  color: var(--vo-text);
  font-size: var(--vo-text-xs);
  text-align: start;
  cursor: pointer;

  &:hover {
    background: color-mix(in oklch, var(--vo-accent) 16%, transparent);
  }
}

.vo-lang-picker__empty {
  padding: var(--vo-space-2);
  color: var(--vo-text-muted);
  font-size: var(--vo-text-xs);
  text-align: center;
}
</style>
