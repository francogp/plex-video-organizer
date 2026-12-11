# Purpose

Media inspection, UTF-8 subtitle normalization, and lossless `ffmpeg` remuxing.

## Ownership

Backend Maintainers.

## Local Contracts

- Invoke `ffprobe` and `ffmpeg` strictly via `node:child_process.spawn` with argument arrays (`shell: false`).
- All long-running `ffmpeg` tasks (`analyzeAudioVolume`, `measureLoudnormPass1`, `runFfmpegRemux`) must pass `-progress pipe:1` to stream real-time percentage, `outTimeSec`, `speed`, and `etaSeconds` via `runFfmpegProcess`; multi-track `loudnorm` Pass 1 runs in parallel across CPU cores because FFmpeg's `loudnorm` filter is single-threaded per stream.
- Container- and codec-aware MKV remux hardening (`buildFfmpegRemuxArgs`): emit `-fflags +genpts` before `-i` for legacy timestamp-less containers (`GENPTS_FORMAT_TOKENS`: `avi`, `mpeg`, `mpegts`, `mpegvideo`, `svcd`, `vcd`, `vob`, `asf`, `rm`, `flv`, with extension fallback only when `formatName` is empty or `'unknown'`, keeping `mp4`/`mov`/`matroska`/`webm` excluded unless `options.forceGenpts` is set) AND whenever `mpeg4_unpack_bframes` is active on an `mpeg4` video stream (`!options?.disableMpeg4UnpackBframes`); expose `FfmpegRemuxOptions` (`forceGenpts`, `disableMpeg4UnpackBframes`) and `isMissingTimestampRemuxError` for automatic timestamp-recovery retries; emit per-stream audio dispositions (`-disposition:a:<idx> default|0` without a redundant stream-wide `-disposition:a 0`), unconditional `-avoid_negative_ts make_non_negative`, and front-loaded Matroska `Cues` (`-reserve_index_space` scaled at `262_144` bytes/hour with `131_072` minimum and `Number.isFinite` guard + `-cues_to_front 1`).

## Key Files

- [ffmpegRunner.ts](ffmpegRunner.ts): `ffprobe` inspection, UTF-8 subtitle normalization, and `ffmpeg` remux runner.

## Work Guidance

- Always copy video streams losslessly (`-c:v copy`). Default audio normalization to `Copy (original)` (`-c:a copy`), re-encoding audio only when the user selects `peak-gain` or `loudnorm`.

## Verification

- Run `npm run test:coverage` to verify `ffmpegRunner.test.ts`.
