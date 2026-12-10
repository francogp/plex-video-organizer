# MKV Remux Hardening for AVI, MP4, and Network Seeking

**Author:** Project Maintainers
**Status:** Draft
**Date:** 2026-12-10

---

## Context & Problem Statement

In [ffmpegRunner.ts](../../src/server/services/media/ffmpegRunner.ts) (`buildFfmpegRemuxArgs`, lines 626–749), `video-organizer` always copies the video stream without re-encoding (`-map 0:V:0 -c:v copy`), matching the lossless-remux requirement in [plex-video-organizer.md](plex-video-organizer.md). However, `buildFfmpegRemuxArgs` currently passes the same container and video flags for every input format (`.mp4`, `.avi`, `.mov`, `.mkv`, etc.).

This uniform command leaves four container- and codec-specific edge cases unhandled:

1. **AVI missing per-frame PTS:** AVI containers do not store explicit Presentation Timestamps (PTS) per frame. Remuxing legacy AVI files into Matroska without generating PTS causes FFmpeg to abort with `Can't write packet with unknown timestamp`.
2. **Legacy DivX/Xvid AVI packed B-frames:** Older MPEG-4 Part 2 (`mpeg4`, also known as MPEG-4 ASP) AVI files often pack P-frames and B-frames into a single chunk. Copying them directly into MKV without unpacking produces stuttering playback, out-of-order frames, or decoder glitches.
3. **MP4/MOV edit lists (`elst`) and negative initial PTS:** MP4 files frequently use `elst` atoms for AAC priming delay or non-keyframe cuts, and transport/MKV inputs can also carry negative initial timestamps. Because Matroska has no 1:1 equivalent to `elst`, FFmpeg can emit negative initial timestamps when remuxing, causing players to drop leading frames or desynchronize audio and video.
4. **Matroska `Cues` index at end of file:** By default, FFmpeg's Matroska muxer writes the seeking index (`Cues`) at the end of the file, which degrades progressive HTTP streaming and network/Plex seeking.

## Goals & Non-Goals

### Goals

- Add container- and codec-aware FFmpeg flags in `buildFfmpegRemuxArgs` while keeping video lossless (`-c:v copy`).
- Prevent AVI timestamp errors and MPEG-4 ASP (MPEG-4 Part 2 / `mpeg4`) packed B-frame playback glitches.
- Normalize negative initial PTS across all MKV outputs.
- Place Matroska `Cues` at the front of every output file via in-place header writes without rewriting media data when `Cues` fits within the reserved space.
- Cover all new flag branches with deterministic unit tests in [ffmpegRunner.test.ts](../../tests/server/ffmpegRunner.test.ts).

### Non-Goals

- No lossy video or audio transcoding (AVI files remain `-c:v copy`).
- No new external binary dependencies such as `mkvmerge` (MKVToolNix).
- No UI, REST API, or database schema changes.
- No automated handling of MP4 Dolby Vision (`dvh1`) remuxing via external tools.

## Proposed Design

Current argument layout in `buildFfmpegRemuxArgs`:
`[-y, -threads, 0, -i, source, ...subInputs, -map, 0:V:0, -c:v, copy, ...audio, ...subs, -metadata, ..., -progress, pipe:1, -nostats, tempOutputPath]`

All four hardening adjustments are applied deterministically inside `buildFfmpegRemuxArgs` based on `item.probe` ([ScannedItem](../../src/domain/types.ts)) and `item.sourcePath`:

1. **AVI timestamp generation (`-fflags +genpts`):**
   - Emit `'-fflags', '+genpts'` immediately before `'-i', item.sourcePath` when `isAviInput(item)` is true.
   - `isAviInput(item)` splits `item.probe.formatName.toLowerCase()` by `','` and trims each token. When `formatName` is non-empty and not `'unknown'`, it returns `tokens.includes('avi')`. It falls back to `path.extname(item.sourcePath).toLowerCase() === '.avi'` only when `formatName` is empty or `'unknown'`.

2. **MPEG-4 ASP (MPEG-4 Part 2 / `mpeg4`) B-frame unpacking (`-bsf:v mpeg4_unpack_bframes`):**
   - Emit `'-bsf:v', 'mpeg4_unpack_bframes'` immediately after `'-map', '0:V:0', '-c:v', 'copy'` when `item.probe.videoStreams[0]?.codecName.toLowerCase() === 'mpeg4'`.
   - On non-packed `mpeg4` streams, FFmpeg treats this bitstream filter as a no-op. It must never be applied to other codecs (such as `h264`, `hevc`, or `av1`), where it is invalid.

