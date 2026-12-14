# Deterministic Subtitle-Sync Verification and Auto-Repair

- **Author**: Franco Gastón Pellegrini
- **Status**: Resolved
- **Date**: 2026-12-13

---

## Overview

`video-organizer` downloads Spanish subtitles (`.spa.srt`) from external providers or detects pre-existing `.spa.srt` files in `INPUT_DIR` (the configured staging media folder), without verifying whether cue timestamps match the video's dialogue cadence. This design formalizes the deterministic analysis and resynchronization algorithms from `.agents/skills/subtitle-extractor/` inside the backend and Organizer UI:

- **Deterministic Verification**: Computes a `0–100%` confidence score, estimated offset, and `scaleFactor` during `Scan Input` and single-item re-checks.
- **Column Split & Controls**: Splits the mixed `TRACKS` column into dedicated `AUDIO` and `SUBTITLES` (`SUBS` card header) columns with explicit row buttons (**Check**, **Subs**, **Find**, **Play**).
- **Modal Separation & Gating**: Hosts diagnostics and actions (**Re-check**, **Repair**, **Download and analyze until finding the best subtitle**, **Ignore warning**, **Delete**) in dedicated modals, and blocks `Process Queue` (`AppHeader.vue`: `Process Queue (Blocked: N subtitle issues)`) until unresolved issues are resolved.

## The Problem

1. **Silent desynchronization**: A `.spa.srt` with a high release-name heuristic score can still belong to a different video master (PAL 25 fps vs. NTSC 23.976 fps, HDTV vs. Blu-ray Extended Cut, added or removed recaps), which is not detected before Plex playback.
2. **Overwrite and quota risks**: Modifying pre-existing user files without confirmation violates provenance safety, while testing multiple candidates automatically during `Scan Input` exhausts daily `opensubtitles-rest` download quotas.
3. **No visibility or single-item re-verification**: The main queue table does not show whether a `.spa.srt` is synchronized or allow re-analyzing a single movie or episode without rescanning all of `INPUT_DIR`.

## Goals

- Formalize the deterministic analysis and resynchronization engine in a pure domain module (`subtitleSync.ts` in `src/domain/`) and server services (`subtitleSyncService.ts` in `src/server/services/subtitles/`, `src/server/services/media/ffmpegRunner.ts`) without adding new npm dependencies.
- Analyze active non-forced `.spa.srt` files (`isForced === false`, excluding `.spa.forced.srt`) in parallel during `Scan Input` using a 4-tier real-reference cascade:
  1. Windowed embedded text subtitle (`embedded_text`).
  2. Windowed embedded PGS (Presentation Graphic Stream) via `framecrc` packet timestamps without OCR (`embedded_pgs`).
  3. Direct audio (`5.1 FC` center channel or `300–3400 Hz` vocal band, `direct_audio_fc`).
  4. External `.eng.srt` fallback (`ENG FB`, `external_eng_fallback`) only when Tier 3 audio is missing or inconclusive.
- Cache results in `plex-video-organizer.sqlite` (`subtitle_sync_cache`) keyed by video and subtitle sizes and `mtime` (persisting `ignoredByUser` state durably outside `algo_version` or via `system_config` so upgrades do not re-block acknowledged items), and reuse the active scan cancellation token (`shouldCancel`) via `runTrackedSlotPool` (the shared bounded-concurrency slot pool).
- Protect manual files (diagnosis only) and API quotas (`Scan Input` downloads only the single highest-scoring candidate; multi-candidate search runs strictly on explicit click of **"Download and analyze until finding the best subtitle"**).
- Split the mixed `TRACKS` column into dedicated **`AUDIO`** (`src/client/components/QueueAudioCell.vue`) and **`SUBTITLES`** (`QueueSubtitlesCell.vue` [Create] inside `QueueTable.vue`), retiring `QueueTracksCell.vue` and `QueueTracksPanel.vue`:
  - Surface numeric sync metrics (`confidencePercent`, `offsetSec`, `scaleFactor`), provenance badges (`+1 new`, `manual`, `repaired`), `Keep: ...`, and explicit buttons (`Check` [read-only], `Subs`, `Find`, `Play` [opens `SubtitlePreviewModal.vue`]).
  - Separate `TrackInspectorSubtitlesSection.vue` (inside `TrackInspectorModal.vue` for 5-window diagnostics, first/last voice deltas, **Re-check**, **Repair**, **Ignore warning**, **Delete**) from `SubtitlePickerModal.vue` (provider search, quota badges, and **Download and analyze until finding the best subtitle**).
  - Support bulk **Re-check Sub Sync** and **Repair Repairable** in the selection bar, and block `Process Queue` (`organizerStore.canProcessQueue`) until unresolved issues are repaired, deleted, or explicitly ignored.

## Non-Goals

- Automatic multi-candidate failover during `Scan Input`.
- Adding a fixed bottom dock panel, `J`/`K` table keyboard shortcuts, or per-row SVG sparklines in `QueueTable.vue`.
- Running Tesseract OCR on PGS streams during `Scan Input` or inside the Docker container.
- Translating subtitles with LLMs during scanning.
- Adding `#row-after` expandable rows in `VirtualDataTable.vue` (which uses `FenwickHeightTree` for virtualized row heights) or writing `.bak` files inside `INPUT_DIR`.

