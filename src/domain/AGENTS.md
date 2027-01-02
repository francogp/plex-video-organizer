# Purpose

Pure domain layer defining canonical types, constants, and Plex naming/path formatters with zero I/O dependencies.

## Ownership

Domain Layer Maintainers.

## Local Contracts

- All union types must derive from `as const` tuples in [constants.ts](constants.ts) with `valibot` schema parity and branded IDs in [types.ts](types.ts).
- All relative imports must use `.ts` extensions for Node.js 26+ native TypeScript execution.
- All generated output paths must pass `resolveContainedOutputPath` containment checks.
- Leading bracketed title tokens (e.g., `[REC]`) belong to the title and must never be stripped as metadata tags; only tokens appearing after the title begins (`index > 0`) are parsed as year, provider IDs, or bracket tags, and trailing video extensions on root directory names must be stripped before title extraction.
- `extractSplitPart` must only match split-part suffixes (`cd`, `disc`, `disk`, `dvd`, `pt`, or delimiter-separated `part`) at the end of a stem, never title words such as `Part 1` / `Part 2` preceding `(YYYY)`.
- `sanitizePlexSegment` (`constants.ts`) normalizes curly apostrophes to ASCII `'` and strips curly double quotes (`CURLY_DOUBLE_QUOTE_REGEX`) for deterministic Plex naming and Verifier round-trips; `JOB_RETRY_ATTEMPTS` maintains `as const` + `JobRetryAttemptSchema` Valibot parity.
- **Unified Slot Progress Tracking (`concurrency.ts`)**: `runSlotWorkerPool` is encapsulated internally in [concurrency.ts](concurrency.ts); all concurrent and multi-step workers driving `Overall` progress must use `runTrackedSlotPool` (declaring `getItemUnits` and/or `getItemWeight` in real file/step/byte units rather than parent folder counts so `completedUnits`, `totalUnits`, `overallFraction`, and `ETA` remain accurate) or `createSlotTracker` (with `createWeightedSubStep` for multi-stage percentage mapping) instead of managing raw `ActiveParallelTask` arrays manually.
- **Non-MKV Container Relocation (`libraryVerifier.ts`)**: Non-MKV videos (`!isMkvFile(file)`) emit `NON_MKV_CONTAINER` and `move-to-input` steps (`stepOrder = 0`), assigning sidecar subtitles by longest matching video stem (preferring `.mkv` on equal stems) and suppressing `season-dir`/`root-dir` renames when all videos in a folder are non-MKV.
- `extractPlexIdTags` (`plexFormatter.ts`) parses delimited `{imdb-tt...}`, `{tvdb-...}`, and `{tmdb-...}` tags (and `[...]` variants) case-insensitively using branded `asImdbId`/`asTvdbId`/`asTmdbId` validators; `METADATA_CANDIDATE_SOURCES` includes `'filename'` for file/folder-derived seed candidates.
- **Source-Independent Candidate Deduplication (`plexFormatter.ts`)**: `mergeDeduplicatedCandidates` deduplicates metadata candidates by normalized `(title, year, imdbId, tvdbId, tmdbId)` independent of `source`, so applying manual values (`source: 'manual'`) or merging multi-provider results never creates duplicate list entries.
- **FFprobe-First Technical Tag Priority (`plexTagExtractor.ts`, `plexAudioTagExtractor.ts`, `spanishAudioDetector.ts`)**: When `probe` streams are present, technical Plex tags (`resolution` normalized via `longSide`/`shortSide`, `DV`, `HDR`/`HDR10+`, `10bit`, video/audio codecs, `Atmos`/`DTS:X`, and channels) derive strictly from the primary `ffprobe` streams (`isDefault` or largest `width * height` for video; `extractPrimaryAudioTag` takes no filename) without filename overrides; filename hints apply only when `probe` is absent or for `Spanish Audio` when an included audio track has language `'und'`.
- **Subtitle Provider Quota, Search Outcomes & Local Timezone SSoT (`constants.ts`, `types.ts`)**: `APP_DEFAULT_TIMEZONE` (`America/Argentina/Buenos_Aires`), `SUBTITLE_SHORT_BURST_MAX_SECONDS` (`15`), `SUBTITLE_PROVIDER_STATUSES`, `SUBTITLE_PROVIDER_AUTH_MODES`, `SUBTITLE_COOLDOWN_KINDS`, and `SUBTITLE_PROVIDER_SEARCH_OUTCOMES` define canonical domain constants with Valibot parity (`SubtitleProviderIdSchema`, `SubtitleProviderQuotaInfo`, `SubtitleProviderSearchSummary`, `SubtitleSearchResult`, `SseSubtitleProvidersEvent`, `OrganizerStatePayload.appTimeZone`, and `ActiveJobProgress.subtitlesDownloadActive`); `parseIsoEpochMs` in `constants.ts` is the shared client/server ISO-8601 instant parser.
- **Deterministic Subtitle Sync Domain (`subtitleSync.ts`, `constants.ts`, `types.ts`)**: `SUBTITLE_SYNC_CLASSIFICATIONS`, `SUBTITLE_SYNC_REFERENCE_SOURCES`, `SUBTITLE_SYNC_WINDOW_SLOTS`, `SUBTITLE_SYNC_FACET_VALUES`, and `VOCAL_BINARIZATION_MODES` (`VocalBinarizationMode`) back `SubtitleSyncReportSchema` (`ExternalSubtitleFile.syncReport`) and `subtitleSyncActive` progress flags. `subtitleSync.ts` parses SRT cues and `ffmpeg -f framecrc -` PGS packets, binarizes vocal RMS envelopes (`'global'` for `5.1` `FC` and Stage 1 sparse extracts; `'local'` `180 s` blocks with global noise floor for full-timeline non-surround `channels < SURROUND_MIN_CHANNELS`), bounds `computeDialogueWindowStarts` via `VoiceBounds` strictly on full-timeline evaluations (`!isWindowedStage1`), pre-scales cues across FPS ratios (`1.0`, `PAL_TO_NTSC_SCALE`, `NTSC_TO_PAL_SCALE`), correlates 5 dialogue-anchored windows (`[-180, +240] s`), enforces stereo thresholds (`MIN_STEREO_AUDIO_SRT_CORR = 0.3`, `STEREO_AUDIO_MIN_WINDOW_CORR = 0.25`, `STEREO_AUDIO_ANCHOR_CORR = 0.32`) with strict geometric lag consensus (`>= 4` anchors, rejecting `PIECEWISE_SYNC` when `meanCorr < MIN_AUDIO_SRT_CORR`), exposes `getMinWindowCorrForReport` for UI window rendering, rewrites timestamps monotonically clamped to `>= 0`, excludes forced `.spa.forced.srt` tracks (`selectActiveSpanishSubtitle`), and enforces fail-closed `Process Queue` gating (`isSubtitleSyncReportBlocking`).

