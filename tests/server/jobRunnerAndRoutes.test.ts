import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vite-plus/test';

import {
  asClientId,
  asIso639_2Code,
  asItemId,
  asJobId,
  asVerifierEntryId,
  type ScannedItem
} from '../../src/domain/types.ts';
import { loadConfig } from '../../src/server/config.ts';
import { createRequestHandler } from '../../src/server/routes.ts';
import { computeFastFileFingerprint } from '../../src/server/services/fileFingerprint.ts';
import { JobRunner, LockConflictError } from '../../src/server/services/jobRunner.ts';
import { openScanCacheDb } from '../../src/server/services/scanCacheDb.ts';

describe('JobRunner & HTTP routes', () => {
  it('enforces single-user LAN lock, 409 conflict, and forced unlock over HTTP', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-http-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: tmpDir,
      OUTPUT_DOCUMENTARIES_DIR: tmpDir,
      OUTPUT_ANIMATED_MOVIES_DIR: tmpDir,
      OUTPUT_TV_SHOWS_DIR: tmpDir,
      OUTPUT_ANIMATED_SERIES_DIR: tmpDir
    });

    const runner = new JobRunner(cfg);
    await runner.init();

    const server = http.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address() as { readonly port: number };
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      const stateRes = await fetch(`${baseUrl}/api/state`);
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as {
        readonly phase: string;
        readonly lockOwnerClientId: string | null;
      };
      expect(stateJson.phase).toBe('IDLE');
      expect(stateJson.lockOwnerClientId).toBeNull();

      // Missing X-Client-Id returns 400
      const badScan = await fetch(`${baseUrl}/api/scan`, { method: 'POST' });
      expect(badScan.status).toBe(400);

      // Put a file so scan transitions to READY or ERROR while keeping lockOwnerClientId
      await fs.writeFile(path.join(inputDir, 'Dummy.2024.mkv'), 'not-a-real-mkv');

      // Client A acquires lock via scan
      const scanRes = await fetch(`${baseUrl}/api/scan`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'browserA:tab1' }
      });
      expect(scanRes.status).toBe(202);

      // Client B receives 409 Conflict because lock is held by browserA:tab1
      const lockedRes = await fetch(`${baseUrl}/api/scan`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'browserB:tab1' }
      });
      expect(lockedRes.status).toBe(409);

      // Client B can force unlock
      const unlockRes = await fetch(`${baseUrl}/api/jobs/unlock`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'browserB:tab1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true })
      });
      expect(unlockRes.status).toBe(200);
      const unlockedState = (await unlockRes.json()) as {
        readonly phase: string;
        readonly lockOwnerClientId: string | null;
      };
      expect(unlockedState.phase).toBe('IDLE');
      expect(unlockedState.lockOwnerClientId).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles PATCH, preflight, startJob (ignore), SSE events, static dist serving, and 404/409 errors', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-http-full-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    const distDir = path.join(tmpDir, 'dist');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(distDir, { recursive: true });
    await fs.writeFile(path.join(distDir, 'index.html'), '<html><body>OK</body></html>');
    await fs.writeFile(
      path.join(distDir, 'favicon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"></svg>'
    );

    const srcFile = path.join(inputDir, 'Movie.2024.mkv');
    await fs.writeFile(srcFile, 'video-bytes');

    // Pre-populate queue.json so runner.init() restores an item without needing live ffprobe
    await fs.writeFile(
      path.join(configDir, 'queue.json'),
      JSON.stringify({
        revision: 2,
        items: [
          {
            id: 'item-1',
            sourcePath: srcFile,
            relativeSourcePath: 'Movie.2024.mkv',
            fileName: 'Movie.2024.mkv',
            extension: '.mkv',
            mediaKind: 'movie',
            category: 'movies',
            parsedTitle: 'Movie',
            parsedYear: 2024,
            episodeOrder: 'aired',
            include: false,
            probe: {
              formatName: 'matroska',
              durationSeconds: 100,
              sizeBytes: 11,
              bitrateBps: 1000,
              videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }],
              audioStreams: [],
              subtitleStreams: []
            },
            externalSubtitles: [],
            trackSelection: { audioStreamIndices: [], subtitleStreamIndices: [] },
            candidates: [],
            selectedMetadata: { title: 'Movie', year: 2024, imdbId: 'tt1234567', source: 'imdb' },
            needsUserPrompt: false,
            warnings: []
          }
        ]
      })
    );

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputDir,
      OUTPUT_DOCUMENTARIES_DIR: outputDir,
      OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
      OUTPUT_TV_SHOWS_DIR: outputDir,
      OUTPUT_ANIMATED_SERIES_DIR: outputDir
    });

    const runner = new JobRunner(cfg);
    await runner.init();
    const server = http.createServer(createRequestHandler(runner, distDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address() as { readonly port: number };
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      // Static dist & SPA fallback & unknown API
      const indexRes = await fetch(`${baseUrl}/`);
      expect(indexRes.status).toBe(200);
      await expect(indexRes.text()).resolves.toContain('OK');

      const faviconRes = await fetch(`${baseUrl}/favicon.svg`);
      expect(faviconRes.status).toBe(200);
      expect(faviconRes.headers.get('content-type')).toContain('image/svg+xml');
      await expect(faviconRes.text()).resolves.toContain('<svg');

      const repoRoot = path.resolve(import.meta.dirname, '../..');
      const repoIndexHtml = await fs.readFile(path.join(repoRoot, 'index.html'), 'utf8');
      expect(repoIndexHtml).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg"');
      const repoFaviconSvg = await fs.readFile(
        path.join(repoRoot, 'public', 'favicon.svg'),
        'utf8'
      );
      expect(repoFaviconSvg).toContain('<svg');

      const spaRes = await fetch(`${baseUrl}/some/client/route`);
      expect(spaRes.status).toBe(200);

      const etaSimRes = await fetch(`${baseUrl}/api/eta/simulation`);
      expect(etaSimRes.status).toBe(200);
      const etaSimJson = (await etaSimRes.json()) as {
        readonly mode: string;
        readonly workerCount: number;
        readonly hostKey: string;
        readonly etaState: string;
        readonly slots: readonly unknown[];
      };
      expect(etaSimJson.mode).toBe('preview');
      expect(etaSimJson.hostKey.length).toBeGreaterThan(0);
      expect(etaSimJson.workerCount).toBe(1);
      expect(Array.isArray(etaSimJson.slots)).toBe(true);

      const unknownApi = await fetch(`${baseUrl}/api/does-not-exist`);
      expect(unknownApi.status).toBe(404);

      const searchHttp = await fetch(`${baseUrl}/api/metadata/search`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '   ', kind: 'movie' })
      });
      expect(searchHttp.status).toBe(200);

      // Upstream metadata HTML/schema change surfaces explicit 502 error
      const originalFetch = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('media-imdb.com')) {
          return new Response('<html>Maintenance</html>', { status: 200 });
        }
        return originalFetch(input, init);
      });
      try {
        const brokenSearch = await originalFetch(`${baseUrl}/api/metadata/search`, {
          method: 'POST',
          headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: 'Interstellar', kind: 'movie' })
        });
        expect(brokenSearch.status).toBe(502);
        const brokenJson = (await brokenSearch.json()) as {
          readonly error?: string;
          readonly code?: string;
          readonly provider?: string;
        };
        expect(brokenJson.code).toBe('schema_incompatible');
        expect(brokenJson.provider).toBe('imdb');
        expect(brokenJson.error).toContain('Source code update required');
      } finally {
        vi.unstubAllGlobals();
      }

      // SSE subscription check
      const controller = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body?.getReader();
      const firstChunk = await reader?.read();
      const sseText = new TextDecoder().decode(firstChunk?.value);
      expect(sseText).toContain('event: state');
      controller.abort();

      // PATCH stale revision -> 409
      const stalePatch = await fetch(`${baseUrl}/api/queue/items/item-1`, {
        method: 'PATCH',
        headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 999, patch: { edition: 'IMAX' } })
      });
      expect(stalePatch.status).toBe(409);

      // Valid PATCH -> 200
      const okPatch = await fetch(`${baseUrl}/api/queue/items/item-1`, {
        method: 'PATCH',
        headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 2, patch: { edition: 'IMAX' } })
      });
      expect(okPatch.status).toBe(200);

      // Bulk PATCH empty -> 400; valid -> 200 (revision 3 -> 4)
      const emptyBulk = await fetch(`${baseUrl}/api/queue/items/bulk`, {
        method: 'PATCH',
        headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 3, itemIds: [], patch: { category: 'documentaries' } })
      });
      expect(emptyBulk.status).toBe(400);

      const okBulk = await fetch(`${baseUrl}/api/queue/items/bulk`, {
        method: 'PATCH',
        headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          revision: 3,
          itemIds: ['item-1'],
          patch: {
            mediaKind: 'tv',
            category: 'tv-shows',
            selectedMetadata: {
              title: 'Test Show',
              year: 2024,
              tvdbId: '12345',
              source: 'tvdb'
            },
            episodeOrder: 'dvd'
          }
        })
      });
      expect(okBulk.status).toBe(200);

      // Stale revision on bulk PATCH -> 409
      const staleBulk = await fetch(`${baseUrl}/api/queue/items/bulk`, {
        method: 'PATCH',
        headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          revision: 999,
          itemIds: ['item-1'],
          patch: { category: 'movies' }
        })
      });
      expect(staleBulk.status).toBe(409);

      // Preflight -> 200 (revision now 4)
      const preflightRes = await fetch(`${baseUrl}/api/preflight`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 4 })
      });
      expect(preflightRes.status).toBe(200);
      const preflightJson = (await preflightRes.json()) as {
        readonly ok: boolean;
        readonly revision: number;
      };
      expect(preflightJson.ok).toBe(true);

      // Start job with no included items -> 202 and completes cleanly
      const startRes = await fetch(`${baseUrl}/api/jobs/start`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          revision: preflightJson.revision,
          conflictResolutions: {}
        })
      });
      expect(startRes.status).toBe(202);
      await new Promise((r) => setTimeout(r, 50));

      const clearLogsRes = await fetch(`${baseUrl}/api/logs/clear`, { method: 'POST' });
      expect(clearLogsRes.status).toBe(200);
      const clearedState = (await clearLogsRes.json()) as { readonly logs?: readonly unknown[] };
      expect(clearedState.logs).toEqual([]);

      // Verifier scan & fix (with a non-compliant folder whose year and imdbId are already in title so no network needed)
      const fixableDir = path.join(outputDir, 'Sample Film (2024) {imdb-tt9999999}');
      await fs.mkdir(fixableDir, { recursive: true });
      await fs.writeFile(path.join(fixableDir, 'sample.mkv'), 'video');

      // Use isolated empty dir for TV categories so Sample Film isn't scanned as a TV show over network
      const emptyTvDir = path.join(tmpDir, 'empty-tv');
      await fs.mkdir(emptyTvDir, { recursive: true });
      const verifierRunner = new JobRunner(
        loadConfig({
          CONFIG_DIR: configDir,
          INPUT_DIR: inputDir,
          OUTPUT_MOVIES_DIR: outputDir,
          OUTPUT_DOCUMENTARIES_DIR: emptyTvDir,
          OUTPUT_ANIMATED_MOVIES_DIR: emptyTvDir,
          OUTPUT_TV_SHOWS_DIR: emptyTvDir,
          OUTPUT_ANIMATED_SERIES_DIR: emptyTvDir
        })
      );
      await verifierRunner.init();
      verifierRunner.startVerifierScan(asClientId('clientA:1'));
      for (let i = 0; i < 20 && verifierRunner.getState().verifier?.scanning; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const scannedEntries = verifierRunner.getState().verifier?.entries ?? [];
      expect(scannedEntries.length).toBeGreaterThan(0);

      verifierRunner.startVerifierFix(
        asClientId('clientA:1'),
        scannedEntries[0] ? [scannedEntries[0].id] : []
      );
      for (let i = 0; i < 20 && verifierRunner.getState().verifier?.fixing; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(verifierRunner.getState().verifier?.entries).toEqual([]);
      await fs.rm(fixableDir, { recursive: true, force: true });

      const verifierScanRes = await fetch(`${baseUrl}/api/verifier/scan`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'clientA:1' }
      });
      expect(verifierScanRes.status).toBe(202);

      const badFixRes = await fetch(`${baseUrl}/api/verifier/fix`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryIds: [], conflictResolutions: { 'movies:X': 'ignore' } })
      });
      expect(badFixRes.status).toBe(400);

      const validConflictRes = await fetch(`${baseUrl}/api/verifier/fix`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'clientA:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entryIds: ['movies:Missing'],
          conflictResolutions: { 'movies:Missing': 'ignore' }
        })
      });
      expect([404, 409]).toContain(validConflictRes.status);
      for (let i = 0; i < 25 && runner.getState().verifier?.scanning; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists lastError and recent logs in getState when scan fails', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-err-'));
    try {
      const cfg = loadConfig({
        CONFIG_DIR: tmpDir,
        INPUT_DIR: path.join(tmpDir, 'does-not-exist'),
        OUTPUT_MOVIES_DIR: tmpDir,
        OUTPUT_DOCUMENTARIES_DIR: tmpDir,
        OUTPUT_ANIMATED_MOVIES_DIR: tmpDir,
        OUTPUT_TV_SHOWS_DIR: tmpDir,
        OUTPUT_ANIMATED_SERIES_DIR: tmpDir
      });
      const runner = new JobRunner(cfg);
      await runner.init();
      runner.startScan(asClientId('clientA:1'));
      await new Promise((r) => setTimeout(r, 80));

      const state = runner.getState();
      expect(state.phase).toBe('ERROR');
      expect(state.activeJob).toBeNull();
      expect(state.lastError).toBeTruthy();
      expect(state.logs?.some((entry) => entry.level === 'error')).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('updates and validates preferredLanguages via POST /api/preferences', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-pref-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: tmpDir,
      OUTPUT_DOCUMENTARIES_DIR: tmpDir,
      OUTPUT_ANIMATED_MOVIES_DIR: tmpDir,
      OUTPUT_TV_SHOWS_DIR: tmpDir,
      OUTPUT_ANIMATED_SERIES_DIR: tmpDir
    });

    const runner = new JobRunner(cfg);
    await runner.init();

    const server = http.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address() as { readonly port: number };
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      const okRes = await fetch(`${baseUrl}/api/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferredLanguages: ['eng', 'spa', 'native'] })
      });
      expect(okRes.status).toBe(200);
      const okPayload = (await okRes.json()) as { readonly preferredLanguages?: readonly string[] };
      expect(okPayload.preferredLanguages).toEqual(['eng', 'spa', 'native']);

      const conflictRes = await fetch(`${baseUrl}/api/conflict-resolutions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'clientA:1' },
        body: JSON.stringify({
          revision: runner.getState().revision,
          conflictResolutions: { 'ep-1': 'overwrite', 'ep-2': 'invalid' }
        })
      });
      expect(conflictRes.status).toBe(200);
      const conflictPayload = (await conflictRes.json()) as {
        readonly conflictResolutions?: Readonly<Record<string, string>>;
      };
      expect(conflictPayload.conflictResolutions).toEqual({ 'ep-1': 'overwrite' });

      // Completing a scan prunes stale conflictResolutions that are no longer in items
      await runner.startScan(asClientId('clientA:1'));
      for (let i = 0; i < 40 && runner.getState().phase === 'SCANNING'; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(runner.getState().conflictResolutions).toEqual({});

      const badRes = await fetch(`${baseUrl}/api/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferredLanguages: ['invalid-lang'] })
      });
      expect(badRes.status).toBe(400);

      const audioOkRes = await fetch(`${baseUrl}/api/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioPreferredLanguages: ['spa', 'eng'] })
      });
      expect(audioOkRes.status).toBe(200);
      const audioOkPayload = (await audioOkRes.json()) as {
        readonly audioPreferredLanguages?: readonly string[];
      };
      expect(audioOkPayload.audioPreferredLanguages).toEqual(['spa', 'eng']);

      const audioBadRes = await fetch(`${baseUrl}/api/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioPreferredLanguages: ['not-a-code'] })
      });
      expect(audioBadRes.status).toBe(400);

      const stateRes = await fetch(`${baseUrl}/api/state`);
      const stateJson = (await stateRes.json()) as {
        readonly preferredLanguages?: readonly string[];
        readonly audioPreferredLanguages?: readonly string[];
      };
      expect(stateJson.preferredLanguages).toEqual(['eng', 'spa', 'native']);
      expect(stateJson.audioPreferredLanguages).toEqual(['spa', 'eng']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('reapplies audioPreferredLanguages only to items without audioFilterCustomized', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-audio-reapply-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    const makeMultiAudioItem = (id: string, customized: boolean) => ({
      id,
      sourcePath: path.join(inputDir, `${id}.mkv`),
      relativePath: `${id}.mkv`,
      fileName: `${id}.mkv`,
      mediaKind: 'movie',
      category: 'movies',
      include: true,
      parsedTitle: id,
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 1200,
        sizeBytes: 1_000_000,
        bitrateBps: 1_000_000,
        videoStreams: [],
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'aac',
            language: 'eng',
            channels: 2,
            isDefault: true
          },
          {
            index: 2,
            streamOrder: 1,
            codecName: 'aac',
            language: 'spa',
            channels: 2,
            isDefault: false
          }
        ],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: 'eng', isDefault: true },
          { streamOrder: 1, include: true, language: 'spa', isDefault: false }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false,
        audioFilterCustomized: customized
      },
      warnings: []
    });

    await fs.writeFile(path.join(inputDir, 'auto-item.mkv'), 'video');
    await fs.writeFile(path.join(inputDir, 'custom-item.mkv'), 'video');
    await fs.writeFile(
      path.join(configDir, 'queue.json'),
      JSON.stringify({
        revision: 1,
        items: [makeMultiAudioItem('auto-item', false), makeMultiAudioItem('custom-item', true)]
      })
    );

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: tmpDir,
      OUTPUT_DOCUMENTARIES_DIR: tmpDir,
      OUTPUT_ANIMATED_MOVIES_DIR: tmpDir,
      OUTPUT_TV_SHOWS_DIR: tmpDir,
      OUTPUT_ANIMATED_SERIES_DIR: tmpDir
    });
    const runner = new JobRunner(cfg);
    await runner.init();

    try {
      const updated = await runner.updatePreferences({ audioPreferredLanguages: ['spa'] });
      const autoItem = updated.items.find((i) => i.id === 'auto-item');
      const customItem = updated.items.find((i) => i.id === 'custom-item');

      expect(autoItem?.trackSelection.audioTracks.map((t) => t.include)).toEqual([false, true]);
      expect(autoItem?.trackSelection.audioTracks.map((t) => t.isDefault)).toEqual([false, true]);
      expect(customItem?.trackSelection.audioTracks.map((t) => t.include)).toEqual([true, true]);
      expect(customItem?.trackSelection.audioTracks.map((t) => t.isDefault)).toEqual([true, false]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to os.tmpdir() for queue.json when CONFIG_DIR throws EACCES, emits a single warn log, and rehydrates on init()', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-queue-eacces-'));
    const inputDir = path.join(tmpDir, 'input');
    const readonlyConfigDir = path.join(tmpDir, 'readonly-cfg');
    const fallbackQueuePath = path.join(os.tmpdir(), 'plex-video-organizer-queue.json');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(readonlyConfigDir, { recursive: true });
    await fs.rm(fallbackQueuePath, { force: true });

    const srcFile = path.join(inputDir, 'Movie.2024.mkv');
    await fs.writeFile(srcFile, 'video-bytes');
    await fs.writeFile(
      path.join(readonlyConfigDir, 'queue.json'),
      JSON.stringify({
        revision: 2,
        items: [
          {
            id: 'item-1',
            sourcePath: srcFile,
            relativePath: 'Movie.2024.mkv',
            fileName: 'Movie.2024.mkv',
            mediaKind: 'movie',
            category: 'movies',
            include: false,
            parsedTitle: 'Movie',
            parsedYear: 2024,
            tags: [],
            episodeOrder: 'aired',
            probe: {
              formatName: 'matroska',
              durationSeconds: 100,
              sizeBytes: 11,
              bitrateBps: 1000,
              videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }],
              audioStreams: [],
              subtitleStreams: []
            },
            externalSubtitles: [],
            trackSelection: {
              audioTracks: [],
              subtitleMergeMode: 'keep-and-add',
              includedInternalSubtitles: [],
              externalSubtitleOrder: [],
              needsUserPrompt: false
            },
            candidates: [],
            selectedMetadata: { title: 'Movie', year: 2024, imdbId: 'tt1234567', source: 'imdb' },
            warnings: []
          }
        ]
      })
    );

    const cfg = loadConfig({
      CONFIG_DIR: readonlyConfigDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: tmpDir,
      OUTPUT_ANIMATED_MOVIES_DIR: tmpDir,
      OUTPUT_TV_SHOWS_DIR: tmpDir,
      OUTPUT_ANIMATED_SERIES_DIR: tmpDir
    });

    const runner1 = new JobRunner(cfg);
    await runner1.init();

    const makeEacces = (): Error =>
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const isBlockedCfg = (target: unknown): boolean => String(target).includes('readonly-cfg');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const origMkdir = fs.mkdir.bind(fs);
    const origWriteFile = fs.writeFile.bind(fs);
    const origReadFile = fs.readFile.bind(fs);
    const origAccess = fs.access.bind(fs);

    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(async (p, opts) => {
      if (isBlockedCfg(p)) {
        throw makeEacces();
      }
      return origMkdir(p, opts);
    });
    const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (p, d, o) => {
      if (isBlockedCfg(p)) {
        throw makeEacces();
      }
      return origWriteFile(p, d, o);
    });
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(async (p, o) => {
      if (isBlockedCfg(p)) {
        throw makeEacces();
      }
      return origReadFile(p, o);
    });
    const accessSpy = vi.spyOn(fs, 'access').mockImplementation(async (p, mode) => {
      if (isBlockedCfg(p)) {
        throw makeEacces();
      }
      return origAccess(p, mode);
    });

    try {
      await runner1.patchItem(asClientId('client-1'), 2, asItemId('item-1'), { edition: 'IMAX' });
      await runner1.patchItem(asClientId('client-1'), 3, asItemId('item-1'), {
        edition: 'Unrated'
      });

      const state1 = runner1.getState();
      expect(state1.phase).not.toBe('ERROR');
      expect(state1.revision).toBe(4);
      const cfgWarnLogs = (state1.logs ?? []).filter(
        (l) => l.level === 'warn' && l.message.includes('CONFIG_DIR')
      );
      expect(cfgWarnLogs).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      const { Database } = await import('node:sqlite');
      const { createHash } = await import('node:crypto');
      const fallbackHash = createHash('sha256')
        .update(path.resolve(readonlyConfigDir))
        .digest('hex')
        .slice(0, 8);
      const fallbackDbPath = path.join(os.tmpdir(), `plex-video-organizer-${fallbackHash}.sqlite`);
      const checkDb = new Database(fallbackDbPath, { readOnly: true });
      const savedRow = checkDb.prepare('SELECT revision FROM queue_state WHERE id = 1').get();
      checkDb.close();
      expect(savedRow?.revision).toBe(4);

      const runner2 = new JobRunner(cfg);
      await runner2.init();
      const state2 = runner2.getState();
      expect(state2.revision).toBe(4);
      expect(state2.items[0]?.edition).toBe('Unrated');
    } finally {
      accessSpy.mockRestore();
      readSpy.mockRestore();
      writeSpy.mockRestore();
      mkdirSpy.mockRestore();
      warnSpy.mockRestore();
      const { createHash } = await import('node:crypto');
      const fallbackHash = createHash('sha256')
        .update(path.resolve(readonlyConfigDir))
        .digest('hex')
        .slice(0, 8);
      const fallbackDbPath = path.join(os.tmpdir(), `plex-video-organizer-${fallbackHash}.sqlite`);
      await fs.rm(fallbackQueuePath, { force: true });
      await fs.rm(fallbackDbPath, { force: true });
      await fs.rm(`${fallbackDbPath}-wal`, { force: true });
      await fs.rm(`${fallbackDbPath}-shm`, { force: true });
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks mutations with SERVER_INITIALIZING (409) until init() completes and logs Job cancelled on unlock during active job', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-init-gate-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      BACKUP_DIR: path.join(tmpDir, 'backup'),
      OUTPUT_MOVIES_DIR: tmpDir,
      OUTPUT_ANIMATED_MOVIES_DIR: tmpDir,
      OUTPUT_TV_SHOWS_DIR: tmpDir,
      OUTPUT_ANIMATED_SERIES_DIR: tmpDir
    });

    const runner = new JobRunner(cfg);
    const server = http.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address() as { readonly port: number };
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      expect(runner.getState().initStatus).toBe('initializing');

      const scanRes = await fetch(`${baseUrl}/api/scan`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'client-1:tab1' }
      });
      expect(scanRes.status).toBe(409);
      const scanBody = (await scanRes.json()) as { readonly error?: string };
      expect(scanBody.error).toBe('SERVER_INITIALIZING');

      await runner.init();
      expect(runner.getState().initStatus).toBe('ready');

      await fs.writeFile(path.join(cfg.inputDir, 'Movie (2024).mkv'), 'video');
      runner.startScan(asClientId('client-1:tab1'));
      const cancelledState = await runner.unlock(asClientId('client-1:tab1'), false);
      const messages = (cancelledState.logs ?? []).map((l) => l.message);
      expect(messages.some((m) => m.includes('Job cancelled by client-1:tab1.'))).toBe(true);
      expect(messages.some((m) => m.includes('Session unlocked'))).toBe(false);

      // POST /api/scan/skip validates payload and returns skipped=false when idle
      const badSkipRes = await fetch(`${baseUrl}/api/scan/skip`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'client-1:tab1', 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      expect(badSkipRes.status).toBe(400);

      const idleSkipRes = await fetch(`${baseUrl}/api/scan/skip`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'client-1:tab1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: 'item-1' })
      });
      expect(idleSkipRes.status).toBe(200);
      expect((await idleSkipRes.json()) as { readonly skipped: boolean }).toEqual({
        skipped: false
      });

      // Skip during SCANNING marks only that job and clears on next startScan;
      // mutating routes during active run reject with 409 JOB_IN_PROGRESS without clobbering phase
      runner.startScan(asClientId('client-1:tab1'));
      const blockedPreflightRes = await fetch(`${baseUrl}/api/preflight`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'client-1:tab1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: runner.getState().revision })
      });
      expect(blockedPreflightRes.status).toBe(409);
      const blockedPreflightJson = (await blockedPreflightRes.json()) as {
        readonly error?: string;
        readonly state?: { readonly phase: string };
      };
      expect(blockedPreflightJson.error).toBe('JOB_IN_PROGRESS');
      expect(blockedPreflightJson.state?.phase).toBe('SCANNING');

      const blockedPatchRes = await fetch(`${baseUrl}/api/queue/items/item-1`, {
        method: 'PATCH',
        headers: { 'X-Client-Id': 'client-1:tab1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: runner.getState().revision, patch: { edition: 'X' } })
      });
      expect(blockedPatchRes.status).toBe(409);
      expect(((await blockedPatchRes.json()) as { readonly error?: string }).error).toBe(
        'JOB_IN_PROGRESS'
      );

      const blockedConflictsRes = await fetch(`${baseUrl}/api/conflict-resolutions`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'client-1:tab1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: runner.getState().revision, conflictResolutions: {} })
      });
      expect(blockedConflictsRes.status).toBe(409);
      expect(((await blockedConflictsRes.json()) as { readonly error?: string }).error).toBe(
        'JOB_IN_PROGRESS'
      );

      const activeSkipRes = await fetch(`${baseUrl}/api/scan/skip`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'client-1:tab1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: 'item-1' })
      });
      expect(activeSkipRes.status).toBe(200);
      expect((await activeSkipRes.json()) as { readonly skipped: boolean }).toEqual({
        skipped: true
      });
      await runner.unlock(asClientId('client-1:tab1'), false);
    } finally {
      server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists preferredLanguages and audioPreferredLanguages in SQLite across JobRunner restarts', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-prefs-db-'));
    const configDir = path.join(tmpDir, 'config');
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });

    try {
      const cfg = loadConfig({
        CONFIG_DIR: configDir,
        INPUT_DIR: inputDir,
        OUTPUT_MOVIES_DIR: outputDir,
        OUTPUT_DOCUMENTARIES_DIR: outputDir,
        OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
        OUTPUT_TV_SHOWS_DIR: outputDir,
        OUTPUT_ANIMATED_SERIES_DIR: outputDir
      });
      const runner1 = new JobRunner(cfg);
      await runner1.init();
      await runner1.updatePreferences({
        preferredLanguages: ['spa', 'eng'],
        audioPreferredLanguages: ['jpn', 'eng']
      });

      const runner2 = new JobRunner(cfg);
      await runner2.init();
      const restored = runner2.getState();
      expect(restored.preferredLanguages).toEqual(['spa', 'eng']);
      expect(restored.audioPreferredLanguages).toEqual(['jpn', 'eng']);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('excludes conflict-ignored items from GET /api/eta/simulation preview', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-eta-ignore-'));
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    const makeItem = (id: string, fileName: string, title: string) => ({
      id,
      sourcePath: path.join(inputDir, fileName),
      relativePath: fileName,
      fileName,
      mediaKind: 'movie',
      category: 'movies',
      include: true,
      parsedTitle: title,
      parsedYear: 2024,
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 1200,
        sizeBytes: 1_000_000,
        bitrateBps: 1_000_000,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    });

    await fs.writeFile(
      path.join(configDir, 'queue.json'),
      JSON.stringify({
        revision: 1,
        items: [
          makeItem('keep-1', 'Keep.2024.mkv', 'Keep'),
          makeItem('ignore-2', 'Ignored.2024.mkv', 'Ignored')
        ]
      })
    );

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputDir,
      OUTPUT_DOCUMENTARIES_DIR: outputDir,
      OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
      OUTPUT_TV_SHOWS_DIR: outputDir,
      OUTPUT_ANIMATED_SERIES_DIR: outputDir
    });
    const runner = new JobRunner(cfg);
    await runner.init();
    const server = http.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address() as { readonly port: number };
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      await runner.updateConflictResolutions(
        asClientId('client-ignore:1'),
        runner.getState().revision,
        { [asItemId('ignore-2')]: 'ignore' }
      );

      const simRes = await fetch(`${baseUrl}/api/eta/simulation`);
      expect(simRes.status).toBe(200);
      const simJson = (await simRes.json()) as {
        readonly slots: readonly { readonly items: readonly { readonly itemId: string }[] }[];
      };
      const simIds = simJson.slots.flatMap((slot) => slot.items.map((item) => item.itemId));
      expect(simIds).toEqual(['keep-1']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects concurrent queue and verifier operations with JOB_IN_PROGRESS (409)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-mutex-'));
    const configDir = path.join(tmpDir, 'config');
    const inputDir = path.join(tmpDir, 'input');
    const outputDir = path.join(tmpDir, 'output');
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Movie.2024.mkv'), 'not-a-real-mkv');
    await fs.mkdir(path.join(outputDir, 'bad.movie.name.2024'), { recursive: true });

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputDir,
      OUTPUT_DOCUMENTARIES_DIR: outputDir,
      OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
      OUTPUT_TV_SHOWS_DIR: outputDir,
      OUTPUT_ANIMATED_SERIES_DIR: outputDir
    });
    const runner = new JobRunner(cfg);
    await runner.init();
    const server = http.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    const clientId = asClientId('mutex-client:1');
    const dummyEntryId = asVerifierEntryId('movies:bad.movie.name.2024');
    const captureLockConflictCode = (action: () => unknown): string | undefined => {
      try {
        action();
        return undefined;
      } catch (err) {
        if (err instanceof Error && err instanceof LockConflictError) {
          return err.code;
        }
        throw err;
      }
    };
    const captureAsyncLockConflictCode = async (
      action: () => Promise<unknown>
    ): Promise<string | undefined> => {
      try {
        await action();
        return undefined;
      } catch (err) {
        if (err instanceof Error && err instanceof LockConflictError) {
          return err.code;
        }
        throw err;
      }
    };

    try {
      const addr = server.address() as { readonly port: number };
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      // 1. While a queue scan is active, verifier scan/fix must reject with JOB_IN_PROGRESS
      runner.startScan(clientId);
      expect(captureLockConflictCode(() => runner.startVerifierScan(clientId))).toBe(
        'JOB_IN_PROGRESS'
      );

      const httpVerifierScanDuringQueue = await fetch(`${baseUrl}/api/verifier/scan`, {
        method: 'POST',
        headers: { 'X-Client-Id': clientId }
      });
      expect(httpVerifierScanDuringQueue.status).toBe(409);
      const httpVerifierScanJson = (await httpVerifierScanDuringQueue.json()) as {
        readonly error?: string;
      };
      expect(httpVerifierScanJson.error).toBe('JOB_IN_PROGRESS');

      const httpVerifierFixDuringQueue = await fetch(`${baseUrl}/api/verifier/fix`, {
        method: 'POST',
        headers: { 'X-Client-Id': clientId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryIds: [dummyEntryId] })
      });
      expect(httpVerifierFixDuringQueue.status).toBe(409);
      const httpVerifierFixJson = (await httpVerifierFixDuringQueue.json()) as {
        readonly error?: string;
      };
      expect(httpVerifierFixJson.error).toBe('JOB_IN_PROGRESS');

      await runner.unlock(clientId, true);

      // 2. While verifier scan is running, starting another verifier op or queue scan must reject with JOB_IN_PROGRESS
      runner.startVerifierScan(clientId);
      expect(captureLockConflictCode(() => runner.startVerifierScan(clientId))).toBe(
        'JOB_IN_PROGRESS'
      );
      expect(captureLockConflictCode(() => runner.startVerifierFix(clientId, [dummyEntryId]))).toBe(
        'JOB_IN_PROGRESS'
      );
      expect(captureLockConflictCode(() => runner.startScan(clientId))).toBe('JOB_IN_PROGRESS');

      const verifierRev = runner.getState().revision;
      const [preflightCode, conflictCode, patchCode, bulkPatchCode, httpPreflightDuringVerifier] =
        await Promise.all([
          captureAsyncLockConflictCode(() => runner.preflight(clientId, verifierRev)),
          captureAsyncLockConflictCode(() =>
            runner.updateConflictResolutions(clientId, verifierRev, {})
          ),
          captureAsyncLockConflictCode(() =>
            runner.patchItem(clientId, verifierRev, asItemId('x'), { include: false })
          ),
          captureAsyncLockConflictCode(() =>
            runner.patchItemsBulk(clientId, verifierRev, [asItemId('x')], { include: false })
          ),
          fetch(`${baseUrl}/api/preflight`, {
            method: 'POST',
            headers: { 'X-Client-Id': clientId, 'Content-Type': 'application/json' },
            body: JSON.stringify({ revision: verifierRev })
          })
        ]);
      expect(preflightCode).toBe('JOB_IN_PROGRESS');
      expect(conflictCode).toBe('JOB_IN_PROGRESS');
      expect(patchCode).toBe('JOB_IN_PROGRESS');
      expect(bulkPatchCode).toBe('JOB_IN_PROGRESS');
      expect(httpPreflightDuringVerifier.status).toBe(409);
      const httpPreflightJson = (await httpPreflightDuringVerifier.json()) as {
        readonly error?: string;
      };
      expect(httpPreflightJson.error).toBe('JOB_IN_PROGRESS');

      for (let i = 0; i < 40 && runner.getState().verifier?.scanning; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      await runner.unlock(clientId, true);
      for (let i = 0; i < 40; i += 1) {
        const v = runner.getState().verifier;
        if (!v?.scanning && !v?.fixing) {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('logs server start, interrupted active_run recovery, forced cancel, shutdown signal, and HTTP 500 errors', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-lifecycle-logs-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    const { openScanCacheDb } = await import('../../src/server/services/scanCacheDb.ts');
    const seedDb = await openScanCacheDb(configDir);
    try {
      seedDb.saveActiveRun({
        kind: 'job',
        jobId: asJobId('deadbeef'),
        totalItems: 3,
        startedAt: '2026-12-03T01:53:01Z'
      });
    } finally {
      seedDb.close();
    }

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      BACKUP_DIR: path.join(tmpDir, 'backup'),
      OUTPUT_MOVIES_DIR: tmpDir,
      OUTPUT_ANIMATED_MOVIES_DIR: tmpDir,
      OUTPUT_TV_SHOWS_DIR: tmpDir,
      OUTPUT_ANIMATED_SERIES_DIR: tmpDir
    });

    const runner = new JobRunner(cfg);
    const server = http.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      await runner.init();
      const initMessages = (runner.getState().logs ?? []).map((l) => l.message);
      expect(
        initMessages.some((m) =>
          m.includes('Server restarted while job (deadbeef) was in progress')
        )
      ).toBe(true);
      expect(initMessages.some((m) => m.includes('Server started (PID'))).toBe(true);

      // Subsequent restart must not re-report the already cleared active_run
      const runner2 = new JobRunner(cfg);
      await runner2.init();
      const restartCount = (runner2.getState().logs ?? []).filter((l) =>
        l.message.includes('Server restarted while')
      ).length;
      expect(restartCount).toBe(1);

      // Forced unlock while scan is active logs forced cancellation
      await fs.writeFile(path.join(inputDir, 'Movie (2024).mkv'), 'video');
      runner.startScan(asClientId('client-1:tab1'));
      const forcedState = await runner.unlock(asClientId('client-1:tab1'), true);
      expect(
        (forcedState.logs ?? []).some((l) =>
          l.message.includes('Job cancelled (forced unlock) by client-1:tab1.')
        )
      ).toBe(true);

      // Shutdown signal logs shutdown message and persists to SQLite
      runner.handleShutdownSignal('SIGTERM');
      expect(
        (runner.getState().logs ?? []).some((l) =>
          l.message.includes('Server shutting down (SIGTERM).')
        )
      ).toBe(true);

      // Unexpected HTTP 500 error is persisted in server logs
      const addr = server.address() as { readonly port: number };
      const res500 = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/queue/items/missing/subtitles/search`,
        {
          method: 'POST',
          headers: { 'X-Client-Id': 'client-1:tab1' }
        }
      );
      expect(res500.status).toBe(500);
      expect(
        (runner.getState().logs ?? []).some(
          (l) =>
            l.level === 'error' &&
            l.message.includes('HTTP 500 on POST /api/queue/items/missing/subtitles/search')
        )
      ).toBe(true);
    } finally {
      await runner.unlock(asClientId('client-1:tab1'), true);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports Verifier idle preview and active session on GET /api/eta/simulation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-verifier-eta-'));
    const configDir = path.join(tmpDir, 'config');
    const inputDir = path.join(tmpDir, 'input');
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(inputDir, { recursive: true });

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: tmpDir,
      OUTPUT_DOCUMENTARIES_DIR: tmpDir,
      OUTPUT_ANIMATED_MOVIES_DIR: tmpDir,
      OUTPUT_TV_SHOWS_DIR: tmpDir,
      OUTPUT_ANIMATED_SERIES_DIR: tmpDir
    });
    const runner = new JobRunner(cfg);
    await runner.init();
    const server = http.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address() as { readonly port: number };
      const emptyRes = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/eta/simulation?verifierEntryIds=`
      );
      expect(emptyRes.status).toBe(200);
      const emptySnap = (await emptyRes.json()) as {
        readonly mode: string;
        readonly rates: readonly unknown[];
      };
      expect(emptySnap.mode).toBe('preview');
      expect(emptySnap.rates).toEqual([]);

      const moviesDir = path.join(tmpDir, 'movies');
      await fs.mkdir(path.join(moviesDir, 'Movie A'), { recursive: true });
      await fs.writeFile(path.join(moviesDir, 'Movie A', 'Movie A.mkv'), 'video');
      const realFetch = globalThis.fetch;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith(`http://127.0.0.1:${String(addr.port)}`)) {
          return realFetch(input, init);
        }
        return new Response(JSON.stringify({ d: [] }), { status: 200 });
      });
      try {
        await runner.startVerifierScan(asClientId('client-1:tab1'), false);
        await vi.waitFor(
          () => {
            expect(runner.getState().verifier?.scanning).toBe(false);
          },
          { timeout: 5000 }
        );
      } finally {
        fetchSpy.mockRestore();
      }
      const entryId = runner.getState().verifier?.entries[0]?.id;
      expect(entryId).toBeDefined();
      const previewRes = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/eta/simulation?verifierEntryIds=${encodeURIComponent(entryId!)}`
      );
      expect(previewRes.status).toBe(200);
      const previewSnap = (await previewRes.json()) as {
        readonly mode: string;
        readonly rates: readonly { readonly workType: string }[];
      };
      expect(previewSnap.mode).toBe('preview');
      expect(previewSnap.rates.some((r) => r.workType === 'verifier_fix')).toBe(true);

      runner.startScan(asClientId('client-1:tab1'));
      expect(
        (runner.getState().logs ?? []).some((l) =>
          l.message.includes('Input scan started by client-1:tab1.')
        )
      ).toBe(true);

      const foreignCancelRes = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/scan/cancel-audio`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-client-id': 'client-2:foreign' },
          body: '{}'
        }
      );
      expect(foreignCancelRes.status).toBe(409);

      const cancelAudioRes = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/scan/cancel-audio`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-client-id': 'client-1:tab1' },
          body: '{}'
        }
      );
      expect(cancelAudioRes.status).toBe(200);

      const idempotentCancelRes = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/scan/cancel-audio`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-client-id': 'client-1:tab1' },
          body: '{}'
        }
      );
      expect(idempotentCancelRes.status).toBe(200);

      await runner.unlock(asClientId('client-1:tab1'), true);
      const idleCancelAudioRes = await fetch(
        `http://127.0.0.1:${String(addr.port)}/api/scan/cancel-audio`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-client-id': 'client-1:tab1' },
          body: '{}'
        }
      );
      expect(idleCancelAudioRes.status).toBe(409);
    } finally {
      await runner.unlock(asClientId('client-1:tab1'), true);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('serves subtitle provider endpoints and POST /api/scan/cancel-subtitles over HTTP', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-sub-routes-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: tmpDir,
      OUTPUT_DOCUMENTARIES_DIR: tmpDir,
      OUTPUT_ANIMATED_MOVIES_DIR: tmpDir,
      OUTPUT_TV_SHOWS_DIR: tmpDir,
      OUTPUT_ANIMATED_SERIES_DIR: tmpDir
    });

    const runner = new JobRunner(cfg, { refreshSubtitleQuotasOnInit: false });
    await runner.init();

    const server = http.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address() as { readonly port: number };
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;
      const headers = { 'Content-Type': 'application/json', 'x-client-id': 'client-1:tab1' };

      const listRes = await fetch(`${baseUrl}/api/subtitles/providers`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        readonly providers: readonly { readonly provider: string; readonly enabled: boolean }[];
      };
      expect(listJson.providers).toHaveLength(6);

      const refreshRes = await fetch(`${baseUrl}/api/subtitles/providers/refresh`, {
        method: 'POST',
        headers,
        body: '{}'
      });
      expect(refreshRes.status).toBe(200);

      const patchRes = await fetch(`${baseUrl}/api/subtitles/providers/gestdown`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ enabled: false })
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as {
        readonly providers: readonly { readonly provider: string; readonly enabled: boolean }[];
      };
      expect(patchJson.providers.find((p) => p.provider === 'gestdown')?.enabled).toBe(false);

      const badOrderRes = await fetch(`${baseUrl}/api/subtitles/providers/order`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ order: ['gestdown'] })
      });
      expect(badOrderRes.status).toBe(400);

      const validOrder = [
        'subdl',
        'opensubtitles-rest',
        'opensubtitles-stremio',
        'yify',
        'gestdown',
        'podnapisi'
      ];
      const orderRes = await fetch(`${baseUrl}/api/subtitles/providers/order`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ order: validOrder })
      });
      expect(orderRes.status).toBe(200);
      const orderJson = (await orderRes.json()) as {
        readonly providers: readonly { readonly provider: string }[];
      };
      expect(orderJson.providers.map((p) => p.provider)).toEqual(validOrder);

      const idleCancelSubRes = await fetch(`${baseUrl}/api/scan/cancel-subtitles`, {
        method: 'POST',
        headers,
        body: '{}'
      });
      expect(idleCancelSubRes.status).toBe(409);
    } finally {
      await runner.unlock(asClientId('client-1:tab1'), true);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('blocks startJob (HTTP 400) and auto-resume when an included item has und audio until resolved', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-und-audio-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    const outDir = path.join(tmpDir, 'out');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(path.join(inputDir, 'Identity.2003.mkv'), 'video');

    const undItem: ScannedItem = {
      id: asItemId('und-item-1'),
      sourcePath: path.join(inputDir, 'Identity.2003.mkv'),
      relativePath: 'Identity.2003.mkv',
      fileName: 'Identity.2003.mkv',
      mediaKind: 'movie',
      category: 'movies',
      include: true,
      parsedTitle: 'Identity',
      parsedYear: 2003,
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 1200,
        sizeBytes: 1_000_000,
        bitrateBps: 1_000_000,
        videoStreams: [{ index: 0, codecName: 'h264', width: 1920, height: 1080 }],
        audioStreams: [
          {
            index: 1,
            streamOrder: 0,
            codecName: 'aac',
            language: asIso639_2Code('und'),
            channels: 6,
            isDefault: true
          }
        ],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      selectedMetadata: { title: 'Identity', year: 2003, source: 'imdb' },
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('und'), isDefault: true }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };

    const db = await openScanCacheDb(configDir);
    try {
      db.saveQueueState(1, [undItem]);
      db.saveActiveRun({
        kind: 'job',
        jobId: asJobId('job-und'),
        totalItems: 1,
        startedAt: '2026-12-13T18:00:00Z',
        itemAttempts: {}
      });
    } finally {
      db.close();
    }

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outDir,
      OUTPUT_DOCUMENTARIES_DIR: outDir,
      OUTPUT_ANIMATED_MOVIES_DIR: outDir,
      OUTPUT_TV_SHOWS_DIR: outDir,
      OUTPUT_ANIMATED_SERIES_DIR: outDir
    });
    const runner = new JobRunner(cfg);
    await runner.init();

    const server = http.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${String(address.port)}`;

    try {
      expect(runner.getState().phase).toBe('PREFLIGHT_BLOCKED');
      expect(runner.getState().logs?.some((l) => l.message.includes('undetermined (und)'))).toBe(
        true
      );

      const cid = 'client-und:tab1';
      await runner.unlock(asClientId(cid), true);
      const startRes = await fetch(`${baseUrl}/api/jobs/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Client-Id': cid },
        body: JSON.stringify({
          revision: runner.getState().revision,
          conflictResolutions: {}
        })
      });
      expect(startRes.status).toBe(400);
      const errBody = (await startRes.json()) as { readonly error: string };
      expect(errBody.error).toContain('Unresolved undetermined (und) audio language');

      const patched = await runner.patchItem(
        asClientId(cid),
        runner.getState().revision,
        asItemId('und-item-1'),
        {
          trackSelection: {
            ...undItem.trackSelection,
            audioTracks: [
              { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true }
            ]
          }
        }
      );
      await expect(runner.startJob(asClientId(cid), patched.revision, {})).resolves.toMatchObject({
        revision: expect.any(Number)
      });
    } finally {
      await runner.unlock(asClientId('client-und:tab1'), true);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('invalidates conflictResolutions on destination-affecting patch, preserves prior queue on Cancel Scan, and resolves portable path in setItemSubtitleSyncIgnored', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-runner-preserve-'));
    const configDir = path.join(tmpDir, 'config');
    const oldInputDir = path.join(tmpDir, 'old-input');
    const newInputDir = path.join(tmpDir, 'new-input');
    const outputDir = path.join(tmpDir, 'output');
    await Promise.all([
      fs.mkdir(configDir, { recursive: true }),
      fs.mkdir(oldInputDir, { recursive: true }),
      fs.mkdir(newInputDir, { recursive: true }),
      fs.mkdir(outputDir, { recursive: true })
    ]);

    const videoPath = path.join(newInputDir, 'Show - s01e01.mkv');
    const subPath = path.join(newInputDir, 'Show - s01e01.spa.srt');
    const staleOldSubPath = path.join(oldInputDir, 'Show - s01e01.spa.srt');
    await fs.writeFile(videoPath, 'video');
    await fs.writeFile(subPath, '1\n00:00:01,000 --> 00:00:02,000\nHola\n', 'utf8');

    const item = {
      id: asItemId('keep-1'),
      sourcePath: videoPath,
      relativePath: 'Show - s01e01.mkv',
      fileName: 'Show - s01e01.mkv',
      mediaKind: 'tv',
      category: 'tv-shows',
      include: true,
      parsedTitle: 'Show',
      tags: [],
      episode: { seasonNumber: 1, episodeStart: 1 },
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 5,
        bitrateBps: 1000,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [
        {
          path: staleOldSubPath,
          relativePath: 'Show - s01e01.spa.srt',
          extension: '.srt',
          language: asIso639_2Code('spa'),
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        }
      ],
      candidates: [],
      episodeOrder: 'aired',
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false
      },
      warnings: []
    };

    await fs.writeFile(
      path.join(configDir, 'queue.json'),
      JSON.stringify({ revision: 1, items: [item] })
    );

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: newInputDir,
      OUTPUT_MOVIES_DIR: outputDir,
      OUTPUT_DOCUMENTARIES_DIR: outputDir,
      OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
      OUTPUT_TV_SHOWS_DIR: outputDir,
      OUTPUT_ANIMATED_SERIES_DIR: outputDir
    });
    const runner = new JobRunner(cfg);
    await runner.init();
    const cid = asClientId('client-preserve:1');

    try {
      // 1. setItemSubtitleSyncIgnored resolves portable input path when stored path pointed to old INPUT_DIR
      const ignoredRes = await runner.setItemSubtitleSyncIgnored(
        cid,
        runner.getState().revision,
        asItemId('keep-1'),
        true
      );
      expect(ignoredRes.state.items[0]?.id).toBe('keep-1');

      // 2. Patching episodeOrder invalidates conflictResolutions for that item
      await runner.updateConflictResolutions(cid, runner.getState().revision, {
        [asItemId('keep-1')]: 'overwrite'
      });
      expect(runner.getState().conflictResolutions?.[asItemId('keep-1')]).toBe('overwrite');

      const afterPatch = await runner.patchItem(
        cid,
        runner.getState().revision,
        asItemId('keep-1'),
        { episodeOrder: 'dvd' }
      );
      expect(afterPatch.conflictResolutions?.[asItemId('keep-1')]).toBeUndefined();

      // 3. Cancel Scan preserves existing queue items that still exist on disk
      runner.startScan(cid);
      const unlocked = await runner.unlock(cid, false);
      expect(unlocked.items).toHaveLength(1);
      expect(unlocked.items[0]?.episodeOrder).toBe('dvd');
      expect(unlocked.phase).toBe('READY');
    } finally {
      await runner.unlock(cid, true);
    }
  });

  it('forces audio language priority order only on selected queued items via POST /api/queue/force-audio-order', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-force-audio-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    const outputDir = path.join(tmpDir, 'output');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });

    const mediaPath1 = path.join(inputDir, 'Show.S01E01.mkv');
    const mediaPath2 = path.join(inputDir, 'Show.S01E02.mkv');
    await fs.writeFile(mediaPath1, 'fake-mkv');
    await fs.writeFile(mediaPath2, 'fake-mkv');

    const makeItem = (id: string, fileName: string, sourcePath: string): ScannedItem => ({
      id: asItemId(id),
      sourcePath,
      relativePath: fileName,
      fileName,
      mediaKind: 'tv',
      category: 'animated-series',
      parsedTitle: 'Show',
      include: true,
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 100,
        sizeBytes: 1024,
        bitrateBps: 1000,
        videoStreams: [],
        audioStreams: [
          {
            index: 0,
            streamOrder: 0,
            codecName: 'ac3',
            language: asIso639_2Code('eng'),
            channels: 2,
            isDefault: true
          },
          {
            index: 1,
            streamOrder: 1,
            codecName: 'ac3',
            language: asIso639_2Code('jpn'),
            channels: 2,
            isDefault: false
          }
        ],
        subtitleStreams: []
      },
      externalSubtitles: [],
      candidates: [],
      trackSelection: {
        audioTracks: [
          { streamOrder: 0, include: true, language: asIso639_2Code('eng'), isDefault: true },
          { streamOrder: 1, include: true, language: asIso639_2Code('jpn'), isDefault: false }
        ],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [],
        needsUserPrompt: false,
        audioFilterCustomized: true
      },
      warnings: []
    });

    const item1 = makeItem('force-audio-1', 'Show.S01E01.mkv', mediaPath1);
    const item2 = makeItem('force-audio-2', 'Show.S01E02.mkv', mediaPath2);

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputDir,
      OUTPUT_DOCUMENTARIES_DIR: outputDir,
      OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
      OUTPUT_TV_SHOWS_DIR: outputDir,
      OUTPUT_ANIMATED_SERIES_DIR: outputDir
    });
    const db = await openScanCacheDb(configDir);
    db.saveQueueState(2, [item1, item2]);
    db.close();

    const runner = new JobRunner(cfg);
    await runner.init();
    const server = http.createServer(createRequestHandler(runner, tmpDir));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${String(port)}`;

      const prefRes = await fetch(`${baseUrl}/api/preferences`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioPreferredLanguages: ['spa', 'jpn', 'eng', 'und'] })
      });
      expect(prefRes.status).toBe(200);
      const prefState = (await prefRes.json()) as {
        readonly revision: number;
        readonly items: readonly ScannedItem[];
      };
      // Customized items are untouched by preference change alone
      expect(prefState.items[0]?.trackSelection.audioTracks[0]?.isDefault).toBe(true);
      expect(prefState.items[1]?.trackSelection.audioTracks[0]?.isDefault).toBe(true);

      // Empty itemIds is rejected with 400
      const badForceRes = await fetch(`${baseUrl}/api/queue/force-audio-order`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'client-force:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: prefState.revision, itemIds: [] })
      });
      expect(badForceRes.status).toBe(400);

      // Only item 1 is selected; item 2 remains unchanged
      const forceRes = await fetch(`${baseUrl}/api/queue/force-audio-order`, {
        method: 'POST',
        headers: { 'X-Client-Id': 'client-force:1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: prefState.revision, itemIds: ['force-audio-1'] })
      });
      expect(forceRes.status).toBe(200);
      const forcedState = (await forceRes.json()) as {
        readonly revision: number;
        readonly items: readonly ScannedItem[];
      };
      expect(forcedState.revision).toBe(prefState.revision + 1);
      expect(forcedState.items[0]?.trackSelection.audioFilterCustomized).toBe(false);
      expect(
        forcedState.items[0]?.trackSelection.audioTracks.map((t) => ({
          lang: t.language,
          isDefault: t.isDefault
        }))
      ).toEqual([
        { lang: 'eng', isDefault: false },
        { lang: 'jpn', isDefault: true }
      ]);
      expect(forcedState.items[1]?.trackSelection.audioFilterCustomized).toBe(true);
      expect(forcedState.items[1]?.trackSelection.audioTracks[0]?.isDefault).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists contentHash on overrides and writes/clears hash sync flags across patchItem, flag toggles, and downloadItemSubtitle', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vo-runner-hash-'));
    const inputDir = path.join(tmpDir, 'input');
    const configDir = path.join(tmpDir, 'config');
    const outputDir = path.join(tmpDir, 'output');
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });

    const videoPath = path.join(inputDir, 'HashMovie (2024).mkv');
    const srtPath = path.join(inputDir, 'HashMovie (2024).spa.srt');
    await fs.writeFile(videoPath, 'unique-video-payload-for-jobrunner-hash-test');
    await fs.writeFile(srtPath, '1\n00:00:01,000 --> 00:00:02,000\nViejo\n');

    const expectedVideoFp = await computeFastFileFingerprint(videoPath);
    const expectedOldSubFp = await computeFastFileFingerprint(srtPath);
    expect(expectedVideoFp?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(expectedOldSubFp?.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const item: ScannedItem = {
      id: asItemId('hash-item-1'),
      sourcePath: videoPath,
      relativePath: 'HashMovie (2024).mkv',
      fileName: 'HashMovie (2024).mkv',
      mediaKind: 'movie',
      category: 'movies',
      parsedTitle: 'HashMovie',
      parsedYear: 2024,
      include: true,
      tags: [],
      episodeOrder: 'aired',
      probe: {
        formatName: 'matroska',
        durationSeconds: 120,
        sizeBytes: 1024,
        bitrateBps: 500_000,
        videoStreams: [],
        audioStreams: [],
        subtitleStreams: []
      },
      externalSubtitles: [
        {
          path: srtPath,
          relativePath: 'HashMovie (2024).spa.srt',
          language: asIso639_2Code('spa'),
          extension: '.srt',
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        }
      ],
      candidates: [],
      trackSelection: {
        audioTracks: [],
        subtitleMergeMode: 'keep-and-add',
        includedInternalSubtitles: [],
        externalSubtitleOrder: [srtPath],
        needsUserPrompt: false
      },
      warnings: []
    };

    const cfg = loadConfig({
      CONFIG_DIR: configDir,
      INPUT_DIR: inputDir,
      OUTPUT_MOVIES_DIR: outputDir,
      OUTPUT_DOCUMENTARIES_DIR: outputDir,
      OUTPUT_ANIMATED_MOVIES_DIR: outputDir,
      OUTPUT_TV_SHOWS_DIR: outputDir,
      OUTPUT_ANIMATED_SERIES_DIR: outputDir
    });
    const seedDb = await openScanCacheDb(configDir);
    seedDb.saveQueueState(1, [item]);
    seedDb.close();

    const runner = new JobRunner(cfg, {
      downloadSubtitle: async () => {
        await fs.writeFile(srtPath, '1\n00:00:01,000 --> 00:00:02,000\nNuevo subtitulo\n');
        return {
          path: srtPath,
          relativePath: 'HashMovie (2024).spa.srt',
          language: asIso639_2Code('spa'),
          extension: '.srt',
          isForced: false,
          isHearingImpaired: false,
          isLanguageAmbiguous: false
        };
      }
    });
    try {
      await runner.init();
      const clientId = asClientId('client-hash:1');

      // patchItem pre-resolves and persists contentHash on both track and manual overrides
      const patched = await runner.patchItem(clientId, runner.getState().revision, item.id, {
        include: false,
        trackSelection: {
          ...item.trackSelection,
          audioFilterCustomized: true
        }
      });
      const db1 = await openScanCacheDb(configDir);
      try {
        expect(db1.getAllItemTrackOverrides().get('HashMovie (2024).mkv')?.contentHash).toBe(
          expectedVideoFp!.contentHash
        );
        expect(db1.getAllItemManualOverrides().get('HashMovie (2024).mkv')?.contentHash).toBe(
          expectedVideoFp!.contentHash
        );
      } finally {
        db1.close();
      }

      // Flag toggles persist hash:<subContentHash>:<sizeBytes> keys reusable from moved path
      await runner.setItemSubtitleSyncIgnored(clientId, patched.revision, item.id, true);
      await runner.setItemSubtitleSyncManualVerified(
        clientId,
        runner.getState().revision,
        item.id,
        true
      );
      const db2 = await openScanCacheDb(configDir);
      try {
        expect(
          db2.getSubtitleSyncOverride(
            'input',
            'Moved/HashMovie (2024).spa.srt',
            expectedOldSubFp!.sizeBytes,
            expectedOldSubFp!.contentHash
          )
        ).toBe(true);
        expect(
          db2.getSubtitleSyncManualVerified(
            'input',
            'Moved/HashMovie (2024).spa.srt',
            expectedOldSubFp!.sizeBytes,
            expectedOldSubFp!.contentHash
          )
        ).toBe(true);
      } finally {
        db2.close();
      }

      // downloadItemSubtitle pre-captures preSubFp before overwriting and clears both path & hash flags
      await runner.downloadItemSubtitle(clientId, runner.getState().revision, item.id, {
        id: 'cand-dl',
        provider: 'gestdown',
        releaseName: 'HashMovie.spa.srt',
        language: asIso639_2Code('spa'),
        variant: 'latam',
        score: 99,
        hashMatch: false,
        downloadUrl: 'https://example.invalid/new.srt'
      });
      const db3 = await openScanCacheDb(configDir);
      try {
        expect(
          db3.getSubtitleSyncOverride(
            'input',
            'HashMovie (2024).spa.srt',
            expectedOldSubFp!.sizeBytes
          )
        ).toBe(false);
        expect(
          db3.getSubtitleSyncOverride(
            'input',
            'Moved/HashMovie (2024).spa.srt',
            expectedOldSubFp!.sizeBytes,
            expectedOldSubFp!.contentHash
          )
        ).toBe(false);
        expect(
          db3.getSubtitleSyncManualVerified(
            'input',
            'HashMovie (2024).spa.srt',
            expectedOldSubFp!.sizeBytes
          )
        ).toBe(false);
        expect(
          db3.getSubtitleSyncManualVerified(
            'input',
            'Moved/HashMovie (2024).spa.srt',
            expectedOldSubFp!.sizeBytes,
            expectedOldSubFp!.contentHash
          )
        ).toBe(false);
      } finally {
        db3.close();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