3. **Unconditional negative timestamp protection (`-avoid_negative_ts make_non_negative`):**
   - Emit `'-avoid_negative_ts', 'make_non_negative'` unconditionally as an output option (after `-metadata` entries, immediately before `-progress`, `'pipe:1'`) for every MKV output.
   - `make_non_negative` is chosen over `make_zero` and applied unconditionally because FFmpeg treats it as a no-op when all timestamps are already `>= 0`, eliminating container-detection branching while protecting MP4, `.ts`, `.m2ts`, and `.mkv` inputs alike.

4. **Front-loaded Matroska `Cues` (`-reserve_index_space` + `-cues_to_front 1`):**
   - Insert `'-reserve_index_space', String(computeMkvReserveIndexBytes(item.probe.durationSeconds)), '-cues_to_front', '1'` after `'-avoid_negative_ts', 'make_non_negative'` and immediately before `'-progress', 'pipe:1'`.
   - Using `-cues_to_front 1` alone forces FFmpeg to rewrite the entire file on disk at the end of muxing when the header lacks reserved space, causing a full-file rewrite. Pairing it with dynamic `-reserve_index_space` (`Math.max(131_072, Math.ceil(safeSeconds / 3600) * 262_144)`, where `safeSeconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0`) pre-allocates enough header padding for in-place index writes without rewriting media data when `Cues` fits within the reserved space, while keeping `-cues_to_front 1` as a fallback if a file exceeds the reservation.

## Alternatives Considered

- **Bundle `mkvmerge` (MKVToolNix):** Handles AVI packed B-frames, MP4 `elst` edit lists, and front-loaded `Cues` natively, but adds a new external binary dependency to [Dockerfile](../../Dockerfile) and local environments; rejected to keep the single-binary FFmpeg runtime.
- **Selective re-encoding of legacy AVI / MPEG-4 ASP:** Eliminates legacy AVI quirks (`V_MS/VFW/FOURCC`, VBR MP3 drift), but introduces generation loss, higher CPU cost, and violates the lossless-remux requirement in [plex-video-organizer.md](plex-video-organizer.md).
- **Post-remux `Cues` relocation (`mkclean` or second pass):** Avoids estimating `-reserve_index_space` upfront, but doubles disk I/O by rewriting multi-gigabyte files after muxing.

## Risks, Trade-offs & Known Limitations

- **Trailer finalization vs. 120s stall watchdog (`DEFAULT_FFMPEG_STALL_TIMEOUT_MS`):**
  - _Risk:_ If a `Cues` table exceeds the reserved bytes, `-cues_to_front 1` shifts file data during `mkv_write_trailer` without emitting `-progress` updates, which could hit the 120s stall timeout in `runFfmpegProcess` on large NAS files.
  - _Mitigation:_ Raising the reservation budget to `262_144` bytes/hour (`131_072` bytes minimum) covers dense 1-second GOP 4K streams (~72–86 KB/hour plus audio/subtitles), keeping header writes in-place without modifying `runFfmpegProcess`.
- **External subtitle timing with `make_non_negative`:**
  - _Risk:_ If an input with a large `elst` offset emits negative initial timestamps, `-avoid_negative_ts make_non_negative` shifts input `0` forward while external subtitle inputs (`1..N`) start at `00:00:00.000`, which could introduce a small offset between video/audio (or `loudnorm`/`volume` filtergraphs) and external subtitles.
  - _Acceptance:_ Accepted without speculative `ffprobe` packet-PTS probing or `-itsoffset` shifting; typical priming offsets are sub-100 ms.
