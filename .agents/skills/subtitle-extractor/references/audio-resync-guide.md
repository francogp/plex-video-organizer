# Cross-Release Copying and Real-Audio Resynchronization

When copying extracted `.srt` files from one release library (for example `M:\Media\...`) to another release folder with different filenames (for example `D:\Downloads\...`), two common traps cause silent desynchronization:

1. **Episode numbering shifts across releases** (TVDB split two-parters vs. single-file pilot releases).
2. **FPS and act-break differences** (PAL 25 fps vs. NTSC 23.976 fps in either direction, plus 1–2 second commercial-break gaps between broadcast/DVD and Blu-ray masters).

## 1. Safe Cross-Release Filename Matching

Never match episodes blindly by `sXXeYY` alone across different releases. For example, TVDB splits two-part premieres (`s01e01` + `s01e02`), shifting `s01e03` in one folder to `s01e02` in the other.

Before copying:

1. Match season folders by season number (`Season 01` <-> `Show - Season 1`).
2. Sort video files alphabetically by name within each season and assert exact count parity.
3. Spot-check normalized episode titles across every season to confirm 1-to-1 order before running `Copy-Item -LiteralPath`.
4. Always preserve source `.spa.srt` files intact and never overwrite pre-existing `.srt` files in another language (e.g., `.srt` without `.spa`).

## 2. Why Real-Audio Analysis Beats Container Duration or Existing `.srt` Files

- **Container duration differences are misleading:** Two NTSC releases can differ by 2–18 seconds solely in trailing credits or black frames while all dialogue matches to 0.03 s.
- **Pre-existing destination `.srt` files may be misaligned:** Do not use another `.srt` in the destination folder as a timing reference without verifying it against the video; some releases include mismatched promos or different cuts.
- **Simple PAL <-> NTSC scaling is often not enough:** Multiplying by `25 / (24000 / 1001) = 1.042708` (or its inverse for NTSC -> PAL) fixes frame-rate speedup, but still drifts by 1–10 seconds when the two masters have different initial offsets or commercial-break pauses between acts.

## 3. Five-Window Vocal-Band Cross-Correlation Algorithm

To align subtitles directly to the **real audio** of both videos without reading full MKV files:

1. Parse the source `.srt` (filtering out credit/watermark cues such as `aRGENTeaM`, `OpenSubtitles`, URLs) to locate the **first real dialogue** and **last real dialogue**.
2. Probe `r_frame_rate` and `duration` on both MKVs with `ffprobe` to determine `baseScale` (`25 / (24000 / 1001)` for PAL 25 fps -> NTSC 23.976 fps, its inverse for NTSC -> PAL, or `1.0` otherwise).
3. Extract 5 short 45-second audio windows (`start`, `25%`, `50%`, `75%`, `end`) using fast keyframe seeking (`-ss` before `-i`), vocal-band filtering (`highpass=f=300,lowpass=f=3400`), mono 8 kHz PCM, and `atempo=1/baseScale` on the source when `baseScale != 1.0`.
4. Compute 20 ms RMS envelopes and cross-correlate the 45 s source window against a 95 s destination window (`±25 s` search margin).
5. Classify each episode:
   - **`OK`**: `|startErr| <= 0.30 s`, `|endErr| <= 0.30 s`, and `maxMidResidual <= 0.30 s` — leave untouched.
   - **`LINEAR_SYNC`**: `maxMidResidual <= 0.35 s` — apply exact linear fit anchored to first and last voice.
   - **`PIECEWISE_SYNC`**: `maxMidResidual > 0.35 s` — apply piecewise-linear interpolation across all high-confidence (`r >= 0.75`) audio anchors to absorb act-break pauses.
   - **`LOW_CONFIDENCE`**: `r < 0.75` at start or end — skip and flag for manual review.

## 4. Two-Phase Execution Workflow

Always run analysis first (read-only), inspect the report, and then apply changes reading clean source `.srt` files from the original library (idempotent):

