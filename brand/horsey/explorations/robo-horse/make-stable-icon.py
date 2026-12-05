"""The stable icon as one vector SVG: the horsey head in blue, its mane echoed behind it.

usage: stable_svg.py <out.svg> <dark|beige> <echoes> <step x> <step y> [gap]

Every echo is the mane (with the forelock between the ears) in exact head units, stepped up
and back. Each layer in front is cut out of the ones behind by a square-cornered gap in the
ground colour, so overlaps stay crisp.
"""
import os
import re
import subprocess
import sys
import tempfile

S = os.path.dirname(os.path.abspath(__file__))
out, ground, n, sx, sy = sys.argv[1], sys.argv[2], int(sys.argv[3]), float(sys.argv[4]), float(sys.argv[5])
GAP = float(sys.argv[6]) if len(sys.argv) > 6 else 8
WITH_FORELOCK = os.environ.get("FORELOCK", "0") == "1"

LEAD = "#29c8de"
ECHOES = ["#2fd8bd", "#3ddc97", "#7fe35e", "#b6e63e"]
GROUNDS = {
    "dark": ("#1a1b26", "#0e0f18", "#15161f", {"MANE": "#157f8f", "INK": "#0e1116", "EYE": "#ffffff"}),
    "beige": ("#f6f4f0", "#e8e4dc", "#efece6", {}),
}
top, low, mid, lead_env = GROUNDS[ground]

MANE = ("M1068,225 L1200,225 L1200,300 L1230,300 L1230,722.8 L922,722.8 L922,626 L854,626 L854,536 "
        "L940,536 L940,466 L896,466 L896,376 L982,376 L982,296 L1068,296 Z")
# The whole mane, ears lifted off: the back runs on under the left ear into the forelock.
TOP = "M1200,214 L1388,214 L1472,300 L1200,300 Z"

with tempfile.TemporaryDirectory() as d:
    p = os.path.join(d, "h.svg")
    subprocess.run(["python3", os.path.join(S, "make-robo-horse.py"), p, LEAD, "none", "head"], check=True,
                   env=dict(os.environ, **lead_env))
    head = open(p).read()
inner = re.sub(r"^<svg[^>]*>|</svg>\s*$", "", head.strip())

layers = []
TRAIL = os.environ.get("TRAIL", "")
if TRAIL:
    # A pixel trail built on the mane's own stair rows: each row repeats as blocks one step
    # (PITCH) wide, streaming back from where that row of the mane starts. Blocks sit GAP
    # apart from each other and from the mane, so every edge is a clean square cut.
    PITCH = float(os.environ.get("PITCH", "86"))
    COLS = int(os.environ.get("COLS", "3"))
    THIN = os.environ.get("THIN", "")  # e.g. "3:2,4:3": column 3 keeps every 2nd row, column 4 every 3rd
    keep_every = {int(a): int(b) for a, b in (t.split(":") for t in THIN.split(",") if t)}
    rows = [(225, 296, 1068), (296, 376, 982), (376, 466, 896), (466, 536, 940), (536, 626, 854), (626, 722.8, 922)]
    n, sx, sy = COLS, -PITCH, 0
    for c in range(COLS, 0, -1):
        col = ECHOES[min(c - 1, len(ECHOES) - 1)]
        every = keep_every.get(c, 1)
        rects = ""
        for i, (y0r, y1r, edge) in enumerate(rows):
            if (i + c) % every:
                continue
            x = edge - PITCH * c
            btop = y0r
            # A block tucked under a stair that reaches further back drops one gap, clear of it.
            if i and rows[i - 1][2] < x + PITCH:
                btop += GAP
            rects += f'<rect x="{x:.2f}" y="{btop:.2f}" width="{PITCH - GAP:.2f}" height="{y1r - GAP - btop:.2f}"/>'
        layers.append((f"e{c}", f'<g id="e{c}" fill="{col}">{rects}</g>'))
for k in (range(n, 0, -1) if not TRAIL else []):
    col = ECHOES[k - 1]
    g = (f'<g id="e{k}" transform="translate({k * sx},{k * sy})" fill="{col}">'
         f'<path d="{MANE}"/><path d="{TOP}"/></g>')
    layers.append((f"e{k}", g))

# The head spans x 846..1670 and y 128..841; the echoes or trail extend it up and back.
# Measured after the trail sets n, sx and sy, so its back column stays inside the tile.
x0, y0 = 846 + n * sx, 128 + n * sy
x1, y1 = 1670, 841
side = max(x1 - x0, y1 - y0) / (1 - 2 * 0.11)
cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
vx, vy = cx - side / 2, cy - side / 2
rx = side * 0.225

# The echo keeps only what shows of the leader's mane: its forelock stops at the ears.
EARS = ("M1196,330 L1196,168 C1196,140 1236,128 1258,152 C1300,200 1330,245 1344,302 L1344,330 Z "
        "M1388,214 L1452,140 Q1462,132 1474,134 Q1486,138 1486,152 L1481,292 L1481,304 L1472,304 Z")
defs = ['<mask id="ears" maskUnits="userSpaceOnUse" x="0" y="-400" width="2400" height="1600">'
        f'<rect x="0" y="-400" width="2400" height="1600" fill="#fff"/><path d="{EARS}" fill="#000"/></mask>',
        f'<filter id="gap" x="-20%" y="-20%" width="140%" height="140%">'
        f'<feMorphology in="SourceAlpha" operator="dilate" radius="{GAP}" result="d"/>'
        f'<feFlood flood-color="{mid}"/><feComposite in2="d" operator="in"/></filter>',
        f'<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{top}"/>'
        f'<stop offset="1" stop-color="{low}"/></linearGradient>',
        f'<clipPath id="tile"><rect x="{vx}" y="{vy}" width="{side}" height="{side}" rx="{rx}"/></clipPath>',
        f'<g id="lead">{inner}</g>']
defs += [g for _, g in layers]

body = [f'<rect x="{vx}" y="{vy}" width="{side}" height="{side}" rx="{rx}" fill="url(#bg)"/>', '<g clip-path="url(#tile)">']
ids = [i for i, _ in layers] + ["lead"]
for j, i in enumerate(ids):
    if j:
        body.append(f'<use href="#{i}" filter="url(#gap)"/>')
    body.append(f'<use href="#{i}"/>')
body.append("</g>")

svg = (f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
       f'viewBox="{vx:.2f} {vy:.2f} {side:.2f} {side:.2f}" width="1024" height="1024">'
       f'<defs>{"".join(defs)}</defs>{"".join(body)}</svg>')
open(out, "w").write(svg)
