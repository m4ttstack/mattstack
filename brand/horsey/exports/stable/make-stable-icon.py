#!/usr/bin/env python3
"""Renders stable's icon set: flock's recipe in pixels, the horsey head with
copies stepping back behind it in darkening cyans, on a dark tile.

    python3 brand/horsey/exports/stable/make-stable-icon.py

Writes AppIcon.appiconset/*.png and stable.icns next to this script. Needs
rsvg-convert (brew install librsvg) and iconutil (macOS). Pixel art stays
sharp only at whole-number scales on whole-pixel offsets, so every size names
its own head, copies and scale.
"""
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOGOS = HERE.parent.parent / "logos"
TOP, LOW = "#1a1b26", "#0e0f18"
# Back to front: the copy furthest behind is darkest.
COPIES = ["#0f5f6b", "#148da0", "#1aa9bd"]
# The head only: the streaks and sparkles stay off, the copies carry the motion.
HEAD = {"#20c3d8", "#4a5460", "#3a424c", "#f4f1eb"}

# px: (mark, copies behind the head, step per copy (right, down), scale)
SIZES = {
    1024: ("horsey-mark-32.svg", 3, (3, 1), 20),
    512: ("horsey-mark-32.svg", 3, (3, 1), 10),
    256: ("horsey-mark-32.svg", 3, (3, 1), 5),
    128: ("horsey-mark-32.svg", 3, (3, 1), 2),
    64: ("horsey-mark-32.svg", 3, (3, 1), 1),
    32: ("horsey-mark-16.svg", 3, (2, 1), 1),
    16: ("horsey-mark-16.svg", 1, (2, 1), 1),
}
ICONSET = [("icon_16x16.png", 16), ("icon_16x16@2x.png", 32), ("icon_32x32.png", 32),
           ("icon_32x32@2x.png", 64), ("icon_128x128.png", 128), ("icon_128x128@2x.png", 256),
           ("icon_256x256.png", 256), ("icon_256x256@2x.png", 512), ("icon_512x512.png", 512),
           ("icon_512x512@2x.png", 1024)]


def head_cells(mark):
    cells = {}
    for col, d in re.findall(r'fill="(#\w+)" d="([^"]+)"', (LOGOS / mark).read_text()):
        if col in HEAD:
            for x, y, w in re.findall(r'M(\d+) (\d+)h(\d+)', d):
                for i in range(int(w)):
                    cells[(int(x) + i, int(y))] = col
    return cells


def tile_box(px):
    """macOS draws the tile in a margin, 824 of 1024 px; at 16 px the tile fills the canvas."""
    if px <= 16:
        return 0, px
    off = round(px * 100 / 1024)
    return off, px - 2 * off


def icon(px):
    mark, n, (dx, dy), scale = SIZES[px]
    cells = head_cells(mark)
    colors = COPIES[-n:]
    xs = [x - k * dx for x, _ in cells for k in range(n + 1)]
    ys = [y - k * dy for _, y in cells for k in range(n + 1)]
    x0, y0 = min(xs), min(ys)
    w, h = max(xs) + 1 - x0, max(ys) + 1 - y0
    off, size = tile_box(px)
    if w * scale > size or h * scale > size:
        raise SystemExit(f"{px} px: art {w * scale}x{h * scale} does not fit the {size} px tile")
    tx = off + (size - w * scale) // 2 - x0 * scale
    ty = off + (size - h * scale) // 2 - y0 * scale
    rects = []
    for k, color in enumerate(colors):
        back = n - k
        rects += [f'<rect x="{x - back * dx}" y="{y - back * dy}" width="1" height="1" fill="{color}"/>' for x, y in cells]
    rects += [f'<rect x="{x}" y="{y}" width="1" height="1" fill="{c}"/>' for (x, y), c in cells.items()]
    rx = round(size * 0.225)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {px} {px}" width="{px}" height="{px}">'
            f'<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{TOP}"/>'
            f'<stop offset="1" stop-color="{LOW}"/></linearGradient></defs>'
            f'<rect x="{off}" y="{off}" width="{size}" height="{size}" rx="{rx}" fill="url(#g)"/>'
            f'<g transform="translate({tx} {ty}) scale({scale})" shape-rendering="crispEdges">{"".join(rects)}</g></svg>')


def render(svg, px, out):
    subprocess.run(["rsvg-convert", "-w", str(px), "-h", str(px), "-o", str(out)], input=svg.encode(), check=True)


def main():
    appiconset = HERE / "AppIcon.appiconset"
    for name, px in ICONSET:
        render(icon(px), px, appiconset / name)
    with tempfile.TemporaryDirectory() as tmp:
        iconset = Path(tmp) / "stable.iconset"
        iconset.mkdir()
        for name, _ in ICONSET:
            shutil.copy(appiconset / name, iconset / name)
        subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(HERE / "stable.icns")], check=True)
    print("stable icon set written")


if __name__ == "__main__":
    main()
