import { setTimeout as delay } from 'node:timers/promises';

import * as v from 'valibot';

import {
  SUBTITLE_PROVIDER_IDS,
  SUBTITLE_SHORT_BURST_MAX_SECONDS,
  parseIsoEpochMs
} from '../../../domain/constants.ts';
import {
  SubtitleProviderIdSchema,
  type LogLevel,
  type SubtitleCooldownKind,
  type SubtitleProviderAuthMode,
  type SubtitleProviderId,
  type SubtitleProviderQuotaInfo,
  type SubtitleProviderStatus
} from '../../../domain/types.ts';
import type { AppConfig } from '../../config.ts';
import {
  ApiRateLimitError,
  HTTP_NOT_ACCEPTABLE,
  HTTP_SERVICE_UNAVAILABLE,
  HTTP_TOO_MANY_REQUESTS,
  formatExternalApiName,
  parseExternalResetInfo,
  resolveAppTimeZone
} from '../apiRateLimitGuard.ts';
import type { PersistedSubtitleProviderState } from '../scanCacheDb.ts';
import { fetchOpenSubtitlesUserQuota } from './providers/openSubtitlesRestProvider.ts';
import type { FetchLike } from './providers/providerTypes.ts';
import { fetchSubdlUserQuota } from './providers/subdlProvider.ts';

interface ProviderMetadataSpec {
  readonly shortCode: string;
  readonly authMode: SubtitleProviderAuthMode;
  readonly minIntervalMs: number;
  readonly maxConcurrency: number;
}

const PROVIDER_SPECS: Readonly<Record<SubtitleProviderId, ProviderMetadataSpec>> = {
  'opensubtitles-stremio': {
    shortCode: 'ST',
    authMode: 'keyless',
    minIntervalMs: 350,
    maxConcurrency: 2
  },
  gestdown: {
    shortCode: 'GD',
    authMode: 'keyless',
    minIntervalMs: 1100,
    maxConcurrency: 1
  },
  yify: {
    shortCode: 'YF',
    authMode: 'keyless',
    minIntervalMs: 1100,
    maxConcurrency: 1
  },
  podnapisi: {
    shortCode: 'PN',
    authMode: 'keyless',
    minIntervalMs: 1100,
    maxConcurrency: 1
  },
  'opensubtitles-rest': {
    shortCode: 'OS',
    authMode: 'keyed',
    minIntervalMs: 350,
    maxConcurrency: 1
  },
  subdl: {
    shortCode: 'SD',
    authMode: 'keyed',
    minIntervalMs: 600,
    maxConcurrency: 1
  }
};

const DEFAULT_BURST_COOLDOWN_SECONDS = 5;
const MIN_BURST_COOLDOWN_SECONDS = 3;
const BURST_EXPIRY_BUFFER_MS = 50;
const FALLBACK_CLOUDFLARE_COOLDOWN_SECONDS = 60;
const FALLBACK_KEYLESS_LONG_COOLDOWN_SECONDS = 15 * 60;
const MS_PER_SECOND = 1000;
const COOLDOWN_POLL_INTERVAL_MS = 200;

interface MutableProviderEntry {
  readonly provider: SubtitleProviderId;
  enabled: boolean;
  status: SubtitleProviderStatus;
  remainingDownloads: number | null;
  allowedDownloads: number | null;
  usedDownloadsToday: number;
  usageDay: string;
  resetAt: string | null;
  cooldownKind: SubtitleCooldownKind | null;
  lastError: string | null;
  lastCheckedAt: string | null;
  inFlight: number;
  nextAllowedAtMs: number;
  readonly waiters: (() => void)[];
}

export interface SubtitleQuotaUpdate {
  readonly remainingDownloads?: number;
  readonly allowedDownloads?: number;
  readonly resetAtIso?: string;
}

