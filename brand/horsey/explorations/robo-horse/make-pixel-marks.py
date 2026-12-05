"""The horsey pixel marks, built from the grid-snapped pixel horse.

usage: make-pixel-marks.py <horsey-pixel-grid.svg> <out dir> [mane widths for the head alone, e.g. 3,5]

Writes, per variant, a bare mark and one on the beige tile:
  full        the horse with its speed-line trail, for large uses
  head-<m>    the head alone for small sizes: cyan, eyes, visor, and the black mane kept to <m>
              half-cells behind the head's left edge in each row; the trail is dropped
"""
import os
import subprocess
import sys
import tempfile

from PIL import Image

src, out = sys.argv[1:3]
manes = [int(m) for m in (sys.argv[3] if len(sys.argv) > 3 else "3,5").split(",")]
os.makedirs(out, exist_ok=True)

TILE, CLEAR, RADIUS = "#f4f2ee", 0.11, 0.225
COLORS = {(0x0f, 0x13, 0x17): "#0f1317", (0x20, 0xc3, 0xd8): "#20c3d8",
          (0x21, 0xca, 0xbc): "#21cabc", (0x38, 0xd3, 0x94): "#38d394",
          (0xf4, 0xf1, 0xeb): "#f4f1eb"}
BLACK, CYAN, EYE = "#0f1317", "#20c3d8", "#f4f1eb"

vb = open(src).read().split('viewBox="')[1].split('"')[0].split()
W, H = int(vb[2]), int(vb[3])
with tempfile.TemporaryDirectory() as d:
    subprocess.run(["rsvg-convert", "-w", str(W * 8), "-h", str(H * 8), src, "-o", f"{d}/g.png"], check=True)
    big = Image.open(f"{d}/g.png").convert("RGBA")
rgba = big.tobytes()
cells = {}
for y in range(H):
    for x in range(W):
        i = ((y * 8 + 4) * big.width + x * 8 + 4) * 4
        r, g, b, a = rgba[i:i + 4]
        if a > 128:
            cells[(x, y)] = min(COLORS, key=lambda k: sum((c - p) ** 2 for c, p in zip((r, g, b), k)))
cells = {k: COLORS[v] for k, v in cells.items()}


def head(m):
    rows = {}
    for (x, y), c in cells.items():
        if c == CYAN:
            rows[y] = min(rows.get(y, W), x)
    # Rows above the face (the mane between the ears) take the face edge of the first face row.
    top = min(rows)
    keep = {}
    for (x, y), c in cells.items():
        if c in (CYAN, EYE):
            keep[(x, y)] = c
        elif c == BLACK:
            edge = rows.get(y, rows[top])
            if x >= edge - m:
                keep[(x, y)] = c
    return keep


def svg(cs, tile):
    xs = [x for x, _ in cs]
    ys = [y for _, y in cs]
    x0, x1, y0, y1 = min(xs), max(xs) + 1, min(ys), max(ys) + 1
    runs = {}
    for y in range(y0, y1):
        x = x0
        while x < x1:
            c = cs.get((x, y))
            if not c:
                x += 1
                continue
            s = x
            while cs.get((x, y)) == c:
                x += 1
            runs.setdefault(c, []).append(f"M{s} {y}h{x - s}v1h{s - x}z")
    body = "".join(f'<path fill="{c}" d="{"".join(r)}"/>' for c, r in runs.items())
    w, h = x1 - x0, y1 - y0
    if not tile:
        return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{x0} {y0} {w} {h}" '
                f'shape-rendering="crispEdges">{body}</svg>')
    side = max(w, h) / (1 - 2 * CLEAR)
    vx, vy = x0 + w / 2 - side / 2, y0 + h / 2 - side / 2
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vx:.3f} {vy:.3f} {side:.3f} {side:.3f}">'
            f'<rect x="{vx:.3f}" y="{vy:.3f}" width="{side:.3f}" height="{side:.3f}" rx="{side * RADIUS:.3f}" fill="{TILE}"/>'
            f'<g shape-rendering="crispEdges">{body}</g></svg>')


variants = {"full": cells, **{f"head-{m}": head(m) for m in manes}}
for name, cs in variants.items():
    open(f"{out}/horsey-pixel-{name}.svg", "w").write(svg(cs, False))
    open(f"{out}/horsey-pixel-{name}-tile.svg", "w").write(svg(cs, True))
print("wrote", ", ".join(variants))
