"""Snap the pixel horse to an exact half-cell grid without losing any feature.

Every distinct edge coordinate keeps its order: near-duplicates (slivers, <= MERGE units apart)
merge into one grid line, and each gap becomes a whole number of half-cells. Mapping every
path coordinate through that table keeps every shape, hole and step, now on integer lines.

usage: snap_order.py <in.svg> <out.svg>
"""
import re
import sys

src, out = sys.argv[1:3]
MERGE, HALF = 6, 13.2
# Gaps the rounding gets wrong, keyed by the original coordinate that ends them. The neck's
# bottom staircase steps evenly in the original, so its 894 -> 913 step is one cell like the rest.
FORCE = {"y": {913: 2}}
s = open(src).read()
paths = re.findall(r'<path id="(\w+)" fill="(#\w+)" fill-rule="evenodd" d="([^"]+)"/>', s)


def fix_groups(values):
    v = sorted(set(values))
    groups = [[v[0]]]
    for c in v[1:]:
        if c - groups[-1][-1] <= MERGE:
            groups[-1].append(c)
        else:
            groups.append([c])
    return groups


def build(values, axis):
    lut, idx, prev = {}, 0, None
    force = FORCE.get(axis, {})
    for g in fix_groups(values):
        rep = sum(g) / len(g)
        if prev is not None:
            forced = [force[c] for c in g if c in force]
            idx += forced[0] if forced else max(1, round((rep - prev) / HALF))
        for c in g:
            lut[c] = idx
        prev = rep
    return lut


pts = [(int(x), int(y)) for _, _, d in paths for x, y in re.findall(r"[ML](\d+) (\d+)", d)]
lx, ly = build([p[0] for p in pts], "x"), build([p[1] for p in pts], "y")
W, H = max(lx.values()), max(ly.values())
body = ""
for name, fill, d in paths:
    nd = re.sub(r"([ML])(\d+) (\d+)", lambda m: f"{m[1]}{lx[int(m[2])]} {ly[int(m[3])]}", d)
    body += f'<path id="{name}" fill="{fill}" fill-rule="evenodd" d="{nd}"/>'
open(out, "w").write(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" '
                     f'shape-rendering="crispEdges">{body}</svg>')
print(f"{W} x {H} half-cells")
print("x lines on odd half-cells:", sum(1 for v in set(lx.values()) if v % 2), "of", len(set(lx.values())))
print("y lines on odd half-cells:", sum(1 for v in set(ly.values()) if v % 2), "of", len(set(ly.values())))
