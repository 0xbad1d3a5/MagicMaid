#!/usr/bin/env python3
"""
Render a clean, mobile-first 2x-supersampled Discord dark-mode PNG showing
monthly Copilot usage and projected usage to the next quota reset.

Input (UTF-8 JSON on stdin): MonthlyUsageProjection
Output (UTF-8 JSON on stdout): { "png": "<base64>" }
"""
from __future__ import annotations

import base64
import datetime as dt
import io
import json
import math
import os
import sys
from PIL import Image, ImageDraw, ImageFont

SCALE = 2
W = 560 * SCALE
H = 358 * SCALE

# Discord dark palette
BG_OUTER = (35, 37, 42, 255)      # #23252A
BG_PANEL = (30, 31, 34, 255)      # #1E1F22
BORDER = (58, 61, 68, 255)        # #3A3D44
GRID = (47, 50, 56, 255)          # #2F3238

TXT_TITLE = (242, 243, 245, 255)  # #F2F3F5
TXT_MUTED = (163, 170, 180, 255)  # #A3AAB4

COL_ACTUAL = (87, 242, 135, 255)       # Discord green #57F287
COL_ACTUAL_FILL = (87, 242, 135, 52)
COL_PROJ_SAFE = (88, 196, 255, 255)    # Bright sky cyan
COL_PROJ_WARN = (254, 231, 92, 255)    # Discord amber
COL_PROJ_DANGER = (237, 66, 69, 255)   # Discord coral red
COL_QUOTA = (237, 66, 69, 230)         # Quota limit red
COL_TODAY = (255, 255, 255, 95)
COL_TETO = (240, 100, 125, 255)        # Teto's own share


def load_font(candidates: list[str], size: int):
    for p in candidates:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                continue
    return ImageFont.load_default()


