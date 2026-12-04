"""Resample the full-body horse onto an even grid: each cell takes its majority colour.

usage: resample-pixel-grid.py <in.svg> <out-prefix> <cell> [<cell> ...]
Scores every grid offset by purity (share of source pixels agreeing with their cell's colour),
keeps the best offset per cell size, and writes <prefix><cell>.svg plus a zoomed PNG.
"""
import subprocess
import sys
from collections import Counter

import numpy as np
from PIL import Image

src, prefix, cells = sys.argv[1], sys.argv[2], [int(c) for c in sys.argv[3:]]
png = prefix + "src.png"
subprocess.run(["rsvg-convert", src, "-o", png], check=True)
im = np.array(Image.open(png).convert("RGBA"))
H, W = im.shape[:2]
# Palette index per source pixel; transparent is 0.
key = (im[..., 0].astype(np.int32) << 16) | (im[..., 1].astype(np.int32) << 8) | im[..., 2]
key[im[..., 3] < 128] = -1
pal = [k for k, _ in Counter(key.ravel().tolist()).most_common() if k != -1]
pal = [k for k in pal if (key == k).sum() > 200]  # drop antialias leftovers, if any
idx = np.zeros((H, W), np.int32)
for i, k in enumerate(pal, 1):
    idx[key == k] = i


# Small features win a cell they only partly cover: eyes, black mane and hooves, trail colours.
WEIGHTS = {0xf4f1eb: 2.2, 0x141617: 1.5, 0x1797ab: 1.25, 0x2cccd1: 1.3, 0x3fc79a: 1.5}
WEIGHT = {i: WEIGHTS.get(k, 1.0) for i, k in enumerate(pal, 1)}


def resample(cell, ox, oy):
    gw, gh = -(-(W + ox) // cell), -(-(H + oy) // cell)
    pad = np.zeros((gh * cell, gw * cell), np.int32)
    pad[oy:oy + H, ox:ox + W] = idx
    blocks = pad.reshape(gh, cell, gw, cell).transpose(0, 2, 1, 3).reshape(gh, gw, cell * cell)
    counts = np.stack([(blocks == i).sum(-1) * WEIGHT.get(i, 1.0) for i in range(len(pal) + 1)], -1)
    grid = counts.argmax(-1)
    agree = np.take_along_axis(np.stack([(blocks == i).sum(-1) for i in range(len(pal) + 1)], -1), grid[..., None], -1)
    return grid, agree.sum() / blocks[..., 0].size / (cell * cell)


for cell in cells:
    best = max(((resample(cell, ox, oy), ox, oy) for ox in range(0, cell, 2) for oy in range(0, cell, 2)),
               key=lambda r: r[0][1])
    (grid, purity), ox, oy = best
    # Despeckle: a filled cell touching at most one same-colour neighbour (edge-wise) takes its
    # neighbours' majority colour. At these sizes no real feature is a single cell.
    for _ in range(3):
        g = np.pad(grid, 1)
        nb = np.stack([g[:-2, 1:-1], g[2:, 1:-1], g[1:-1, :-2], g[1:-1, 2:]], -1)
        same = (nb == grid[..., None]).sum(-1)
        # Floating trail squares (every other neighbour empty) are real features: keep them.
        floating = ((nb == 0) | (nb == grid[..., None])).all(-1)
        fix = (same <= 1) & ~floating & (grid != 0)
        if not fix.any():
            break
        maj = np.apply_along_axis(lambda v: np.bincount(v, minlength=len(pal) + 1).argmax(), -1, nb)
        grid = np.where(fix, maj, grid)
    gh, gw = grid.shape
    # Small free-standing squares in the source land on the grid as clean blocks of their own
    # size, instead of whatever L-shape the cells they straddle came out as.
    import re
    svg = open(src).read()
    for fill, d in re.findall(r'fill="#(\w+)" fill-rule="evenodd" d="([^"]+)"', svg):
        ci = pal.index(int(fill, 16)) + 1 if int(fill, 16) in pal else None
        for sub in re.findall(r"M[^MZ]+Z", d):
            xy = [tuple(map(int, t)) for t in re.findall(r"(\d+) (\d+)", sub)]
            if len(xy) != 4 or ci is None or fill not in ("3fc79a", "2cccd1"):
                continue
            x0, y0 = min(p[0] for p in xy), min(p[1] for p in xy)
            x1, y1 = max(p[0] for p in xy), max(p[1] for p in xy)
            if (x1 - x0) * (y1 - y0) > 1500:
                continue
            cx0, cy0 = (x0 + ox) // cell, (y0 + oy) // cell
            cx1, cy1 = -(-(x1 + ox) // cell), -(-(y1 + oy) // cell)
            box = grid[cy0:cy1, cx0:cx1]
            box[box == ci] = 0
            bw, bh = max(1, round((x1 - x0) / cell)), max(1, round((y1 - y0) / cell))
            sx, sy = round((x0 + ox) / cell), round((y0 + oy) / cell)
            grid[sy:sy + bh, sx:sx + bw] = ci
    body = ""
    for i, k in enumerate(pal, 1):
        d = ""
        for y in range(gh):
            x = 0
            while x < gw:
                if grid[y, x] != i:
                    x += 1
                    continue
                s = x
                while x < gw and grid[y, x] == i:
                    x += 1
                d += f"M{s} {y}h{x - s}v1H{s}Z"
        if d:
            body += f'<path fill="#{k:06x}" d="{d}"/>'
    open(f"{prefix}{cell}.svg", "w").write(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {gw} {gh}" shape-rendering="crispEdges">{body}</svg>')
    print(f"cell {cell}: {gw}x{gh}, offset {ox},{oy}, purity {purity:.4f}")