export interface SubtitleProviderRegistryDeps {
  readonly config: Pick<
    AppConfig,
    'openSubtitlesApiKey' | 'openSubtitlesUsername' | 'openSubtitlesPassword' | 'subdlApiKey'
  >;
  readonly loadStates?: () => readonly PersistedSubtitleProviderState[];
  readonly saveState?: (state: PersistedSubtitleProviderState) => void;
  readonly fetchFn?: FetchLike;
  readonly onChange?: (snapshots: readonly SubtitleProviderQuotaInfo[]) => void;
  readonly onLog?: (level: LogLevel, message: string) => void;
  readonly nowMs?: () => number;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

/** Returns the authentication mode (`keyless` or `keyed`) for a subtitle provider. */
export function getSubtitleProviderAuthMode(
  provider: SubtitleProviderId
): SubtitleProviderAuthMode {
  return PROVIDER_SPECS[provider].authMode;
}

/** Validates that `rawOrder` contains all 6 unique `SubtitleProviderId`s, or returns `null`. */
export function parseCompleteSubtitleProviderOrder(
  rawOrder: unknown
): readonly SubtitleProviderId[] | null {
  const parsed = v.safeParse(v.array(SubtitleProviderIdSchema), rawOrder);
  if (
    !parsed.success ||
    parsed.output.length !== SUBTITLE_PROVIDER_IDS.length ||
    new Set(parsed.output).size !== SUBTITLE_PROVIDER_IDS.length
  ) {
    return null;
  }
  return parsed.output;
}

function getLocalCalendarDay(epochMs: number): string {
  return Temporal.Instant.fromEpochMilliseconds(epochMs)
    .toZonedDateTimeISO(resolveAppTimeZone())
    .toPlainDate()
    .toString();
}

const UTC_RESET_TIME_ZONE = 'UTC';

function computeNextUtcMidnightIso(epochMs: number): string {
  const utcDate =
    Temporal.Instant.fromEpochMilliseconds(epochMs).toZonedDateTimeISO(UTC_RESET_TIME_ZONE);
  return utcDate
    .toPlainDate()
    .add({ days: 1 })
    .toZonedDateTime(UTC_RESET_TIME_ZONE)
    .toInstant()
    .toString();
}

function toFutureResetIso(resetAtIso: string | undefined, now: number): string | null {
  if (!resetAtIso) {
    return null;
  }
  const parsedMs = parseIsoEpochMs(resetAtIso);
  return parsedMs !== null && parsedMs > now ? resetAtIso : null;
}

export function isSubtitleProviderConfigured(
  provider: SubtitleProviderId,
  config: SubtitleProviderRegistryDeps['config']
): boolean {
  if (provider === 'opensubtitles-rest') {
    return Boolean(config.openSubtitlesApiKey?.trim());
  }
  if (provider === 'subdl') {
    return Boolean(config.subdlApiKey?.trim());
  }
  return true;
}

function createInitialEntry(
  provider: SubtitleProviderId,
  configured: boolean,
  usageDay: string
): MutableProviderEntry {
  return {
    provider,
    enabled: true,
    status: configured ? 'ready' : 'unconfigured',
    remainingDownloads: null,
    allowedDownloads: null,
    usedDownloadsToday: 0,
    usageDay,
    resetAt: null,
    cooldownKind: null,
    lastError: null,
    lastCheckedAt: null,
    inFlight: 0,
    nextAllowedAtMs: 0,
    waiters: []
  };
}

function resolveActiveStatus(entry: MutableProviderEntry): SubtitleProviderStatus {
  if (entry.remainingDownloads === 0) {
    return 'exhausted';
  }
  if (entry.cooldownKind !== null && entry.resetAt) {
    return 'cooldown';
  }
  return 'ready';
}

export class SubtitleProviderRegistry {
  readonly #deps: SubtitleProviderRegistryDeps;
  readonly #nowMs: () => number;
  readonly #sleepFn: (ms: number) => Promise<void>;
  readonly #entries = new Map<SubtitleProviderId, MutableProviderEntry>();
  readonly #burstTimers = new Map<SubtitleProviderId, ReturnType<typeof setTimeout>>();
  #providerOrder: SubtitleProviderId[] = [...SUBTITLE_PROVIDER_IDS];

