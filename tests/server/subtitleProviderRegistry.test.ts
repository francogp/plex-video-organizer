import { describe, expect, it, vi } from 'vite-plus/test';

import { ApiRateLimitError } from '../../src/server/services/apiRateLimitGuard.ts';
import type { PersistedSubtitleProviderState } from '../../src/server/services/scanCacheDb.ts';
import { SubtitleProviderRegistry } from '../../src/server/services/subtitles/subtitleProviderRegistry.ts';

describe('SubtitleProviderRegistry', () => {
  it('marks unconfigured keyed providers as unconfigured and keyless as ready', () => {
    const reg = new SubtitleProviderRegistry({ config: {} });
    const snaps = reg.getSnapshots();
    const os = snaps.find((s) => s.provider === 'opensubtitles-rest');
    const subdl = snaps.find((s) => s.provider === 'subdl');
    const stremio = snaps.find((s) => s.provider === 'opensubtitles-stremio');

    expect(os?.status).toBe('unconfigured');
    expect(subdl?.status).toBe('unconfigured');
    expect(stremio?.status).toBe('ready');
    expect(reg.isProviderAvailable('opensubtitles-rest')).toBe(false);
    expect(reg.isProviderAvailable('opensubtitles-stremio')).toBe(true);
    expect(reg.getProviderOrder()).toEqual([
      'opensubtitles-rest',
      'subdl',
      'opensubtitles-stremio',
      'yify',
      'gestdown',
      'podnapisi'
    ]);
  });

  it('enforces proactive minIntervalMs pacing per provider', async () => {
    let now = 10_000;
    const sleeps: number[] = [];
    const reg = new SubtitleProviderRegistry({
      config: { subdlApiKey: 'test-key' },
      nowMs: () => now,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        now += ms;
      }
    });

    await reg.executeWithPacing('subdl', async () => 'first');
    await reg.executeWithPacing('subdl', async () => 'second');

    expect(sleeps).toEqual([600]);
  });

  it('applies non-blocking burst cooldown in memory without persisting to SQLite and auto-recovers', async () => {
    let now = 1_797_124_800_000;
    const saved: PersistedSubtitleProviderState[] = [];
    const reg = new SubtitleProviderRegistry({
      config: { subdlApiKey: 'test-key' },
      nowMs: () => now,
      saveState: (state) => saved.push(state)
    });

    await expect(
      reg.executeWithPacing('subdl', async () => {
        throw new ApiRateLimitError('subdl', 'burst', {
          httpStatus: 429,
          retryAfterSeconds: 5
        });
      })
    ).rejects.toThrow('burst');

    expect(saved).toHaveLength(0);
    const snap = reg.getSnapshots().find((s) => s.provider === 'subdl');
    expect(snap?.status).toBe('cooldown');
    expect(snap?.cooldownKind).toBe('burst');
    expect(reg.isProviderAvailable('subdl')).toBe(false);
    expect(reg.hasAnyAvailableProvider()).toBe(true);

    // Advance past 5s burst window
    now += 6_000;
    expect(reg.isProviderAvailable('subdl')).toBe(true);
    expect(reg.getSnapshots().find((s) => s.provider === 'subdl')?.status).toBe('ready');
  });

  it('persists durable quota exhaustion (406) and manual enable/disable toggles', async () => {
    const now = 1_797_124_800_000;
    const persisted = new Map<string, PersistedSubtitleProviderState>();
    const reg = new SubtitleProviderRegistry({
      config: { openSubtitlesApiKey: 'os-key' },
      nowMs: () => now,
      saveState: (state) => persisted.set(state.provider, state)
    });

    await expect(
      reg.executeWithPacing('opensubtitles-rest', async () => {
        throw new ApiRateLimitError('opensubtitles-rest', 'daily limit', {
          httpStatus: 406,
          isQuotaExhausted: true,
          remainingDownloads: 0,
          resetAtIso: '2026-12-14T00:00:00Z'
        });
      })
    ).rejects.toThrow('daily limit');

    const osPersisted = persisted.get('opensubtitles-rest');
    expect(osPersisted?.remainingDownloads).toBe(0);
    expect(osPersisted?.resetAt).toBe('2026-12-14T00:00:00Z');
    expect(reg.getSnapshots().find((s) => s.provider === 'opensubtitles-rest')?.status).toBe(
      'exhausted'
    );

    reg.setProviderEnabled('gestdown', false);
    expect(persisted.get('gestdown')?.enabled).toBe(false);
    expect(reg.isProviderAvailable('gestdown')).toBe(false);
  });

  it('refreshes OpenSubtitles REST quota from /api/v1/infos/user', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              allowed_downloads: 100,
              downloads_count: 18,
              remaining_downloads: 82
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const reg = new SubtitleProviderRegistry({
      config: { openSubtitlesApiKey: 'os-key' },
      fetchFn: fetchMock
    });

    const snaps = await reg.refreshQuotas();
    const os = snaps.find((s) => s.provider === 'opensubtitles-rest');
    expect(os?.remainingDownloads).toBe(82);
    expect(os?.allowedDownloads).toBe(100);
    expect(os?.usedDownloadsToday).toBe(18);
    expect(os?.status).toBe('ready');
  });

  it('refreshes both OpenSubtitles REST and SubDL live quotas', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('api.subdl.com/api/v1/me')) {
        return new Response(
          JSON.stringify({
            status: true,
            apiAccount: {
              resetAt: '2026-12-14T00:00:00.000Z',
              downloads: {
                today: 1,
                limit: 50,
                remaining: 49
              }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            allowed_downloads: 20,
            downloads_count: 20,
            remaining_downloads: 0,
            reset_time_utc: '2026-12-14T00:00:00Z'
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const reg = new SubtitleProviderRegistry({
      config: { openSubtitlesApiKey: 'os-key', subdlApiKey: 'sd-key' },
      nowMs: () => Temporal.Instant.from('2026-12-13T18:00:00Z').epochMilliseconds,
      fetchFn: fetchMock
    });

    const snaps = await reg.refreshQuotas();
    const os = snaps.find((s) => s.provider === 'opensubtitles-rest');
    const subdl = snaps.find((s) => s.provider === 'subdl');

    expect(os?.status).toBe('exhausted');
    expect(os?.remainingDownloads).toBe(0);
    expect(os?.allowedDownloads).toBe(20);
    expect(subdl?.status).toBe('ready');
    expect(subdl?.remainingDownloads).toBe(49);
    expect(subdl?.allowedDownloads).toBe(50);
    expect(subdl?.usedDownloadsToday).toBe(1);
    expect(subdl?.resetAt).toBe('2026-12-14T00:00:00.000Z');
  });

  it('surfaces non-2xx HTTP errors in refreshQuotas() and emits SSE on burst expiry', async () => {
    const logs: string[] = [];
    const emitted: string[][] = [];
    const fetchMock = vi.fn(async () => new Response('Forbidden', { status: 403 }));
    let now = 100_000;
    const reg = new SubtitleProviderRegistry({
      config: { openSubtitlesApiKey: 'os-key', subdlApiKey: 'sd-key' },
      fetchFn: fetchMock,
      nowMs: () => now,
      onLog: (_level, msg) => logs.push(msg),
      onChange: (snaps) => emitted.push(snaps.map((s) => `${s.provider}:${s.status}`))
    });

    const snaps = await reg.refreshQuotas();
    expect(snaps.find((s) => s.provider === 'opensubtitles-rest')?.lastError).toContain('HTTP 403');
    expect(snaps.find((s) => s.provider === 'subdl')?.lastError).toContain('HTTP 403');
    expect(logs.some((l) => l.includes('HTTP 403'))).toBe(true);

    vi.useFakeTimers();
    try {
      reg.recordRateLimit(
        new ApiRateLimitError('gestdown', 'burst 1s', {
          httpStatus: 429,
          retryAfterSeconds: 1
        })
      );
      expect(reg.getSnapshots().find((s) => s.provider === 'gestdown')?.status).toBe('cooldown');
      const countBeforeExpiry = emitted.length;
      now += 4000;
      await vi.advanceTimersByTimeAsync(3100);
      expect(emitted.length).toBeGreaterThan(countBeforeExpiry);
      expect(emitted.at(-1)).toContain('gestdown:ready');
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats HTTP 503 without Retry-After as in-memory 60s burst and hydrates future quota cooldowns', () => {
    const persisted = new Map<string, PersistedSubtitleProviderState>();
    const reg = new SubtitleProviderRegistry({
      config: {},
      nowMs: () => 100_000,
      saveState: (state) => persisted.set(state.provider, state)
    });

    reg.recordRateLimit(new ApiRateLimitError('yify', 'Cloudflare 503', { httpStatus: 503 }));
    const yifySnap = reg.getSnapshots().find((s) => s.provider === 'yify');
    expect(yifySnap?.status).toBe('cooldown');
    expect(yifySnap?.cooldownKind).toBe('burst');
    expect(yifySnap?.resetAt).toBe(
      Temporal.Instant.fromEpochMilliseconds(100_000 + 60_000).toString()
    );
    expect(persisted.has('yify')).toBe(false);

    const futureIso = Temporal.Instant.fromEpochMilliseconds(100_000 + 300_000).toString();
    const reg2 = new SubtitleProviderRegistry({
      config: {},
      nowMs: () => 100_000,
      loadStates: () => [
        {
          provider: 'gestdown',
          enabled: true,
          remainingDownloads: null,
          allowedDownloads: null,
          resetAt: futureIso,
          lastError: '429 long cooldown',
          updatedAt: 99_000
        }
      ]
    });
    reg2.hydrate();
    const gestdownSnap = reg2.getSnapshots().find((s) => s.provider === 'gestdown');
    expect(gestdownSnap?.status).toBe('cooldown');
    expect(gestdownSnap?.cooldownKind).toBe('quota');
    expect(gestdownSnap?.resetAt).toBe(futureIso);
  });

  it('keeps ready status and resetAt across hydrate(), refreshQuotas(), and recordDownloadSuccess() when downloads remain', async () => {
    let now = Temporal.Instant.from('2026-12-13T18:00:00Z').epochMilliseconds;
    const futureResetIso = '2026-12-14T00:00:00.000Z';
    const reg = new SubtitleProviderRegistry({
      config: { openSubtitlesApiKey: 'os-key', subdlApiKey: 'sd-key' },
      nowMs: () => now,
      fetchFn: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('api.subdl.com/api/v1/me')) {
          return new Response(
            JSON.stringify({
              status: true,
              apiAccount: {
                resetAt: futureResetIso,
                downloads: { today: 44, limit: 50, remaining: 6 }
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            data: { allowed_downloads: 20, downloads_count: 3, remaining_downloads: 17 }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
      loadStates: () => [
        {
          provider: 'subdl',
          enabled: true,
          remainingDownloads: 6,
          allowedDownloads: 50,
          resetAt: futureResetIso,
          lastError: null,
          updatedAt: now
        }
      ]
    });

    reg.hydrate();
    const hydratedSubdl = reg.getSnapshots().find((s) => s.provider === 'subdl');
    expect(hydratedSubdl?.status).toBe('ready');
    expect(hydratedSubdl?.resetAt).toBe(futureResetIso);

    const refreshed = await reg.refreshQuotas();
    const os = refreshed.find((s) => s.provider === 'opensubtitles-rest');
    expect(os?.status).toBe('ready');
    expect(os?.resetAt).toBe('2026-12-14T00:00:00Z');

    reg.recordDownloadSuccess('opensubtitles-rest', {
      allowedDownloads: 20,
      remainingDownloads: 16,
      resetAtIso: '2026-12-14T01:00:00Z'
    });
    expect(reg.getSnapshots().find((s) => s.provider === 'opensubtitles-rest')?.resetAt).toBe(
      '2026-12-14T01:00:00Z'
    );

    now = Temporal.Instant.from('2026-12-14T00:00:01Z').epochMilliseconds;
    expect(reg.isProviderSearchable('subdl')).toBe(true);
    expect(reg.getSnapshots().find((s) => s.provider === 'subdl')?.remainingDownloads).toBe(50);

    const unusedReg = new SubtitleProviderRegistry({
      config: { openSubtitlesApiKey: 'os-key', subdlApiKey: 'sd-key' },
      nowMs: () => Temporal.Instant.from('2026-12-13T18:00:00Z').epochMilliseconds,
      fetchFn: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('api.subdl.com/api/v1/me')) {
          return new Response(
            JSON.stringify({
              status: true,
              apiAccount: {
                resetAt: '2026-12-13T17:00:00.000Z',
                downloads: { today: 0, limit: 50, remaining: 50 }
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            data: { allowed_downloads: 20, downloads_count: 0, remaining_downloads: 20 }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    });
    const unusedSnaps = await unusedReg.refreshQuotas();
    expect(unusedSnaps.find((s) => s.provider === 'subdl')?.resetAt).toBeNull();
    expect(unusedSnaps.find((s) => s.provider === 'opensubtitles-rest')?.resetAt).toBeNull();
  });

  it('preserves remainingDownloads after burst cooldown expiry and ignores stale resetAt values', async () => {
    let now = Temporal.Instant.from('2026-12-13T18:00:00Z').epochMilliseconds;
    const reg = new SubtitleProviderRegistry({
      config: { openSubtitlesApiKey: 'os-key', subdlApiKey: 'sd-key' },
      nowMs: () => now,
      fetchFn: async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('api.subdl.com/api/v1/me')) {
          return new Response(
            JSON.stringify({
              status: true,
              apiAccount: {
                resetAt: '2026-12-14T00:00:00.000Z',
                downloads: { today: 44, limit: 50, remaining: 6 }
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              allowed_downloads: 20,
              downloads_count: 20,
              remaining_downloads: 0,
              reset_time_utc: '2026-12-13T17:00:00Z'
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    });

    const refreshed = await reg.refreshQuotas();
    const os = refreshed.find((s) => s.provider === 'opensubtitles-rest');
    expect(os?.status).toBe('exhausted');
    expect(os?.resetAt).toBe('2026-12-14T00:00:00Z');

    reg.recordDownloadSuccess('subdl', {
      allowedDownloads: 50,
      remainingDownloads: 6,
      resetAtIso: '2026-12-13T17:00:00Z'
    });
    expect(reg.getSnapshots().find((s) => s.provider === 'subdl')?.resetAt).toBe(
      '2026-12-14T00:00:00.000Z'
    );

    reg.recordRateLimit(
      new ApiRateLimitError('subdl', 'burst 5s', { httpStatus: 429, retryAfterSeconds: 5 })
    );
    expect(reg.getSnapshots().find((s) => s.provider === 'subdl')?.status).toBe('cooldown');
    now += 6000;
    expect(reg.isProviderSearchable('subdl')).toBe(true);
    const subdlAfterBurst = reg.getSnapshots().find((s) => s.provider === 'subdl');
    expect(subdlAfterBurst?.status).toBe('ready');
    expect(subdlAfterBurst?.remainingDownloads).toBe(6);
  });
});
