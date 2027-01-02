"""
Draws the squares in #status that say how long ago a thread was used, into assets/emojis.
Teto uploads them by itself when they change. Needs Windows, for the Consolas font.

age_*:  white, for threads whose Copilot isn't running, and for anything older
warm_*: green, while it's still running
"""
import pathlib

from PIL import Image, ImageDraw, ImageFont

OUT = pathlib.Path(__file__).resolve().parent.parent / "assets" / "emojis"
FONT = "C:/Windows/Fonts/consolab.ttf"
SIZE = 128
SCALE = 8
# Discord draws them only 18 pixels wide on a PC. Without this, the strokes are too thin there.
STROKE = SCALE
WHITE, GREEN, DARK = "#FFFFFF", "#1F8B4C", "#4E5058"


def draw(name: str, label: str, font: ImageFont.FreeTypeFont, square: str, text: str) -> None:
    full = SIZE * SCALE
    image = Image.new("RGBA", (full, full))
    pen = ImageDraw.Draw(image)
    pen.rounded_rectangle((2 * SCALE, 2 * SCALE, full - 2 * SCALE, full - 2 * SCALE), radius=26 * SCALE, fill=square)
    # Every character is equally wide, so this lines up the same way in all of them.
    _, top, _, bottom = pen.textbbox((0, 0), "0", font=font)
    pen.text(((full - pen.textlength(label, font=font)) / 2, (full - top - bottom) / 2), label, font=font, fill=text, stroke_width=STROKE, stroke_fill=text)
    image.resize((SIZE, SIZE), Image.LANCZOS).save(OUT / f"{name}.png", optimize=True)


def largest_font(labels: list[str]) -> ImageFont.FreeTypeFont:
    """One size for all of them, so they look alike: the largest at which the widest still fits."""
    size = SIZE * SCALE
    while max(ImageFont.truetype(FONT, size).getlength(label) for label in labels) > 96 * SCALE:
        size -= SCALE // 2
    return ImageFont.truetype(FONT, size)


minutes = [f"{m}m" for m in (5, 10, 15, 20, 30, 45)]
ages = [*minutes, *(f"{h}h" for h in range(1, 24)), *(f"{d}d" for d in range(1, 10))]
font = largest_font(ages)
for label in ages:
    draw(f"age_{label}", label, font, WHITE, "#000000")
for label in minutes[:4]:
    draw(f"warm_{label}", label, font, GREEN, "#FFFFFF")
draw("age_old", "zz", font, DARK, "#FFFFFF")
