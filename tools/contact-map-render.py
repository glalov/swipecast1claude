import json, math, sys
d = json.load(open(sys.argv[1])); out = sys.argv[2]
W, H, Z = 1200, 800, 15.8   # zoomed out (was 16.4) so names fit in the small map window
def px(lon, lat):
    s = 256 * 2**Z
    return (lon + 180) / 360 * s, (1 - math.log(math.tan(math.radians(lat)) + 1/math.cos(math.radians(lat))) / math.pi) / 2 * s
ways = {}
for e in d["elements"]:
    t = e.get("tags", {}); g = e.get("geometry")
    if g and "highway" in t and t.get("name"): ways.setdefault(t["name"], []).extend((p["lon"], p["lat"]) for p in g)
def fit(n):  # straight line through all points of a Manhattan street: point + direction (in lon/lat px space)
    P = [px(*p) for p in ways[n]]; mx = sum(x for x,_ in P)/len(P); my = sum(y for _,y in P)/len(P)
    sxx = sum((x-mx)**2 for x,_ in P); syy = sum((y-my)**2 for _,y in P); sxy = sum((x-mx)*(y-my) for x,y in P)
    a = 0.5*math.atan2(2*sxy, sxx-syy); return (mx, my), (math.cos(a), math.sin(a))
def cross(a, b):
    (p, u), (q, v) = fit(a), fit(b); den = u[0]*v[1]-u[1]*v[0]
    t = ((q[0]-p[0])*v[1]-(q[1]-p[1])*v[0])/den; return p[0]+t*u[0], p[1]+t*u[1]
# 353 W 48th: 300 block runs 8th Ave -> 9th Ave; odd numbers = north side
a8, a9 = cross("West 48th Street", "8th Avenue"), cross("West 48th Street", "9th Avenue")
f = 0.53; cx, cy = a8[0]+(a9[0]-a8[0])*f, a8[1]+(a9[1]-a8[1])*f
(_, u) = fit("West 48th Street"); nx, ny = u[1], -u[0]
if ny > 0: nx, ny = -nx, -ny
cx, cy = cx + nx*9, cy + ny*9          # into the north-side block
def L(x, y): return x - cx + W/2, y - cy + H/2
def path(g, close=False):
    pts = [L(*px(p["lon"], p["lat"])) for p in g]
    if not any(-50 < x < W+50 and -50 < y < H+50 for x, y in pts): return None
    return "M" + " L".join(f"{round(x)} {round(y)}" for x, y in pts) + ("Z" if close else "")
bld, park, ave, st, minor = [], [], [], [], []
for e in d["elements"]:
    t = e.get("tags", {}); g = e.get("geometry")
    if not g: continue
    p = None
    if "building" in t: p = path(g, True); p and bld.append(p)
    elif t.get("leisure") == "park": p = path(g, True); p and park.append(p)
    elif "highway" in t:
        h = t["highway"]
        tgt = ave if h in ("primary","secondary","tertiary","trunk") else st if h in ("residential","unclassified","living_street") else minor if h == "pedestrian" else None
        if tgt is not None: p = path(g); p and tgt.append(p)
# labels: each sits on its street, in the middle of a block, inside the visible centre of the map
def mid(a, b, c, f=.5):  # point on street a, fraction f of the way from cross street b to c
    p, q = cross(a, b), cross(a, c); return L(p[0]+(q[0]-p[0])*f, p[1]+(q[1]-p[1])*f)
def ang(n):
    _, u = fit(n); g = math.degrees(math.atan2(u[1], u[0]))
    while g > 90: g -= 180
    while g < -90: g += 180
    return g
# Auto-place: every label (rotated box) must sit inside the smallest map window (phone ~320x210, top fade
# eats ~50px), clear of the pin, the "Office" tag (bottom-left) and every other label.
SAFE = (-148, -48, 148, 96)
AVOID = [(-24, -56, 24, 8), (-170, 48, 50, 110)]
def box(x, y, w, h, a):
    r = math.radians(a); c, s_ = abs(math.cos(r)), abs(math.sin(r)); bw, bh = w*c + h*s_, w*s_ + h*c
    return (x-600-bw/2, y-400-bh/2, x-600+bw/2, y-400+bh/2)
