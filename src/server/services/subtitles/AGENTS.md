# Purpose

Spanish subtitle discovery, scoring, ZIP extraction, sidecar download, and OS/browser player preview services.

## Ownership

Backend Maintainers.

## Local Contracts

- Keyless providers (`opensubtitles-stremio`, `gestdown`, `yify`, `podnapisi`) always execute first without requiring API keys; optional keyed providers (`opensubtitles-rest`, `subdl`) activate only when `.env` keys are configured.
- Downloaded subtitles are written as external `.spa.srt` / `.spa.vtt` sidecar files next to the source video (or under `CONFIG_DIR/subtitles` when read-only) and never muxed into the source video automatically. Tier 4 (`external_eng_fallback`) checks existing local non-forced external text sidecars (`.srt`, `.vtt`, `.ass`, `.ssa`, prioritizing `eng` before other non-`spa` languages) decoded via `decodeSubtitleBuffer` (`UTF-16LE/BE`, strict `UTF-8`, `windows-1252`) and resolved via `resolveReadablePath`, and may only download exact-hash (`hashMatch === true`) online `.eng.srt` candidates when `!item.skipAutoSubtitles` and Tier 3 `direct_audio_fc` returns `LOW_CONFIDENCE`.
- `streamTranscodedPreview` serves a real-time 480p (`fast_bilinear`) H.264 + AAC fragmented MP4 stream via `ffmpeg` (`-g 24`, `-frag_duration 500000`, single pre-input `-ss`, `-skip_loop_filter all`, optional `?fast=1` -> `-skip_frame noref` + `-g 12`, and automatic child process cleanup on client abort) so both local (`npm run dev`) and headless NAS/Docker deployments share low-latency in-browser preview with audio and timeline seeking.
- `convertSrtToVtt` shifts WebVTT cue timestamps by `offsetSeconds` (`?offset=`) and drops cues earlier than the seek point so external subtitles stay synchronized with sought preview streams.
- `detectSubtitleTextLanguage` (`subtitleLanguageDetector.ts`) uses statistical trigram detection (`franc-min`) over stripped text samples from untagged external subtitles when the filename lacks an ISO language token, preventing false `und` conflicts and duplicate Spanish downloads.
- `providers/openSubtitlesRestProvider.ts` queries TV episodes via canonical `parent_imdb_id` and falls back to `query=<episodeTitle>&type=episode` strictly filtered by `matchesShowAndEpisodeTitle` (normalized show title + episode title match across `feature_details` and `release`) when the primary query returns `0` results (e.g. TVDB `Season 00` specials), enforces single-flight `>= 1100 ms` `/login` deduplication, exposes `fetchOpenSubtitlesUserQuota` (`GET /api/v1/infos/user`), and propagates quota/reset metadata through `OpenSubtitlesDownloadUrlResult` into `subtitleService.ts`.
- `subtitleProviderRegistry.ts` coordinates per-provider FIFO pacing (`minIntervalMs`, `maxConcurrency`), classifies short bursts (`HTTP 429 <= 15s` / `503`) in memory with non-blocking cooldown skipping, validates future `resetAt` timestamps via `toFutureResetIso` across `refreshQuotas()` and `recordDownloadSuccess()` (exposing future quota resets even on `ready` providers while discarding missing/past resets when unused), restricts `remainingDownloads` refills in `#reconcileEntry()` to daily quota resets rather than burst cooldown expiries, persists durable quota/toggle state to SQLite (`subtitle_provider_state`), and emits lightweight `subtitle-providers` SSE updates.
- **Episode-Aware ZIP Extraction & Provider Filtering (`zipExtractor.ts`, `subtitleService.ts`, `subtitleScorer.ts`, `providers/subdlProvider.ts`, `providers/podnapisiProvider.ts`)**: For `mediaKind === 'tv'`, `downloadSubtitleCandidateForItem` passes `{ seasonNumber, episodeNumber }` to `extractSubtitleFromZip`, which matches `SxxExx` / `NxNN` / `Season N Episode M` entries inside multi-file season-pack archives and returns `null` (triggering failover to the next candidate) when the requested episode is missing or explicitly mismatched instead of blindly extracting the first `.srt`. `subdlProvider.ts` and `podnapisiProvider.ts` filter out entries with explicit mismatched season/episode metadata while retaining covering season packs, and `subtitleScorer.ts` rewards exact episode matches (`+120`) while penalizing explicit episode mismatches (`-500`) and season packs (`-40`).
- **Deterministic Subtitle-Sync Verification & Auto-Repair (`subtitleSyncService.ts`)**: Evaluates active non-forced `.spa.srt` files across a 4-tier cascade: (1) windowed embedded text subtitle, (2) windowed embedded PGS (`framecrc`, no OCR), (3) direct audio (`5.1 FC` center channel or `300–3400 Hz` vocal band), and (4) external `.eng.srt` fallback (`ENG FB`) strictly when Tier 3 audio is absent or inconclusive. Caches reports in `subtitle_sync_cache` (`scanCacheDb.ts`) with content-hash Tier 2 lookups and durable `ignoredByUser`/`manualVerified` overrides in `system_config` (dual-keyed with `hash:<subContentHash>:<subSizeBytes>` for move resilience and dual-deleted on clear/repair/replace/delete), auto-repairs only `downloadOrigin === 'auto'` files atomically (same-directory `.tmp` -> `rename` with pristine backups in `CONFIG_DIR/subtitle-backups/`), writes shadow copies to `CONFIG_DIR/subtitles/` on `:ro` `INPUT_DIR`, and limits on-demand **"Download and analyze until finding the best subtitle"** searches to `MAX_CANDIDATES_PER_SEARCH = 8` (keyless-first, resilient to `ApiRateLimitError`).
- **Reference Subtitle Stream Ranking (`subtitleSyncService.ts`, `SUBTITLE_SYNC_ALGO_VERSION = 7`)**: `rankReferenceSubtitleStreams(..., mode: 'primary' | 'fallback')` excludes non-dialogue tracks matching `NON_DIALOGUE_SUBTITLE_TITLE_RE` (`/\b(signs?|songs?|karaoke|lyrics?|commentary|carteles?|letreros?|canciones?|comentarios?|chansons?|pancartes?)\b/i`) and ranks `!isForced` ahead of `isForced: true` within matching languages (`eng`, `spa`, then `und` / remaining languages in fallback mode) so inverted-forced anime MKVs (e.g., full dialogue flagged `forced=true` while `Signs & Songs` is `forced=false`) select the real dialogue reference and invalidate stale cache entries automatically. Stage 1 (`evaluateWindowedCueTier`) passes `isWindowedStage1: true` and escalates to Stage 2 full extraction whenever Stage 1 emits `reviewWarning` or any window falls below `SUBTITLE_SYNC_MIN_WINDOW_CORR`, preventing window shrinking into unextracted slice gaps. Stage 2 (`evaluateWindowedCueTier`) also rejects sparse full-stream references (`hasSparseWindows(cuesFull, windows) && !hasSparseWindows(spaCues, windows)`) so genuine forced/signs tracks without English keywords never block fallback to subsequent embedded tracks or Tier 3 (`direct_audio_fc`).
- **Manual Subtitle Provenance & Portable Sync Ignore (`subtitleSyncService.ts`, `jobRunner.ts`)**: `findBestSubtitleCandidateForItem` tags downloaded files with `downloadOrigin: 'manual'` and clears any prior `auto_downloaded_subtitles` tracking key instead of inserting one, and `JobRunner.setItemSubtitleSyncIgnored` resolves `activeSub.path` via `resolvePortableInputPath(this.#config, activeSub.path, activeSub.relativePath)` before `fs.stat` and `resolveSubtitleStorageScope`.

