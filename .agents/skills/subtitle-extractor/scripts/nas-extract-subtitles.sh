#!/usr/bin/env bash
set -uo pipefail

# Parameterized NAS subtitle extractor (BusyBox-safe, FFmpeg 8+ compatible).
# Required: ROOT=/share/Media/...
# Optional: OUT_DIR= (empty = alongside video), FFMPEG=/usr/bin/ffmpeg,
#           LANG_PRIMARY=spa, LANG_FALLBACK=es, SUFFIX=.spa.srt,
#           CODEC_MODE=copy (copy|srt), CONCURRENCY=2

ROOT="${ROOT:-}"
OUT_DIR="${OUT_DIR:-}"
FFMPEG="${FFMPEG:-/usr/bin/ffmpeg}"
LANG_PRIMARY="${LANG_PRIMARY:-spa}"
LANG_FALLBACK="${LANG_FALLBACK:-es}"
SUFFIX="${SUFFIX:-.spa.srt}"
CODEC_MODE="${CODEC_MODE:-copy}"
CONCURRENCY="${CONCURRENCY:-2}"

if [ -z "$ROOT" ] || [ ! -d "$ROOT" ]; then
  echo "ERROR: Set ROOT to an existing directory on the NAS (got: '$ROOT')" >&2
  exit 1
fi

if [ "$CODEC_MODE" != "copy" ] && [ "$CODEC_MODE" != "srt" ]; then
  echo "ERROR: CODEC_MODE must be 'copy' or 'srt' (got: '$CODEC_MODE')" >&2
  exit 1
fi

if [ -n "$OUT_DIR" ]; then
  mkdir -p "$OUT_DIR"
  find "$OUT_DIR" -type f -name '*.srt.tmp' -delete
  find "$OUT_DIR" -type f -name '*.srt' -size 0 -delete
else
  find "$ROOT" -type f -name '*.srt.tmp' -delete
  find "$ROOT" -type f -name '*.srt' -size 0 -delete
fi

extract_one() {
  local f="$1"
  local out
  if [ -n "$OUT_DIR" ]; then
    local base
    base=$(basename "$f")
    out="${OUT_DIR%/}/${base%.*}${SUFFIX}"
  else
    out="${f%.*}${SUFFIX}"
  fi
  local tmp="${out}.tmp"

  if [ -s "$out" ]; then
    echo "SKIP:$f"
    return 0
  fi

  rm -f "$tmp"
  if "$FFMPEG" -nostdin -v error -y -i "$f" -map "0:s:m:language:${LANG_PRIMARY}" -vn -an -dn -c:s "$CODEC_MODE" -f srt "$tmp" 2>/dev/null && [ -s "$tmp" ]; then
    mv -f "$tmp" "$out"
    echo "OK:$out"
    return 0
  fi

  if [ -n "$LANG_FALLBACK" ] && [ "$LANG_FALLBACK" != "$LANG_PRIMARY" ]; then
    rm -f "$tmp"
    if "$FFMPEG" -nostdin -v error -y -i "$f" -map "0:s:m:language:${LANG_FALLBACK}" -vn -an -dn -c:s "$CODEC_MODE" -f srt "$tmp" 2>/dev/null && [ -s "$tmp" ]; then
      mv -f "$tmp" "$out"
      echo "OK:$out"
      return 0
    fi
  fi

  rm -f "$tmp"
  echo "FAIL:$f"
  return 0
}
export OUT_DIR FFMPEG LANG_PRIMARY LANG_FALLBACK SUFFIX CODEC_MODE
export -f extract_one

t0=$(date +%s)
tmplog=$(mktemp)
while IFS= read -r -d '' f; do
  extract_one "$f" >> "$tmplog" &
  while [ "$(jobs -rp | wc -l)" -ge "$CONCURRENCY" ]; do
    sleep 0.1
  done
done < <(find "$ROOT" -path '*/.@__thumb*' -prune -o -type f \( -iname '*.mkv' -o -iname '*.mp4' -o -iname '*.avi' -o -iname '*.m4v' -o -iname '*.mov' \) -print0)
wait
t1=$(date +%s)

ok_count=$(grep -c '^OK:' "$tmplog" || true)
skip_count=$(grep -c '^SKIP:' "$tmplog" || true)
fail_count=$(grep -c '^FAIL:' "$tmplog" || true)

echo "=== NAS EXTRACTION SUMMARY ==="
echo "Elapsed: $((t1 - t0))s"
echo "Extracted now (OK): $ok_count"
echo "Skipped (already existed): $skip_count"
echo "Failed (FAIL): $fail_count"

if [ "$fail_count" -gt 0 ]; then
  echo "--- Failed Files ---"
  grep '^FAIL:' "$tmplog" || true
fi
rm -f "$tmplog"