BOLD_FONTS = [
    r"C:\Windows\Fonts\segoeuib.ttf",
    r"C:\Windows\Fonts\meiryob.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]

F_HERO = load_font(BOLD_FONTS, 21 * SCALE)
F_SUB = load_font(BOLD_FONTS, 15 * SCALE)
F_AXIS = load_font(BOLD_FONTS, 15 * SCALE)
F_BADGE = load_font(BOLD_FONTS, 17 * SCALE)
F_USD = load_font(BOLD_FONTS, 16 * SCALE)


def fmt_short(n: float) -> str:
    if not math.isfinite(n):
        return "0"
    a = abs(n)
    if a >= 1_000_000:
        v = n / 1_000_000
        return f"{v:.1f}M" if v < 10 else f"{v:.0f}M"
    if a >= 10_000:
        return f"{round(n / 1_000)}k"
    if a >= 1_000:
        return f"{n / 1_000:.1f}k"
    return f"{round(n)}"


def fmt_usd(n: float) -> str:
    if abs(n) < 1_000:
        return f"${n:.0f}"
    return f"${n / 1_000:.1f}".removesuffix(".0") + "k"


def fmt_date(d: dt.datetime) -> str:
    return f"{d.strftime('%b')} {d.day}"


def nice_max(val: float) -> float:
    if val <= 0:
        return 100.0
    exp = math.floor(math.log10(val))
    base = 10 ** exp
    for mult in (1.0, 1.2, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 6.0, 8.0, 10.0):
        if mult * base >= val:
            return mult * base
    return 10.0 * base


def measure(draw: ImageDraw.ImageDraw, text: str, font) -> tuple[int, int]:
    bb = draw.textbbox((0, 0), text, font=font)
    return max(0, bb[2] - bb[0]), max(1, bb[3] - bb[1])


def draw_dashed_line(
    draw: ImageDraw.ImageDraw,
    p1: tuple[float, float],
    p2: tuple[float, float],
    fill: tuple[int, int, int, int],
    width: int,
    dash: int = 10 * SCALE,
    gap: int = 6 * SCALE,
) -> None:
    x1, y1 = p1
    x2, y2 = p2
    dx, dy = x2 - x1, y2 - y1
    dist = math.hypot(dx, dy)
    if dist < 1:
        return
    ux, uy = dx / dist, dy / dist
    pos = 0.0
    while pos < dist:
        end = min(dist, pos + dash)
        draw.line(
            [(x1 + ux * pos, y1 + uy * pos), (x1 + ux * end, y1 + uy * end)],
            fill=fill,
            width=width,
        )
        pos += dash + gap


def render_chart(data: dict) -> bytes:
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img, "RGBA")

    draw.rounded_rectangle([0, 0, W - 1, H - 1], radius=14 * SCALE, fill=BG_OUTER, outline=BORDER, width=SCALE)

    entitlement = data.get("entitlement")
    if entitlement is not None:
        entitlement = float(entitlement)
    total_days = max(1.0, float(data.get("totalDays") or 30.0))
    elapsed_days = max(0.05, min(total_days, float(data.get("elapsedDays") or 1.0)))
    remaining_days = max(0.0, float(data.get("remainingDays") or 0.0))
    current_used = max(0.0, float(data.get("currentUsed") or 0.0))
    proj_recent = max(current_used, float(data.get("projectedEndRecent") or current_used))
    exhaust_day = data.get("projectedExhaustionDay")

    cycle_start = dt.datetime.fromisoformat(str(data["cycleStartIso"]).replace("Z", "+00:00"))
    cycle_end = dt.datetime.fromisoformat(str(data["cycleEndIso"]).replace("Z", "+00:00"))

    proj_ratio = (proj_recent / entitlement) if (entitlement and entitlement > 0) else 0.0
    if entitlement and proj_ratio >= 1.0:
        col_proj = COL_PROJ_DANGER
    elif entitlement and proj_ratio >= 0.78:
        col_proj = COL_PROJ_WARN
    else:
        col_proj = COL_PROJ_SAFE

    # --- Big Glanceable Header (2 clear metrics, zero clutter) ---
    pad_x = 18 * SCALE
    header_y = 14 * SCALE

    usd_per_unit = data.get("usdPerUnit")

    def usd_suffix(amount: float) -> str:
        return f"~{fmt_usd(amount * float(usd_per_unit))}" if usd_per_unit else ""

    header_x = pad_x
    baseline = header_y + F_HERO.getmetrics()[0]

    def header_text(text: str, fill, font) -> None:
        nonlocal header_x
        draw.text((header_x, baseline), text, fill=fill, font=font, anchor="ls")
        header_x += draw.textlength(text, font=font)

    pct_str = f" ({round(proj_ratio * 100)}%)" if entitlement else ""
    header_text(f"Used {fmt_short(current_used)} ", COL_ACTUAL, F_HERO)
    header_text(usd_suffix(current_used), TXT_MUTED, F_USD)
    header_text(" \u00b7 ", TXT_MUTED, F_HERO)
    header_text(f"Proj {fmt_short(proj_recent)} ", col_proj, F_HERO)
    header_text(usd_suffix(proj_recent), TXT_MUTED, F_USD)

    # Teto's part of the quota next to everything used
    teto_used = data.get("tetoUsed")
    if teto_used is not None and entitlement:
        header_x = pad_x
        baseline = header_y + 29 * SCALE + F_SUB.getmetrics()[0]
        header_text(f"Teto {float(teto_used) / entitlement * 100:.1f}%", COL_TETO, F_SUB)
        header_text(" / ", TXT_MUTED, F_SUB)
        header_text(f"{current_used / entitlement * 100:.1f}% total", COL_ACTUAL, F_SUB)

    rem_txt = f"{round(remaining_days)}d left" if remaining_days >= 2 else f"{remaining_days:.1f}d left"
    rw, _ = measure(draw, rem_txt, F_SUB)
    draw.text((W - pad_x - rw, header_y + 5 * SCALE), rem_txt, fill=TXT_MUTED, font=F_SUB)

    # --- Single Spacious Burn-Up Plot ---
    plot_l = 66 * SCALE
    plot_r = W - 20 * SCALE
    plot_t = 82 * SCALE
    plot_b = H - 40 * SCALE
    plot_w = plot_r - plot_l
    plot_h = plot_b - plot_t

    draw.rounded_rectangle([plot_l, plot_t, plot_r, plot_b], radius=8 * SCALE, fill=BG_PANEL, outline=BORDER, width=SCALE)

    def x_of(day: float) -> float:
        return plot_l + (max(0.0, min(total_days, day)) / total_days) * plot_w

    raw_ymax = max(current_used, proj_recent, (entitlement or 0.0))
    if entitlement and proj_recent <= entitlement * 1.05:
        y_max = entitlement * 1.12
    else:
        y_max = nice_max(raw_ymax * 1.15)

    def y_of(val: float) -> float:
        clamped = max(0.0, min(y_max, val))
        return plot_b - (clamped / y_max) * plot_h

    # Clean 3 Y-axis ticks (0, 50%, 100%)
    grid_top = entitlement if (entitlement and y_max <= entitlement * 1.18) else y_max
    for frac in (0.0, 0.5, 1.0):
        v = grid_top * frac
        yy = y_of(v)
        if frac == 0.5:
            draw.line([(plot_l + SCALE, yy), (plot_r - SCALE, yy)], fill=GRID, width=SCALE)
        lbl = fmt_short(v)
        lw, lh = measure(draw, lbl, F_AXIS)
        draw.text((plot_l - lw - 9 * SCALE, yy - lh / 2 - SCALE), lbl, fill=TXT_MUTED, font=F_AXIS)

    # Quota horizontal red dashed line
    qy_ref = None
    if entitlement and entitlement > 0:
        qy = y_of(entitlement)
        qy_ref = qy
        draw_dashed_line(draw, (plot_l + 2 * SCALE, qy), (plot_r - 2 * SCALE, qy), COL_QUOTA, width=3 * SCALE, dash=10 * SCALE, gap=6 * SCALE)
        q_lbl = f"{fmt_short(entitlement)} Quota  {usd_suffix(entitlement)}".rstrip()
        draw.text((plot_l + 10 * SCALE, qy + 6 * SCALE), q_lbl, fill=COL_QUOTA, font=F_SUB)

    # Today vertical marker
    tx_now = x_of(elapsed_days)
    draw_dashed_line(draw, (tx_now, plot_t + 3 * SCALE), (tx_now, plot_b - 3 * SCALE), COL_TODAY, width=2 * SCALE, dash=5 * SCALE, gap=5 * SCALE)

    # 3 crisp X-axis labels: Start, Today, Reset
    start_lbl = fmt_date(cycle_start)
    end_lbl = fmt_date(cycle_end)
    sw_x, _ = measure(draw, start_lbl, F_AXIS)
    ew_x, _ = measure(draw, end_lbl, F_AXIS)
    draw.text((plot_l, plot_b + 8 * SCALE), start_lbl, fill=TXT_MUTED, font=F_AXIS)
    draw.text((plot_r - ew_x, plot_b + 8 * SCALE), end_lbl, fill=TXT_MUTED, font=F_AXIS)

    today_lbl = "Today"
    tw_x, _ = measure(draw, today_lbl, F_AXIS)
    today_x = tx_now - tw_x / 2
    if today_x > plot_l + sw_x + 12 * SCALE and today_x + tw_x < plot_r - ew_x - 12 * SCALE:
        draw.text((today_x, plot_b + 8 * SCALE), today_lbl, fill=TXT_TITLE, font=F_AXIS)

    # Actual cumulative curve + filled area
    pt_now = (tx_now, y_of(current_used))
    cum_pts = data.get("cumulativeActual") or []
    poly_pts = [(x_of(float(p["day"])), y_of(float(p["value"]))) for p in cum_pts]
    if len(poly_pts) >= 2:
        area_pts = [(poly_pts[0][0], plot_b - SCALE)] + poly_pts + [(poly_pts[-1][0], plot_b - SCALE)]
        draw.polygon(area_pts, fill=COL_ACTUAL_FILL)
        draw.line(poly_pts, fill=COL_ACTUAL, width=4 * SCALE, joint="curve")

    # Projected dashed line to reset
    if remaining_days > 0.05:
        pt_end = (x_of(total_days), y_of(proj_recent))
        proj_fill = (col_proj[0], col_proj[1], col_proj[2], 24)
        draw.polygon([(pt_now[0], plot_b - SCALE), pt_now, pt_end, (pt_end[0], plot_b - SCALE)], fill=proj_fill)
        draw_dashed_line(draw, pt_now, pt_end, col_proj, width=4 * SCALE, dash=11 * SCALE, gap=6 * SCALE)

        r_end = 6 * SCALE
        draw.ellipse([pt_end[0] - r_end, pt_end[1] - r_end, pt_end[0] + r_end, pt_end[1] + r_end], fill=col_proj, outline=BG_PANEL, width=2 * SCALE)

        if exhaust_day is not None and entitlement:
            ex_dt = cycle_start + dt.timedelta(days=float(exhaust_day))
            end_badge = f"{fmt_short(proj_recent)} ({fmt_date(ex_dt)}!)"
            ex_x = x_of(float(exhaust_day))
            ex_y = y_of(entitlement)
            draw.ellipse([ex_x - 6 * SCALE, ex_y - 6 * SCALE, ex_x + 6 * SCALE, ex_y + 6 * SCALE], fill=COL_PROJ_DANGER, outline=TXT_TITLE, width=2 * SCALE)
        else:
            end_badge = f"{fmt_short(proj_recent)}{pct_str}"

        bb = draw.textbbox((0, 0), end_badge, font=F_BADGE)
        bw, bh = max(0, bb[2] - bb[0]), max(1, bb[3] - bb[1])
        pad_bx, pad_by = 9 * SCALE, 6 * SCALE
        box_h = bh + 2 * pad_by
        bx1 = plot_r - 12 * SCALE
        bx0 = bx1 - bw - 2 * pad_bx
        by_above = pt_end[1] - box_h - 14 * SCALE
        min_top = (qy_ref + 8 * SCALE) if (qy_ref is not None and pt_end[1] > qy_ref) else (plot_t + 8 * SCALE)
        by0 = by_above if by_above >= min_top else min(plot_b - box_h - 10 * SCALE, pt_end[1] + 12 * SCALE)
        draw.rounded_rectangle([bx0, by0, bx1, by0 + box_h], radius=7 * SCALE, fill=(24, 25, 28, 240), outline=col_proj, width=2 * SCALE)
        draw.text((bx0 + pad_bx - bb[0], by0 + pad_by - bb[1]), end_badge, fill=col_proj, font=F_BADGE)

    # Highlighted Today dot
    r_now = 6 * SCALE
    draw.ellipse([pt_now[0] - r_now, pt_now[1] - r_now, pt_now[0] + r_now, pt_now[1] + r_now], fill=COL_ACTUAL, outline=BG_PANEL, width=2 * SCALE)

    final_img = img.resize((W // SCALE, H // SCALE), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    final_img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def main() -> int:
    raw = sys.stdin.read()
    data = json.loads(raw)
    png_bytes = render_chart(data)
    sys.stdout.write(json.dumps({"png": base64.b64encode(png_bytes).decode("ascii")}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