## Key Files

- [subtitleService.ts](subtitleService.ts): Orchestrates multi-provider Spanish subtitle search, scoring, pacing, and sidecar downloads.
- [subtitleSyncService.ts](subtitleSyncService.ts): 4-tier subtitle-sync verification cascade, SQLite caching, provenance-safe atomic repair, shadow `.spa.srt` management, and on-demand multi-candidate search.
- [subtitleProviderRegistry.ts](subtitleProviderRegistry.ts): Per-provider rate-limit pacing, burst vs. quota state machine, SQLite quota persistence, and `/infos/user` refresh.
- [subtitleLanguageDetector.ts](subtitleLanguageDetector.ts): Statistical text-subtitle language detector using `franc-min` for untagged external subtitles.
- [subtitleScorer.ts](subtitleScorer.ts): Deterministic ranking favoring OpenSubtitles hash matches and Latin American Spanish variants.
- [videoHash.ts](videoHash.ts): 64-bit OpenSubtitles moviehash computation over the first and last 64 KiB chunks.
- [zipExtractor.ts](zipExtractor.ts): Native `node:zlib` ZIP archive extractor for `.srt`/`.vtt` files.
- [playerPreview.ts](playerPreview.ts): Real-time `ffmpeg` 480p H.264 + AAC fMP4 preview streamer (with optional `fastDecode` `-skip_frame noref`) and offset-aware SRT-to-WebVTT converter.

## Work Guidance

- Keep provider HTTP adapters isolated inside `providers/` and never auto-mux downloaded `.srt` files into video containers.

## Verification

- Run `npm run test:coverage` after modifying subtitle services.

## Child DOX Index

- [providers/AGENTS.md](providers/AGENTS.md): External subtitle provider adapters.
