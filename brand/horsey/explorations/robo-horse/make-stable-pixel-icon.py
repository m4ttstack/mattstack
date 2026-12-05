"""stable icon, pixel art: the horsey head on a 30-pixel grid, its mane streaming back as speed lines.

usage: pixel_icon.py <out.svg> <dark|beige> [variant]
"""
import os
import subprocess
import sys
import tempfile

from PIL import Image

S = os.path.dirname(os.path.abspath(__file__))
out, ground = sys.argv[1], sys.argv[2]
variant = sys.argv[3] if len(sys.argv) > 3 else "a"
N = 30

LEAD = "#29c8de"
TEAL, GREEN, LIME = "#2fd8bd", "#3ddc97", "#7fe35e"
if ground == "dark":
    TOP, LOW, MANE, EYE = "#1a1b26", "#0e0f18", "#157f8f", "#ffffff"
    VISOR = "#0e1116"
else:
    TOP, LOW, MANE, EYE = "#f6f4f0", "#e8e4dc", "#0e1116", "#f4f2ee"
    VISOR = "#0e1116"

with tempfile.TemporaryDirectory() as d:
    svg, png = os.path.join(d, "h.svg"), os.path.join(d, "h.png")
    subprocess.run(["python3", os.path.join(S, "make-robo-horse.py"), svg, LEAD, "none", "head"], check=True)
    subprocess.run(["rsvg-convert", "-w", str(N * 8), svg, "-o", png], check=True)
    im = Image.open(png).convert("RGBA").resize((N, N), Image.BOX)

PAL = {"B": (41, 200, 222), "K": (14, 17, 22), "W": (244, 242, 238)}
grid = {}
for y in range(N):
    for x in range(N):
        r, g, b, a = im.getpixel((x, y))
        if a >= 128:
            grid[(x, y)] = min(PAL, key=lambda k: sum((c - p) ** 2 for c, p in zip((r, g, b), PAL[k])))

# Mane pixels are the K pixels left of the head; the visor is the K run inside the face.
face_left = {y: min(x for (x, yy), v in grid.items() if yy == y and v == "B") for y in range(N)
             if any(yy == y and v == "B" for (x, yy), v in grid.items())}
# The visor is the black that touches the eyes; every other black pixel is mane.
visor, todo = set(), [p for p, v in grid.items() if v == "W"]
while todo:
    x, y = todo.pop()
    for q in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
        if grid.get(q) == "K" and q not in visor and q[0] >= face_left.get(q[1], N):
            visor.add(q)
            todo.append(q)
cells = {}
for (x, y), v in grid.items():
    if v == "K":
        cells[(x, y)] = VISOR if (x, y) in visor else MANE
    elif v == "W":
        cells[(x, y)] = EYE
    else:
        cells[(x, y)] = LEAD

# Speed lines: each mane row streams back from its left end. Per row, from the head outwards:
# mane-coloured run, teal run, green run, then an optional dust pixel further back.
mane_rows = sorted({y for (x, y), c in cells.items() if c == MANE})
left = {y: min(x for (x, yy), c in cells.items() if yy == y and c == MANE) for y in mane_rows}
# One entry per mane row, top to bottom: (mane run, teal run, green run, dust gap); None leaves
# the row bare so the lines read apart, the way speed lines do.
PATTERNS = {
    "a": [(2, 3, 2, 2), None, (4, 3, 3, 3), None, (3, 4, 3, 0), None, (6, 4, 3, 2), None,
          (4, 3, 3, 3), None, (5, 4, 2, 0), None, (3, 3, 2, 2), None, (2, 2, 2, 0), None, (1, 2, 1, 0), None],
    "b": [(2, 3, 2, 2), (2, 3, 2, 0), None, (4, 4, 3, 3), (4, 4, 3, 0), None, (6, 4, 3, 2), (6, 4, 3, 0), None,
          (4, 3, 3, 3), (4, 3, 3, 0), None, (3, 3, 2, 2), (3, 3, 2, 0), None, (1, 2, 2, 0), (1, 2, 2, 0), None],
}[variant]
for i, y in enumerate(mane_rows):
    pat = PATTERNS[min(i, len(PATTERNS) - 1)]
    if pat is None:
        continue
    k, t, g, dust = pat
    x = left[y] - 1
    for col, n in ((MANE, k), (TEAL, t), (GREEN, g)):
        for _ in range(n):
            cells[(x, y)] = col
            x -= 1
    if dust:
        cells[(x - dust, y)] = GREEN

xs = [x for x, _ in cells]
ys = [y for _, y in cells]
x0, x1, y0, y1 = min(xs), max(xs) + 1, min(ys), max(ys) + 1
side = max(x1 - x0, y1 - y0) / (1 - 2 * 0.12)
vx, vy = (x0 + x1) / 2 - side / 2, (y0 + y1) / 2 - side / 2
rx = side * 0.225

runs = []
for y in range(y0, y1):
    x = x0
    while x < x1:
        c = cells.get((x, y))
        if not c:
            x += 1
            continue
        start = x
        while cells.get((x, y)) == c:
            x += 1
        runs.append(f'<rect x="{start}" y="{y}" width="{x - start}" height="1" fill="{c}"/>')

svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vx:.3f} {vy:.3f} {side:.3f} {side:.3f}" '
       f'width="1024" height="1024" shape-rendering="crispEdges">'
       f'<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{TOP}"/>'
       f'<stop offset="1" stop-color="{LOW}"/></linearGradient></defs>'
       f'<rect x="{vx:.3f}" y="{vy:.3f}" width="{side:.3f}" height="{side:.3f}" rx="{rx:.3f}" fill="url(#bg)" shape-rendering="geometricPrecision"/>'
       f'{"".join(runs)}</svg>')
open(out, "w").write(svg)
