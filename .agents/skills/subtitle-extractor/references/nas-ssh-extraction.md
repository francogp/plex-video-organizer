# NAS Extraction over SSH

When a video library is mounted over SMB/CIFS (for example `M:` mapped to `\\NAS-HOST\Media`), extracting subtitles over the network forces `ffmpeg` to pull every gigabyte of video through SMB. Running the extraction directly on the NAS over SSH eliminates network transfer and typically speeds up the job by **10x–15x**.

## 1. Check Passwordless SSH and Locate the Share Path

Probe the NAS SSH alias non-interactively before writing any extraction script:

```bash
ssh -o BatchMode=yes -o ConnectTimeout=8 nas-host "uname -a; which ffmpeg ffprobe mkvextract"
```

Common NAS share root paths:

| NAS Platform | Typical Share Path |
| :--- | :--- |
| **QNAP** | `/share/Media/...` (symlink to `CACHEDEV1_DATA/Media/...`) |
| **Synology** | `/volume1/<share>/...` |
| **TrueNAS / Unraid** | `/mnt/<pool>/<dataset>/...` or `/mnt/user/<share>/...` |

Verify the exact target folder on the NAS:

```bash
ssh -o BatchMode=yes nas-host "ls -ld '/share/Media/TV Shows/Show Name (Year)'"
```

## 2. QNAP and Stripped NAS `ffmpeg` Builds

Vendor-packaged `ffmpeg` binaries on NAS appliances (especially QNAP `/usr/bin/ffmpeg`) are often cross-compiled with `--disable-encoder=srt --disable-decoder=srt --disable-encoder=subrip --disable-decoder=subrip`.

Check whether the `srt` muxer is enabled:

```bash
ssh -o BatchMode=yes nas-host "/usr/bin/ffmpeg -muxers 2>/dev/null | grep -i srt"
# Expected output when stream copy works:
#   E  srt             SubRip subtitle
```

- If `E srt` is listed and the source subtitles are `subrip`, `-c:s copy -f srt` works at full native disk speed without needing any subtitle encoder or decoder.
- If the source subtitles are non-SubRip text formats (`ass`, `ssa`, `webvtt`, `mov_text`) on a stripped NAS build, check for fuller binaries in `/opt/bin/ffmpeg` (Entware), MultimediaConsole, or a Docker container (`docker`), or fall back to local extraction with `CODEC_MODE=srt`.

## 3. FFmpeg 8+ Stream Mapping Syntax

On FFmpeg 8+, language metadata stream specifiers must **not** include a trailing stream index:

- **Correct:** `-map 0:s:m:language:spa` (and fallback `-map 0:s:m:language:es`)
- **Broken in FFmpeg 8:** `-map 0:s:m:language:spa:0` (fails immediately with `Trailing garbage after stream specifier: 0`)

## 4. BusyBox and Shell Portability on NAS Appliances

NAS shells often ship BusyBox utilities that lack GNU flags such as `xargs -P` and `sort -z`. Use a portable Bash background-job loop throttled with `jobs -rp | wc -l`, and avoid `sort -z`.

Always double-quote `"$f"`, `"$out"`, and `"$tmp"` because media filenames routinely contain spaces, parentheses `(Year)`, `(1)`, apostrophes, and TVDB/TMDB braces (`{tvdb-00000}`).

## 5. Piping Scripts Safely from Windows to Linux SSH

Do **not** pipe a PowerShell heredoc (`@' ... '@ | ssh nas-host bash -s`) directly: PowerShell prepends a UTF-8 BOM (`\ufeff`) and sends CRLF (`\r\n`) line endings, which causes `bash: line 1: \ufeffset: command not found` and syntax errors on BusyBox/Linux.

Instead, pipe the BOM-free LF `.sh` file through `cmd /c`:

```powershell
cmd /c "type .agents\skills\subtitle-extractor\scripts\nas-extract-subtitles.sh | ssh -o BatchMode=yes nas-host \"ROOT='/share/Media/TV Shows/Show Name (Year)' CONCURRENCY=2 SUFFIX='.spa.srt' bash -s\""
```

## 6. Bundled NAS Script Parameters

[scripts/nas-extract-subtitles.sh](../scripts/nas-extract-subtitles.sh) is parameterized via environment variables:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ROOT` | *(required)* | Source directory on the NAS |
| `OUT_DIR` | *(empty)* | Optional flat output directory (e.g. `/tmp/ref-subs`); when empty, writes alongside each video |
| `FFMPEG` | `/usr/bin/ffmpeg` | Path to `ffmpeg` binary on the NAS |
| `LANG_PRIMARY` | `spa` | Primary ISO 639-2 language tag |
| `LANG_FALLBACK` | `es` | Fallback language tag (skipped when equal to `LANG_PRIMARY`) |
| `SUFFIX` | `.spa.srt` | Output filename suffix |
| `CODEC_MODE` | `copy` | `copy` for `subrip`, or `srt` to transcode other text subtitle codecs |
| `CONCURRENCY` | `2` | Worker count (`2` for spinning HDDs, `4` for SSD/NVMe) |

## 7. Troubleshooting

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `bash: line 1: \ufeffset: command not found` | PowerShell added UTF-8 BOM / CRLF | Pipe BOM-free LF script via `cmd /c "type script.sh \| ssh nas-host bash -s"` |
| `xargs: invalid option -- 'P'` / `sort: invalid option -- 'z'` | BusyBox lacks GNU `-P` / `-z` | Use [scripts/nas-extract-subtitles.sh](../scripts/nas-extract-subtitles.sh) (uses `jobs -rp`) |
| `Trailing garbage after stream specifier: 0` | FFmpeg 8 rejects `:0` after `:m:language:spa` | Use `-map 0:s:m:language:spa` without `:0` |
| `sh: -c: syntax error near unexpected token '('` | Unquoted spaces/parentheses in inline `ssh` command | Pass script via `bash -s` and quote `"$f"` everywhere |
| Very slow SMB throughput (~20 MB/s) | Reading full MKVs over SMB from client PC | Run directly on NAS via SSH; use `CONCURRENCY=2` on HDDs |
| Fake `.mkv` files under `.@__thumb` on QNAP | QNAP Multimedia Console creates thumbnail caches with `.mkv` names | Always prune `.@__thumb` in `find`: `-path '*/.@__thumb*' -prune -o` |
