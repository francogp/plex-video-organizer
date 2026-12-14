import { expect, test, type Page } from '@playwright/test';

function buildMockItems(count: number): readonly Record<string, unknown>[] {
  return Array.from({ length: count }, (_, idx) => {
    const id = `item-${String(idx)}`;
    const title = `Sample Movie ${String(idx).padStart(3, '0')}`;
    return {
      id,
      sourcePath: `/input/${title} (2024).mkv`,
      relativePath: `${title} (2024).mkv`,
      fileName: `${title} (2024).mkv`,
      mediaKind: 'movie',
      category: 'movies',
      parsedTitle: title,
      parsedYear: 2024,
      episodeOrder: 'aired',
      include: true,
      tags: [],
      probe: {
        formatName: 'matroska',
        durationSeconds: 5400,
        sizeBytes: 2_000_000_000 + idx,
        bitrateBps: 4_000_000,
        videoStreams: [{ codecName: 'h264', width: 1920, height: 1080 }],
        audioStreams: [{ streamOrder: 0, codecName: 'aac', language: 'eng', channels: 2 }],
        subtitleStreams: []
      },
      externalSubtitles: [],
      trackSelection: {
        audioTracks: [{ streamOrder: 0, language: 'eng', include: true, isDefault: true }],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      candidates: [],
      warnings: []
    };
  });
}

function buildMockVerifierEntries(count: number): readonly Record<string, unknown>[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `movies:Movie ${String(idx)}`,
    category: 'movies',
    mediaKind: 'movie',
    currentRootName: `Movie ${String(idx)}`,
    expectedRootName: `Movie ${String(idx)} (2024)`,
    issues: ['MISSING_YEAR'],
    steps: [
      {
        kind: 'file',
        fromRelative: `Movie ${String(idx)}/movie.mkv`,
        toRelative: `Movie ${String(idx)} (2024)/Movie ${String(idx)} (2024).mkv`
      }
    ],
    resolvedTitle: `Movie ${String(idx)}`,
    resolvedYear: 2024
  }));
}

async function setupMockBackend(
  page: Page,
  options: {
    readonly itemCount: number;
    readonly verifierCount: number;
    readonly phase: 'PROCESSING' | 'SCANNING';
    readonly activeJob: Record<string, unknown>;
    readonly sseProgressTicks?: readonly Record<string, unknown>[];
    readonly sseDelayMs?: number;
  }
): Promise<void> {
  const items = buildMockItems(options.itemCount);
  const verifierEntries = buildMockVerifierEntries(options.verifierCount);

  const initialState = {
    phase: options.phase,
    clientId: 'e2e-client',
    lockOwnerClientId: 'e2e-client',
    mountPaths: {
      moviesDir: '/movies',
      documentariesDir: '/docs',
      animatedMoviesDir: '/anim-movies',
      tvShowsDir: '/tv',
      animatedSeriesDir: '/anim-tv'
    },
    preferredLanguages: ['eng', 'spa'],
    audioPreferredLanguages: ['spa', 'eng'],
    canProcessQueue: true,
    isInitializing: false,
    appTimeZone: 'UTC',
    subtitleProviders: [],
    activeJob: options.activeJob,
    errorMessage: null,
    lastJobErrors: [],
    preflightConflicts: [],
    savedConflictResolutions: {},
    logs: [],
    items,
    verifier: {
      scanning: false,
      fixing: false,
      scannedAt: '2026-12-14T16:00:00Z',
      entries: verifierEntries,
      summary: {
        total: verifierEntries.length,
        issues: verifierEntries.length,
        compliant: 0,
        fixable: verifierEntries.length,
        skipped: 0
      },
      lastError: null
    }
  };

  await page.route('**/api/state', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(initialState)
    });
  });

  await page.route('**/api/lock', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, lockOwnerClientId: 'e2e-client' })
    });
  });

  await page.route('**/api/mounts', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(initialState.mountPaths)
    });
  });

  let sseTickIndex = 0;
  await page.route('**/api/events*', async (route) => {
    const ticks = options.sseProgressTicks ?? [
      { ...options.activeJob, percent: options.activeJob.currentPercent ?? 10 },
      { ...options.activeJob, completedItems: 1, currentPercent: 20, percent: 20 },
      { ...options.activeJob, completedItems: 2, currentPercent: 40, percent: 40 }
    ];
    const tick = ticks[Math.min(sseTickIndex, ticks.length - 1)] ?? options.activeJob;
    sseTickIndex += 1;
    if (options.sseDelayMs && options.sseDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.sseDelayMs));
    }
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: {
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      },
      body: `retry: 100\nevent: progress\ndata: ${JSON.stringify(tick)}\n\n`
    });
  });
}

interface PerfMetrics {
  cls: number;
  longTasks: number[];
}