```bash
# Phase 1: Read-only real-audio analysis
node .agents/skills/subtitle-extractor/scripts/analyze-audio-sync.ts \
  --src "M:\Media\TV Shows\Show Name (Year) {tvdb-00000}" \
  --dst "D:\Downloads\Show Name" \
  --out "scratch/audio-sync-report.json" \
  --suffix ".spa.srt" \
  --concurrency 4

# Phase 2: Dry-run first, then apply atomically to destination .spa.srt files
node .agents/skills/subtitle-extractor/scripts/apply-audio-sync.ts \
  --report "scratch/audio-sync-report.json" \
  --dry-run

node .agents/skills/subtitle-extractor/scripts/apply-audio-sync.ts \
  --report "scratch/audio-sync-report.json"
```

## 5. Post-Sync Verification

1. Confirm destination video count matches `.spa.srt` count with **0** zero-byte `.srt` files and **0** leftover `.tmp` files.
2. Confirm source `.spa.srt` files remain untouched.
3. Spot-check the first and last dialogue cue timestamps of a `LINEAR_SYNC` and a `PIECEWISE_SYNC` episode against the measured audio offsets.

## 6. Single-Release Resynchronization (Embedded-Sub Cadence + 5.1 FC Validation)

When there is **no second video release** (only a single MKV folder with desynced external `.spa.srt` files), check `ffprobe -select_streams s` for any already-synced embedded text subtitle track — even in another language (such as `subrip(ara)` on Blu-ray releases).

### Why Embedded-Subtitle Cadence Works

- Speech timing (when someone starts and stops speaking) is language-independent.
- Converting both the external `.srt` and the synced embedded `.srt` (filtering out fansub credit cues) into 20 ms binary speech-activity signals (`1` during cues, `0` during silence) and cross-correlating **5 × 180-second windows** (`start`, `25%`, `50%`, `75%`, `end` across `-30 s..+120 s` lag) detects both missing opening recaps (*"Previously on..."*, typically +50–65 s) and mid-episode Uncut/Extended differences.
- Filter anchors to `r >= 0.55` and apply piecewise-linear interpolation.

### Center-Channel (`FC`) Audio Validation for 5.1 Tracks

For MKVs with 5.1+ surround audio (`channels >= 3`), isolate the Center Channel (`FC`) — which carries dialogue almost exclusively without music or surround effects — around the projected first and last dialogue cues (automatically falling back to standard mono/stereo vocal-band filtering on 2.0 tracks):

```bash
ffmpeg -nostdin -v error -ss <projStart-4> -t 16 -i "episode.mkv" \
  -vn -sn -dn -af "pan=mono|c0=FC,highpass=f=300,lowpass=f=3400" -ac 1 -ar 8000 -f s16le pipe:1
```

### Two-Phase Execution with Idempotent External Backup

First extract the synced embedded reference tracks on the NAS into a temporary folder using `OUT_DIR`:

```powershell
cmd /c "type .agents\skills\subtitle-extractor\scripts\nas-extract-subtitles.sh | ssh -o BatchMode=yes nas-host \"ROOT='/share/Media/Show Name (Year)/Season 00' OUT_DIR='/tmp/ref-subs' LANG_PRIMARY='ara' LANG_FALLBACK='' SUFFIX='.ara.srt' bash -s\""
scp -q "nas-host:/tmp/ref-subs/*.srt" "scratch\ref-subs\"
ssh -o BatchMode=yes nas-host "rm -rf /tmp/ref-subs"
```

Then run read-only analysis + `--validate-fc`, and finally apply with `--backup-dir` **outside** the Plex media folder so re-runs stay idempotent without cluttering Plex with `.bak` files:

```bash
# Phase 1: Read-only cadence analysis + 5.1 FC validation
node .agents/skills/subtitle-extractor/scripts/sync-against-embedded-sub.ts \
  --media-dir "M:\Media\Show Name (Year) {tvdb-00000}\Season 00" \
  --ref-dir "scratch/ref-subs" \
  --suffix ".spa.srt" \
  --ref-suffix ".ara.srt" \
  --validate-fc

# Phase 2: Apply piecewise resync atomically (backs up originals once outside Plex)
node .agents/skills/subtitle-extractor/scripts/sync-against-embedded-sub.ts \
  --media-dir "M:\Media\Show Name (Year) {tvdb-00000}\Season 00" \
  --ref-dir "scratch/ref-subs" \
  --backup-dir "scratch/backup-subs" \
  --apply
```