## Open Questions

- None blocking; UI modal placement, 4-tier fallback order, API quota protection, and `Process Queue` override semantics are resolved.

## Critical User Journeys (CUJs)

### CUJ 1: Scan with Auto-Download and Automatic Diagnosis

- **Given**: An episode without `.spa.srt` in `INPUT_DIR` has auto-download enabled and an embedded PGS track in the MKV.
- **When**: The user runs `Scan Input`.
- **Then**: The system downloads only the top-ranked candidate, extracts 5 dialogue-anchored PGS windows (`-copyts -ss <max(0, t - 10)> -t 190 -i <input>` with 10 s pre-roll, filtering cues to `[t, t + 180]`, expanding to Stage 2 full scan only on `LOW_CONFIDENCE`, `PIECEWISE_SYNC`, or `< 5` cues per window), repairs atomically if `downloadOrigin === 'auto'` and repairable, re-`stat()`s the repaired file before persisting in `subtitle_sync_cache`, and renders the confidence and offset metrics in the `SUBTITLES` column.

### CUJ 2: Manual Subtitle or `LOW_CONFIDENCE` Blocking `Process Queue`

- **Given**: An included queue item has a desynchronized manual `.spa.srt` or an auto-downloaded `.spa.srt` classified as `LOW_CONFIDENCE`.
- **When**: `Scan Input` or a manual download finishes.
- **Then**: The manual file remains untouched, the `SUBTITLES` column highlights the confidence score and offset, and `Process Queue` (`AppHeader.vue`: `Process Queue (Blocked: N subtitle issues)`) blocks processing until the user opens the subtitle modal to run **Repair** (when repairable), **Download and analyze until finding the best subtitle**, **Re-check**, **Delete**, or **Ignore warning**.

---

## Technical Plan (Architecture)

### Layered Architecture

The design follows repository boundaries (`domain` = zero I/O, `server` = native Node 26+ and `child_process.spawn`, `client` = Vue 3 + Pinia):

1. **Pure Domain (`subtitleSync.ts` [Create] in `src/domain/`, `src/domain/types.ts`, `src/domain/constants.ts`)**
   - Models `SubtitleCue` (`{ startSec, endSec, text }`), `SubtitleSyncClassification` (`'OK' | 'CONSTANT_OFFSET' | 'LINEAR_SYNC' | 'PIECEWISE_SYNC' | 'LOW_CONFIDENCE'`), `SubtitleSyncReferenceSource` (`'embedded_text' | 'embedded_pgs' | 'direct_audio_fc' | 'external_eng_fallback' | 'none'`), `SubtitleSyncWindow` (`slot`, `srcStartSec`, `lagSec`, `corr`), and `SubtitleSyncReport` (`classification`, `confidencePercent` integer `0–100`, `meanCorr`, `offsetSec`, `scaleFactor`, `maxMidResSec`, `referenceSource`, `firstVoiceRefSec`, `firstVoiceSubSec`, `lastVoiceRefSec`, `lastVoiceSubSec`, `windows`, `repaired`, `ignoredByUser`, `checkedAt`).
   - Implements deterministic pure math:
     - SRT cue parsing filtering fansub/credit lines, PGS `framecrc` packet-to-cue parsing (clamping cue durations to `[0.1 s, 10 s]`), and adaptive RMS binarization (`binarizeVocalEnvelope` at the 60th energy percentile).
     - `100 ms` coarse / `20 ms` fine binary speech-activity vectors, pre-scaling `spaCues` by each candidate `scaleFactor` (`1.0`, `25 / 23.976`, `23.976 / 25`) _before_ window slicing and Pearson cross-correlation across 5 windows (`w0_start`, `w1_25`, `w2_50`, `w3_75`, `w4_end`) within `[-180, +240] s` so >93 min features do not exceed `MAX_LAG_SEC = 240`.
     - Multi-episode coverage guard (`MIN_COVERAGE_RATIO = 0.65`), decision-tree classification (`goodAnchors` = windows with `corr >= 0.50`, `spread = max(lag_i) - min(lag_i)`, `maxMidRes` = max absolute residual vs. linear fit on interior windows, setting `offsetSec` to `w0_start` lag for `PIECEWISE_SYNC`), and piecewise-linear clamping interpolation (`Math.max(0, t)`).

