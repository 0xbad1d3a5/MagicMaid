"""
Summoner's Rift Minimap Zone Classifier & Color Overlay Renderer (`lol_minimap_zones.py`)
========================================================================================
Partitions the League of Legends Summoner's Rift minimap ([0,1] x [0,1]) into 11 concrete,
non-overlapping, gapless callout zones with instant Blue-side / Red-side team flipping:

  - Bases:   blue_base, red_base
  - Lanes:   top_lane, mid_lane, bot_lane
  - Rivers:  top_river (Baron / Voidgrubs), bot_river (Dragon)
  - Jungles: blue_top_jg, blue_bot_jg, red_top_jg, red_bot_jg
"""
from __future__ import annotations

import os
from dataclasses import dataclass
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont


@dataclass(frozen=True)
class ZoneSpec:
    id: str
    label: str
    short_label: str
    rgb: tuple[int, int, int]
    label_uv: tuple[float, float]
    side: str | None = None  # "blue", "red", or None (neutral)


ZONES: dict[str, ZoneSpec] = {
    "blue_base": ZoneSpec("blue_base", "Blue Base", "BLUE\nBASE", (56, 130, 246), (0.125, 0.885), "blue"),
    "red_base": ZoneSpec("red_base", "Red Base", "RED\nBASE", (239, 68, 68), (0.875, 0.115), "red"),
    "top_lane": ZoneSpec("top_lane", "Top Lane", "TOP LANE", (245, 158, 11), (0.14, 0.13), None),
    "mid_lane": ZoneSpec("mid_lane", "Mid Lane", "MID\nLANE", (168, 85, 247), (0.50, 0.50), None),
    "bot_lane": ZoneSpec("bot_lane", "Bot Lane", "BOT LANE", (236, 72, 153), (0.86, 0.87), None),
    "top_river": ZoneSpec("top_river", "Top River (Baron)", "TOP RIVER\n(Baron)", (6, 182, 212), (0.315, 0.305), None),
    "bot_river": ZoneSpec("bot_river", "Bottom River (Dragon)", "BOT RIVER\n(Dragon)", (20, 184, 166), (0.685, 0.695), None),
    "blue_top_jg": ZoneSpec("blue_top_jg", "Blue Top Jungle", "BLUE\nTOP JG", (34, 197, 94), (0.275, 0.495), "blue"),
    "blue_bot_jg": ZoneSpec("blue_bot_jg", "Blue Bot Jungle", "BLUE\nBOT JG", (132, 204, 22), (0.505, 0.745), "blue"),
    "red_top_jg": ZoneSpec("red_top_jg", "Red Top Jungle", "RED\nTOP JG", (249, 115, 22), (0.495, 0.255), "red"),
    "red_bot_jg": ZoneSpec("red_bot_jg", "Red Bot Jungle", "RED\nBOT JG", (244, 63, 94), (0.725, 0.505), "red"),
}

ZONE_IDS: list[str] = list(ZONES.keys())


def classify_uv(u: float, v: float) -> str:
    """
    Classify normalized minimap coordinate (u in [0,1] left->right, v in [0,1] top->bottom)
    into one of the 11 Summoner's Rift callout zone IDs.
    """
    u = max(0.0, min(1.0, float(u)))
    v = max(0.0, min(1.0, float(v)))

    # 1. Bases (SW Blue Base, NE Red Base following the diagonal base walls)
    if u <= 0.305 and v >= 0.695 and (u + (1.0 - v)) <= 0.425:
        return "blue_base"
    if u >= 0.695 and v <= 0.305 and ((1.0 - u) + v) <= 0.425:
        return "red_base"

    # 2. Outer Side Lanes (Top = West+North rim + NW corner; Bot = South+East rim + SE corner)
    # Chamfered outer lane corridor so the corner alcoves and lane bends stay cleanly inside lane
    if (u <= 0.145 and v < 0.725) or (v <= 0.145 and u < 0.725) or (u + v <= 0.335):
        return "top_lane"
    if (v >= 0.855 and u > 0.275) or (u >= 0.855 and v > 0.275) or (u + v >= 1.665):
        return "bot_lane"

    # Natural Summoner's Rift diagonal coordinates:
    # d_mid = 0 on Mid Lane (SW->NE); < 0 is Top half, > 0 is Bot half
    # d_riv = 0 on River (NW->SE); < 0 is Blue/SW half, > 0 is Red/NE half
    d_mid = u + v - 1.0
    d_riv = u - v

    # 3. Mid Lane (diagonal corridor between the two bases)
    if abs(d_mid) <= 0.082:
        return "mid_lane"

    # 4. Top River (incl. Baron/Voidgrub pit bulge) & Bottom River (incl. Dragon pit bulge)
    baron_pit = ((u - 0.340) ** 2 + (v - 0.295) ** 2) <= 0.068 ** 2
    dragon_pit = ((u - 0.660) ** 2 + (v - 0.705) ** 2) <= 0.068 ** 2
    if d_mid < 0.0 and (abs(d_riv) <= 0.095 or baron_pit):
        return "top_river"
    if d_mid > 0.0 and (abs(d_riv) <= 0.095 or dragon_pit):
        return "bot_river"

    # 5. Four Jungle Quadrants
    if d_riv < 0.0:
        return "blue_top_jg" if d_mid < 0.0 else "blue_bot_jg"
    return "red_top_jg" if d_mid < 0.0 else "red_bot_jg"