def hit(p, q): return not (p[2] < q[0] or q[2] < p[0] or p[3] < q[1] or q[3] < p[1])
def inside(p): return p[0] >= SAFE[0] and p[1] >= SAFE[1] and p[2] <= SAFE[2] and p[3] <= SAFE[3]
def tw(t, fs, ls): return len(t)*(fs*.66+ls) + 6
placed = []; txt = []
def place(t, n, cls, fs, ls):
    (p0, u) = fit(n); g = ang(n)
    best = None
    for k in range(-400, 401, 4):
        x, y = L(p0[0]+u[0]*k, p0[1]+u[1]*k)
        # project onto the visible area: slide along the line, keep the spot closest to the centre that fits
        bx = box(x, y, tw(t, fs, ls), fs+8, g)
        if not inside(bx) or any(hit(bx, a) for a in AVOID + placed): continue
        d = (x-600)**2 + (y-400)**2
        if best is None or d < best[0]: best = (d, x, y, bx)
    if not best: print("NO ROOM", t); return
    _, x, y, bx = best; placed.append(bx); print(t, round(x-600), round(y-400))
    txt.append(f'<text x="{x:.0f}" y="{y:.0f}" transform="rotate({g:.1f} {x:.0f} {y:.0f})" class="{cls}">{t}</text>')
for t, n, cls in [("W 48TH ST","West 48th Street","s"), ("9TH AVE","9th Avenue","a"), ("8TH AVE","8th Avenue","a"),
                  ("W 47TH ST","West 47th Street","s"), ("W 49TH ST","West 49th Street","s")]:
    place(t, n, cls, 12 if cls == "a" else 11, 1.6)
hood = None; HW = tw("HELL’S KITCHEN", 10.5, 2.2)
for gy in range(-44, 92, 4):
    for gx in range(-150, 151, 4):
        bx = (gx-HW/2, gy-9, gx+HW/2, gy+9)
        if inside(bx) and not any(hit(bx, a) for a in AVOID + placed):
            d = gx**2 + gy**2
            if hood is None or d < hood[0]: hood = (d, gx, gy, bx)
if hood is None: raise SystemExit('NO ROOM hood')
_, hx_, hy_, hb_ = hood; placed.append(hb_); hood = (hx_+600, hy_+400); print("HOOD", hx_, hy_)
style = ('<style>text{font-family:-apple-system,"Helvetica Neue",Arial,sans-serif;font-weight:600;letter-spacing:1.6px;text-anchor:middle;dominant-baseline:central;'
         'paint-order:stroke;stroke:#1A1A2E;stroke-width:5px;stroke-linejoin:round}.s{font-size:11px;fill:#7F84AE}.a{font-size:12px;fill:#A3A8CF}'
         '.h{font-size:10.5px;letter-spacing:2.2px;fill:#5E6390;font-weight:700}</style>')
HA = ang('West 48th Street')
svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}">{style}<rect width="{W}" height="{H}" fill="#1A1A2E"/>'
       f'<path d="{" ".join(park)}" fill="#203D39"/><path d="{" ".join(bld)}" fill="#202139" stroke="#202139" stroke-width=".6"/>'
       f'<g fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="{" ".join(minor)}" stroke="#313457" stroke-width="1.2"/>'
       f'<path d="{" ".join(st)}" stroke="#313457" stroke-width="2.6"/><path d="{" ".join(ave)}" stroke="#43476E" stroke-width="5"/></g>'
       + "".join(txt) + f'<text x="{hood[0]:.0f}" y="{hood[1]:.0f}" class="h">HELL’S KITCHEN</text></svg>')
open(out, "w").write(svg); print("ok", len(svg))