2. **`ffmpeg` Primitives (`src/server/services/media/ffmpegRunner.ts`)**
   - All invocations use `spawn` (`shell: false`, `-nostdin`, `registerChild` matching existing `ffmpegRunner.ts` conventions):
     - `extractEmbeddedTextSubtitle(...)`: demuxes convertible text subtitle packets (`CONVERTIBLE_TEXT_SUBTITLE_CODEC_SET`, including `subrip`, `ass`, `ssa`, `mov_text`, `webvtt`) across 5 dialogue-anchored `-copyts -ss <max(0, t - 10)> -t 190 -i <input>` windows (10 s pre-roll, filtering cues to `[t, t + 180]`) without decoding video/audio; falls back to full-stream extraction only when Stage 1 yields `LOW_CONFIDENCE`, `PIECEWISE_SYNC`, or `< 5` cues per window.
     - `extractPgsFramecrcWindows(...)` and `extractPgsFramecrcFull(...)`: runs `-c:s copy -f framecrc -` with `-copyts -ss <max(0, t - 10)> -t 190 -i <input>` across all 5 dialogue-anchored windows (Stage 1), escalating to a full scan (Stage 2) when Stage 1 yields `LOW_CONFIDENCE`, `PIECEWISE_SYNC`, or `< 5` cues per window.
     - `extractVocalEnergyEnvelope(inputPath, streamIndex, channels, windows?, registerChild?)`: produces an `8 kHz` `s16le` RMS envelope using the 5.1 center channel (`pan=mono|c0=FC,highpass=f=300,lowpass=f=3400` when `channels >= 3`) or stereo vocal band (`highpass=f=300,lowpass=f=3400`); decodes only the five 180 s windows (`-ss <t> -t 180 -i <input>`) in Stage 1 and omits `windows` only on Stage 2 full-file escalation.

3. **Orchestration & Reference Cascade (`subtitleSyncService.ts` [Create] in `src/server/services/subtitles/`, `src/server/services/subtitles/subtitleService.ts`)**
   - Resolves portable paths via `resolvePortableInputPath` (mapping Docker `/data/*` and local paths) and selects the active non-forced `.spa.srt` (`isForced === false`, preferring any writable shadow copy in `CONFIG_DIR/subtitles/${item.id}.spa.srt` over `:ro` `INPUT_DIR` `.spa.srt`, deduplicated in `scanMetadataService.ts` and `jobExecutionService.ts`).
   - Selects deterministic non-forced, non-commentary streams (`eng` -> `spa` -> first available for subtitles; highest-channel non-commentary stream for audio) and runs the 4-tier cascade:
     1. **Embedded text subtitle** (`embedded_text`, windowed Stage 1 -> optional Stage 2).
     2. **Embedded PGS** (`embedded_pgs`, 5-window Stage 1 -> optional Stage 2).
     3. **Direct `FC` / vocal-band audio** (`direct_audio_fc`): converts RMS envelope via `binarizeVocalEnvelope`, validates with `MIN_AUDIO_SRT_CORR = 0.45`, and caps `confidencePercent` at `80%` (`sourceWeight = 0.80`).
     4. **External `.eng.srt` fallback** (`ENG FB`, `external_eng_fallback`): triggered when Tier 3 audio is absent (silent video) or yields `LOW_CONFIDENCE` / `< MIN_AUDIO_SRT_CORR`; caps `confidencePercent` at `70%` (`sourceWeight = 0.70`), otherwise degrades cleanly to `referenceSource: 'none'` (`LOW_CONFIDENCE`).
   - **Provenance and atomic repair**:
     - Checks `auto_downloaded_subtitles` (`downloadOrigin === 'auto'`). Automatic `Scan Input` repair (including `PIECEWISE_SYNC`) is restricted to Tier 1/2 references or Tier 3 audio with `meanCorr >= 0.65` (always running Stage 2 full scan first if Stage 1 classifies `PIECEWISE_SYNC`).
     - Copies the pristine original once to `CONFIG_DIR/subtitle-backups/` (`CONFIG_DIR` is guaranteed writable because it hosts SQLite; pruned via `purgeExpiredBackups` and deleted on **Delete** or replacement), writes `.tmp` in the **same destination directory** (preventing `EXDEV`), renames atomically, and re-`stat()`s the target before updating `subtitle_sync_cache`. Subsequent **Repair** calls re-derive timestamps from the pristine backup.
     - On `:ro` `INPUT_DIR`, **Repair** writes a shadow copy to `CONFIG_DIR/subtitles/${item.id}.spa.srt` with explicit precedence, and **Delete** removes that writable shadow copy (disabled only when no writable shadow or `.spa.srt` exists).
   - **On-demand multi-candidate search (`findBestSubtitleCandidateForItem`)**:
     - Triggered solely by **"Download and analyze until finding the best subtitle"**; caches the media reference signature in memory once per run and reuses `downloadSubtitleCandidateForItem` (`subtitleService.ts`, extended with optional `targetDir` under `os.tmpdir()`).
     - Sorts keyless/zero-quota providers ahead of quota-consuming providers _before_ `.slice(0, MAX_CANDIDATES_PER_SEARCH)` (`8`), catches `ApiRateLimitError` per candidate download so remaining providers continue, stops early on first `OK` (or auto-repairs a repairable winner with `meanCorr >= 0.60`), and keeps the existing file if none passes.

