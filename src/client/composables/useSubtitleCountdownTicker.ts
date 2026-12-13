import { computed, onMounted, onUnmounted, ref, watch, type ComputedRef, type Ref } from 'vue';

import type { SubtitleProviderQuotaInfo } from '../../domain/types.ts';
import { computeRemainingSeconds, getCurrentEpochMs } from '../utils/formatters.ts';

const TICKER_INTERVAL_MS = 1000;

/** Shares a single 1s reactive clock ticker when any subtitle provider has an active countdown. */
export function useSubtitleCountdownTicker(
  providers:
    | ComputedRef<readonly SubtitleProviderQuotaInfo[]>
    | (() => readonly SubtitleProviderQuotaInfo[])
): { readonly nowMs: Ref<number>; readonly hasActiveTimers: ComputedRef<boolean> } {
  const nowMs = ref<number>(getCurrentEpochMs());
  let tickerId: ReturnType<typeof setInterval> | null = null;

  const list = computed<readonly SubtitleProviderQuotaInfo[]>(() =>
    typeof providers === 'function' ? providers() : providers.value
  );

  const hasActiveTimers = computed<boolean>(() =>
    list.value.some(
      (p) =>
        p.status !== 'disabled' &&
        p.status !== 'unconfigured' &&
        computeRemainingSeconds(p.resetAt, nowMs.value) > 0
    )
  );

  function syncTicker(): void {
    if (hasActiveTimers.value && tickerId === null) {
      nowMs.value = getCurrentEpochMs();
      tickerId = setInterval(() => {
        nowMs.value = getCurrentEpochMs();
      }, TICKER_INTERVAL_MS);
    } else if (!hasActiveTimers.value && tickerId !== null) {
      clearInterval(tickerId);
      tickerId = null;
    }
  }

  watch(hasActiveTimers, syncTicker, { immediate: true });
  onMounted(syncTicker);
  onUnmounted(() => {
    if (tickerId !== null) {
      clearInterval(tickerId);
      tickerId = null;
    }
  });

  return { nowMs, hasActiveTimers };
}