def format_callout(zone_id: str, ally_side: str = "blue") -> str:
    """
    Convert a fixed map zone ID into team-relative League callout text
    when `ally_side` is "blue" (bottom-left) or "red" (top-right).
    """
    spec = ZONES[zone_id]
    if spec.side is None:
        return spec.label
    ally = ally_side.lower() == spec.side
    prefix = "Ally" if ally else "Enemy"
    suffix = spec.label.split(" ", 1)[1]  # e.g. "Base", "Top Jungle", "Bot Jungle"
    return f"{prefix} {suffix}"


def build_zone_grid(size: int) -> np.ndarray:
    """Return an (size, size) int32 array of zone indices (0..len(ZONE_IDS)-1)."""
    us = (np.arange(size, dtype=np.float32) + 0.5) / float(size)
    vs = (np.arange(size, dtype=np.float32) + 0.5) / float(size)
    u, v = np.meshgrid(us, vs)

    grid = np.full((size, size), -1, dtype=np.int32)
    idx = {zid: i for i, zid in enumerate(ZONE_IDS)}

    d_mid = u + v - 1.0
    d_riv = u - v

    # Assign from lowest priority (jungles) up to highest priority (bases)
    grid[(d_riv < 0.0) & (d_mid < 0.0)] = idx["blue_top_jg"]
    grid[(d_riv < 0.0) & (d_mid >= 0.0)] = idx["blue_bot_jg"]
    grid[(d_riv >= 0.0) & (d_mid < 0.0)] = idx["red_top_jg"]
    grid[(d_riv >= 0.0) & (d_mid >= 0.0)] = idx["red_bot_jg"]

    baron_pit = ((u - 0.340) ** 2 + (v - 0.295) ** 2) <= 0.068 ** 2
    dragon_pit = ((u - 0.660) ** 2 + (v - 0.705) ** 2) <= 0.068 ** 2
    grid[(d_mid < 0.0) & ((np.abs(d_riv) <= 0.095) | baron_pit)] = idx["top_river"]
    grid[(d_mid > 0.0) & ((np.abs(d_riv) <= 0.095) | dragon_pit)] = idx["bot_river"]

    grid[np.abs(d_mid) <= 0.082] = idx["mid_lane"]

    top_lane_mask = ((u <= 0.145) & (v < 0.725)) | ((v <= 0.145) & (u < 0.725)) | ((u + v) <= 0.335)
    bot_lane_mask = ((v >= 0.855) & (u > 0.275)) | ((u >= 0.855) & (v > 0.275)) | ((u + v) >= 1.665)
    grid[top_lane_mask] = idx["top_lane"]
    grid[bot_lane_mask] = idx["bot_lane"]

    blue_base_mask = (u <= 0.305) & (v >= 0.695) & ((u + (1.0 - v)) <= 0.425)
    red_base_mask = (u >= 0.695) & (v <= 0.305) & (((1.0 - u) + v) <= 0.425)
    grid[blue_base_mask] = idx["blue_base"]
    grid[red_base_mask] = idx["red_base"]

    return grid


def _load_font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = (
        [r"C:\Windows\Fonts\segoeuib.ttf", r"C:\Windows\Fonts\arialbd.ttf"]
        if bold
        else [r"C:\Windows\Fonts\segoeui.ttf", r"C:\Windows\Fonts\arial.ttf"]
    )
    for p in candidates:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                continue
    return ImageFont.load_default()