4. **SQLite Cache, Parallel Scan & Queue Gating (`scanCacheDb.ts`, `scanMetadataService.ts`, `jobRunner.ts`, `routes.ts`)**
   - `STRICT` table `subtitle_sync_cache` stores `report_json` keyed by `(sub_storage_scope, sub_relative_path, sub_size_bytes, sub_mtime_ms, video_size_bytes, video_mtime_ms, algo_version)`, included in `pruneScanCache`. User ignore overrides (`ignoredByUser`) persist durably in `system_config` (or as a `subtitle_sync_cache` state field outside `algo_version`) so algorithm upgrades do not re-block acknowledged items.
   - Parallel pass in `executeScanWorkflow` via `runTrackedSlotPool` capped at concurrency `2` (max `1` Stage 2 full scan at a time) to limit disk I/O contention with `volumedetect` (FFmpeg loudness measurement), reusing the scan `shouldCancel` token and reporting `subtitleSyncActive?: boolean` on `ActiveJobProgress` / `SseProgressEvent`.
   - Per-item endpoints (`/api/queue/items/:id/subtitle-sync/{recheck,repair,find-best,ignore}` + `DELETE /api/queue/items/:id/subtitle-sync/subtitle`) and bulk endpoints (`/api/queue/subtitle-sync/{bulk-recheck,bulk-repair}` with `{ revision, itemIds }`) are guarded by `409 JOB_IN_PROGRESS`, `#requireIdleItemIndex` (`revision: number`), a per-item mutex, and `404`/`422` mapping in `handleRouteError` (`src/server/routes.ts`).
   - `selectProcessableQueueItems` enforces fail-closed gating: blocks `include === true` items whose active non-forced `.spa.srt` has `syncReport === undefined`, `LOW_CONFIDENCE`, or unrepaired `CONSTANT_OFFSET | LINEAR_SYNC | PIECEWISE_SYNC` (unless `ignoredByUser === true`).

5. **User Interface (`src/client/`)**
   - `QueueTable.vue` + `QueueAudioCell.vue` + `QueueSubtitlesCell.vue` [Create]:
     - Retires `QueueTracksCell.vue` and `QueueTracksPanel.vue` (deleted), moves audio track counts and inspector access into `AUDIO` (`QueueAudioCell.vue`), and migrates `QueueColId` `'tracks'` -> `'subtitles'` in `PersistedTablePreferences` (`localStorage`).
     - Renders `SUBTITLES` (`SUBS` header + reference badge `PGS`, `TEXT`, `FC 5.1`, `ENG FB`, or `NONE`, provenance badge `+1 new` / `manual` / `repaired`, `Keep: ...`, `tabular-nums` sync metrics, and explicit buttons: `Check` [read-only], `Subs` [opens `TrackInspectorModal.vue`], `Find` [opens `SubtitlePickerModal.vue`], and `Play` [opens `SubtitlePreviewModal.vue`]).
   - `TrackInspectorSubtitlesSection.vue` (inside `TrackInspectorModal.vue`) & `SubtitlePickerModal.vue`:
     - Inspector modal hosts 5-window diagnostics, first/last voice alignment (`firstVoiceRefSec`/`lastVoiceRefSec` vs. `.spa.srt`), **Re-check**, **Repair**, **Ignore warning**, and **Delete**.
     - Picker modal hosts provider quota badges, candidate list, and **Download and analyze until finding the best subtitle** (`MAX_CANDIDATES_PER_SEARCH = 8`).
   - `QueueToolbar.vue` + `AppHeader.vue` + Web Worker (`src/client/components/table/tableTypes.ts`, `src/client/components/table/tableQueryCore.ts`):
     - Adds selection bar bulk actions (**Re-check Sub Sync**, **Repair Repairable**), `syncStatus` facet filter (`'all' | 'blocked' | 'desync' | 'ok'`), and `AppHeader.vue` `Process Queue (Blocked: N subtitle issues)` driven by `organizerStore.canProcessQueue`.

### Data Flow & Cascade

```mermaid
flowchart TD
    START[".spa.srt detected or downloaded"] --> CACHE{"Hit in subtitle_sync_cache?"}
    CACHE -- "Yes" --> UI["Merge overrides and update SUBTITLES UI + gate"]
    CACHE -- "No" --> REF["Select non-forced, non-commentary streams"]
    REF --> T1{"1. Embedded text exists?"}
    T1 -- "Yes" --> TXT["Stage 1: 5-window -copyts -ss before -i demux"]
    TXT -- "< 5 cues per window" --> T2{"2. Embedded PGS exists?"}
    TXT -- ">= 5 cues per window" --> CORR["Coarse-to-fine correlation + pre-scaled FPS + coverage check"]
    T1 -- "No" --> T2
    T2 -- "Yes" --> PGS1["Stage 1: 5-window -copyts -ss before -i framecrc"]
    PGS1 -- "< 5 cues per window" --> T3{"3. Audio stream exists?"}
    PGS1 -- ">= 5 cues per window" --> CORR
    T2 -- "No" --> T3
    CORR -- "LOW_CONFIDENCE or PIECEWISE_SYNC (Stage 1)" --> STAGE2["Stage 2: full scan"]
    STAGE2 --> CORR
    T3 -- "Yes" --> AUD["5-window FC/vocal RMS -> binarizeVocalEnvelope"]
    AUD -- "corr >= MIN_AUDIO_SRT_CORR" --> CORR
    AUD -- "Inconclusive or LOW_CONFIDENCE" --> T4{"4. External .eng.srt exists?"}
    T3 -- "No (silent)" --> T4
    T4 -- "Yes" --> CORR
    T4 -- "No" --> NONE["referenceSource: none -> LOW_CONFIDENCE"]
    CORR -- "Final classification" --> PROV{"downloadOrigin === auto and repairable?"}
    PROV -- "Yes" --> FIX["Backup to CONFIG_DIR + same-dir .tmp rename + re-stat"]
    PROV -- "No (manual or LOW_CONFIDENCE)" --> SAVE["Persist to subtitle_sync_cache"]
    NONE --> SAVE
    FIX --> SAVE
    SAVE --> UI
```

