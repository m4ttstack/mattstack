"""Hand-built robo-horse in the 4x reference's coordinates (2108 x 1468)."""
import os
import sys

G = sys.argv[2] if len(sys.argv) > 2 else "#ff7a1a"
K, W = os.environ.get("INK", "#0e1116"), os.environ.get("EYE", "#f4f2ee")
MANE = os.environ.get("MANE", K)
parts = []


def add(tag, **a):
    attrs = " ".join(f'{k.replace("_", "-")}="{v}"' for k, v in a.items())
    parts.append(f"<{tag} {attrs}/>")


def path(d, fill):
    add("path", d=" ".join(d.split()), fill=fill)


def poly(pts, fill, r=0):
    d = "M" + " L".join(f"{x},{y}" for x, y in pts) + " Z"
    if r:
        add("path", d=d, fill=fill, stroke=fill, stroke_width=r, stroke_linejoin="round")
    else:
        path(d, fill)


def circle(cx, cy, r, fill):
    add("circle", cx=cx, cy=cy, r=r, fill=fill)


def rect(x, y, w, h, fill, rx=0):
    add("rect", x=x, y=y, width=w, height=h, rx=rx, fill=fill)


# Tail.
path("""M474,635 L677,635 L792,750 L792,766 L586,766 Q561,767 559,792 L545,876 L458,876 L458,965
     L320,965 L320,766 L395,766 L395,686 L474,686 Z""", K)

VARIANT = os.environ.get("VARIANT", "collar-14")
COLLAR_GAP = (int(VARIANT.split("-")[1]) if "-" in VARIANT else 20) if VARIANT.startswith("collar") else None
# With the neck gap, the mane's last step ends level with the gap's top edge at the back.
_n = [float(v) for v in os.environ.get("NECK", "1000,736,1343,854").split(",")]
COLLAR_LOW = ((_n[0], _n[1]), (_n[2], _n[3]))


def _neck_cos():
    import math
    (ax, ay), (bx, by) = COLLAR_LOW
    return (bx - ax) / math.hypot(bx - ax, by - ay)


MANE_BOTTOM = round(COLLAR_LOW[0][1] - _neck_cos() * COLLAR_GAP, 1) if COLLAR_GAP else 706

# Mane: pixel steps, the neck covers their right ends.
path(f"""M1068,225 L1200,225 L1200,300 L1230,300 L1230,{MANE_BOTTOM} L922,{MANE_BOTTOM} L922,626 L854,626 L854,536 L940,536 L940,466
     L896,466 L896,376 L982,376 L982,296 L1068,296 Z""", MANE)

# Body and neck.
path("""M785,736 L1000,736 C1030,600 1060,470 1100,395 C1130,345 1170,312 1222,300 L1330,300
     L1343,640 L1343,872 L1360,892 L1312,1002 L1250,1004 L1102,1030 L850,1030 L640,1048 C618,1010 609,980 609,950
     C609,840 680,740 785,736 Z""", G)

# Belly band and the raised front leg (far side of the chest).
rect(812, 1005, 290, 83, K)
poly([(1343, 872), (1535, 970), (1462, 1070), (1255, 1006), (1280, 992)], K)
add("path", d="M1522,1032 L1470,1168", fill="none", stroke=G, stroke_width=132, stroke_linecap="round")
poly([(1394, 1150), (1528, 1194), (1480, 1304), (1340, 1246)], K, r=14)

# Near hind leg: hip joint, outlined shin, heel knob, foot, hoof.
HIP = (744, 1032)
circle(*HIP, 110, K)
path("M634,1045 L595,1140 L600,1272 L686,1272 L709,1200 L795,1103 L760,1060 Z", K)
circle(*HIP, 75, G)
path("""M690,1050 L629,1140 L600,1200 L647,1272 L657,1230 Q663,1204 676,1186 L745,1104 L800,1060 Z""", G)
circle(590, 1190, 50, G)
poly([(541, 1200), (668, 1200), (647, 1272), (686, 1272), (672, 1330), (510, 1330)], G)
path("M503,1314 L700,1314 Q708,1314 710,1322 L736,1418 L474,1418 L494,1322 Q496,1314 503,1314 Z", K)
circle(*HIP, 36, K)