interface PerfMetricsWindow {
  __perfMetrics: PerfMetrics;
}

async function resetPerfMetrics(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as PerfMetricsWindow).__perfMetrics = { cls: 0, longTasks: [] };
  });
}

async function readPerfMetrics(page: Page): Promise<PerfMetrics> {
  return page.evaluate(() => (window as unknown as PerfMetricsWindow).__perfMetrics);
}

async function installPerfObservers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as PerfMetricsWindow;
    w.__perfMetrics = { cls: 0, longTasks: [] };

    if (typeof PerformanceObserver !== 'undefined') {
      try {
        const clsObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as unknown as {
            hadRecentInput?: boolean;
            value?: number;
          }[]) {
            if (!entry.hadRecentInput && typeof entry.value === 'number') {
              w.__perfMetrics.cls += entry.value;
            }
          }
        });
        clsObserver.observe({ type: 'layout-shift', buffered: true });
      } catch {
        // layout-shift unsupported
      }
      try {
        const ltObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration > 50) {
              w.__perfMetrics.longTasks.push(entry.duration);
            }
          }
        });
        ltObserver.observe({ type: 'longtask', buffered: true });
      } catch {
        // longtask unsupported
      }
    }
  });
}

async function measureTabSwitchClickToPaintMs(page: Page, tabSelector: string): Promise<number> {
  const start = await page.evaluate(() => performance.now());
  await page.locator(tabSelector).click();
  const end = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve(performance.now()));
        });
      })
  );
  return end - start;
}