def render_zone_overlay(
    map_img_path: str,
    out_path: str,
    map_size: int = 768,
    alpha: float = 0.40,
) -> str:
    base = Image.open(map_img_path).convert("RGB").resize((map_size, map_size), Image.Resampling.LANCZOS)
    base_arr = np.asarray(base, dtype=np.float32)

    grid = build_zone_grid(map_size)
    assert int((grid < 0).sum()) == 0, "Zone grid has unassigned pixels!"

    palette = np.array([ZONES[zid].rgb for zid in ZONE_IDS], dtype=np.float32)
    color_layer = palette[grid]

    blended = np.clip(base_arr * (1.0 - alpha) + color_layer * alpha, 0, 255).astype(np.uint8)

    # Crisp 2px zone boundary outlines where adjacent pixels differ in zone ID
    edge = np.zeros((map_size, map_size), dtype=bool)
    edge[:-1, :] |= grid[:-1, :] != grid[1:, :]
    edge[:, :-1] |= grid[:, :-1] != grid[:, 1:]
    edge = cv2.dilate(edge.astype(np.uint8), np.ones((2, 2), np.uint8), iterations=1).astype(bool)
    blended[edge] = (242, 245, 250)

    map_pil = Image.fromarray(blended, "RGB")
    draw = ImageDraw.Draw(map_pil)

    f_lbl = _load_font(20, bold=True)
    f_sub = _load_font(15, bold=True)

    # Draw centered outlined labels on every zone
    for zid in ZONE_IDS:
        spec = ZONES[zid]
        cx = int(round(spec.label_uv[0] * map_size))
        cy = int(round(spec.label_uv[1] * map_size))
        lines = spec.short_label.split("\n")
        font = f_sub if zid in ("top_river", "bot_river") else f_lbl
        bboxes = [draw.textbbox((0, 0), ln, font=font, stroke_width=3) for ln in lines]
        lh = max(bb[3] - bb[1] for bb in bboxes)
        gap = 4
        tot_h = lh * len(lines) + gap * (len(lines) - 1)
        y = cy - tot_h // 2
        for ln, bb in zip(lines, bboxes):
            tw = bb[2] - bb[0]
            tx = cx - tw // 2 - bb[0]
            ty = y - bb[1]
            draw.text((tx, ty), ln, font=font, fill=(255, 255, 255), stroke_width=3, stroke_fill=(14, 16, 22))
            y += lh + gap

    # Add a sleek Discord dark-mode side legend explaining color key & Blue/Red side flip
    legend_w = 330
    pad = 16
    canvas_w = map_size + legend_w + pad * 3
    canvas_h = map_size + pad * 2
    canvas = Image.new("RGB", (canvas_w, canvas_h), (30, 31, 34))
    canvas.paste(map_pil, (pad, pad))

    cd = ImageDraw.Draw(canvas)
    # Subtle border around minimap
    cd.rectangle([pad - 1, pad - 1, pad + map_size, pad + map_size], outline=(78, 82, 92), width=2)

    lx = pad * 2 + map_size
    ly = pad + 6
    f_title = _load_font(22, bold=True)
    f_sec = _load_font(15, bold=True)
    f_item = _load_font(15, bold=False)
    f_note = _load_font(13, bold=False)

    cd.text((lx, ly), "Summoner's Rift Zones", font=f_title, fill=(242, 243, 245))
    ly += 36
    cd.text((lx, ly), "11 Concrete Callout Regions", font=f_note, fill=(160, 166, 178))
    ly += 28

    groups = [
        ("LANES & RIVERS (Side-Invariant)", ["top_lane", "mid_lane", "bot_lane", "top_river", "bot_river"]),
        ("BLUE SIDE (SW — Bottom-Left)", ["blue_base", "blue_top_jg", "blue_bot_jg"]),
        ("RED SIDE (NE — Top-Right)", ["red_base", "red_top_jg", "red_bot_jg"]),
    ]

    for heading, zids in groups:
        cd.text((lx, ly), heading, font=f_sec, fill=(185, 192, 205))
        ly += 24
        for zid in zids:
            spec = ZONES[zid]
            cd.rounded_rectangle([lx, ly + 2, lx + 18, ly + 20], radius=4, fill=spec.rgb, outline=(235, 238, 242), width=1)
            cd.text((lx + 28, ly), spec.label, font=f_item, fill=(235, 238, 242))
            ly += 27
        ly += 14

    # Team-flip explanation card at bottom of legend
    box_y0 = ly + 6
    box_y1 = canvas_h - pad
    cd.rounded_rectangle([lx, box_y0, lx + legend_w - 4, box_y1], radius=8, fill=(43, 45, 49), outline=(72, 76, 86), width=1)
    ty = box_y0 + 12
    cd.text((lx + 12, ty), "Team Side Flip (Blue <-> Red)", font=f_sec, fill=(254, 231, 92))
    ty += 24
    notes = [
        "Map geometry stays fixed, while",
        "Blue/Red zones flip to Ally/Enemy:",
        "",
        "• On Blue Side (SW):",
        "   Blue JG/Base = Ally, Red = Enemy",
        "• On Red Side (NE):",
        "   Red JG/Base = Ally, Blue = Enemy",
        "• Lanes & Rivers stay identical.",
    ]
    for ln in notes:
        cd.text((lx + 12, ty), ln, font=f_note, fill=(215, 220, 226))
        ty += 19

    canvas.save(out_path, optimize=True)
    return out_path


if __name__ == "__main__":
    import os
    import sys

    data_dir = os.environ.get("LOL_TRACKER_DATA_DIR") or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), ".data"
    )
    map_p = sys.argv[1] if len(sys.argv) > 1 else os.path.join(data_dir, "lol-ddragon", "map11.png")
    out_p = sys.argv[2] if len(sys.argv) > 2 else os.path.join(data_dir, "lol-tracker", "lol_minimap_zones.png")
    render_zone_overlay(map_p, out_p)
    print("RENDERED", out_p)
