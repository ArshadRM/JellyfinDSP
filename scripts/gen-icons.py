#!/usr/bin/env python3
"""Generate the JellyfinDSP PWA icons.

Style follows the app: deep navy gradient panel with the amber accent waveform.
Drawn at 4x and down-scaled with LANCZOS so the bar edges stay crisp at 180px.
"""

from PIL import Image, ImageDraw
import math
import os

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "public", "icons")
os.makedirs(OUT, exist_ok=True)

BG_TOP = (13, 15, 26)        # --bg-deep
BG_BOTTOM = (24, 48, 63)     # the #18303f the app gradient ends on
ACCENT = (255, 159, 47)      # --accent
ACCENT_STRONG = (255, 109, 42)  # --accent-strong

SUPERSAMPLE = 4
BARS = 11
BAR_FILL = 0.52   # bar width as a fraction of the step -> clear gaps


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def rounded_panel(size, radius=None):
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)

    for y in range(size):
        t = y / max(1, size - 1)
        draw.line([(0, y), (size, y)], fill=lerp(BG_TOP, BG_BOTTOM, 0.82 * t + 0.10))

    if radius is None:
        radius = int(size * 0.223)

    if radius <= 0:
        # Full bleed, fully opaque. Maskable icons and apple-touch-icons are masked by
        # the OS itself (Android crops 16.7% per side, iOS applies a ~22.4% squircle),
        # so any corner we round ourselves shows through as a transparent sliver under
        # a square launcher mask — and Safari fills transparency with white.
        return layer

    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    img.paste(layer, (0, 0), mask)
    return img


def bar_profile(bars):
    """Symmetric amplitude profile: quiet at the edges, busiest slightly off centre."""
    profile = []
    for i in range(bars):
        x = (i + 0.5) / bars
        bell = math.exp(-((x - 0.5) ** 2) / (2 * 0.20 ** 2))
        ripple = 0.72 + 0.28 * math.sin(x * math.pi * 4.2 + 0.4)
        profile.append(max(0.16, min(1.0, 0.20 + bell * ripple * 0.92)))
    return profile


def draw_waveform(img, size, inset_ratio):
    draw = ImageDraw.Draw(img, "RGBA")

    inset = size * inset_ratio
    area_w = size - 2 * inset
    area_h = size - 2 * inset
    mid_y = inset + area_h / 2
    max_h = area_h * 0.80

    step = area_w / BARS
    bar_w = step * BAR_FILL
    corner = max(1, int(bar_w / 2))
    profile = bar_profile(BARS)

    # Halo pass first, so the glow sits behind every bar and never fills the gaps.
    for i, amp in enumerate(profile):
        h = max_h * amp
        x0 = inset + i * step + (step - bar_w) / 2
        x1 = x0 + bar_w
        pad_x = bar_w * 0.16
        pad_y = h * 0.10 + size * 0.004
        colour = lerp(ACCENT, ACCENT_STRONG, min(1.0, 0.10 + amp * 0.8))
        draw.rounded_rectangle(
            [x0 - pad_x, mid_y - h / 2 - pad_y, x1 + pad_x, mid_y + h / 2 + pad_y],
            radius=corner,
            fill=colour + (34,),
        )

    # Solid bars on top.
    for i, amp in enumerate(profile):
        h = max_h * amp
        x0 = inset + i * step + (step - bar_w) / 2
        x1 = x0 + bar_w
        y0 = mid_y - h / 2
        y1 = mid_y + h / 2
        colour = lerp(ACCENT, ACCENT_STRONG, min(1.0, 0.10 + amp * 0.8))
        draw.rounded_rectangle([x0, y0, x1, y1], radius=corner, fill=colour + (255,))


def render_icon(size, inset_ratio, radius=None):
    hi = size * SUPERSAMPLE
    img = rounded_panel(hi, radius)
    draw_waveform(img, hi, inset_ratio)
    return img.resize((size, size), Image.LANCZOS)


# (file, px, artwork padding, corner radius as a fraction of the canvas; 0 = full bleed)
TARGETS = [
    ("icon-192.png", 192, 0.16, 0.223),
    ("icon-512.png", 512, 0.16, 0.223),
    # Maskable: the launcher applies its own mask, so full bleed + art inside the crop.
    ("icon-maskable-512.png", 512, 0.28, 0),
    ("icon-maskable-192.png", 192, 0.28, 0),
    # iOS home-screen icons: iOS masks them itself, so full bleed as well.
    ("apple-touch-icon.png", 180, 0.18, 0),
    ("apple-touch-icon-ipad.png", 167, 0.18, 0),
    ("apple-touch-icon-ipad-152.png", 152, 0.18, 0),
]

for name, px, inset, radius in TARGETS:
    render_icon(px, inset, radius=int(px * SUPERSAMPLE * radius)).save(os.path.join(OUT, name), "PNG")
    print(f"{name}: {px}x{px}")

# Full-bleed square artwork for Media Session / share cards (no rounded mask).
art = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
draw = ImageDraw.Draw(art)
for y in range(512):
    t = y / 511
    draw.line([(0, y), (512, y)], fill=lerp(BG_TOP, BG_BOTTOM, 0.82 * t + 0.10))
draw_waveform(art, 512, 0.20)
art.save(os.path.join(OUT, "artwork-512.png"), "PNG")
print("artwork-512.png: 512x512 (full bleed)")
