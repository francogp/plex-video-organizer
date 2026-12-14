# Purpose

Node.js 26+ native TypeScript backend serving REST/SSE APIs, Plex scanning, metadata lookup, preflight checks, and `ffmpeg` lossless remuxing.

## Ownership

Backend Maintainers.

## Local Contracts

- All relative imports use `.ts` extensions for native Node.js 26 type-stripping execution.
- All `ffmpeg`/`ffprobe` invocations use `node:child_process.spawn` with argument arrays (no shell).
- Directory traversal uses Node.js 26 native `fs.readdir(..., { recursive: true })`.
- Non-blocking startup & initialization gate: [index.ts](index.ts) binds the HTTP port immediately while `validateMountDirectories()` and `JobRunner.init(mountErrors)` run asynchronously, registers `SIGTERM`/`SIGINT`/`uncaughtException`/`unhandledRejection` handlers delegating to `JobRunner.handleShutdownSignal()` and `JobRunner.handleFatalError()`, and [routes.ts](routes.ts) persists unexpected HTTP 500 errors to `server_logs`; `JobRunner` exposes `initStatus` (`'initializing' | 'ready'`) in `getState()`, rejects mutations with `409 SERVER_INITIALIZING` until ready, and `scanner.ts` / `libraryVerifierService.ts` cache `ffprobe` results in `plex-video-organizer.sqlite` via `scanCacheDb.ts` with bounded concurrency.
- Persist global language preferences (`preferredLanguages`, `audioPreferredLanguages`) in `system_config` via `ScanCacheDb` as the Single Source of Truth, and `await` persistence deterministically inside `JobRunner.updatePreferences()` before returning.
- Enforce `strict-catch-narrowing` in Express handlers (`routes.ts`) by checking `err instanceof Error` instead of coercing unknown errors.
- Resolve cached input and subtitle file paths via `resolvePortableInputPath` (`config.ts`) to support SQLite caches shared between Docker (`/data/input/...`) and local Windows development.
- Persist `conflictResolutions` in `system_config` via `ScanCacheDb` using `sanitizeConflictResolutions`, pruning stale item keys in `JobRunner` after completing a scan or job.
- Designed strictly for trusted LAN deployments: `X-Client-Id` provides an optimistic collaborative session lock rather than HTTP authentication, so the server must not be exposed directly to untrusted networks without an authenticating reverse proxy.
- **Docker Runtime Dependency Parity**: Every external npm package imported in `src/server/` (or `src/domain/`) and its transitive dependencies must be copied into the `runtime` stage of [../../Dockerfile](../../Dockerfile); update `Dockerfile` whenever dependencies are added or modified (enforced by [../../tests/server/dockerfileRuntimeDeps.test.ts](../../tests/server/dockerfileRuntimeDeps.test.ts)).
- **Multi-Stage Scan Progress Emitter (`NetworkStageKind`)**: `createParallelScanProgressEmitter` in `scanMetadataService.ts` models sequential network phases with the closed union `NetworkStageKind = 'metadata' | 'subtitles' | 'sync'` and exhaustive `NETWORK_STAGE_PREFIX` / `NETWORK_STAGE_LABEL` maps, derives `subtitleSyncActive` from `networkRunning && networkState.stageKind === 'sync'`, marks `networkState.done = true` in `completeMetadata()` when `isSubtitlesCancelled()` is true, resets `networkState.active`/`done` in `applyNetworkStageProgress` and `updateSubtitles`, and emits an initial `updateSubtitleSync(0, targets.length, [])` before starting subtitle sync verification.
- **Rescan Candidate Preservation, Canonical TVDB Titles & Sync Validation**: `mergePreservedCandidatesOnRescan` in `scanMetadataService.ts` merges previously cached `Search Providers` candidates across rescans when `relativePath` and `sizeBytes` match without extra online lookups; `tvdbClient.ts` prefers non-alias (`!isAlias`) English translations under cache key prefix `tvdb2:`; `jobRunner.ts` throws `SubtitleSyncValidationError` (HTTP 422) via `createMissingSpanishSubtitleError()` when no active non-forced Spanish subtitle exists.

## Key Files

- [config.ts](config.ts): Valibot `.env` validation (supporting both explicit `*_DIR` overrides and `MEDIA_ROOT` + `*_SUBDIR` resolution with traversal guards), `buildDisplayMountPathsMap` (`HOST_CONFIG_DIR` / `HOST_MEDIA_ROOT` for Docker UI mount display), `inspectMountAtomicRenameCapability` (`fs.stat().dev` cross-device diagnostics), `resolveHostKey`, `resolveServerTag`, `resolvePortableInputPath`, and container mount path mapping.
- [routes.ts](routes.ts): Native `node:http` router for `/api/*`, SSE `/api/events`, and static `dist/`.
- [index.ts](index.ts): Server entrypoint.

## Work Guidance

- Delegate business orchestration to [services/AGENTS.md](services/AGENTS.md) rather than embedding logic in HTTP handlers.

## Verification

- Run `npm run test:coverage` and `npm run auditor:lint` after changes.

## Child DOX Index

- [services/AGENTS.md](services/AGENTS.md): Backend scanner, preflight, file mover, job runner, media, and metadata services.
