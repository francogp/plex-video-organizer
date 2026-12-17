# Purpose

Media inspection, UTF-8 subtitle normalization, and lossless `ffmpeg` remuxing.

## Ownership

Backend Maintainers.

## Local Contracts

- Invoke `ffprobe` and `ffmpeg` strictly via `node:child_process.spawn` with argument arrays (`shell: false`).
- All long-running `ffmpeg` tasks (`analyzeAudioVolume`, `measureLoudnormPass1`, `runFfmpegRemux`) must pass `-progress pipe:1` to stream real-time percentage, `outTimeSec`, `speed`, and `etaSeconds` via `runFfmpegProcess`; multi-track `loudnorm` Pass 1 runs in parallel across CPU cores because FFmpeg's `loudnorm` filter is single-threaded per stream. `runFfmpegRemux` uses `REMUX_FFMPEG_STALL_TIMEOUT_MS = 300_000` and checks `options.outputPath` via `fs.stat` (`FFMPEG_STAT_TIMEOUT_MS = 5_000`, `generation`-guarded) before firing a silent-output stall kill so disk flushes extend the deadline.
- Container- and codec-aware MKV remux hardening (`buildFfmpegRemuxArgs`): emit `-fflags +genpts` before `-i` for legacy timestamp-less containers (`GENPTS_FORMAT_TOKENS`: `avi`, `mpeg`, `mpegts`, `mpegvideo`, `svcd`, `vcd`, `vob`, `asf`, `rm`, `flv`, with extension fallback only when `formatName` is empty or `'unknown'`, keeping `mp4`/`mov`/`matroska`/`webm` excluded unless `options.forceGenpts` is set) AND whenever `mpeg4_unpack_bframes` is active on an `mpeg4` video stream (`!options?.disableMpeg4UnpackBframes`); expose `FfmpegRemuxOptions` (`forceGenpts`, `disableMpeg4UnpackBframes`, `videoThreads`) and `isMissingTimestampRemuxError` for automatic timestamp-recovery retries; emit per-stream audio dispositions (`-disposition:a:<idx> default|0` without a redundant stream-wide `-disposition:a 0`), unconditional `-avoid_negative_ts make_non_negative`, and front-loaded Matroska `Cues` (`-reserve_index_space` scaled at `262_144` bytes/hour + `8_192` bytes/stream with `131_072` minimum and `Number.isFinite` guard + `-cues_to_front 1`).
- Legacy RealMedia compatibility auto-transcode (`resolveAutoTranscodePlan` in `ffmpegRunner.ts`, shared with `jobExecutionService.ts` and Plex tag extractors): transcode `isLegacyTranscodeVideoCodec` (`rv10`–`rv40`) to `libx264` (`-preset medium -crf 20 -pix_fmt yuv420p -fps_mode passthrough -vf scale=trunc(iw/2)*2:trunc(ih/2)*2`) with worker-scaled `-threads`, transcode `isMatroskaIncompatibleAudioCodec` (`cook`, `sipr`, `atrac3`, `atrac3p`, `ra_144`, `ra_288`, `ralf`) via `resolveAudioEncoderArgs` to `aac` (`128k` stereo / `96k` mono in `auto`, with `-ar 48000` fallback for non-standard sample rates), track video transcodes under the dedicated `remux_video_transcode` ETA work type, and verify non-empty video stream + positive duration on transcoded MKV outputs.
- Subtitle codec normalization for Matroska (`resolveExternalSubtitleCodec` in `ffmpegRunner.ts` and `CONVERTIBLE_TEXT_SUBTITLE_CODECS` in `constants.ts`): transcode external `.srt`, `.vtt`, and standalone `.sub` (without `.idx`) to `srt` so legacy text payloads such as MicroDVD mux cleanly, while keeping `copy` for `.ass`, `.ssa`, and VobSub `.sub`+`.idx`; convert internal `mov_text`, `tx3g`, `microdvd`, `subviewer`, `subviewer1`, `sami`, and `mpl2` streams to `srt`.

## Key Files

- [ffmpegRunner.ts](ffmpegRunner.ts): `ffprobe` inspection, UTF-8 subtitle normalization, and `ffmpeg` remux runner.

## Work Guidance

- Copy modern video streams losslessly (`-c:v copy`) by default, transcoding only legacy RealVideo codecs (`rv10`–`rv40`) for MKV/Plex Direct Play compatibility. Default audio normalization to `Copy (original)` (`-c:a copy`), re-encoding only for `peak-gain`/`loudnorm`, downmix, or Matroska-incompatible audio codecs.

## Verification

- Run `npm run test:coverage` to verify `ffmpegRunner.test.ts`.
