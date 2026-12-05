#!/usr/bin/env python3
"""Renders stable's icon set: two rearing horses, cyan and amber, on a slate
blue tile.

    python3 brand/horsey/exports/stable/make-stable-icon.py

Reads stable.grid (one letter per cell, "." empty) and writes
AppIcon.appiconset/*.png and stable.icns next to this script. Needs
rsvg-convert (brew install librsvg) and iconutil (macOS).

Pixel art stays sharp only at whole-number scales on whole-pixel offsets. The
art is 81 cells wide, so below 128 px a whole-number scale would leave it too
small on the tile; those sizes scale it smoothly instead.
"""
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOP, LOW = "#34405a", "#222b3f"
PALETTE = {
    "c": "#20c3d8", "t": "#148da0", "m": "#21cabc", "g": "#38d394",
    "a": "#ffb347", "o": "#ff9f43", "b": "#c7802a", "y": "#f2b632",
    "k": "#3a424c", "w": "#f4f1eb", "r": "#f4f1eb", "h": "#9aa3b0",
}
# Below this share of the tile, whole-number scaling leaves the art too small.
MIN_FILL = 0.75
SMOOTH_FILL = 0.86
ICONSET = [("icon_16x16.png", 16), ("icon_16x16@2x.png", 32), ("icon_32x32.png", 32),
           ("icon_32x32@2x.png", 64), ("icon_128x128.png", 128), ("icon_128x128@2x.png", 256),
           ("icon_256x256.png", 256), ("icon_256x256@2x.png", 512), ("icon_512x512.png", 512),
           ("icon_512x512@2x.png", 1024)]


def art():
    rows = (HERE / "stable.grid").read_text().splitlines()
    paths = {}
    for y, row in enumerate(rows):
        for x, ch in enumerate(row):
            if ch != ".":
                paths.setdefault(PALETTE[ch], []).append(f"M{x} {y}h1v1h-1z")
    body = "".join(f'<path fill="{c}" d="{"".join(d)}"/>' for c, d in paths.items())
    return body, max(len(r) for r in rows), len(rows)


def tile_box(px):
    """macOS draws the tile in a margin, 824 of 1024 px; at 16 px the tile fills the canvas."""
    if px <= 16:
        return 0, px
    off = round(px * 100 / 1024)
    return off, px - 2 * off


def icon(px, body, w, h):
    off, size = tile_box(px)
    scale = int(size * 0.9 // w)
    crisp = scale * w >= size * MIN_FILL
    if not crisp:
        scale = size * SMOOTH_FILL / w
    x = off + (size - w * scale) / 2
    y = off + (size - h * scale) / 2
    if crisp:
        x, y = round(x), round(y)
    rx = round(size * 0.225)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {px} {px}" width="{px}" height="{px}">'
            f'<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{TOP}"/>'
            f'<stop offset="1" stop-color="{LOW}"/></linearGradient></defs>'
            f'<rect x="{off}" y="{off}" width="{size}" height="{size}" rx="{rx}" fill="url(#g)"/>'
            f'<g transform="translate({x:.3f} {y:.3f}) scale({scale:.5f})" '
            f'shape-rendering="{"crispEdges" if crisp else "geometricPrecision"}">{body}</g></svg>')


def render(svg, px, out):
    subprocess.run(["rsvg-convert", "-w", str(px), "-h", str(px), "-o", str(out)], input=svg.encode(), check=True)


def main():
    body, w, h = art()
    appiconset = HERE / "AppIcon.appiconset"
    for name, px in ICONSET:
        render(icon(px, body, w, h), px, appiconset / name)
    with tempfile.TemporaryDirectory() as tmp:
        iconset = Path(tmp) / "stable.iconset"
        iconset.mkdir()
        for name, _ in ICONSET:
            shutil.copy(appiconset / name, iconset / name)
        subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(HERE / "stable.icns")], check=True)
    print("stable icon set written")


if __name__ == "__main__":
    main()