---

## Alternatives Considered

### Alternative A: Compact Badge Only Inside `Tracks` Column Without Dedicated `SUBTITLES` Column

- **Pros**: Adds zero horizontal width to `QueueTable.vue`.
- **Cons**: Hides numeric `offsetSec`, `scaleFactor`, and `confidencePercent` behind opening the inspector modal for each episode.
- **Reason for Rejection**: Splitting `TRACKS` into dedicated `AUDIO` and `SUBTITLES` columns cleanly separates audio configuration from subtitle management and exposes inline numeric sync diagnostics (`tabular-nums`) with explicit `Check` / `Subs` / `Find` / `Play` controls while keeping detailed 5-window controls inside `TrackInspectorModal.vue` and `SubtitlePickerModal.vue`, avoiding a fixed bottom dock or `#row-after` expansions in `VirtualDataTable.vue`.

### Alternative B: Automatic Multi-Candidate Failover During `Scan Input`

- **Pros**: Could automatically recover `LOW_CONFIDENCE` episodes during the initial scan.
- **Cons**: Testing multiple candidates per episode against keyed providers (`opensubtitles-rest`) burns daily download quotas and slows scanning.
- **Reason for Rejection**: Spends API credits automatically without explicit consent; `Scan Input` must download only the top-ranked candidate by default and run multi-candidate search strictly via the explicit **"Download and analyze until finding the best subtitle"** button.

### Alternative C: Passive Diagnosis Without `Process Queue` Blocking or Manual Escape

- **Pros**: Simpler `jobRunner.ts` flow without `selectProcessableQueueItems` changes.
- **Cons**: Allows remuxing videos with broken subtitle timing, whereas hard blocking without an override would permanently block silent documentaries or unmatched cuts.
- **Reason for Rejection**: Unresolved sync issues must block `Process Queue` until fixed, deleted, or explicitly bypassed via **Ignore warning**.

### Alternative D: Auto-Repair Pre-Existing Manual `.spa.srt` Files

- **Pros**: Automatically shifts user-supplied subtitles during `Scan Input`.
- **Cons**: Overwrites user-curated files and violates the project's provenance-safety contract (`scanCacheDb.ts` / `subtitles/AGENTS.md`).
- **Reason for Rejection**: Manual subtitles must never be modified automatically; they are diagnosed only and require explicit user action.

---

## Non-Functional Requirements

- **Performance & Latency (NAS/SMB I/O)**: Stage 1 uses input seeking (`-copyts -ss <max(0, t - 10)> -t 190 -i <input>`) across 5 windows for embedded text, PGS `framecrc`, and Tier 3 vocal energy, bounded to concurrency `2` (max `1` Stage 2 full scan) to limit concurrent disk I/O contention with `volumedetect`, with SQLite caching by video/subtitle size and `mtime`.
- **Quota Protection**: `Scan Input` performs at most one download per missing item; **"Download and analyze until finding the best subtitle"** honors `SubtitleProviderRegistry`, sorts keyless providers ahead of keyed providers before `.slice(0, MAX_CANDIDATES_PER_SEARCH)`, catches `ApiRateLimitError` per provider, and caps attempts at `MAX_CANDIDATES_PER_SEARCH = 8`.
- **Security & Rollback**: Zero new npm dependencies and no `Dockerfile` changes required. Any automatic or manual repair writes a backup outside `INPUT_DIR` (`CONFIG_DIR/subtitle-backups/`) and stages `.tmp` in the destination directory before atomic `rename`.

## Risks & Known Limitations

- **2.0 Stereo Non-Dialogue Tracks**: Videos without a 5.1 `FC` center channel and without embedded subtitles rely on `300–3400 Hz` RMS binarization, which can still yield `LOW_CONFIDENCE` on music-heavy documentaries; users can override via **Ignore warning** or fall back to external `.eng.srt` (Tier 4 `ENG FB`).
- **Silent Videos Without Subtitles**: Videos lacking both audio and subtitle streams resolve to `referenceSource: 'none'` (`LOW_CONFIDENCE`) and require **Ignore warning** or subtitle removal before processing.
- **Read-Only `INPUT_DIR` Mounts**: When `INPUT_DIR` is mounted `:ro`, manual **Repair** writes a shadow file under `CONFIG_DIR/subtitles/${item.id}.spa.srt` with scan/job precedence, and **Delete** removes that writable shadow copy.

---

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `src/domain/constants.ts` (Modify)

