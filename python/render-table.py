#!/usr/bin/env python3
"""
Render one or more parsed Markdown tables into crisp 2x-supersampled Discord dark-mode PNGs.

Input (UTF-8 JSON on stdin):
  {
    "tables": [
      {
        "headers": ["Col A", "Col B"],
        "alignments": ["left", "right"],
        "rows": [["val 1", "val 2"]]
      }
    ]
  }

Output (UTF-8 JSON on stdout):
  { "pngs": ["<base64>", ...] }
"""
from __future__ import annotations

import base64
import io
import json
import os
import sys
import unicodedata

# Pillow's Windows wheels bundle raqm/HarfBuzz but load FriBiDi at runtime; without it,
# RTL text, Indic conjuncts, and ZWJ emoji are drawn unshaped. `npm run setup` fetches it.
_FRIBIDI_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".data", "vendor", "fribidi")
if os.name == "nt" and os.path.isdir(_FRIBIDI_DIR):
    os.environ["PATH"] = _FRIBIDI_DIR + os.pathsep + os.environ.get("PATH", "")
    os.add_dll_directory(_FRIBIDI_DIR)

from PIL import Image, ImageDraw, ImageFont

SCALE = 2
MAX_TABLE_W = 1040 * SCALE
MIN_COL_W = 72 * SCALE
PAD_X = 16 * SCALE
PAD_Y = 10 * SCALE
OUTER_PAD = 10 * SCALE
LINE_GAP = 5 * SCALE

# Discord dark palette
BG_CARD = (43, 45, 49, 255)      # #2B2D31
BG_HDR = (30, 31, 34, 255)       # #1E1F22
BG_ALT = (49, 51, 56, 255)       # #313338
BORDER = (63, 65, 71, 255)       # #3F4147
TXT_HDR = (242, 243, 245, 255)   # #F2F3F5
TXT_MAIN = (219, 222, 225, 255)  # #DBDEE1
TXT_OK = (87, 242, 135, 255)     # Discord green
TXT_WARN = (254, 231, 92, 255)   # Discord yellow
TXT_ERR = (237, 66, 69, 255)     # Discord red

OK_WORDS = {"ok", "pass", "passed", "done", "locked", "active", "ready", "yes", "healthy", "live", "online", "true"}
WARN_WORDS = {"warn", "warning", "pending", "paused", "partial", "todo", "wip", "draft"}
ERR_WORDS = {"fail", "failed", "error", "no", "offline", "blocked", "broken", "false", "denied"}
STATUS_MARKS = {**dict.fromkeys("✅✓✔☑", TXT_OK), **dict.fromkeys("❌❎✕✖✗✘", TXT_ERR)}
MARK_SIZE = 14 * SCALE


