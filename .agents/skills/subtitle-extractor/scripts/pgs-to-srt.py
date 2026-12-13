"""Decode Blu-ray PGS (.sup) bitmaps and convert them to .srt via parallel Tesseract OCR."""

import argparse
import concurrent.futures
from dataclasses import dataclass
import re
import shutil
import struct
import subprocess
import tempfile
from pathlib import Path
from PIL import Image

DEFAULT_WIN_TESSERACT = r"C:\Program Files\Tesseract-OCR\tesseract.exe"


@dataclass(slots=True)
class PgsObject:
    x: int
    y: int
    width: int
    height: int
    pixels: list[int]


@dataclass(slots=True)
class PgsCue:
    start_ms: int
    end_ms: int | None
    objs: list[PgsObject]
    palette: dict[int, tuple[int, int]]


def resolve_tesseract(explicit: str | None) -> str:
    if explicit:
        return explicit
    found = shutil.which("tesseract")
    if found:
        return found
    if Path(DEFAULT_WIN_TESSERACT).is_file():
        return DEFAULT_WIN_TESSERACT
    raise FileNotFoundError(
        "Tesseract binary not found in PATH or at C:\\Program Files\\Tesseract-OCR\\tesseract.exe. Pass --tesseract."
    )


def ms_to_srt(ms: int) -> str:
    ms = max(0, int(round(ms)))
    millis = ms % 1000
    total_sec = (ms - millis) // 1000
    sec = total_sec % 60
    total_min = (total_sec - sec) // 60
    minute = total_min % 60
    hour = (total_min - minute) // 60
    return f"{hour:02d}:{minute:02d}:{sec:02d},{millis:03d}"


def decode_rle(rle: bytes, width: int, height: int) -> list[int]:
    pixels: list[int] = []
    i = 0
    n = len(rle)
    while i < n:
        b = rle[i]
        i += 1
        if b != 0:
            pixels.append(b)
        else:
            if i >= n:
                break
            ctrl = rle[i]
            i += 1
            if ctrl == 0:
                rem = len(pixels) % width
                if rem != 0:
                    pixels.extend([0] * (width - rem))
            else:
                flag = ctrl & 0xC0
                if flag == 0x00:
                    pixels.extend([0] * (ctrl & 0x3F))
                elif flag == 0x40:
                    if i >= n:
                        break
                    count = ((ctrl & 0x3F) << 8) | rle[i]
                    i += 1
                    pixels.extend([0] * count)
                elif flag == 0x80:
                    if i >= n:
                        break
                    count = ctrl & 0x3F
                    color = rle[i]
                    i += 1
                    pixels.extend([color] * count)
                else:
                    if i + 1 >= n:
                        break
                    count = ((ctrl & 0x3F) << 8) | rle[i]
                    color = rle[i + 1]
                    i += 2
                    pixels.extend([color] * count)
    total = width * height
    if len(pixels) < total:
        pixels.extend([0] * (total - len(pixels)))
    return pixels[:total]


def parse_sup(sup_path: Path) -> list[PgsCue]:
    data = sup_path.read_bytes()
    pos = 0
    total = len(data)

    palette: dict[int, tuple[int, int]] = {}
    ods_buffers: dict[int, bytearray] = {}
    ods_dims: dict[int, tuple[int, int]] = {}
    comp_objects: list[tuple[int, int, int]] = []
    current_pts_ms = 0
    num_comp = 0
    raw_cues: list[PgsCue] = []

    while pos + 13 <= total:
        if data[pos : pos + 2] != b"PG":
            pos += 1
            continue
        pts = struct.unpack(">I", data[pos + 2 : pos + 6])[0]
        seg_type = data[pos + 10]
        seg_size = struct.unpack(">H", data[pos + 11 : pos + 13])[0]
        payload = data[pos + 13 : pos + 13 + seg_size]
        pos += 13 + seg_size

        pts_ms = round(pts / 90.0)

        if seg_type == 0x16:  # PCS
            current_pts_ms = pts_ms
            if len(payload) >= 11:
                num_comp = payload[10]
                comp_objects = []
                offset = 11
                for _ in range(num_comp):
                    if offset + 8 > len(payload):
                        break
                    obj_id = struct.unpack(">H", payload[offset : offset + 2])[0]
                    x = struct.unpack(">H", payload[offset + 4 : offset + 6])[0]
                    y = struct.unpack(">H", payload[offset + 6 : offset + 8])[0]
                    comp_objects.append((obj_id, x, y))
                    offset += 8
                if raw_cues and raw_cues[-1].end_ms is None:
                    raw_cues[-1].end_ms = current_pts_ms
                if num_comp == 0:
                    ods_buffers.clear()
                    ods_dims.clear()

        elif seg_type == 0x14:  # PDS
            offset = 2
            while offset + 5 <= len(payload):
                cid = payload[offset]
                y_val = payload[offset + 1]
                alpha = payload[offset + 4]
                palette[cid] = (y_val, alpha)
                offset += 5

        elif seg_type == 0x15:  # ODS
            if len(payload) < 4:
                continue
            obj_id = struct.unpack(">H", payload[0:2])[0]
            flags = payload[3]
            if flags & 0x80:
                if len(payload) < 11:
                    continue
                width = struct.unpack(">H", payload[7:9])[0]
                height = struct.unpack(">H", payload[9:11])[0]
                ods_dims[obj_id] = (width, height)
                ods_buffers[obj_id] = bytearray(payload[11:])
            elif obj_id in ods_buffers:
                ods_buffers[obj_id].extend(payload[4:])

        elif seg_type == 0x80:  # END
            if num_comp > 0 and comp_objects:
                objs: list[PgsObject] = []
                for obj_id, x, y in comp_objects:
                    if obj_id in ods_buffers and obj_id in ods_dims:
                        w, h = ods_dims[obj_id]
                        if w > 0 and h > 0:
                            pixels = decode_rle(bytes(ods_buffers[obj_id]), w, h)
                            objs.append(PgsObject(x=x, y=y, width=w, height=h, pixels=pixels))
                if objs:
                    raw_cues.append(
                        PgsCue(
                            start_ms=current_pts_ms,
                            end_ms=None,
                            objs=objs,
                            palette=dict(palette),
                        )
                    )

    for cue in raw_cues:
        s = cue.start_ms
        e = cue.end_ms
        if e is None or e <= s:
            e = s + 3000
        cue.end_ms = max(s + 300, min(s + 10000, e))

    return raw_cues