- **Type / Scope**: Domain Constants
- **Proposed Changes**: Define `SUBTITLE_SYNC_CLASSIFICATIONS`, `SUBTITLE_SYNC_REFERENCE_SOURCES`, `SUBTITLE_SYNC_ALGO_VERSION = 1`, `SUBTITLE_SYNC_WINDOW_SEC = 180`, `SUBTITLE_SYNC_MIN_LAG_SEC = -180`, `SUBTITLE_SYNC_MAX_LAG_SEC = 240`, `SUBTITLE_SYNC_COARSE_STEP_MS = 100`, `SUBTITLE_SYNC_FINE_STEP_MS = 20`, `SUBTITLE_SYNC_MIN_WINDOW_CORR = 0.40`, `SUBTITLE_SYNC_ANCHOR_CORR = 0.50`, `MIN_AUDIO_SRT_CORR = 0.45`, `SUBTITLE_SYNC_OK_MAX_LAG_SEC = 0.35`, `SUBTITLE_SYNC_CONSTANT_MAX_SPREAD_SEC = 0.45`, `SUBTITLE_SYNC_LINEAR_MAX_MID_RESIDUAL_SEC = 0.45`, `SUBTITLE_SYNC_MIN_COVERAGE_RATIO = 0.65`, and `MAX_CANDIDATES_PER_SEARCH = 8`.

#### 2. `src/domain/types.ts` (Modify)

- **Type / Scope**: Domain Types & Valibot Schemas
- **Proposed Changes**: Add `SubtitleCue`, `SubtitleSyncClassificationSchema`, `SubtitleSyncReferenceSourceSchema`, `SubtitleSyncWindowSchema` (`slot`, `srcStartSec`, `lagSec`, `corr`), and `SubtitleSyncReportSchema` (`classification`, `confidencePercent` integer `0–100`, `meanCorr`, `offsetSec`, `scaleFactor`, `maxMidResSec`, `referenceSource`, `firstVoiceRefSec`, `firstVoiceSubSec`, `lastVoiceRefSec`, `lastVoiceSubSec`, `windows`, `repaired`, `ignoredByUser`, `checkedAt` ISO string) plus inferred types; extend TypeScript interfaces `ExternalSubtitleFile` (`syncReport?: SubtitleSyncReport`), `ActiveJobProgress`, and `SseProgressEvent` (`subtitleSyncActive?: boolean`).

#### 3. `subtitleSync.ts` in `src/domain/` (Create)

- **Type / Scope**: Pure Domain Module (Zero I/O)
- **Proposed Changes**: Export:
  - `parseSrtDialogCues(rawSrt: string): readonly SubtitleCue[]` (filters fansub/credit lines).
  - `parseFramecrcPgs(rawFramecrc: string): readonly SubtitleCue[]` (clamps packet durations to `[0.1 s, 10 s]`).
  - `binarizeVocalEnvelope(rmsSamples: Float32Array, sampleRateHz: number, stepMs: number): Uint8Array` (60th-percentile adaptive threshold).
  - `buildBinarySpeechSignal(cues: readonly SubtitleCue[], maxSec: number, stepMs: number): Uint8Array` (`100 ms` coarse / `20 ms` fine).
  - `evaluateSubtitleSyncAgainstReference(spaCues: readonly SubtitleCue[], refSignalOrCues: Uint8Array | readonly SubtitleCue[], options: { durationSeconds: number; referenceSource: SubtitleSyncReferenceSource }): SubtitleSyncReport`:
    - Pre-scales `spaCues` by candidate `scaleFactor` (`1.0`, `25 / 23.976`, `23.976 / 25`) before window slicing and correlation.
    - Computes `confidencePercent = Math.round(clamp(meanCorr, 0, 1) * 100 * sourceWeight)` (`1.0` for text/PGS, `0.80` for `direct_audio_fc`, `0.70` for `external_eng_fallback`).
    - Enforces `< 2` cues / `< 180 s` / `MIN_COVERAGE_RATIO = 0.65` guards, classifies via `goodAnchors` (`corr >= 0.50`), `spread`, and `maxMidRes`, and sets `offsetSec` to `w0_start` lag for `PIECEWISE_SYNC`.
  - `rewriteSrtWithSyncReport(rawSrt: string, report: SubtitleSyncReport): string` (piecewise-linear clamping interpolation with `Math.max(0, t)`).

#### 4. `src/server/services/media/ffmpegRunner.ts` (Modify)

- **Type / Scope**: Server Media Primitives (`node:child_process.spawn`)
- **Proposed Changes**: Add `extractEmbeddedTextSubtitle(inputPath: string, streamIndex: number, windows?: readonly number[], registerChild?: ChildRegisterFn)` (`Promise<string>`, using `CONVERTIBLE_TEXT_SUBTITLE_CODEC_SET` and `-copyts -ss <max(0, t - 10)> -t 190 -i <input>`), `extractPgsFramecrcWindows(inputPath: string, streamIndex: number, windows: readonly number[], registerChild?: ChildRegisterFn)` (`Promise<string>`), `extractPgsFramecrcFull(inputPath: string, streamIndex: number, registerChild?: ChildRegisterFn)` (`Promise<string>`), and `extractVocalEnergyEnvelope(inputPath: string, streamIndex: number, channels: number, windows?: readonly number[], registerChild?: ChildRegisterFn)` (`Promise<Float32Array>`, `pan=mono|c0=FC,highpass=f=300,lowpass=f=3400` when `channels >= 3`, stereo fallback otherwise).