## Key Files

- [constants.ts](constants.ts): Typed constants, extension sets, language maps, and Plex thresholds.
- [concurrency.ts](concurrency.ts): Unified slot-tracked concurrent worker pool (`runTrackedSlotPool`, `createSlotTracker`, `createWeightedSubStep`, `clampFraction`, `clampPercent`).
- [eta.ts](eta.ts): Pure unified queue-simulation ETA math kernel (`computeQueueEta`), Blocking-Full DES scheduling, hierarchical rate resolution, branded `EtaStepId`/`EtaStageId` builders, channel profile mapping, recency-weighted median, and pace-space EMA blending.
- [types.ts](types.ts): Branded IDs, Valibot schemas, and domain DTO interfaces.
- [plexFormatter.ts](plexFormatter.ts): Deterministic Plex sanitization, `extractPlexIdTags`, `formatTitleWithYear`, split-part, edition, and movie/TV path formatting.
- [plexAudioTagExtractor.ts](plexAudioTagExtractor.ts): Primary audio codec and channel layout tag formatting.
- [spanishAudioDetector.ts](spanishAudioDetector.ts): Spanish audio detection helper (`hasEffectiveSpanishAudio`).
- [spanishSubtitlePolicy.ts](spanishSubtitlePolicy.ts): Spanish subtitle auto-download need predicate (`needsSpanishSubtitles`).
- [plexTagExtractor.ts](plexTagExtractor.ts): Deterministic Plex movie bracket tag extraction from filename, FFprobe, and track selection.
- [trackSelection.ts](trackSelection.ts): Pure audio/subtitle track selection helpers (`ensureValidAudioTrackSelection`, `buildFilteredAudioTracks`, `reapplyAudioFilterToItem`, `buildMergedTrackSelection`, `hasUnresolvedUndeterminedAudio`, `resolveIncludedInternalSubtitleOrders`).
- [libraryVerifier.ts](libraryVerifier.ts): Pure Plex library compliance verifier and bottom-up rename step planner.
- [subtitleSync.ts](subtitleSync.ts): Pure deterministic subtitle-sync verification, 5-window Pearson cross-correlation, SRT/PGS/ASS parsing, timestamp rewriting, pre-scale noise/anchor guard (requiring `candidate.meanCorr >= anchorCorr` and `>= 2` anchors before switching away from `scale = 1`), `2.0` stereo 4-window consensus (`SUBTITLE_SYNC_ALGO_VERSION = 6`), UI threshold alignment (`getMinWindowCorrForReport`, `getMaxOkLagSecForReport`), and fail-closed queue gating.

## Work Guidance

- Keep this directory strictly pure (no `node:fs`, `node:http`, or browser DOM imports).

## Verification

- Run `npm run test:coverage` and `npm run auditor:oxlint` after changes.