def load_font(candidates: list[str], size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


FONT_HDR = load_font(
    [
        r"C:\Windows\Fonts\meiryob.ttc",
        r"C:\Windows\Fonts\YuGothB.ttc",
        r"C:\Windows\Fonts\segoeuib.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ],
    15 * SCALE,
)
FONT_BOLD = load_font(
    [
        r"C:\Windows\Fonts\meiryob.ttc",
        r"C:\Windows\Fonts\YuGothB.ttc",
        r"C:\Windows\Fonts\segoeuib.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ],
    14 * SCALE,
)
FONT_CELL = load_font(
    [
        r"C:\Windows\Fonts\meiryo.ttc",
        r"C:\Windows\Fonts\YuGothM.ttc",
        r"C:\Windows\Fonts\segoeui.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ],
    14 * SCALE,
)

# Per-glyph fallback (path, face index, color emoji) for characters the body font lacks.
_WIN_FONTS = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")
FALLBACK_REGULAR = [
    ("seguiemj.ttf", 0, True), ("segoeui.ttf", 0, False), ("seguisym.ttf", 0, False),
    ("malgun.ttf", 0, False), ("msyh.ttc", 0, False), ("cambria.ttc", 1, False),
    ("Nirmala.ttc", 0, False), ("LeelawUI.ttf", 0, False), ("arial.ttf", 0, False),
]
FALLBACK_BOLD = [
    ("seguiemj.ttf", 0, True), ("segoeuib.ttf", 0, False), ("seguisym.ttf", 0, False),
    ("malgunbd.ttf", 0, False), ("msyhbd.ttc", 0, False), ("cambria.ttc", 1, False),
    ("Nirmala.ttc", 1, False), ("LeelaUIb.ttf", 0, False), ("arialbd.ttf", 0, False),
]
_NOTDEF_PROBE = "\U0010FFFD"
_CLUSTER_JOINERS = {0x200C, 0x200D, 0xFE0E, 0xFE0F, 0x20E3}

TextRun = tuple[str, "ImageFont.FreeTypeFont | ImageFont.ImageFont", bool]
_chains: dict[int, list[tuple[ImageFont.FreeTypeFont, bool]]] = {}
_notdef: dict[int, tuple] = {}
_coverage: dict[tuple[int, str], bool] = {}
_runs_cache: dict[tuple[int, str], list[TextRun]] = {}
_bbox_cache: dict[tuple[int, str], tuple[int, int, int, int]] = {}


def _register_fallbacks(primary, specs) -> None:
    if not isinstance(primary, ImageFont.FreeTypeFont):
        return
    chain = [(primary, False)]
    for name, index, color in specs:
        path = os.path.join(_WIN_FONTS, name)
        if not os.path.exists(path):
            continue
        try:
            chain.append((ImageFont.truetype(path, primary.size, index=index), color))
        except Exception:
            continue
    _chains[id(primary)] = chain


_register_fallbacks(FONT_HDR, FALLBACK_BOLD)
_register_fallbacks(FONT_BOLD, FALLBACK_BOLD)
_register_fallbacks(FONT_CELL, FALLBACK_REGULAR)


def _mask_signature(font, text: str) -> tuple:
    mask = font.getmask(text)
    return mask.size, bytes(mask)


def has_glyph(font, ch: str) -> bool:
    # Pillow exposes no cmap lookup; a missing glyph renders identically to .notdef.
    key = (id(font), ch)
    covered = _coverage.get(key)
    if covered is None:
        if id(font) not in _notdef:
            _notdef[id(font)] = _mask_signature(font, _NOTDEF_PROBE)
        covered = _coverage[key] = _mask_signature(font, ch) != _notdef[id(font)]
    return covered


def _is_cluster_continuation(ch: str) -> bool:
    cp = ord(ch)
    return cp in _CLUSTER_JOINERS or 0x1F3FB <= cp <= 0x1F3FF or 0xE0020 <= cp <= 0xE007F \
        or unicodedata.category(ch).startswith("M")


def text_runs(text: str, font) -> list[TextRun]:
    chain = _chains.get(id(font))
    if not chain or not text:
        return [(text, font, False)]
    key = (id(font), text)
    cached = _runs_cache.get(key)
    if cached is not None:
        return cached
    runs: list[list] = []
    for ch in text:
        if runs and _is_cluster_continuation(ch):
            if has_glyph(runs[-1][1], ch):
                runs[-1][0] += ch
            continue
        if ch.isspace():
            # Keep spaces inside text runs so RTL phrases are shaped as one unit.
            pick = (runs[-1][1], False) if runs and not runs[-1][2] else (font, False)
        else:
            pick = next(((f, color) for f, color in chain if has_glyph(f, ch)), (font, False))
        if runs and runs[-1][1] is pick[0]:
            runs[-1][0] += ch
        else:
            runs.append([ch, pick[0], pick[1]])
    result = [(s, f, color) for s, f, color in runs]
    _runs_cache[key] = result
    return result


def text_bbox(text: str, font) -> tuple[int, int, int, int]:
    """Bounding box of text drawn at (0, 0) with the default top-left anchor."""
    key = (id(font), text)
    cached = _bbox_cache.get(key)
    if cached is not None:
        return cached
    if id(font) not in _chains:
        bb = tuple(int(v) for v in font.getbbox(text))
    else:
        ascent = font.getmetrics()[0]
        left = top = float("inf")
        right = bottom = float("-inf")
        advance = 0.0
        for run, run_font, _ in text_runs(text, font):
            rb = run_font.getbbox(run, anchor="ls")
            left, top = min(left, advance + rb[0]), min(top, ascent + rb[1])
            right, bottom = max(right, advance + rb[2]), max(bottom, ascent + rb[3])
            advance += run_font.getlength(run)
        bb = (0, 0, 0, 0) if left > right else (int(left), int(top), int(right), int(bottom))
    _bbox_cache[key] = bb
    return bb


def draw_text(draw: ImageDraw.ImageDraw, xy: tuple[float, float], text: str, font, fill) -> None:
    if id(font) not in _chains:
        draw.text(xy, text, font=font, fill=fill)
        return
    x, y = xy
    baseline = y + font.getmetrics()[0]
    for run, run_font, color in text_runs(text, font):
        draw.text((x, baseline), run, font=run_font, fill=fill, anchor="ls", embedded_color=color)
        x += run_font.getlength(run)


def measure_text(draw: ImageDraw.ImageDraw, text: str, font) -> tuple[int, int]:
    if not text:
        return 0, int(18 * SCALE)
    bb = text_bbox(text, font)
    return max(0, bb[2] - bb[0]), max(1, bb[3] - bb[1])


def wrap_text(draw: ImageDraw.ImageDraw, text: str, font, max_w: int) -> list[str]:
    text = text.replace("\r\n", "\n").strip()
    if not text:
        return [""]

    out_lines: list[str] = []
    for para in text.split("\n"):
        if not para:
            out_lines.append("")
            continue
        w, _ = measure_text(draw, para, font)
        if w <= max_w:
            out_lines.append(para)
            continue

        # Greedy word + character wrap (handles both space-separated English and CJK!)
        cur = ""
        tokens = para.split(" ")
        for ti, tok in enumerate(tokens):
            piece = tok if not cur else f" {tok}"
            pw, _ = measure_text(draw, cur + piece, font)
            if pw <= max_w:
                cur += piece
            else:
                if cur:
                    out_lines.append(cur)
                    cur = ""
                tw, _ = measure_text(draw, tok, font)
                if tw <= max_w:
                    cur = tok
                else:
                    # Break long token / CJK string character-by-character
                    for ch in tok:
                        cw, _ = measure_text(draw, cur + ch, font)
                        if cur and cw > max_w:
                            out_lines.append(cur)
                            cur = ch
                        else:
                            cur += ch
        if cur:
            out_lines.append(cur)

    return out_lines or [""]


def pick_cell_color(text: str, col_idx: int) -> tuple[int, int, int, int]:
    cleaned = text.strip().lower().strip(".:!✅❌⚠️• ")
    if col_idx > 0 and cleaned in OK_WORDS:
        return TXT_OK
    if col_idx > 0 and cleaned in WARN_WORDS:
        return TXT_WARN
    if col_idx > 0 and cleaned in ERR_WORDS:
        return TXT_ERR
    return TXT_HDR if col_idx == 0 else TXT_MAIN


def draw_status_mark(draw: ImageDraw.ImageDraw, x: int, y: int, color: tuple[int, ...]) -> None:
    # Pillow doesn't fall back to an emoji font when the body font lacks a glyph.
    s = MARK_SIZE
    if color == TXT_OK:
        draw.line([(x, y + s // 2), (x + s // 3, y + s - 3), (x + s, y + 2)],
                  fill=color, width=3 * SCALE, joint="curve")
    else:
        draw.line((x, y, x + s, y + s), fill=color, width=3 * SCALE)
        draw.line((x, y + s, x + s, y), fill=color, width=3 * SCALE)


def render_single_table(table: dict) -> bytes:
    headers: list[str] = [str(c) for c in table.get("headers", [])]
    rows: list[list[str]] = [[str(c) for c in r] for r in table.get("rows", [])]
    alignments: list[str] = [str(a) for a in table.get("alignments", [])]
    ncols = len(headers)
    if ncols == 0:
        raise ValueError("Table has no columns")

    while len(alignments) < ncols:
        alignments.append("left")
    norm_rows: list[list[str]] = []
    marks = {}
    for ri, r in enumerate(rows):
        rr = r[:ncols]
        while len(rr) < ncols:
            rr.append("")
        for ci, cell in enumerate(rr):
            text = cell.strip()
            if text[:1] in STATUS_MARKS:
                marks[ri, ci] = STATUS_MARKS[text[0]]
                rr[ci] = text[1:].lstrip("\ufe0f\ufe0e ").strip()
        norm_rows.append(rr)

    def mark_width(ri: int, ci: int) -> int:
        if (ri, ci) not in marks:
            return 0
        return MARK_SIZE + (6 * SCALE if norm_rows[ri][ci] else 0)

    d_tmp = ImageDraw.Draw(Image.new("RGBA", (16, 16)))

    # 1. Measure natural single-line column widths
    nat_w: list[int] = []
    for ci in range(ncols):
        w, _ = measure_text(d_tmp, headers[ci], FONT_HDR)
        for ri, r in enumerate(norm_rows):
            f = FONT_BOLD if ci == 0 else FONT_CELL
            rw, _ = measure_text(d_tmp, r[ci], f)
            rw += mark_width(ri, ci)
            if rw > w:
                w = rw
        nat_w.append(max(MIN_COL_W, w + PAD_X * 2))

    # 2. Shrink widest columns proportionally if total exceeds MAX_TABLE_W
    inner_max_w = MAX_TABLE_W - OUTER_PAD * 2
    col_w = list(nat_w)
    if sum(col_w) > inner_max_w:
        # Reserve floor width per column and distribute remaining width proportionally to excess
        floor_w = min(140 * SCALE, max(MIN_COL_W, inner_max_w // max(1, ncols)))
        locked = [min(w, floor_w) for w in col_w]
        rem = max(0, inner_max_w - sum(locked))
        excess = [max(0, w - locked[i]) for i, w in enumerate(col_w)]
        tot_excess = sum(excess)
        if tot_excess > 0:
            col_w = [locked[i] + int(rem * excess[i] / tot_excess) for i in range(ncols)]
        else:
            col_w = [inner_max_w // ncols for _ in range(ncols)]

    # 3. Wrap header & every row cell and compute exact row heights
    _, ref_hdr_h = measure_text(d_tmp, "Ag日本語", FONT_HDR)
    _, ref_cell_h = measure_text(d_tmp, "Ag日本語", FONT_CELL)

    hdr_wrapped = [wrap_text(d_tmp, headers[ci], FONT_HDR, max(20, col_w[ci] - PAD_X * 2)) for ci in range(ncols)]
    hdr_lines_max = max(len(ls) for ls in hdr_wrapped)
    hdr_h = max(42 * SCALE, hdr_lines_max * ref_hdr_h + (hdr_lines_max - 1) * LINE_GAP + PAD_Y * 2)

    rows_wrapped: list[list[list[str]]] = []
    row_heights: list[int] = []
    for ri, r in enumerate(norm_rows):
        rw_row: list[list[str]] = []
        max_lines = 1
        for ci in range(ncols):
            f = FONT_BOLD if ci == 0 else FONT_CELL
            ls = wrap_text(d_tmp, r[ci], f, max(20, col_w[ci] - PAD_X * 2 - mark_width(ri, ci)))
            rw_row.append(ls)
            if len(ls) > max_lines:
                max_lines = len(ls)
        rows_wrapped.append(rw_row)
        rh = max(38 * SCALE, max_lines * ref_cell_h + (max_lines - 1) * LINE_GAP + PAD_Y * 2)
        row_heights.append(rh)

    tw = sum(col_w)
    th = hdr_h + sum(row_heights)
    W = tw + OUTER_PAD * 2
    H = th + OUTER_PAD * 2

    im = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([0, 0, W - 1, H - 1], radius=12 * SCALE, fill=BG_CARD, outline=BORDER, width=1 * SCALE)

    x0, y0 = OUTER_PAD, OUTER_PAD
    # Header bg (rounded top corners)
    d.rounded_rectangle([x0, y0, x0 + tw, y0 + hdr_h], radius=8 * SCALE, fill=BG_HDR)
    d.rectangle([x0, y0 + hdr_h - 8 * SCALE, x0 + tw, y0 + hdr_h], fill=BG_HDR)

    # Row backgrounds + horizontal dividers
    cur_y = y0 + hdr_h
    for ri, rh in enumerate(row_heights):
        if ri % 2 == 1:
            if ri == len(row_heights) - 1:
                d.rounded_rectangle([x0, cur_y, x0 + tw, cur_y + rh], radius=8 * SCALE, fill=BG_ALT)
                d.rectangle([x0, cur_y, x0 + tw, cur_y + 8 * SCALE], fill=BG_ALT)
            else:
                d.rectangle([x0, cur_y, x0 + tw, cur_y + rh], fill=BG_ALT)
        d.line([x0, cur_y, x0 + tw, cur_y], fill=BORDER, width=1 * SCALE)
        cur_y += rh

    # Vertical dividers + cell text
    cx = x0
    for ci in range(ncols):
        cw = col_w[ci]
        align = alignments[ci]
        if ci > 0:
            d.line([cx, y0, cx, y0 + th], fill=BORDER, width=1 * SCALE)

        # Draw header lines
        hls = hdr_wrapped[ci]
        block_h = len(hls) * ref_hdr_h + (len(hls) - 1) * LINE_GAP
        ty = y0 + (hdr_h - block_h) // 2
        for line in hls:
            bb = text_bbox(line, FONT_HDR)
            lw = bb[2] - bb[0]
            if align == "right":
                tx = cx + cw - PAD_X - lw - bb[0]
            elif align == "center":
                tx = cx + (cw - lw) // 2 - bb[0]
            else:
                tx = cx + PAD_X - bb[0]
            draw_text(d, (tx, ty - bb[1]), line, FONT_HDR, TXT_HDR)
            ty += ref_hdr_h + LINE_GAP

        # Draw body rows
        cur_y = y0 + hdr_h
        f = FONT_BOLD if ci == 0 else FONT_CELL
        for ri, rh in enumerate(row_heights):
            ls = rows_wrapped[ri][ci]
            col = pick_cell_color(norm_rows[ri][ci], ci)
            block_h = len(ls) * ref_cell_h + (len(ls) - 1) * LINE_GAP
            ty = cur_y + (rh - block_h) // 2
            for li, line in enumerate(ls):
                bb = text_bbox(line, f)
                prefix = mark_width(ri, ci)
                lw = bb[2] - bb[0] + prefix
                if align == "right":
                    tx = cx + cw - PAD_X - lw - bb[0]
                elif align == "center":
                    tx = cx + (cw - lw) // 2 - bb[0]
                else:
                    tx = cx + PAD_X - bb[0]
                if prefix and li == 0:
                    draw_status_mark(d, tx + bb[0], ty + (ref_cell_h - MARK_SIZE) // 2, marks[ri, ci])
                draw_text(d, (tx + prefix, ty - bb[1]), line, f, col)
                ty += ref_cell_h + LINE_GAP
            cur_y += rh

        cx += cw

    # Outer table frame
    d.rounded_rectangle([x0, y0, x0 + tw, y0 + th], radius=8 * SCALE, outline=BORDER, width=1 * SCALE)

    out = im.resize((W // SCALE, H // SCALE), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    out.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def main() -> None:
    raw = sys.stdin.buffer.read().decode("utf-8")
    payload = json.loads(raw)
    tables = payload.get("tables", [])
    pngs = [base64.b64encode(render_single_table(t)).decode("ascii") for t in tables]
    sys.stdout.buffer.write(json.dumps({"pngs": pngs}).encode("utf-8"))


if __name__ == "__main__":
    main()
