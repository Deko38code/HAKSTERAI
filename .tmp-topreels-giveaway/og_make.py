#!/usr/bin/env python3
"""Render the TopReels giveaway social card (1200x630)."""
import sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter

OUT = sys.argv[1] if len(sys.argv) > 1 else "og-topreels-giveaway.png"
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_R = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"

W, H = 1200, 630
BG = (10, 11, 14)
GOLD = (255, 209, 102)
LIME = (182, 255, 46)
PURP = (139, 92, 246)
DIM = (152, 161, 171)
TXT = (242, 244, 246)

base = Image.new("RGB", (W, H), BG)
glow = Image.new("RGB", (W, H), BG)
g = ImageDraw.Draw(glow)
g.ellipse((-260, -300, 560, 380), fill=(78, 60, 18))
g.ellipse((700, 250, 1560, 980), fill=(44, 30, 78))
glow = glow.filter(ImageFilter.GaussianBlur(140))
img = Image.blend(base, glow, 0.9)

overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
d = ImageDraw.Draw(overlay)

# frame
d.rounded_rectangle((26, 26, W - 26, H - 26), radius=28, outline=(255, 209, 102, 90), width=2)

f_chip = ImageFont.truetype(FONT, 23)
f_brand = ImageFont.truetype(FONT, 58)
f_big = ImageFont.truetype(FONT, 78)
f_sub = ImageFont.truetype(FONT_R, 31)
f_small = ImageFont.truetype(FONT_R, 24)
f_url = ImageFont.truetype(FONT, 27)

# chip
chip_text = "FREE ENTRY  ·  NO PURCHASE NECESSARY"
cw = d.textlength(chip_text, font=f_chip)
d.rounded_rectangle((62, 62, 62 + cw + 44, 112), radius=25, fill=(182, 255, 46, 22), outline=(182, 255, 46, 150), width=2)
d.text((84, 73), chip_text, font=f_chip, fill=LIME)

# brand line
d.text((62, 140), "$TOP$REELS$", font=f_brand, fill=GOLD)

# headline
d.text((62, 228), "WIN A FREE", font=f_big, fill=TXT)
d.text((62, 322), "WEBSITE BUILD", font=f_big, fill=GOLD)

d.text((64, 436), "Worth $999  ·  10 designs  ·  winner picks one", font=f_sub, fill=DIM)

d.text((64, 512), "Entries close Dec 28, 2026  ·  18+  ·  US residents", font=f_small, fill=DIM)
d.text((64, 552), "topreels-3230f40cc3.haksterai.com", font=f_url, fill=GOLD)

# prize tiles, 5 x 2
tile_cols = [(255, 209, 102), (182, 255, 46), (139, 92, 246)]
x0, y0, size, gap, rowgap = 820, 150, 58, 10, 30
for i in range(10):
    r, c = divmod(i, 5)
    x = x0 + c * (size + gap)
    y = y0 + r * (size + gap + rowgap)
    col = tile_cols[i % 3]
    d.rounded_rectangle((x, y, x + size, y + size), radius=14,
                        fill=(col[0], col[1], col[2], 26), outline=(col[0], col[1], col[2], 120), width=2)
    # small gift-rib glyph
    cx, cy = x + size // 2, y + size // 2
    d.line((cx, cy - 12, cx, cy + 14), fill=(col[0], col[1], col[2], 190), width=3)
    d.line((cx - 14, cy - 2, cx + 14, cy - 2), fill=(col[0], col[1], col[2], 190), width=3)

d.text((x0, y0 + 2 * (size + gap + rowgap) + 16), "10 builds reserved", font=f_small, fill=DIM)

img = Image.alpha_composite(img.convert("RGBA"), overlay).convert("RGB")
img.save(OUT, "PNG", optimize=True)
print("wrote", OUT, img.size)