# Near front leg: shoulder joint, bar, knee disc, outlined shin, foot, hoof.
SHOULDER, KNEE = (1174, 968), (1118, 1240)
circle(*SHOULDER, 110, K)
rect(1064, 968, 48, 230, K)
circle(*SHOULDER, 75, G)
poly([(1099, 968), (1250, 968), (1236, 1010), (1197, 1172), (1099, 1172)], G)
circle(*KNEE, 74, G)
poly([(1118, 1240), (1118, 1166), (1197, 1172), (1250, 1330), (1118, 1330)], G)
poly([(1158, 1172), (1196, 1172), (1232, 1276), (1194, 1276)], K)
path("M1108,1314 L1278,1314 Q1286,1314 1288,1322 L1316,1418 L1092,1418 L1092,1330 Q1092,1314 1108,1314 Z", K)
circle(*SHOULDER, 37, K)
circle(*KNEE, 34, K)

# Head.
HEAD_D = """M1212,298 L1474,298 L1481,292 Q1483,306 1503,311 C1532,320 1557,346 1569,380 L1612,515
     C1622,546 1668,566 1670,612 C1671,640 1655,700 1632,716 Q1620,726 1600,726 L1530,726
     Q1500,725 1470,700 C1450,680 1430,655 1400,645 C1380,638 1360,632 1335,630 L1200,600 L1150,420 Z"""
path(HEAD_D, G)

# Ears and the forelock between them.
poly([(1300, 214), (1388, 214), (1472, 300), (1300, 300)], MANE)
path("M1196,330 L1196,168 C1196,140 1236,128 1258,152 C1300,200 1330,245 1344,302 L1344,330 Z", G)
FORELOCK_TIP_R = float(os.environ.get("FORELOCK_TIP_R", "10"))


def forelock_tip(r):
    """Green rounding off the forelock's sharp bottom tip, where it meets the right ear and the head."""
    import math
    # The visible slant is the right ear's inner edge, (1388,214) to (1472,304), which is steeper than
    # the forelock's own, so the round is fitted to it and to the forelock's bottom at y=300.
    c = (1388 + 86 * 84 / 90, 300)
    n = math.hypot(84, 90)
    e1 = (-84 / n, -90 / n)
    e2 = (-1.0, 0.0)  # along its bottom edge
    half = math.acos(e1[0] * e2[0] + e1[1] * e2[1]) / 2
    t = r / math.tan(half)
    t1 = (c[0] + e1[0] * t, c[1] + e1[1] * t)
    t2 = (c[0] + e2[0] * t, c[1] + e2[1] * t)
    f = lambda q: f"{round(q[0], 2)},{round(q[1], 2)}"
    # The corner runs a little past the tip into the green, so no black survives at the point.
    return f"M{f(t1)} L{c[0] + 6},{c[1] - 1} L{c[0] + 4},{c[1] + 2} L{f(t2)} A{r},{r} 0 0 0 {f(t1)} Z"


if FORELOCK_TIP_R > 0:
    path(forelock_tip(FORELOCK_TIP_R), G)
path("M1388,214 L1452,140 Q1462,132 1474,134 Q1486,138 1486,152 L1481,292 L1481,304 L1472,304 Z", G)

CHEEK_THROAT = """M1178,422 C1140,480 1130,560 1200,620 C1240,646 1257,652 1258,690 L1266,800
     Q1270,830 1290,838 L1343,838 L1343,631 C1300,620 1240,606 1205,580 C1168,548 1172,480 1178,422 Z"""

# Visor and eyes.
parts.append(f'<clipPath id="face"><path d="{" ".join(HEAD_D.split())}"/></clipPath>')
add("path", d="M1373,378 L1720,378 L1720,536 L1373,536 A79,79 0 0 1 1373,378 Z", fill=K, clip_path="url(#face)")
rect(1373, 425, 36, 61, W, rx=11)
rect(1496, 425, 36, 61, W, rx=11)


