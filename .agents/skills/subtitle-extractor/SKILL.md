---
name: subtitle-extractor
description: >-
  Extract embedded subtitle tracks from video files (MKV, MP4, AVI, MOV, M4V) recursively into external .srt files alongside each video, using Plex-compatible language suffixes (.spa.srt, .eng.srt, .forced.srt), copy/rename subtitles across different video releases, and resynchronize .srt timings against real audio tracks (PAL 25 fps vs NTSC 23.976 fps, act-break cuts). Use whenever the user asks to extract subtitles from a movie or TV show library, batch-convert embedded subtitles to .srt, generate Plex-compatible sidecar subtitles, extract subtitles from videos stored on a NAS or SMB network share over SSH, or align/resync subtitles between two releases of the same show or movie.
---

# Subtitle Extractor

Extract embedded text subtitles from single videos or entire media libraries into sidecar `.srt` files safely, atomically, and as fast as the underlying storage allows.

## Workflow Overview

1. **Inspect storage and tools** — Check whether the target path is local or a network/SMB share, and verify `ffmpeg` / `ffprobe` (or `mkvextract`) availability.
2. **Probe sample streams** — Inspect subtitle codecs, language tags, and forced flags before running a batch.
3. **Choose execution path** — Prefer running directly on the NAS over SSH when the library lives on an SMB share; otherwise run locally with storage-appropriate concurrency.
4. **Run atomic, resumable extraction** — Skip existing non-empty `.srt` outputs, write to `.tmp`, verify non-zero size, and rename atomically.
5. **Verify outputs** — Compare video vs. `.srt` counts, check for zero-byte or leftover `.tmp` files, and spot-check sample subtitle contents.

## Step 1: Detect Storage Type First (Local vs. Network/SMB)

Matroska (`.mkv`) files interleave video, audio, and subtitle packets chronologically without full subtitle `Cues` indexes. Because of this container layout, **every extraction tool (`ffmpeg -c:s copy` and `mkvextract`) must read the entire video file sequentially** to harvest subtitle blocks.

Over an SMB network share (~20 MB/s), scanning 60 GB takes ~45 minutes. Running the same extraction directly on the NAS over SSH reads from local disks (150–500 MB/s) and finishes in ~2–4 minutes (~12x faster).

Check whether the target drive is a network share before starting:

```powershell
# Windows PowerShell: DriveType 4 = Network Drive
Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='M:'" |
  Select-Object DeviceID, DriveType, ProviderName, FileSystem
```

```bash
# Linux / macOS
df -T "/path/to/library"
```

If the path is an SMB/CIFS/NFS network mount, **read [references/nas-ssh-extraction.md](references/nas-ssh-extraction.md)** and check for SSH access to the NAS **before running even single-file sampling or probing** — never pull `.mkv` files over SMB when `ssh` is available. For standard single-language extraction (or extracting reference tracks to `OUT_DIR`), invoke [scripts/nas-extract-subtitles.sh](scripts/nas-extract-subtitles.sh) directly over SSH. For `.forced.srt` or multi-track per-file extraction, map individual stream indices from `ffprobe`.

## Step 2: Probe Subtitle Streams and Choose Naming

Sample at least one video per subdirectory or season so you know the exact stream layout before batching:

```bash
ffprobe -v error -select_streams s \
  -show_entries stream=index,codec_name:stream_tags=language,title:stream_disposition=default,forced \
  -of json "input.mkv"
```

### Plex-Compatible Output Naming

Place each extracted `.srt` in the same directory as its video using the video's exact base name and an ISO 639-2/B language suffix (always honor an explicit suffix requested by the user):

- Standard track: `<BaseName>.<lang>.srt` (e.g., `.spa.srt`, `.eng.srt`)
- Forced track (`disposition.forced == 1` or title matches `forced`/`forzado`): `<BaseName>.<lang>.forced.srt`
- Multiple tracks in the same language: `<BaseName>.<lang>.2.srt`, `<BaseName>.<lang>.3.srt`

### Codec Handling

- **`subrip` (SRT)**: Use `-c:s copy` (fast raw stream copy, no re-encoding).
- **Other text codecs (`ass`, `ssa`, `mov_text`, `webvtt`)**: Use `-c:s srt` to convert to SubRip text.
- **Bitmap codecs (`hdmv_pgs_subtitle`, `dvd_subtitle`, `dvb_subtitle`, `xsub`)**: `ffmpeg` cannot convert image-based subtitles directly to `.srt` text. In bulk text-only extraction batches, log and skip them cleanly. When the user explicitly wants to extract or translate an embedded Blu-ray PGS (`hdmv_pgs_subtitle`) track, explain clearly that PGS is bitmap images (requiring OCR), extract the raw `.sup` stream (`-c:s copy -f sup`, over SSH when on a NAS), run [scripts/pgs-to-srt.py](scripts/pgs-to-srt.py) with local Tesseract OCR, and—if translating—enforce strict 1-to-1 cue count and timestamp parity before atomic `.tmp` -> `rename` writeback (see [references/audio-resync-guide.md](references/audio-resync-guide.md)).

## Step 3: Execution Strategy and Concurrency

Match concurrency to the physical storage to avoid I/O contention:

| Execution Environment            | Recommended Concurrency | Notes                                                                        |
| :------------------------------- | :---------------------- | :--------------------------------------------------------------------------- |
| **NAS over SSH (HDD array)**     | **2**                   | Saturates sequential read without head thrashing                             |
| **NAS over SSH (SSD / NVMe)**    | **4**                   | Higher IOPS tolerates more parallel streams                                  |
| **Local NVMe / SSD**             | **4 – 6**               | Fast parallel extraction                                                     |
| **Local HDD or unavoidable SMB** | **1 – 2**               | High concurrency on spinning HDDs causes thrashing and slows down throughput |