  public constructor(deps: SubtitleProviderRegistryDeps) {
    this.#deps = deps;
    this.#nowMs = deps.nowMs ?? ((): number => Temporal.Now.instant().epochMilliseconds);
    this.#sleepFn = deps.sleepFn ?? ((ms: number): Promise<void> => delay(ms));
    const today = getLocalCalendarDay(this.#nowMs());
    for (const id of SUBTITLE_PROVIDER_IDS) {
      const configured = isSubtitleProviderConfigured(id, deps.config);
      this.#entries.set(id, createInitialEntry(id, configured, today));
    }
  }

  /** Hydrates durable provider states from SQLite, expiring stale cooldowns. */
  public hydrate(): void {
    const persisted = this.#deps.loadStates?.() ?? [];
    for (const row of persisted) {
      const entry = this.#entries.get(row.provider);
      if (!entry) {
        continue;
      }
      entry.enabled = row.enabled;
      entry.remainingDownloads = row.remainingDownloads;
      entry.allowedDownloads = row.allowedDownloads;
      entry.resetAt = row.resetAt;
      const isInformativeReadyReset =
        row.remainingDownloads !== null && row.remainingDownloads > 0 && row.lastError === null;
      entry.cooldownKind = row.resetAt && !isInformativeReadyReset ? 'quota' : null;
      entry.lastError = row.lastError;
      this.#reconcileEntry(entry);
    }
  }

  #reconcileUsageDay(entry: MutableProviderEntry, now: number): boolean {
    const today = getLocalCalendarDay(now);
    if (entry.usageDay === today) {
      return false;
    }
    entry.usageDay = today;
    if (entry.usedDownloadsToday === 0) {
      return false;
    }
    entry.usedDownloadsToday = 0;
    return true;
  }

  #reconcileResetWindow(
    entry: MutableProviderEntry,
    now: number
  ): { readonly changed: boolean; readonly resolved: boolean } {
    if (!entry.resetAt) {
      return { changed: false, resolved: false };
    }
    const resetMs = parseIsoEpochMs(entry.resetAt);
    if (resetMs === null) {
      return { changed: false, resolved: false };
    }
    if (now >= resetMs) {
      const isDailyQuotaReset = entry.remainingDownloads === 0 || entry.cooldownKind === null;
      entry.resetAt = null;
      entry.cooldownKind = null;
      entry.lastError = null;
      if (isDailyQuotaReset && entry.allowedDownloads !== null) {
        entry.remainingDownloads = entry.allowedDownloads;
      }
      entry.status = 'ready';
      return { changed: true, resolved: true };
    }
    if (entry.status === 'ready' && entry.cooldownKind !== null) {
      entry.status = resolveActiveStatus(entry);
      return { changed: true, resolved: false };
    }
    return { changed: false, resolved: false };
  }

  #reconcileEntry(entry: MutableProviderEntry): boolean {
    const now = this.#nowMs();
    let changed = this.#reconcileUsageDay(entry, now);

    const configured = isSubtitleProviderConfigured(entry.provider, this.#deps.config);
    if (!configured) {
      if (entry.status !== 'unconfigured') {
        entry.status = 'unconfigured';
        return true;
      }
      return changed;
    }

    if (!entry.enabled) {
      if (entry.status !== 'disabled') {
        entry.status = 'disabled';
        return true;
      }
      return changed;
    }

    const resetResult = this.#reconcileResetWindow(entry, now);
    changed = changed || resetResult.changed;
    if (resetResult.resolved) {
      return true;
    }

    if (entry.remainingDownloads === 0 && entry.status !== 'exhausted') {
      entry.status = 'exhausted';
      entry.cooldownKind = 'quota';
      return true;
    }
    if (entry.status === 'disabled' || entry.status === 'unconfigured') {
      entry.status = resolveActiveStatus(entry);
      return true;
    }
    return changed;
  }