def render_cue_png(cue: PgsCue, out_path: Path) -> bool:
    objs = cue.objs
    pal = cue.palette
    min_x = min(o.x for o in objs)
    min_y = min(o.y for o in objs)
    max_x = max(o.x + o.width for o in objs)
    max_y = max(o.y + o.height for o in objs)
    cw = max_x - min_x
    ch = max_y - min_y
    if cw <= 0 or ch <= 0:
        return False

    pad = 20
    img = Image.new("L", (cw + 2 * pad, ch + 2 * pad), 255)
    px = img.load()
    has_ink = False

    for obj in objs:
        dx = obj.x - min_x + pad
        dy = obj.y - min_y + pad
        for row in range(obj.height):
            row_off = row * obj.width
            for col in range(obj.width):
                cid = obj.pixels[row_off + col]
                if cid == 0:
                    continue
                y_val, alpha = pal.get(cid, (0, 0))
                if alpha > 128 and y_val > 120:
                    px[dx + col, dy + row] = 0
                    has_ink = True

    if not has_ink:
        return False

    if img.height < 60:
        img = img.resize((img.width * 2, img.height * 2), Image.Resampling.BICUBIC)

    img.save(out_path)
    return True


def clean_ocr_text(text: str) -> str:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    cleaned = []
    for line in lines:
        line = re.sub(r"(^|[\s\"'(\-])\|(?=[a-z'\s.,!?;:\-])", r"\1I", line)
        line = re.sub(r"\|$", "I", line)
        line = re.sub(r"\s{2,}", " ", line).strip()
        if line:
            cleaned.append(line)
    return "\n".join(cleaned)


def ocr_one(args: tuple[int, Path, str, str]) -> tuple[int, str]:
    idx, png_path, tesseract_exe, lang = args
    proc = subprocess.run(
        [tesseract_exe, str(png_path), "stdout", "-l", lang, "--psm", "6"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return idx, clean_ocr_text(proc.stdout)


def process_sup_to_srt(
    sup_path: Path, out_srt: Path, tesseract_exe: str, lang: str, workers: int
) -> None:
    cues = parse_sup(sup_path)
    print(f"[{sup_path.name}] Decoded {len(cues)} PGS display sets")

    with tempfile.TemporaryDirectory(prefix="pgs_ocr_") as tmpdir:
        tmp = Path(tmpdir)
        tasks: list[tuple[int, Path, str, str]] = []
        for idx, cue in enumerate(cues):
            png_path = tmp / f"cue_{idx:05d}.png"
            if render_cue_png(cue, png_path):
                tasks.append((idx, png_path, tesseract_exe, lang))

        results: dict[int, str] = {}
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            for idx, txt in pool.map(ocr_one, tasks):
                if txt:
                    results[idx] = txt

    srt_blocks: list[str] = []
    seq = 1
    for idx, cue in enumerate(cues):
        txt = results.get(idx, "").strip()
        if not txt:
            continue
        srt_blocks.append(
            f"{seq}\n{ms_to_srt(cue.start_ms)} --> {ms_to_srt(cue.end_ms or cue.start_ms + 3000)}\n{txt}\n"
        )
        seq += 1

    out_srt.parent.mkdir(parents=True, exist_ok=True)
    tmp_srt = out_srt.with_suffix(".srt.tmp")
    tmp_srt.write_text("\n".join(srt_blocks), encoding="utf-8")
    tmp_srt.replace(out_srt)
    print(f"[{sup_path.name}] Wrote {seq - 1} OCR cues -> {out_srt}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Convert Blu-ray PGS .sup files to .srt via Tesseract OCR.")
    parser.add_argument("sup_files", nargs="+", type=Path, help="Input .sup file paths")
    parser.add_argument("--out-dir", type=Path, default=None, help="Output directory (defaults to each .sup parent)")
    parser.add_argument("--lang", default="eng", help="Tesseract OCR language (default: eng)")
    parser.add_argument("--workers", type=int, default=8, help="Parallel Tesseract worker threads (default: 8)")
    parser.add_argument("--tesseract", default=None, help="Explicit path to tesseract executable")
    args = parser.parse_args()

    tesseract_exe = resolve_tesseract(args.tesseract)
    for sup_path in args.sup_files:
        out_dir = args.out_dir if args.out_dir else sup_path.parent
        out_srt = out_dir / f"{sup_path.stem}.{args.lang}.srt"
        process_sup_to_srt(sup_path, out_srt, tesseract_exe, args.lang, args.workers)


if __name__ == "__main__":
    main()