def jaw_line(width):
    """The jaw's underside continued into the neck, as a sliver that tapers to a point.

    Its top edge starts where the jaw meets the throat (1343,631) on the jaw curve's own
    tangent, so the head's outline runs on into it with no step. Its bottom edge is that top
    edge moved toward the neck by `width` at the throat, narrowing to nothing at the tip.
    """
    import math
    p0, p1, p2, p3 = (1343, 631), (1285, 624), (1240, 598), (1226, 548)

    def left_normal(a, b):
        dx, dy = b[0] - a[0], b[1] - a[1]
        n = math.hypot(dx, dy)
        return dy / n, -dx / n

    def shift(pt, nrm, k):
        return round(pt[0] + nrm[0] * k, 1), round(pt[1] + nrm[1] * k, 1)

    l0 = shift(p0, left_normal(p0, p1), width)
    l1 = shift(p1, left_normal(p0, p2), width)
    l2 = shift(p2, left_normal(p1, p3), width * 0.45)
    f = lambda q: f"{q[0]},{q[1]}"
    return (f"M1352,637 L{f(p0)} C{f(p1)} {f(p2)} {f(p3)} C{f(l2)} {f(l1)} {f(l0)} L1352,{l0[1]} Z")





def collar_offset(gap):
    import math
    (ax, ay), (bx, by) = COLLAR_LOW
    n = math.hypot(bx - ax, by - ay)
    d = ((bx - ax) / n, (by - ay) / n)
    up = (d[1] * gap, -d[0] * gap)
    return d, up


def collar_band(gap):
    """The cut between neck and body, run past both outlines so no sliver survives."""
    (ax, ay), (bx, by) = COLLAR_LOW
    d, up = collar_offset(gap)
    e = 20
    # At the back the gap's top edge stops level with the mane's last step, so it never bites it.
    pts = [(ax - d[0] * e, ay - d[1] * e), (bx + d[0] * e, by + d[1] * e),
           (bx + d[0] * e + up[0], by + d[1] * e + up[1]), (ax + up[0], ay + up[1]),
           (ax - d[0] * e, ay + up[1])]
    return " ".join(f"{round(x, 1)},{round(y, 1)}" for x, y in pts)



NECK_FILLET = float(os.environ.get("NECK_FILLET", "18"))


def neck_fillet(gap):
    """Rounds the neck's front-bottom corner, where its front edge meets the gap, like the nose."""
    import math
    (ax, ay), (bx, by) = COLLAR_LOW
    d, up = collar_offset(gap)
    # The gap's top edge, followed to the neck's front edge (x = 1343).
    px, py = ax + up[0], ay + up[1]
    cy = py + (1343 - px) * d[1] / d[0]
    c = (1343, cy)
    e1 = (0, -1)
    e2 = (-d[0], -d[1])
    theta = math.acos(e1[0] * e2[0] + e1[1] * e2[1])
    t = NECK_FILLET / math.tan(theta / 2)
    t1 = (c[0] + e1[0] * t, c[1] + e1[1] * t)
    t2 = (c[0] + e2[0] * t, c[1] + e2[1] * t)
    f = lambda q: f"{round(q[0], 1)},{round(q[1], 1)}"
    # Run the cut a little past the corner on both edges so no sliver survives.
    o = (c[0] + 6, c[1] + 6)
    return (f"M{f(t1)} A{NECK_FILLET},{NECK_FILLET} 0 0 1 {f(t2)} L{f((t2[0], t2[1] + 8))} "
            f"L{f(o)} L{f((t1[0] + 6, t1[1]))} Z")


# Cheek line, throat and nostrils: ink marks, or cut-outs that let the background show.
cuts = []
CHEEK = "M1176,430 C1148,492 1150,560 1196,600 C1232,630 1290,630 1350,638"
SWOOP = ("M1180,432 C1152,490 1150,560 1196,604 C1236,640 1300,640 1350,642 L1350,628 "
         "C1300,622 1240,612 1208,584 C1178,555 1172,490 1180,432 Z")
if VARIANT == "current":
    path(CHEEK_THROAT, K)
    rect(1553, 614, 24, 52, K, rx=12)
    rect(1604, 614, 24, 52, K, rx=12)
elif VARIANT == "lighter":
    add("path", d="M1176,430 C1148,492 1150,560 1196,600 C1236,632 1328,626 1328,668 L1328,830",
        fill="none", stroke=K, stroke_width=26, stroke_linecap="round")
    rect(1556, 621, 18, 38, K, rx=9)
    rect(1607, 621, 18, 38, K, rx=9)
elif VARIANT == "cutout":
    cuts.append(f'<path d="{CHEEK}" fill="none" stroke="black" stroke-width="22" stroke-linecap="round"/>')
    cuts.append('<rect x="1556" y="621" width="18" height="38" rx="9" fill="black"/>')
    cuts.append('<rect x="1607" y="621" width="18" height="38" rx="9" fill="black"/>')
