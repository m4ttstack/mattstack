"""brand2/stable.html: stable icon options from the pixel head, echoes stepping back like flock's icon."""
import re
import sys
from pathlib import Path

if len(sys.argv) != 2:
    sys.exit("usage: make-stable-options.py <output dir>")
MARK = Path(__file__).resolve().parents[2] / "logos" / "horsey-mark-32.svg"
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
HEAD = {"#20c3d8", "#4a5460", "#3a424c", "#f4f1eb"}

cells = {}
for col, d in re.findall(r'fill="(#\w+)" d="([^"]+)"', MARK.read_text()):
    if col not in HEAD:
        continue
    for x, y, w in re.findall(r'M(\d+) (\d+)h(\d+)', d):
        for i in range(int(w)):
            cells[(int(x) + i, int(y))] = col


def runs(pts, color, dx, dy):
    out = []
    for (x, y) in sorted(pts, key=lambda p: (p[1], p[0])):
        out.append(f'<rect x="{x + dx}" y="{y + dy}" width="1" height="1" fill="{color}"/>')
    return "".join(out)


def icon(tile, top, low, echoes, step, mane=None):
    """echoes: colours from the back to the one just behind the head; step: (dx, dy) per echo."""
    pts = list(cells)
    n = len(echoes)
    xs = [x for x, _ in pts] + [x - n * step[0] for x, _ in pts]
    ys = [y for _, y in pts] + [y - n * step[1] for _, y in pts]
    x0, x1, y0, y1 = min(xs), max(xs) + 1, min(ys), max(ys) + 1
    w, h = x1 - x0, y1 - y0
    tile_size, off = 824, 100
    scale = min(int(tile_size * 0.82 / w), int(tile_size * 0.82 / h))
    tx = off + (tile_size - w * scale) // 2 - x0 * scale
    ty = off + (tile_size - h * scale) // 2 - y0 * scale
    body = ""
    for k, c in enumerate(echoes):
        back = n - k
        body += runs(pts, c, -back * step[0], -back * step[1])
    front = "".join(f'<rect x="{x}" y="{y}" width="1" height="1" fill="{mane if (mane and c == "#4a5460") else c}"/>'
                    for (x, y), c in sorted(cells.items(), key=lambda p: (p[0][1], p[0][0])))
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">'
            f'<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{top}"/><stop offset="1" stop-color="{low}"/></linearGradient></defs>'
            f'<rect x="{off}" y="{off}" width="{tile_size}" height="{tile_size}" rx="185" fill="url(#g)"/>'
            f'<g transform="translate({tx} {ty}) scale({scale})" shape-rendering="crispEdges">{body}{front}</g></svg>')


GREENS = ["#7fe35e", "#3ddc97", "#21cabc"]
DARK = ("#1a1b26", "#0e0f18")
BEIGE = ("#f6f4f0", "#e8e4dc")
OPTS = {
    "s1": ("A · dark tile, greens stepping back and up", icon("dark", *DARK, GREENS, (3, 1))),
    "s2": ("B · beige tile, greens stepping back and up", icon("beige", *BEIGE, GREENS, (3, 1))),
    "s3": ("C · dark tile, greens stepping straight back", icon("dark", *DARK, GREENS, (3, 0))),
    "s4": ("D · dark tile, cyan shades stepping back (one colour family)", icon("dark", *DARK, ["#0f5f6b", "#148da0", "#1aa9bd"], (3, 1))),
    "s5": ("E · beige tile, cyan shades stepping back", icon("beige", *BEIGE, ["#a8e6ef", "#6fd6e5", "#38cadf"], (3, 1))),
}
for k, (_, svg) in OPTS.items():
    (OUT / f"stable-{k}.svg").write_text(svg)

figs = "".join(f'<figure><img src="stable-{k}.svg" width="256"><figcaption>{label}</figcaption>'
               f'<div class="small"><img src="stable-{k}.svg" width="64"><img src="stable-{k}.svg" width="32"><img src="stable-{k}.svg" width="16"></div></figure>'
               for k, (label, _) in OPTS.items())
dock = "".join(f'<img src="stable-{k}.svg" width="72">' for k in OPTS)
(OUT / "stable.html").write_text(f'''<!doctype html><html><head><meta charset="utf-8"><title>stable icon</title><style>
body{{margin:0;padding:28px;font:13px ui-monospace,Menlo,monospace;color:#555a63;background:#fafafa}}
h1{{font-size:18px;color:#22262c;margin:0 0 6px}} h2{{font-size:14px;color:#22262c;margin:28px 0 12px}} p{{margin:0 0 18px;max-width:900px}}
.row{{display:flex;gap:28px;flex-wrap:wrap;align-items:flex-start}}
figure{{margin:0;display:flex;flex-direction:column;gap:8px;width:256px}}
.small{{display:flex;gap:12px;align-items:flex-end}}
img{{image-rendering:pixelated;display:block}}
.desk{{display:flex;gap:6px;padding:12px 18px;border-radius:16px;align-items:flex-end}}
.desk.light{{background:linear-gradient(135deg,#dfe7f2,#c8d6ea)}} .desk.dark{{background:linear-gradient(135deg,#1b2333,#0d111a)}}
</style></head><body>
<h1>stable icon from the pixel horse</h1>
<p>Same recipe as today's stable icon (the head with copies stepping back behind it, like a herd), drawn from the 32 px pixel head. The streaks are left off the front head; the copies carry the motion.</p>
<div class="row">{figs}</div>
<h2>Today's stable icon, and the horsey app icon, for comparison</h2>
<div class="row"><img src="today-stable.png" width="256"><img src="real/horsey-app-icon-256.png" width="256"></div>
<h2>In a Dock with the horsey app icon (left)</h2>
<div class="row"><div class="desk light"><img src="real/horsey-app-icon-128.png" width="72">{dock}</div><div class="desk dark"><img src="real/horsey-app-icon-128.png" width="72">{dock}</div></div>
</body></html>''')
print("ok")