- **Legacy AVI edge cases (`V_MS/VFW/FOURCC` and VBR MP3):**
  - _Risk:_ VBR MP3 audio drift and `V_MS/VFW/FOURCC` (Matroska's Video-for-Windows compatibility CodecID) hardware-decoder rejection in some Smart TVs are inherent to lossless AVI-to-MKV remuxing.
  - _Acceptance:_ Documented as out of scope per Non-Goals (cannot be eliminated without transcoding).
- **Dolby Vision MP4 (`dvh1`):**
  - _Risk:_ FFmpeg `-c copy` can fail or fall back to HDR10 on certain `dvh1` MP4 files.
  - _Acceptance:_ Out of scope for this change; [VideoStreamInfo](../../src/domain/types.ts) already probes `hasDolbyVision` for potential future surfacing.
- **Security, resource bounds, and FFmpeg compatibility:**
  - _Bounds:_ No new shell execution or external inputs are introduced. Unused EBML `Void` padding adds at most a few hundred KB per file.
  - _Compatibility:_ The pinned `mwader/static-ffmpeg` image in [Dockerfile](../../Dockerfile) supports both `-reserve_index_space` and `-cues_to_front`.

## Detailed Implementation Plan

### 1. Modify `src/server/services/media/ffmpegRunner.ts`

- Add module-level constants:
  - `MKV_MIN_RESERVE_INDEX_BYTES = 131_072`
  - `MKV_RESERVE_INDEX_BYTES_PER_HOUR = 262_144`
  - `SECONDS_PER_HOUR = 3600`
- Add two pure helper functions:
  - `isAviInput(item: ScannedItem): boolean`: splits `item.probe.formatName.toLowerCase()` on `','` with `.trim()`; when normalized `formatName` is non-empty and not `'unknown'`, returns `tokens.includes('avi')`; otherwise falls back to `path.extname(item.sourcePath).toLowerCase() === '.avi'`.
  - `computeMkvReserveIndexBytes(durationSeconds: number): number`: guards `const safeSeconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;` and returns `Math.max(MKV_MIN_RESERVE_INDEX_BYTES, Math.ceil(safeSeconds / SECONDS_PER_HOUR) * MKV_RESERVE_INDEX_BYTES_PER_HOUR)`.
- Update `buildFfmpegRemuxArgs`:
  - Insert `'-fflags', '+genpts'` immediately before `'-i', item.sourcePath` when `isAviInput(item)` is true.
  - Insert `'-bsf:v', 'mpeg4_unpack_bframes'` immediately after `'-map', '0:V:0', '-c:v', 'copy'` when `item.probe.videoStreams[0]?.codecName.toLowerCase() === 'mpeg4'`.
  - Insert `'-avoid_negative_ts', 'make_non_negative'`, `'-reserve_index_space', String(computeMkvReserveIndexBytes(item.probe.durationSeconds))`, and `'-cues_to_front', '1'` after `-metadata` entries and immediately before `'-progress', 'pipe:1'`.

### 2. Modify `tests/server/ffmpegRunner.test.ts`

- **Test 1 (AVI + `mpeg4`):** Verify `'-fflags'` followed by `'+genpts'` appear immediately before `'-i'`, `'-bsf:v'` followed by `'mpeg4_unpack_bframes'` appear immediately after `'-c:v', 'copy'`, and `'-avoid_negative_ts'` is followed by `'make_non_negative'`.
- **Test 2 (AVI + `h264`):** Verify `'-fflags'` followed by `'+genpts'` appear immediately before `'-i'`, and `'-bsf:v'` / `'mpeg4_unpack_bframes'` are absent.
- **Test 3 (AVI extension fallback & misnamed container guard):** Verify `formatName: 'unknown'` with `.avi` emits `'-fflags', '+genpts'`, while `formatName: 'matroska'` with `.avi` does not.
- **Test 4 (MP4 & MKV `Cues` reservation scaling + unconditional `make_non_negative`):** Verify `'-avoid_negative_ts'` is followed by `'make_non_negative'`, `'-fflags'` and `'-bsf:v'` are absent, and `'-reserve_index_space'` is followed by `'786432'` for `10800s` (3 hours), `'262144'` for `120s`, and `'131072'` for `0s`, `NaN`, and `Infinity`, followed by `'-cues_to_front', '1'` immediately before `'-progress'`.

### 3. Modify `docs/AGENTS.md`

- Add `[designs/mkv-remux-hardening.md](designs/mkv-remux-hardening.md)` under `## Key Files` in [docs/AGENTS.md](../AGENTS.md) (the directory documentation DOX index).

### 4. Verification

- Run `npm run test:coverage` and `npm run auditor:lint` after implementation and confirm zero errors and maintained coverage.
- Optional manual packet-integrity check for real test files: `ffmpeg -v error -i <output.mkv> -f null -`.