elif VARIANT == "gap":
    cuts.append(f'<path d="{SWOOP}" fill="black"/>')
    cuts.append('<circle cx="1565" cy="640" r="11" fill="black"/>')
    cuts.append('<circle cx="1616" cy="640" r="11" fill="black"/>')
elif VARIANT in ("jaw", "jawthin", "jawink") or VARIANT.startswith("jaw-"):
    cuts.append('<circle cx="1565" cy="640" r="10" fill="black"/>')
    cuts.append('<circle cx="1616" cy="640" r="10" fill="black"/>')
    d = jaw_line(int(VARIANT.split("-")[1]) if VARIANT.startswith("jaw-") else (10 if VARIANT != "jawthin" else 7))
    if VARIANT == "jawink":
        path(d, K)
    else:
        cuts.append(f'<path d="{d}" fill="black"/>')
elif VARIANT.startswith("collar"):
    # The neck parts from the body along the line joining its two existing corners: where the
    # neck's back edge meets the horse's back (1000,736) and where its front edge meets the
    # raised leg (1343,872). The gap sits above that line, so the body keeps its outline.
    gap = int(VARIANT.split("-")[1]) if "-" in VARIANT else 20
    cuts.append(f'<polygon points="{collar_band(gap)}" fill="black"/>')
    cuts.append(f'<path d="{neck_fillet(gap)}" fill="black"/>')
    if COLLAR_LOW[1][1] > 872:
        # A steep gap reaches the raised leg's top corner: the leg stays whole on the full horse.
        leg = "1343,872 1535,970 1462,1070 1255,1006 1280,992"
        if sys.argv[4:5] == ["head"]:
            # The floating head has no leg: fill the neck's corner where the leg overlapped it.
            parts.append(f'<rect x="1290" y="860" width="53" height="100" fill="{G}"/>')
        else:
            cuts.append(f'<polygon points="{leg}" fill="white"/>')
    if os.environ.get("NOSTRILS", "0") != "0":
        cuts.append('<circle cx="1565" cy="640" r="10" fill="black"/>')
        cuts.append('<circle cx="1616" cy="640" r="10" fill="black"/>')
elif VARIANT == "minimal":
    cuts.append('<circle cx="1565" cy="640" r="10" fill="black"/>')
    cuts.append('<circle cx="1616" cy="640" r="10" fill="black"/>')

HEAD_ONLY = len(sys.argv) > 4 and sys.argv[4] == "head"
FLOAT = HEAD_ONLY and VARIANT.startswith("collar")
TILE = FLOAT and os.environ.get("TILE") == "1"
# The tile: a square around the head with about 11% clear on each side, corners rounded 22.5%.
VIEW = ((738, -29, 1050, 1050) if TILE else (812, 43, 900, 900) if FLOAT
        else (826, 104, 880, 672) if HEAD_ONLY else (296, 107, 1423, 1338))
x, y, w, h = VIEW
bg = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] != "none" else None
rx = f' rx="{w * 0.225}"' if TILE else ""
back = f'<rect x="{x}" y="{y}" width="{w}" height="{h}"{rx} fill="{bg}"/>' if bg else ""
body = "".join(parts)
cut = 724
if FLOAT:
    # Keep only the head-and-neck piece: everything above the collar gap.
    _, up = collar_offset(gap)
    (ax, ay), (bx, by) = COLLAR_LOW
    ux, uy, vx, vy = ax + up[0], ay + up[1], bx + up[0], by + up[1]
    keep = (f'<polygon points="846,{y} {x + w},{y} {x + w},{vy} {vx},{vy} {ux},{uy} 846,{uy} 846,{y}" fill="white"/>')
elif HEAD_ONLY:
    keep = f'<polygon points="{x},{y} {x + w},{y} {x + w},{y + h} 1000,{y + h} 1000,{cut} {x},{cut}" fill="white"/>'
else:
    keep = f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="white"/>'
if cuts or HEAD_ONLY:
    body = (f'<mask id="m" maskUnits="userSpaceOnUse" x="{x}" y="{y}" width="{w}" height="{h}">'
            f'{keep}{"".join(cuts)}</mask><g mask="url(#m)">{body}</g>')
open(sys.argv[1], "w").write(
    f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{x} {y} {w} {h}" width="{w // 4}" height="{h // 4}">'
    + back + body + "</svg>\n")
