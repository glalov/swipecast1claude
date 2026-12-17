import json, math, sys
d = json.load(open(sys.argv[1])); out = sys.argv[2]
W, H, Z = 1200, 800, 16.4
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
LBL = [  # (text, street, from, to, avenue?, fraction)  one label per street, clear of the pin
 ("W 48TH ST", "West 48th Street", "9th Avenue", "10th Avenue", 0, .5),
 ("W 47TH ST", "West 47th Street", "8th Avenue", "9th Avenue", 0, .42),
 ("W 49TH ST", "West 49th Street", "8th Avenue", "7th Avenue", 0, .4),
 ("W 46TH ST", "West 46th Street", "8th Avenue", "9th Avenue", 0, .35),
 ("9TH AVE", "9th Avenue", "West 46th Street", "West 47th Street", 1, .5),
 ("8TH AVE", "8th Avenue", "West 48th Street", "West 49th Street", 1, .5),
]
txt = []
for t, n, b, c, av, fr in LBL:
    try: x, y = mid(n, b, c, fr)
    except KeyError as k: print("missing", k); continue
    print(t, round(x-600), round(y-400)); txt.append(f'<text x="{x:.0f}" y="{y:.0f}" transform="rotate({ang(n):.1f} {x:.0f} {y:.0f})" class="{"a" if av else "s"}">{t}</text>')
hb = [cross(a, b) for a in ("West 47th Street","West 48th Street") for b in ("9th Avenue","10th Avenue")]
hood = L(sum(p[0] for p in hb)/4, sum(p[1] for p in hb)/4)
style = ('<style>text{font-family:-apple-system,"Helvetica Neue",Arial,sans-serif;font-weight:600;letter-spacing:1.6px;text-anchor:middle;dominant-baseline:central;'
         'paint-order:stroke;stroke:#1A1A2E;stroke-width:5px;stroke-linejoin:round}.s{font-size:11px;fill:#7F84AE}.a{font-size:12px;fill:#A3A8CF}'
         '.h{font-size:12px;letter-spacing:4px;fill:#5E6390;font-weight:700}</style>')
HA = ang('West 48th Street')
svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}">{style}<rect width="{W}" height="{H}" fill="#1A1A2E"/>'
       f'<path d="{" ".join(park)}" fill="#203D39"/><path d="{" ".join(bld)}" fill="#202139" stroke="#202139" stroke-width=".6"/>'
       f'<g fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="{" ".join(minor)}" stroke="#313457" stroke-width="1.2"/>'
       f'<path d="{" ".join(st)}" stroke="#313457" stroke-width="2.6"/><path d="{" ".join(ave)}" stroke="#43476E" stroke-width="5"/></g>'
       + "".join(txt) + f'<text x="{hood[0]:.0f}" y="{hood[1]:.0f}" class="h" transform="rotate({HA:.1f} {hood[0]:.0f} {hood[1]:.0f})">HELL’S KITCHEN</text></svg>')
open(out, "w").write(svg); print("ok", len(svg))