  #persistDurable(entry: MutableProviderEntry): void {
    this.#deps.saveState?.({
      provider: entry.provider,
      enabled: entry.enabled,
      remainingDownloads: entry.remainingDownloads,
      allowedDownloads: entry.allowedDownloads,
      resetAt: entry.cooldownKind === 'burst' ? null : entry.resetAt,
      lastError: entry.cooldownKind === 'burst' ? null : entry.lastError,
      updatedAt: this.#nowMs()
    });
  }

  #scheduleBurstExpiry(provider: SubtitleProviderId, delayMs: number): void {
    const existing = this.#burstTimers.get(provider);
    if (existing !== undefined) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.#burstTimers.delete(provider);
      this.#emitSnapshots();
    }, delayMs);
    if (typeof timer === 'object' && typeof timer.unref === 'function') {
      timer.unref();
    }
    this.#burstTimers.set(provider, timer);
  }

  #emitSnapshots(): void {
    this.#deps.onChange?.(this.getSnapshots());
  }

  /** Returns the current failover priority order of subtitle providers. */
  public getProviderOrder(): readonly SubtitleProviderId[] {
    return this.#providerOrder;
  }

  /** Updates the failover priority order of subtitle providers and emits SSE snapshots. */
  public setProviderOrder(order: readonly SubtitleProviderId[]): SubtitleProviderQuotaInfo[] {
    const validated = parseCompleteSubtitleProviderOrder(order);
    if (!validated) {
      throw new Error('Subtitle provider order must contain all 6 unique providers.');
    }
    this.#providerOrder = [...validated];
    const snapshots = this.getSnapshots();
    this.#deps.onChange?.(snapshots);
    return snapshots;
  }

  /** Returns live snapshots for all 6 subtitle providers in user-configured failover order. */
  public getSnapshots(): SubtitleProviderQuotaInfo[] {
    const snapshots: SubtitleProviderQuotaInfo[] = [];
    for (const id of this.#providerOrder) {
      const entry = this.#entries.get(id)!;
      this.#reconcileEntry(entry);
      const spec = PROVIDER_SPECS[id];
      snapshots.push({
        provider: id,
        displayName: formatExternalApiName(id),
        shortCode: spec.shortCode,
        authMode: spec.authMode,
        configured: isSubtitleProviderConfigured(id, this.#deps.config),
        enabled: entry.enabled,
        status: entry.status,
        remainingDownloads: entry.remainingDownloads,
        allowedDownloads: entry.allowedDownloads,
        usedDownloadsToday: entry.usedDownloadsToday,
        resetAt: entry.resetAt,
        cooldownKind: entry.cooldownKind,
        lastError: entry.lastError,
        lastCheckedAt: entry.lastCheckedAt
      });
    }
    return snapshots;
  }

  /** Returns the reconciled status for a single provider without allocating snapshots. */
  public getProviderStatus(provider: SubtitleProviderId): SubtitleProviderStatus | undefined {
    const entry = this.#entries.get(provider);
    if (!entry) {
      return undefined;
    }
    const changed = this.#reconcileEntry(entry);
    if (changed) {
      this.#persistDurable(entry);
      this.#emitSnapshots();
    }
    return entry.status;
  }

  /** Returns true when the provider is configured, enabled, and currently `ready`. */
  public isProviderAvailable(provider: SubtitleProviderId): boolean {
    return this.isProviderSearchable(provider, false);
  }

  /** Returns true when the provider can be searched (`ready`, or `exhausted` if `allowExhausted`). */
  public isProviderSearchable(provider: SubtitleProviderId, allowExhausted = false): boolean {
    const entry = this.#entries.get(provider);
    if (!entry) {
      return false;
    }
    const changed = this.#reconcileEntry(entry);
    if (changed) {
      this.#persistDurable(entry);
      this.#emitSnapshots();
    }
    return entry.status === 'ready' || (allowExhausted && entry.status === 'exhausted');
  }

  /** Returns true if at least one enabled & configured provider is `ready` or in temporary `cooldown`. */
  public hasAnyAvailableProvider(): boolean {
    for (const id of SUBTITLE_PROVIDER_IDS) {
      const entry = this.#entries.get(id)!;
      this.#reconcileEntry(entry);
      if (entry.status === 'ready' || entry.status === 'cooldown') {
        return true;
      }
    }
    return false;
  }

  /** Returns true when no provider is `ready` and at least one is in `cooldown`. */
  public hasOnlyCoolingDownProviders(): boolean {
    let hasCooldown = false;
    for (const id of SUBTITLE_PROVIDER_IDS) {
      const entry = this.#entries.get(id)!;
      this.#reconcileEntry(entry);
      if (entry.status === 'ready') {
        return false;
      }
      if (entry.status === 'cooldown') {
        hasCooldown = true;
      }
    }
    return hasCooldown;
  }

  /** Sleeps cooperatively until the soonest cooling-down provider recovers, or cancelled. */
  public async waitForSoonestCooldown(isCancelled?: () => boolean): Promise<boolean> {
    let soonestMs = Number.POSITIVE_INFINITY;
    for (const id of SUBTITLE_PROVIDER_IDS) {
      const entry = this.#entries.get(id)!;
      this.#reconcileEntry(entry);
      if (entry.status === 'cooldown' && entry.resetAt) {
        const ms = parseIsoEpochMs(entry.resetAt);
        if (ms !== null && ms < soonestMs) {
          soonestMs = ms;
        }
      }
    }
    if (!Number.isFinite(soonestMs)) {
      return false;
    }
    while (this.#nowMs() < soonestMs) {
      if (isCancelled?.()) {
        return false;
      }
      const remaining = soonestMs - this.#nowMs();
      await this.#sleepFn(Math.min(remaining, COOLDOWN_POLL_INTERVAL_MS));
    }
    this.#emitSnapshots();
    return true;
  }

  async #acquireSlot(entry: MutableProviderEntry): Promise<void> {
    const spec = PROVIDER_SPECS[entry.provider];
    while (entry.inFlight >= spec.maxConcurrency) {
      await new Promise<void>((resolve) => {
        entry.waiters.push(resolve);
      });
    }
    entry.inFlight += 1;
    const waitMs = entry.nextAllowedAtMs - this.#nowMs();
    if (waitMs > 0) {
      await this.#sleepFn(waitMs);
    }
    entry.nextAllowedAtMs = this.#nowMs() + spec.minIntervalMs;
  }

  #releaseSlot(entry: MutableProviderEntry): void {
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    const next = entry.waiters.shift();
    next?.();
  }

  /** Executes `fn` under per-provider pacing; skips immediately if unavailable or on burst/quota error. */
  public async executeWithPacing<T>(
    provider: SubtitleProviderId,
    fn: () => Promise<T>,
    options?: { readonly allowExhausted?: boolean }
  ): Promise<T> {
    const allowExhausted = Boolean(options?.allowExhausted);
    const entry = this.#entries.get(provider);
    if (!entry || !this.isProviderSearchable(provider, allowExhausted)) {
      throw new ApiRateLimitError(
        provider,
        `${formatExternalApiName(provider)} is currently unavailable (${entry?.status ?? 'unknown'}).`,
        { resetAtIso: entry?.resetAt ?? undefined }
      );
    }

    await this.#acquireSlot(entry);
    try {
      if (!this.isProviderSearchable(provider, allowExhausted)) {
        throw new ApiRateLimitError(
          provider,
          `${formatExternalApiName(provider)} became unavailable while queued.`,
          { resetAtIso: entry.resetAt ?? undefined }
        );
      }
      return await fn();
    } catch (err) {
      if (err instanceof ApiRateLimitError) {
        this.recordRateLimit(err);
      }
      throw err;
    } finally {
      this.#releaseSlot(entry);
    }
  }

  /** Classifies and applies an `ApiRateLimitError` to the affected provider only. */
  public recordRateLimit(err: ApiRateLimitError): void {
    const parsedProvider = v.safeParse(SubtitleProviderIdSchema, err.provider);
    if (!parsedProvider.success) {
      return;
    }
    const entry = this.#entries.get(parsedProvider.output);
    if (!entry) {
      return;
    }
    const now = this.#nowMs();
    const spec = PROVIDER_SPECS[parsedProvider.output];
    const isQuotaExhausted =
      Boolean(err.isQuotaExhausted) ||
      err.httpStatus === HTTP_NOT_ACCEPTABLE ||
      err.remainingDownloads === 0;

    if (typeof err.remainingDownloads === 'number') {
      entry.remainingDownloads = Math.max(0, err.remainingDownloads);
    }
    if (typeof err.allowedDownloads === 'number') {
      entry.allowedDownloads = Math.max(0, err.allowedDownloads);
    }

    if (isQuotaExhausted) {
      entry.status = 'exhausted';
      entry.cooldownKind = 'quota';
      entry.resetAt = err.resetAtIso ?? computeNextUtcMidnightIso(now);
      entry.lastError = err.message;
      entry.lastCheckedAt = Temporal.Instant.fromEpochMilliseconds(now).toString();
      this.#persistDurable(entry);
      this.#emitSnapshots();
      return;
    }

    const waitSeconds =
      typeof err.retryAfterSeconds === 'number'
        ? err.retryAfterSeconds
        : err.httpStatus === HTTP_SERVICE_UNAVAILABLE
          ? FALLBACK_CLOUDFLARE_COOLDOWN_SECONDS
          : DEFAULT_BURST_COOLDOWN_SECONDS;

    if (
      err.httpStatus === HTTP_SERVICE_UNAVAILABLE ||
      (err.httpStatus === HTTP_TOO_MANY_REQUESTS && waitSeconds <= SUBTITLE_SHORT_BURST_MAX_SECONDS)
    ) {
      const burstSeconds = Math.max(MIN_BURST_COOLDOWN_SECONDS, waitSeconds);
      entry.status = 'cooldown';
      entry.cooldownKind = 'burst';
      entry.resetAt = Temporal.Instant.fromEpochMilliseconds(
        now + burstSeconds * MS_PER_SECOND
      ).toString();
      entry.lastError = err.message;
      entry.lastCheckedAt = Temporal.Instant.fromEpochMilliseconds(now).toString();
      this.#deps.onLog?.(
        'warn',
        `[API Burst: ${formatExternalApiName(err.provider)}] ${err.message} Cooling down for ${String(burstSeconds)}s while other providers continue.`
      );
      this.#scheduleBurstExpiry(
        parsedProvider.output,
        burstSeconds * MS_PER_SECOND + BURST_EXPIRY_BUFFER_MS
      );
      // Burst cooldowns stay in memory only; emit live SSE update for header logo pulse.
      this.#emitSnapshots();
      return;
    }

    entry.status =
      spec.authMode === 'keyed' && entry.remainingDownloads === 0 ? 'exhausted' : 'cooldown';
    entry.cooldownKind = 'quota';
    const fallbackMs =
      (spec.authMode === 'keyless'
        ? FALLBACK_KEYLESS_LONG_COOLDOWN_SECONDS
        : FALLBACK_CLOUDFLARE_COOLDOWN_SECONDS) * MS_PER_SECOND;
    entry.resetAt =
      err.resetAtIso ?? Temporal.Instant.fromEpochMilliseconds(now + fallbackMs).toString();
    entry.lastError = err.message;
    entry.lastCheckedAt = Temporal.Instant.fromEpochMilliseconds(now).toString();
    this.#persistDurable(entry);
    this.#emitSnapshots();
  }

  /** Records a successful download and updates live quota counters when provided. */
  public recordDownloadSuccess(
    provider: SubtitleProviderId,
    quotaUpdate?: SubtitleQuotaUpdate
  ): void {
    const entry = this.#entries.get(provider);
    if (!entry) {
      return;
    }
    const now = this.#nowMs();
    this.#reconcileEntry(entry);
    entry.usedDownloadsToday += 1;
    entry.lastCheckedAt = Temporal.Instant.fromEpochMilliseconds(now).toString();
    let durableChanged = false;

    if (typeof quotaUpdate?.allowedDownloads === 'number') {
      entry.allowedDownloads = Math.max(0, quotaUpdate.allowedDownloads);
      durableChanged = true;
    }
    if (typeof quotaUpdate?.remainingDownloads === 'number') {
      entry.remainingDownloads = Math.max(0, quotaUpdate.remainingDownloads);
      durableChanged = true;
    } else if (entry.remainingDownloads !== null && entry.remainingDownloads > 0) {
      entry.remainingDownloads -= 1;
      durableChanged = true;
    }

    const futureResetAt = toFutureResetIso(quotaUpdate?.resetAtIso, now);
    if (entry.remainingDownloads === 0) {
      entry.status = 'exhausted';
      entry.cooldownKind = 'quota';
      entry.resetAt = futureResetAt ?? entry.resetAt ?? computeNextUtcMidnightIso(now);
      durableChanged = true;
    } else if (entry.status === 'cooldown' && entry.cooldownKind === 'burst') {
      entry.status = 'ready';
      entry.cooldownKind = null;
      entry.resetAt = futureResetAt;
      entry.lastError = null;
      if (futureResetAt !== null) {
        durableChanged = true;
      }
    } else if (futureResetAt !== null) {
      entry.resetAt = futureResetAt;
      durableChanged = true;
    }

    if (durableChanged) {
      this.#persistDurable(entry);
    }
    this.#emitSnapshots();
  }

  /** Persists a manual enable/disable toggle for a subtitle provider and broadcasts SSE. */
  public setProviderEnabled(
    provider: SubtitleProviderId,
    enabled: boolean
  ): SubtitleProviderQuotaInfo[] {
    const entry = this.#entries.get(provider);
    if (!entry) {
      return this.getSnapshots();
    }
    entry.enabled = enabled;
    if (!enabled) {
      entry.status = 'disabled';
    } else {
      this.#reconcileEntry(entry);
    }
    this.#persistDurable(entry);
    const snapshots = this.getSnapshots();
    this.#deps.onChange?.(snapshots);
    return snapshots;
  }

  async #refreshKeyedProvider(
    provider: 'opensubtitles-rest' | 'subdl',
    now: number,
    fetchQuota: () => Promise<{
      readonly allowedDownloads: number;
      readonly downloadsCount: number;
      readonly remainingDownloads: number;
      readonly resetAtIso?: string;
    } | null>
  ): Promise<void> {
    if (!isSubtitleProviderConfigured(provider, this.#deps.config)) {
      return;
    }
    const entry = this.#entries.get(provider)!;
    await this.#acquireSlot(entry);
    try {
      const quota = await fetchQuota();
      if (!quota) {
        return;
      }
      entry.allowedDownloads = quota.allowedDownloads;
      entry.remainingDownloads = quota.remainingDownloads;
      entry.usedDownloadsToday = quota.downloadsCount;
      const futureResetAt = toFutureResetIso(quota.resetAtIso, now);
      if (quota.remainingDownloads === 0) {
        entry.status = entry.enabled ? 'exhausted' : 'disabled';
        entry.cooldownKind = 'quota';
        entry.resetAt = futureResetAt ?? computeNextUtcMidnightIso(now);
      } else {
        entry.cooldownKind = null;
        entry.resetAt = futureResetAt;
        entry.lastError = null;
        entry.status = entry.enabled ? 'ready' : 'disabled';
      }
      this.#persistDurable(entry);
    } catch (err) {
      if (err instanceof ApiRateLimitError) {
        this.recordRateLimit(err);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        entry.lastError = msg;
        this.#deps.onLog?.(
          'warn',
          `Failed to refresh ${formatExternalApiName(provider)} quota: ${msg}`
        );
      }
    } finally {
      this.#releaseSlot(entry);
    }
  }

  /** Refreshes live quotas from OpenSubtitles REST and SubDL and reconciles all providers. */
  public async refreshQuotas(): Promise<SubtitleProviderQuotaInfo[]> {
    const now = this.#nowMs();
    const checkedIso = Temporal.Instant.fromEpochMilliseconds(now).toString();

    await this.#refreshKeyedProvider('opensubtitles-rest', now, async () => {
      const quota = await fetchOpenSubtitlesUserQuota(
        this.#deps.config.openSubtitlesApiKey,
        {
          username: this.#deps.config.openSubtitlesUsername,
          password: this.#deps.config.openSubtitlesPassword
        },
        this.#deps.fetchFn
      );
      if (!quota) {
        return null;
      }
      const parsedReset = quota.resetTimeUtc
        ? parseExternalResetInfo(undefined, quota.resetTimeUtc)
        : undefined;
      return {
        allowedDownloads: quota.allowedDownloads,
        downloadsCount: quota.downloadsCount,
        remainingDownloads: quota.remainingDownloads,
        resetAtIso:
          parsedReset?.resetAtIso ??
          (quota.downloadsCount > 0 ? computeNextUtcMidnightIso(now) : undefined)
      };
    });

    await this.#refreshKeyedProvider('subdl', now, () =>
      fetchSubdlUserQuota(this.#deps.config.subdlApiKey, this.#deps.fetchFn)
    );

    for (const entry of this.#entries.values()) {
      entry.lastCheckedAt = checkedIso;
    }

    const snapshots = this.getSnapshots();
    const readyCount = snapshots.filter((s) => s.status === 'ready').length;
    this.#deps.onLog?.(
      'info',
      `Refreshed subtitle provider quotas (${String(readyCount)}/${String(snapshots.length)} ready).`
    );
    this.#deps.onChange?.(snapshots);
    return snapshots;
  }
}
