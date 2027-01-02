# NAS Extraction over SSH

When a video library is mounted over SMB/CIFS (for example `M:` mapped to `\\NAS-HOST\Media`), extracting subtitles over the network forces `ffmpeg` to pull every gigabyte of video through SMB. Running the extraction directly on the NAS over SSH eliminates network transfer and typically speeds up the job by **10x–15x**.

## 1. Check Passwordless SSH and Locate the Share Path

Probe the NAS SSH alias non-interactively before writing any extraction script:

```bash
ssh -o BatchMode=yes -o ConnectTimeout=8 nas-host "uname -a; which ffmpeg ffprobe mkvextract"
```

Common NAS share root paths:

| NAS Platform         | Typical Share Path                                         |
| :------------------- | :--------------------------------------------------------- |
| **QNAP**             | `/share/Media/...` (symlink to `CACHEDEV1_DATA/Media/...`) |
| **Synology**         | `/volume1/<share>/...`                                     |
| **TrueNAS / Unraid** | `/mnt/<pool>/<dataset>/...` or `/mnt/user/<share>/...`     |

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
- If the source subtitles are non-SubRip text formats (`ass`, `ssa`, `webvtt`, `mov_text`) on a stripped NAS build (where `ffmpeg -c:s srt` fails with `Unknown encoder 'srt'`), **extract the raw tracks natively on the NAS with `-c:s copy`** into `/tmp`, compress to `.tar.gz`, download via `scp`, and convert to `.srt` locally in Node.js/Python (avoiding slow SMB video reads).

## 3. FFmpeg 8+ Stream Mapping Syntax

On FFmpeg 8+, language metadata stream specifiers must **not** include a trailing stream index:

- **Correct:** `-map 0:s:m:language:spa` (and fallback `-map 0:s:m:language:es`)
- **Broken in FFmpeg 8:** `-map 0:s:m:language:spa:0` (fails immediately with `Trailing garbage after stream specifier: 0`)

## 4. BusyBox and Shell Portability on NAS Appliances

NAS shells often ship BusyBox utilities that lack GNU flags such as `xargs -P` and `sort -z`. Use a portable Bash background-job loop throttled with `jobs -rp | wc -l`, and avoid `sort -z`.

Always double-quote `"$f"`, `"$out"`, and `"$tmp"` because media filenames routinely contain spaces, parentheses `(Year)`, `(1)`, apostrophes, and TVDB/TMDB braces (`{tvdb-00000}`).

## 5. Piping Scripts Safely from Windows to Linux SSH

Do **not** pipe a PowerShell heredoc (`@' ... '@ | ssh nas-host bash -s`), do **not** send inline `base64 -d` payloads to QNAP BusyBox (`base64: invalid input`), and do **not** pipe binary `tar -cf -` streams through a PowerShell pipeline (`ssh ... | tar -xf -` corrupts binary data as text lines).

Instead, either pipe a BOM-free LF `.sh` file through `cmd /c` or upload `.sh` scripts and `.tar.gz` archives directly via `scp`:

```powershell
scp local_script.sh nas-host:/tmp/run.sh
ssh nas-host "sed -i 's/\r$//' /tmp/run.sh && sh /tmp/run.sh && rm -f /tmp/run.sh"
scp nas-host:/tmp/out.tar.gz .\out.tar.gz
```

## 6. Bundled NAS Script Parameters

[scripts/nas-extract-subtitles.sh](../scripts/nas-extract-subtitles.sh) is parameterized via environment variables:

| Variable        | Default           | Purpose                                                                                        |
| :-------------- | :---------------- | :--------------------------------------------------------------------------------------------- |
| `ROOT`          | _(required)_      | Source directory on the NAS                                                                    |
| `OUT_DIR`       | _(empty)_         | Optional flat output directory (e.g. `/tmp/ref-subs`); when empty, writes alongside each video |
| `FFMPEG`        | `/usr/bin/ffmpeg` | Path to `ffmpeg` binary on the NAS                                                             |
| `LANG_PRIMARY`  | `spa`             | Primary ISO 639-2 language tag                                                                 |
| `LANG_FALLBACK` | `es`              | Fallback language tag (skipped when equal to `LANG_PRIMARY`)                                   |
| `SUFFIX`        | `.spa.srt`        | Output filename suffix                                                                         |
| `CODEC_MODE`    | `copy`            | `copy` for `subrip`, or `srt` to transcode other text subtitle codecs                          |
| `CONCURRENCY`   | `2`               | Worker count (`2` for spinning HDDs, `4` for SSD/NVMe)                                         |

## 7. Troubleshooting

| Symptom                                                          | Cause                                                                                                | Fix                                                                                                        |
| :--------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------- |
| `bash: line 1: \ufeffset: command not found`                     | PowerShell added UTF-8 BOM / CRLF                                                                    | Pipe BOM-free LF script via `cmd /c "type script.sh \| ssh nas-host bash -s"`                              |
| `xargs: invalid option -- 'P'` / `sort: invalid option -- 'z'`   | BusyBox lacks GNU `-P` / `-z`                                                                        | Use [scripts/nas-extract-subtitles.sh](../scripts/nas-extract-subtitles.sh) (uses `jobs -rp`)              |
| `Trailing garbage after stream specifier: 0`                     | FFmpeg 8 rejects `:0` after `:m:language:spa`                                                        | Use `-map 0:s:m:language:spa` without `:0`                                                                 |
| `sh: -c: syntax error near unexpected token '('`                 | Unquoted spaces/parentheses in inline `ssh` command                                                  | Pass script via `bash -s` and quote `"$f"` everywhere                                                      |
| Very slow SMB throughput (~20 MB/s)                              | Reading full MKVs over SMB from client PC                                                            | Run directly on NAS via SSH; use `CONCURRENCY=2` on HDDs                                                   |
| Fake `.mkv` files under `.@__thumb` on QNAP                      | QNAP Multimedia Console creates thumbnail caches with `.mkv` names                                   | Always prune `.@__thumb` in `find`: `-path '*/.@__thumb*' -prune -o`                                       |
| `tar.exe: Unrecognized archive format` / `base64: invalid input` | PowerShell pipeline mangles binary `tar` stdout; QNAP BusyBox `base64 -d` rejects PowerShell strings | Upload `.sh` scripts (`sed -i 's/\r$//'`) and transfer `.tar.gz` archives via `scp`                        |
| `Unknown encoder 'srt'` on QNAP `/usr/bin/ffmpeg`                | Stripped NAS build lacks SubRip encoder                                                              | Extract raw `.ass`/`.vtt` on NAS with `-c:s copy`, download `.tar.gz` via `scp`, convert to `.srt` locally |