#### 5. `src/server/services/scanCacheDb.ts` (Modify)

- **Type / Scope**: SQLite Persistence (`plex-video-organizer.sqlite`)
- **Proposed Changes**: Add incremental migration creating `subtitle_sync_cache (sub_storage_scope TEXT NOT NULL CHECK (sub_storage_scope IN ('input','config')), sub_relative_path TEXT NOT NULL, sub_size_bytes INTEGER NOT NULL, sub_mtime_ms INTEGER NOT NULL, video_size_bytes INTEGER NOT NULL, video_mtime_ms INTEGER NOT NULL, algo_version INTEGER NOT NULL, report_json TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (sub_storage_scope, sub_relative_path, sub_size_bytes, sub_mtime_ms, video_size_bytes, video_mtime_ms, algo_version)) STRICT`, store `ignoredByUser` durably via `system_config` keyed by `(sub_storage_scope, sub_relative_path, sub_size_bytes)`, include `subtitle_sync_cache` in `pruneScanCache`, and export `getSubtitleSyncCache`, `setSubtitleSyncCache`, `deleteSubtitleSyncCache(scope, relativePath)`, and `setSubtitleSyncOverride`.

#### 6. `subtitleSyncService.ts` in `src/server/services/subtitles/` (Create) & `src/server/services/subtitles/subtitleService.ts` (Modify)

- **Type / Scope**: Subtitle Sync Orchestrator & Download Reuse
- **Proposed Changes**:
  - Extend `downloadSubtitleCandidateForItem` in `subtitleService.ts` with optional `targetDir?: string` for isolated temp downloads.
  - Implement `verifyItemSubtitleSync(item: QueueItem, config: AppConfig, db: ScanCacheDb, options?: VerifySyncOptions)` (4-tier cascade, SQLite cache + override merge, Tier 1/2 or `meanCorr >= 0.65` Tier 3 auto-repair for `downloadOrigin === 'auto'`, backup to `CONFIG_DIR/subtitle-backups/`, same-dir `.tmp` -> `rename`, post-`rename` `stat()`).
  - Implement `repairItemSubtitleSync(item: QueueItem, config: AppConfig, db: ScanCacheDb)` and `findBestSubtitleCandidateForItem(item: QueueItem, config: AppConfig, db: ScanCacheDb)` (`MAX_CANDIDATES_PER_SEARCH = 8`, cached reference signal, keyless-first before slicing, `ApiRateLimitError` resilience, auto-repair on `meanCorr >= 0.60` winner, `finally` temp cleanup).

#### 7. `src/server/services/scanMetadataService.ts` (Modify)

- **Type / Scope**: Scan Workflow Integration
- **Proposed Changes**: Deduplicate `CONFIG_DIR/subtitles/${item.id}.spa.srt` shadows over `:ro` `INPUT_DIR`, add `runSubtitleSyncVerificationPhase` using `runTrackedSlotPool` (concurrency `2`, max `1` Stage 2 full scan, reusing scan `isCancelled()`) after `autoDownloadMissingSpanishSubtitles`, and extend `createParallelScanProgressEmitter` to report `subtitleSyncActive`.

#### 8. `src/server/services/jobRunner.ts` & `src/server/services/jobExecutionService.ts` (Modify)

- **Type / Scope**: Queue State Machine & Process Gate
- **Proposed Changes**: Add per-item mutex + `#requireIdleItemIndex(itemId, revision)` + `409 JOB_IN_PROGRESS` operations (`recheckItemSubtitleSync`, `repairItemSubtitleSync`, `findBestItemSubtitle`, `setItemSubtitleSyncIgnored`, `deleteItemSubtitleShadow`, `bulkRecheckSubtitleSync`, `bulkRepairSubtitleSync`), respect `CONFIG_DIR/subtitles/${item.id}.spa.srt` shadow precedence in `jobExecutionService.ts`, and update `selectProcessableQueueItems` to fail-closed block `include === true` items whose active non-forced `.spa.srt` has `syncReport === undefined`, `LOW_CONFIDENCE`, or unrepaired `CONSTANT_OFFSET | LINEAR_SYNC | PIECEWISE_SYNC` (unless `ignoredByUser === true`).

#### 9. `src/server/routes.ts` (Modify)

- **Type / Scope**: HTTP REST Endpoints
- **Proposed Changes**: Add `matchQueueItemRoute` handlers for `POST /api/queue/items/:id/subtitle-sync/recheck` (`{ revision, bypassCache? }`), `POST /api/queue/items/:id/subtitle-sync/repair` (`{ revision }`), `POST /api/queue/items/:id/subtitle-sync/find-best` (`{ revision }`), `POST /api/queue/items/:id/subtitle-sync/ignore` (`{ revision, ignored }`), `DELETE /api/queue/items/:id/subtitle-sync/subtitle` (`{ revision }`), plus `POST /api/queue/subtitle-sync/bulk-recheck` and `POST /api/queue/subtitle-sync/bulk-repair` (`{ revision, itemIds }`), mapping `404` / `409` / `422` in `handleRouteError`.

