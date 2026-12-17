# Temporary (2026-12-17): checks the three card samples on /casting-directory fit their boxes on phones.
# Branch-only; removed before merge.
import sys, os, json
from playwright.sync_api import sync_playwright
OUT = sys.argv[1]; os.makedirs(OUT, exist_ok=True)
TARGETS = [("live", "https://www.castslate.com"), ("fix", "http://127.0.0.1:8000")]
SIZES = [("w320", 320, 640), ("w375", 375, 740), ("w390", 390, 844), ("w414", 414, 896), ("w430", 430, 932), ("desk", 1440, 900)]
BLOCK = ["**/functions/v1/track-view*", "**/googletagmanager.com/**", "**/google-analytics.com/**", "**/connect.facebook.net/**", "**/facebook.com/tr*"]
MEASURE = """()=>{const out={vw:innerWidth,sw:document.documentElement.scrollWidth,cards:[]};
for(const s of document.querySelectorAll('.cdx-sample')){const c=s.closest('.agd-card');const r=s.getBoundingClientRect(),q=c.getBoundingClientRect();
const inner=s.firstElementChild?s.firstElementChild.getBoundingClientRect():null;
out.cards.push({sample:[Math.round(r.left),Math.round(r.right),Math.round(r.height)],box:[Math.round(q.left),Math.round(q.right)],drawn:inner?[Math.round(inner.left),Math.round(inner.right)]:null,fits:r.right<=q.right+0.5&&(!inner||inner.right<=q.right+0.5)});}
return out;}"""
res = {}
with sync_playwright() as p:
    engines = [("webkit", p.webkit.launch()), ("chrome", p.chromium.launch(channel="chrome"))]
    for eng, b in engines:
        for tname, base in TARGETS:
            for sname, w, h in SIZES:
                mobile = sname != "desk"
                opts = dict(viewport={"width": w, "height": h}, device_scale_factor=3 if mobile else 1, has_touch=mobile)
                if mobile and eng == "webkit":
                    opts["is_mobile"] = True
                    opts["user_agent"] = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
                ctx = b.new_context(**opts)
                for pat in BLOCK: ctx.route(pat, lambda r: r.abort())
                pg = ctx.new_page()
                key = f"{eng}-{tname}-{sname}"
                try:
                    pg.goto(base + "/casting-directory", wait_until="load", timeout=90000)
                    pg.wait_for_selector(".cdx-sample", timeout=60000)
                    pg.wait_for_timeout(2500)
                    pg.locator(".cdx-sample").nth(2).scroll_into_view_if_needed()
                    pg.wait_for_timeout(3000)
                    m = pg.evaluate(MEASURE); res[key] = m
                    pg.evaluate("()=>{for(const el of document.querySelectorAll('body *')){const p=getComputedStyle(el).position;if(p==='fixed'||p==='sticky')el.style.setProperty('visibility','hidden','important');}}")
                    grid = pg.locator(".agd-trust").filter(has=pg.locator(".cdx-sample")).first
                    bb = grid.bounding_box()
                    if mobile:
                        c = pg.locator(".cdx-sizecard").nth(2); c.scroll_into_view_if_needed(); pg.wait_for_timeout(600)
                        cb = c.bounding_box()
                        pg.screenshot(path=f"{OUT}/{key}.png", clip={"x": 0, "y": max(0, cb["y"] - 20), "width": w, "height": cb["height"] + 40})
                    else:
                        pg.screenshot(path=f"{OUT}/{key}.png", clip={"x": 0, "y": max(0, bb["y"] - 20), "width": w, "height": bb["height"] + 40})
                except Exception as e:
                    res[key] = {"error": str(e)[:300]}
                ctx.close()
        b.close()
json.dump(res, open(f"{OUT}/result.json", "w"), indent=1)
for k, v in res.items():
    print(k, "ERROR " + v["error"] if "error" in v else f"vw={v['vw']} sw={v['sw']} " + " ".join(("OK" if c["fits"] else "OVER") + str(c["sample"]) + "/" + str(c["box"]) + "/drawn" + str(c["drawn"]) for c in v["cards"]))
