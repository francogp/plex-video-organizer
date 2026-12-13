import { afterEach, describe, expect, it } from 'vite-plus/test';

import { APP_DEFAULT_TIMEZONE } from '../../src/domain/constants.ts';
import {
  ApiRateLimitError,
  parseExternalResetInfo,
  parseRetryAfterInfo,
  resolveAppTimeZone
} from '../../src/server/services/apiRateLimitGuard.ts';

describe('apiRateLimitGuard', () => {
  const originalTz = process.env['TZ'];

  afterEach(() => {
    if (originalTz === undefined) {
      delete process.env['TZ'];
    } else {
      process.env['TZ'] = originalTz;
    }
  });

  it('resolves APP_DEFAULT_TIMEZONE when TZ is unset or UTC', () => {
    delete process.env['TZ'];
    expect(resolveAppTimeZone()).toBe(APP_DEFAULT_TIMEZONE);

    process.env['TZ'] = 'UTC';
    expect(resolveAppTimeZone()).toBe(APP_DEFAULT_TIMEZONE);

    process.env['TZ'] = 'Etc/UTC';
    expect(resolveAppTimeZone()).toBe(APP_DEFAULT_TIMEZONE);
  });

  it('respects explicit non-UTC TZ environment variable', () => {
    process.env['TZ'] = 'America/New_York';
    expect(resolveAppTimeZone()).toBe('America/New_York');
  });

  it('parses relative retry-after seconds and computes resetAtIso', () => {
    const res = new Response(null, { status: 429, headers: { 'retry-after': '5' } });
    const parsed = parseRetryAfterInfo(res);
    expect(parsed.retryAfterSeconds).toBe(5);
    expect(parsed.resetAtIso).toBeDefined();
    expect(parsed.detail).toContain('5s');
  });

  it('parses epoch x-ratelimit-reset using delta seconds rather than raw epoch', () => {
    const futureEpochSec = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000) + 12;
    const res = new Response(null, {
      status: 429,
      headers: { 'x-ratelimit-reset': String(futureEpochSec) }
    });
    const parsed = parseRetryAfterInfo(res);
    expect(parsed.retryAfterSeconds).toBeGreaterThan(0);
    expect(parsed.retryAfterSeconds).toBeLessThanOrEqual(13);
    expect(parsed.resetAtIso).toBeDefined();
  });

  it('formats external UTC reset timestamp in local ART timezone even under TZ=UTC', () => {
    process.env['TZ'] = 'UTC';
    const parsed = parseExternalResetInfo('05 hours', '2026-12-13 00:00:00 UTC');
    expect(parsed.resetAtIso).toBe('2026-12-13T00:00:00Z');
    // 00:00:00 UTC is 21:00:00 in America/Argentina/Buenos_Aires (UTC-3)
    expect(parsed.detail).toContain('2026-12-12 21:00:00');
  });

  it('stores structured quota fields on ApiRateLimitError', () => {
    const err = new ApiRateLimitError('opensubtitles-rest', 'quota exceeded', {
      httpStatus: 406,
      retryAfterSeconds: 3600,
      resetAtIso: '2026-12-13T00:00:00Z',
      isQuotaExhausted: true,
      remainingDownloads: 0,
      allowedDownloads: 100
    });
    expect(err.httpStatus).toBe(406);
    expect(err.isQuotaExhausted).toBe(true);
    expect(err.remainingDownloads).toBe(0);
    expect(err.allowedDownloads).toBe(100);
  });
});