#### 10. `src/client/utils/organizerApi.ts`, `src/client/stores/organizerStore.ts` & `src/client/composables/useOrganizerWorkflow.ts` (Modify)

- **Type / Scope**: Frontend API Client, Pinia Store & Workflow Composable
- **Proposed Changes**: Add typed API calls and Pinia actions (`recheckItemSubtitleSync`, `repairItemSubtitleSync`, `findBestItemSubtitle`, `setItemSubtitleSyncIgnored`, `deleteItemSubtitleShadow`, `bulkRecheckSubtitleSync`, `bulkRepairSubtitleSync`), `subtitleSyncBusyById` loading state, `syncStatus` filter state, and `organizerStore.canProcessQueue` + unresolved blocker count.

#### 11. `src/client/components/` (`QueueTable.vue`, `QueueAudioCell.vue`, `QueueSubtitlesCell.vue` [Create], `TrackInspectorModal.vue`, `TrackInspectorSubtitlesSection.vue`, `SubtitlePickerModal.vue`, `OrganizerModals.vue`, `AppHeader.vue`, `QueueToolbar.vue`, `table/tableTypes.ts`, `table/tableQueryCore.ts`; delete `QueueTracksCell.vue`, `QueueTracksPanel.vue`) (Create / Modify / Delete)

- **Type / Scope**: Vue 3 UI Components & Table Query Worker
- **Proposed Changes**:
  - Split `TRACKS` in `QueueTable.vue`: move audio track counts and inspector access into `AUDIO` (`QueueAudioCell.vue`), delete `QueueTracksCell.vue` and `QueueTracksPanel.vue`, rename `QueueColId` `'tracks'` -> `'subtitles'` with `PersistedTablePreferences` migration, and render `SUBTITLES` (`QueueSubtitlesCell.vue`: `SUBS` header, source badge, provenance badge, `Keep: ...`, `tabular-nums` sync metrics, and `Check`, `Subs`, `Find`, `Play` buttons).
  - Wire `TrackInspectorModal.vue` / `TrackInspectorSubtitlesSection.vue` (5-window diagnostics, first/last voice comparison, **Re-check**, **Repair**, **Ignore warning**, **Delete**), `SubtitlePickerModal.vue` (`MAX_CANDIDATES_PER_SEARCH = 8`, **Download and analyze until finding the best subtitle**), `OrganizerModals.vue`, `AppHeader.vue` (`Process Queue (Blocked: N subtitle issues)`), `QueueToolbar.vue` (**Re-check Sub Sync**, **Repair Repairable**), and `syncStatus` (`'all' | 'blocked' | 'desync' | 'ok'`) in `TableFacetKey` (`tableTypes.ts`) and `FACET_KEYS` (`tableQueryCore.ts`).

#### 12. `subtitleSync.test.ts` in `tests/domain/` (Create), `subtitleSyncService.test.ts` in `tests/server/` (Create), `tableQueryCore.test.ts` in `tests/client/` (Create), `tests/client/SubtitlesPanel.test.ts`, `tests/client/QueueTable.test.ts`, `tests/client/Modals.test.ts` & `tests/client/organizerStore.test.ts` (Modify)

- **Type / Scope**: Automated Unit & Component Tests
- **Proposed Changes**: Cover pure sync math (constant offset, `PAL->NTSC`, piecewise, credit filtering, coverage guard, `< 2` cues), 4-tier cascade with mocked `ffmpegRunner` + synthetic SRT/PGS/RMS fixtures, SQLite cache & overrides, same-dir atomic repair, `findBestSubtitleCandidateForItem` (`MAX_CANDIDATES_PER_SEARCH`), `Process Queue` fail-closed gating, `syncStatus` facet filtering, and UI rendering/actions.

#### 13. `src/domain/AGENTS.md`, `src/server/services/subtitles/AGENTS.md` & `src/client/components/AGENTS.md` (Modify)

- **Type / Scope**: DOX (Documentation Index) Contracts
- **Proposed Changes**: Document the pure sync domain, 4-tier cascade, provenance safety, queue gating, and `SUBTITLES` column/modal UI contracts.

### Verification Plan

- **Documentation & Markdown Governance**: `npm run auditor:md` (`validate_markdown_code_references`, `validate_markdown_language`, passing with 0 errors and 0 warnings).
- **Compilation / Build**: `npm run build` (`auditor:full` [full static analysis, `validate_fallow`, `validate_markdown_*`] + `vp build` + `auditor:post-build` exiting 0).
- **Unit Tests & Coverage Gate**: `npm run test:coverage` (100% suites passing, 85%+ branch and line coverage on new modules).
- **Static Analysis & Linting**: `npm run auditor:lint` (0 errors, 0 new warnings).
- **Integration**: Synthetic SRT, PGS `framecrc`, and vocal-envelope fixture verification in `subtitleSyncService.test.ts` (`tests/server/`).