### `ffmpeg` vs. `mkvextract`

- **Single subtitle track per file**: `ffmpeg -c:s copy` and `mkvextract` perform identically because both are purely I/O-bound.
- **Multiple tracks from the same MKV**: Prefer `mkvextract tracks file.mkv 2:a.srt 3:b.srt` to extract all tracks in a single sequential pass, or when preserving complex ASS fonts and attachments.

## Step 4: Safe, Atomic, Resumable Extraction Rules

Follow these rules so batch jobs never corrupt source media or leave partial `.srt` files behind:

1. **Never modify source videos** — Only create sidecar `.srt` files alongside them.
2. **Make runs resumable** — Before probing or extracting, check if the target `.srt` already exists with `size > 0`; if so, skip it.
3. **Write atomically via `.tmp`** — Extract to `<outPath>.tmp` with explicit `-f srt` (required because `ffmpeg` cannot infer the output muxer from `.tmp`), verify `size > 0`, and rename to `<outPath>`. Remove any leftover `*.tmp` or 0-byte `*.srt` files before starting.
4. **Prevent interactive hangs and wasted decoding** — Always pass `-nostdin -vn -an -dn`.
5. **FFmpeg 8+ stream mapping syntax** — Use `-map 0:s:m:language:spa` (do **not** append `:0`, which fails in FFmpeg 8 with `Trailing garbage after stream specifier: 0`).
6. **PowerShell wildcard safety** — Media paths commonly contain `[`, `]`, `(`, `)`, and `{tvdb-...}` braces. Always pass `-LiteralPath` to `Get-ChildItem`, `Test-Path`, `Get-Item`, `Get-Content`, and `Remove-Item`.

## Step 5: Verification Checklist

After extraction completes:

1. Compare total video count against total extracted `.srt` count (accounting for any logged missing or bitmap-only files).
2. Assert there are **0** zero-byte `.srt` files and **0** leftover `*.tmp` files.
3. Read the first 12 lines of at least 2 extracted `.srt` files from different folders (e.g., first and last season) to confirm valid SRT sequence numbers, timestamps (`00:00:00,000 --> ...`), and readable UTF-8 characters.

## Cross-Release Copying and Real-Audio Resynchronization

When copying extracted `.srt` files to another release folder with different filenames or video masters (for example PAL 25 fps vs. NTSC 23.976 fps, or split vs. merged two-part episodes), **read [references/audio-resync-guide.md](references/audio-resync-guide.md)**.

- Never match episodes blindly by `sXXeYY` across releases; verify per-season file counts and normalized titles first.
- **NEVER download online English subtitles blindly as templates or synchronization references for Spanish subtitles.** It is invalid to assume an online `.eng.srt` matches the user's video master/cut; only user-provided subtitle files already on disk, embedded subtitle tracks inside the video, or the video's real audio track may be treated as synchronization references.
- Never rely on simple PAL->NTSC scaling or pre-existing destination `.srt` files alone; measure **real audio** alignment across 5 vocal-band windows (`start`, `25%`, `50%`, `75%`, `end`) using [scripts/analyze-audio-sync.ts](scripts/analyze-audio-sync.ts) (read-only report first).
- Apply linear or piecewise-linear resynchronization atomically from the untouched source `.srt` files using [scripts/apply-audio-sync.ts](scripts/apply-audio-sync.ts).
- For **single-release** desynced external `.srt` files (e.g., Blu-rays with opening recaps), align dialogue cadence against an already-synced embedded subtitle track (any language) and validate first/last voice on the 5.1 Center Channel (`FC`) using [scripts/sync-against-embedded-sub.ts](scripts/sync-against-embedded-sub.ts). When the MKV only embeds bitmap PGS (`hdmv_pgs_subtitle`), extract exact packet timestamps without OCR via `-c:s copy -f framecrc` using the **2-stage hybrid fast-seek** (`-copyts -ss -t`) and `.@__thumb` pruning documented in [references/audio-resync-guide.md](references/audio-resync-guide.md).

## Foreign Subtitle Extraction & Parallel Translation (`.ass` / `.srt` -> `.spa.srt`)

When no Spanish track exists and an embedded foreign text track (e.g. `ASS` French/English) must be translated:

1. **Probe stream titles and extract raw dialogue tracks on the NAS via SSH**: When multiple tracks share a language (e.g. `English Subs` vs `Signs & Songs`), inspect stream `title` metadata first and map only the dialogue stream (`-c:s copy` into `/tmp`), pack into `.tar.gz`, and download via `scp` (transferring ~1 MB instead of gigabytes of video).
2. **Separate timestamps from text**: Parse `.ass` or `.srt` dialogue lines locally (converting `{\i1}`/`{\i}` to `<i>`/`</i>`, `\N` to `\n`, stripping remaining `{\...}` tags, sorting chronologically) into `{ baseName, cues: [{ id, start, end, text }] }` plus a compact `{ "1": "text", ... }` cue map, and verify cue counts match full dialogue (not sparse signs/songs).
3. **Translate in parallel batches with a fixed glossary**: Split episodes across parallel workers (e.g., 5 episodes per worker) with an explicit series glossary so names and domain terms stay consistent.
4. **Reconstruct, validate 1:1, and deploy only `.spa.srt`**: Merge translated text back with the untouched original `(id, start, end)` timestamps, assert exact cue count parity, zero empty strings, and zero leftover `{\...}` / `\N` tags, then upload **only** the `.spa.srt` files via `tar.gz` + `scp` (keeping extracted source-language `.srt` files in scratch to avoid external-vs-embedded subtitle collisions) without touching source `.mkv` files.
