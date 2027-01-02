"""
Draws the squares in #status that say how long ago a thread was used, into assets/emojis.
Teto uploads them by itself when they change.

age_*:  white, for threads whose Copilot isn't running, and for anything older
warm_*: green, while it's still running

Discord draws them only 18 pixels wide on a PC, where the strokes of a normal font fall between pixels and blur, and a D
looks like an O. So these characters are drawn on a grid of 18 by 18, with every upright stroke exactly on a pixel.
"""
import pathlib

from PIL import Image, ImageDraw

OUT = pathlib.Path(__file__).resolve().parent.parent / "assets" / "emojis"
SIZE = 128
SCALE = 8
GRID = 18
PIXEL = SIZE * SCALE / GRID
# Thicker strokes fill the holes in 6, 8 and D.
STROKE = 1.45
WHITE, GREEN, DARK = "#FFFFFF", "#1F8B4C", "#4E5058"

# Lines through the middle of grid pixels, 7 high. Digits are 3 wide.
GLYPHS = {
    "0": [[(0, 1), (1, 0), (2, 1), (2, 5), (1, 6), (0, 5), (0, 1)]],
    "1": [[(0, 1), (1, 0), (1, 6)], [(0, 6), (2, 6)]],
    "2": [[(0, 1), (1, 0), (2, 1), (2, 2), (0, 6), (2, 6)]],
    "3": [[(0, 0), (1, 0), (2, 1), (2, 2), (1, 3), (2, 4), (2, 5), (1, 6), (0, 6)], [(0, 3), (1, 3)]],
    "4": [[(2, 6), (2, 0)], [(0, 0), (0, 3), (2, 3)]],
    "5": [[(2, 0), (0, 0), (0, 3), (1, 3), (2, 4), (2, 5), (1, 6), (0, 6)]],
    "6": [[(2, 0), (1, 0), (0, 1), (0, 5), (1, 6), (2, 5), (2, 4), (1, 3), (0, 3)]],
    "7": [[(0, 0), (2, 0), (1, 6)]],
    "8": [[(1, 0), (2, 1), (2, 2), (1, 3), (0, 2), (0, 1), (1, 0)], [(1, 3), (2, 4), (2, 5), (1, 6), (0, 5), (0, 4), (1, 3)]],
    "9": [[(0, 6), (1, 6), (2, 5), (2, 1), (1, 0), (0, 1), (0, 2), (1, 3), (2, 3)]],
    "M": [[(0, 6), (0, 0), (2, 3), (4, 0), (4, 6)]],
    "H": [[(0, 0), (0, 6)], [(3, 0), (3, 6)], [(0, 3), (3, 3)]],
    "D": [[(0, 0), (2, 0), (3, 1), (3, 5), (2, 6), (0, 6), (0, 0)]],
    "Z": [[(0, 0), (3, 0), (0, 6), (3, 6)]],
}
WIDTHS = {"M": 5, "H": 4, "D": 4, "Z": 4}
SHARP = "DHMZ1"


def draw(name: str, label: str, square: str, color: str) -> None:
    full = SIZE * SCALE
    image = Image.new("RGBA", (full, full))
    pen = ImageDraw.Draw(image)
    pen.rounded_rectangle((2 * SCALE, 2 * SCALE, full - 2 * SCALE, full - 2 * SCALE), radius=26 * SCALE, fill=square)
    half = STROKE * PIXEL / 2
    # Whole pixels, even if that's half a pixel off the middle.
    x = (GRID + 1 - sum(WIDTHS.get(char, 3) + 1 for char in label)) // 2
    for char in label:
        for line in GLYPHS[char]:
            points = [((x + a + 0.5) * PIXEL, (5 + b + 0.5) * PIXEL) for a, b in line]
            pen.line(points, fill=color, width=round(STROKE * PIXEL))
            for a, b in points:
                corner = pen.rectangle if char in SHARP else pen.ellipse
                corner((a - half, b - half, a + half, b + half), fill=color)
        x += WIDTHS.get(char, 3) + 1
    image.resize((SIZE, SIZE), Image.LANCZOS).save(OUT / f"{name}.png", optimize=True)


minutes = [f"{m}m" for m in (5, 10, 15, 20, 30, 45)]
for age in [*minutes, *(f"{h}h" for h in range(1, 24)), *(f"{d}d" for d in range(1, 10))]:
    draw(f"age_{age}", age.upper(), WHITE, "#000000")
for age in minutes[:4]:
    draw(f"warm_{age}", age.upper(), GREEN, "#FFFFFF")
draw("age_old", "ZZ", DARK, "#FFFFFF")