test.describe('Tab switch performance & SSE simulations', () => {
  test('Scenario A: 50 active items keep Showing 50 of 50, INP <= 200ms, CLS <= 0.01, no long tasks > 50ms, and clean GSAP props', async ({
    page
  }) => {
    await installPerfObservers(page);
    await setupMockBackend(page, {
      itemCount: 50,
      verifierCount: 10,
      phase: 'PROCESSING',
      activeJob: {
        jobId: 'job-50',
        totalItems: 50,
        completedItems: 5,
        currentPercent: 10,
        stageLabel: 'Remuxing (5/50)',
        activeTasks: [
          {
            slot: 1,
            taskKey: 'remux:1',
            fileName: 'Sample Movie 000 (2024).mkv',
            percent: 45,
            stageLabel: 'Remuxing'
          }
        ]
      }
    });

    await page.goto('/');
    await expect(page.locator('#organizer-panel')).toContainText('Showing 50 of 50');

    // Warm up one cycle so Vite dev-mode CSS/font/module decoding is settled before measuring INP/CLS
    for (const warmSel of ['#verifier-tab', '#subtitles-tab', '#organizer-tab'] as const) {
      await page.click(warmSel);
    }
    await expect
      .poll(() =>
        page.locator('#organizer-panel').evaluate((el) => (el as HTMLElement).style.transform)
      )
      .toBe('');
    await resetPerfMetrics(page);

    const sequence = ['#verifier-tab', '#subtitles-tab', '#organizer-tab'] as const;
    const latencies: number[] = [];

    for (let cycle = 0; cycle < 10; cycle++) {
      for (const tabSel of sequence) {
        const ms = await measureTabSwitchClickToPaintMs(page, tabSel);
        latencies.push(ms);
        if (tabSel === '#organizer-tab') {
          await expect(page.locator('#organizer-panel')).toContainText('Showing 50 of 50');
          await expect(page.locator('#organizer-panel')).not.toContainText(
            'No media items match the current filters.'
          );
        }
      }
    }

    for (const ms of latencies) {
      expect(ms).toBeLessThanOrEqual(200);
    }

    // Verify GSAP compositor-only & clearProps cleanup after tween duration
    await expect
      .poll(() =>
        page.locator('#organizer-panel').evaluate((el) => (el as HTMLElement).style.transform)
      )
      .toBe('');
    const orgInline = await page.locator('#organizer-panel').evaluate((el) => ({
      width: (el as HTMLElement).style.width,
      height: (el as HTMLElement).style.height,
      top: (el as HTMLElement).style.top,
      left: (el as HTMLElement).style.left,
      transform: (el as HTMLElement).style.transform,
      willChange: (el as HTMLElement).style.willChange
    }));
    expect(orgInline).toEqual({
      width: '',
      height: '',
      top: '',
      left: '',
      transform: '',
      willChange: ''
    });

    const perf = await readPerfMetrics(page);
    expect(perf.cls).toBeLessThanOrEqual(0.01);
    expect(perf.longTasks).toEqual([]);
  });

  test('Scenario B: 250 items preserve scrollTop on QueueTable and VerifierView without empty-filter flash and respect reducedMotion', async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await setupMockBackend(page, {
      itemCount: 250,
      verifierCount: 120,
      phase: 'PROCESSING',
      activeJob: {
        jobId: 'job-250',
        totalItems: 250,
        completedItems: 10,
        currentPercent: 4,
        stageLabel: 'Remuxing (10/250)',
        activeTasks: []
      }
    });

    await page.goto('/');
    await expect(page.locator('#organizer-panel')).toContainText('Showing 250 of 250');
    await expect(page.locator('#organizer-panel')).not.toContainText(
      'No media items match the current filters.'
    );

    const queueScroller = page.locator('#organizer-panel .vo-vtable-scroll');
    await queueScroller.evaluate((el) => {
      el.scrollTop = 600;
      el.dispatchEvent(new Event('scroll'));
    });
    const beforeQueueScroll = await queueScroller.evaluate((el) => el.scrollTop);
    expect(beforeQueueScroll).toBeGreaterThan(0);

    const verifierSwitchMs = await measureTabSwitchClickToPaintMs(page, '#verifier-tab');
    expect(verifierSwitchMs).toBeLessThanOrEqual(200);
    await expect(page.locator('#verifier-panel')).toContainText('Showing 120 of 120');

    const verifierScroller = page.locator('#verifier-panel .vo-vtable-scroll');
    await verifierScroller.evaluate((el) => {
      el.scrollTop = 400;
      el.dispatchEvent(new Event('scroll'));
    });
    const beforeVerifierScroll = await verifierScroller.evaluate((el) => el.scrollTop);
    expect(beforeVerifierScroll).toBeGreaterThan(0);

    await page.click('#subtitles-tab');
    const orgSwitchMs = await measureTabSwitchClickToPaintMs(page, '#organizer-tab');
    expect(orgSwitchMs).toBeLessThanOrEqual(200);
    await expect(page.locator('#organizer-panel')).not.toContainText(
      'No media items match the current filters.'
    );

    const orgReducedInline = await page.locator('#organizer-panel').evaluate((el) => ({
      transform: (el as HTMLElement).style.transform,
      opacity: (el as HTMLElement).style.opacity
    }));
    expect(orgReducedInline).toEqual({ transform: '', opacity: '' });

    const afterQueueScroll = await queueScroller.evaluate((el) => el.scrollTop);
    expect(afterQueueScroll).toBe(beforeQueueScroll);

    await page.click('#verifier-tab');
    const afterVerifierScroll = await verifierScroller.evaluate((el) => el.scrollTop);
    expect(afterVerifierScroll).toBe(beforeVerifierScroll);
  });

  test('Scenario C: Scan Input transitions from Fetching Spanish subtitles to Verifying subtitle sync (1/2) with individual Slot bars', async ({
    page
  }) => {
    const syncProgressTick = {
      jobId: 'scan',
      totalItems: 2,
      completedItems: 1,
      percent: 50,
      currentPercent: 50,
      stage: 'scanning',
      stageLabel: 'Verifying subtitle sync (1/2)',
      audioAnalysisActive: false,
      subtitlesDownloadActive: false,
      subtitleSyncActive: true,
      activeTasks: [
        {
          slot: 1,
          taskKey: 'sync:1',
          canSkip: false,
          fileName: 'Gantz.S01E01.mkv',
          stageLabel: 'Verifying subtitle sync'
        },
        {
          slot: 2,
          taskKey: 'sync:2',
          canSkip: false,
          fileName: 'Gantz.S01E02.mkv',
          stageLabel: 'Verifying subtitle sync'
        }
      ]
    };

    const subtitleFetchTick = {
      jobId: 'scan',
      totalItems: 2,
      completedItems: 0,
      percent: 0,
      currentPercent: 0,
      stage: 'scanning',
      stageLabel: 'Fetching Spanish subtitles (0/2)',
      audioAnalysisActive: false,
      subtitlesDownloadActive: true,
      subtitleSyncActive: false,
      activeTasks: []
    };

    await setupMockBackend(page, {
      itemCount: 40,
      verifierCount: 0,
      phase: 'SCANNING',
      activeJob: subtitleFetchTick,
      sseProgressTicks: [syncProgressTick],
      sseDelayMs: 350
    });

    await page.goto('/');
    await expect(page.locator('#organizer-panel')).toContainText('Fetching Spanish subtitles');
    await expect(page.locator('#organizer-panel')).toContainText('Verifying subtitle sync');
    await expect(page.locator('#organizer-panel')).toContainText('Overall · 50% (1/2)');
    const slotCards = page.locator('#organizer-panel .vo-progress__file');
    await expect(slotCards).toHaveCount(2);
    await expect(slotCards.nth(0)).toContainText('Gantz.S01E01.mkv');
    await expect(slotCards.nth(0)).toContainText('Verifying subtitle sync');
    await expect(slotCards.nth(1)).toContainText('Gantz.S01E02.mkv');
  });
});