## 7. Blu-ray PGS (`hdmv_pgs_subtitle`) Timestamps Without OCR and 2-Stage Hybrid Fast-Seek

When a Blu-ray MKV only embeds **bitmap PGS subtitles** (`hdmv_pgs_subtitle`, no text `subrip`), you do **not** need OCR to resynchronize an external `.srt`:

- Extract millisecond-accurate PGS packet timestamps directly on the NAS with:
  `ffmpeg -nostdin -v error -i "$f" -map 0:s:0 -vn -an -dn -c:s copy -f framecrc -`
  Display packets have `size > 100`; clear-screen packets have `size <= 100` (`#tb 0: 1/1000`).

### 2-Stage Hybrid Fast-Seek Strategy (~4x Faster on Large Libraries)

Scanning hundreds of 1080p MKVs end-to-end (hundreds of GB) is I/O-bound even locally on the NAS. Use a 2-stage hybrid pass:

1. **Stage 1 (3-window fast-seek with `-copyts`):** Extract only 3 short windows (`start 5 min`, `mid 3 min`, `end 6 min`) using `-copyts -ss <t> -t <dur> -i "$f"`. `-copyts` preserves exact original PTS timestamps while reading ~22% of each file (~4x faster).
2. **Stage 2 (targeted full scan):** Run a full end-to-end `framecrc` scan **only** on episodes where Stage 1 detects a mid-episode cut (`PIECEWISE_SYNC`) or `LOW_CONFIDENCE` — achieving zero blind spots without scanning the whole library linearly.

### Handling `LOW_CONFIDENCE` Episodes (Multi-Candidate PGS Verification)

- **Never blindly shift `LOW_CONFIDENCE` files**: When cross-correlation drops below `r < 0.35` with contradictory window lags, applying a mathematical transform corrupts the subtitle. Leave the existing `.spa.srt` untouched and re-evaluate alternative candidates instead.
- **Isolated temp evaluation before overwrite**: Download alternative candidates into a temporary directory and score each against the already-extracted `.framecrc` PGS timestamps across `1.0`, `PAL->NTSC`, and `NTSC->PAL` scales; write atomically to the media library only after a candidate meets the confidence threshold (`>= 3` anchors with `r >= 0.45` and `w0`/`w4 >= 0.40`).
- **Provider exhaustion & lag-window guards**: Exclude quota-exhausted providers (e.g., HTTP 406) before slicing top candidates so keyless mirrors (`gestdown`, `opensubtitles-stremio`) are not truncated out, and expand the lag search range (e.g., `[-180, +240] s`) whenever `|lastPgs - lastSpa| > 120 s` (such as Blu-ray Extended Cuts or PAL-to-NTSC releases).

### Fallback: Extracting, OCR-ing, and Translating Embedded Blu-ray PGS (`.sup`)

1. **Probe & explain bitmap format first**: Run `ffprobe -v error -select_streams s` first; if the embedded track is `hdmv_pgs_subtitle`, inform the user explicitly that PGS cues are bitmap images (not text) and require OCR before running Tesseract.
2. **Extract `.sup` on the NAS via SSH**: Extract the raw stream locally on the NAS (`ffmpeg -nostdin -y -v error -i "<mkv>" -map 0:s:0 -c:s copy -f sup /tmp/<ep>.sup`), copy it via `scp`, and remove `/tmp/<ep>.sup`.
3. **Decode PGS & run parallel Tesseract OCR**: Run `python scripts/pgs-to-srt.py <file.sup> ...` (decodes `0x16` PCS / `0x14` PDS / `0x15` ODS / `0x80` END RLE bitmaps into padded black-on-white PNGs with 2x upscaling for short cues and runs `tesseract --psm 6` in parallel).
4. **Translate 1-to-1 & validate parity**: Translate episodes in parallel fixing minor OCR glitches from context, verify programmatically that `ENG_CUES == SPA_CUES`, `TS_DIFF == 0`, and `EMPTY_SPA == 0`, and write atomically (`.tmp` -> `rename`).
