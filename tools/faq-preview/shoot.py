# Temporary preview (2026-12-17): screenshots of the directory Q&A sections from a local build.
# Branch-only; removed before merge.
import sys, os
from playwright.sync_api import sync_playwright
BASE = sys.argv[1]; OUT = sys.argv[2]; os.makedirs(OUT, exist_ok=True)
PAGES = [("agency", "/agency-directory"), ("casting", "/casting-directory"), ("school", "/school-directory")]
SIZES = [("desktop", 1440, 900, 1), ("phone", 390, 844, 3)]
def settle_fixed(pg):
    pg.evaluate("""()=>{for(const el of document.querySelectorAll('body *')){const p=getComputedStyle(el).position;if(p==='fixed'||p==='sticky')el.style.setProperty('visibility','hidden','important');}}""")
def shot(pg, sec, path, w):
    bb = pg.evaluate("e=>{const r=e.getBoundingClientRect();return {y:r.top+window.scrollY,h:r.height}}", sec.element_handle())
    pg.screenshot(path=path, full_page=True, animations="disabled", clip={"x":0,"y":max(0,bb["y"]-60),"width":w,"height":bb["h"]+120})
def settle(pg):
    pg.wait_for_timeout(6000)
    pg.evaluate("""()=>{for(const el of document.querySelectorAll('body *')){const p=getComputedStyle(el).position;if(p==='fixed'||p==='sticky')el.style.setProperty('visibility','hidden','important');}}""")
with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome")
    for size, w, h, dpr in SIZES:
        ctx = b.new_context(viewport={"width": w, "height": h}, device_scale_factor=dpr)
        for name, path in PAGES:
            pg = ctx.new_page(); pg.goto(BASE + path, wait_until="networkidle", timeout=90000); settle(pg)
            sec = pg.locator(".agdx-qa").first
            sec.scroll_into_view_if_needed(); pg.wait_for_timeout(1200); settle_fixed(pg)
            shot(pg, sec, f"{OUT}/{name}-{size}.png", w)
            pg.locator(".agdx-qa details>summary").first.click(); pg.wait_for_timeout(1400); settle_fixed(pg)
            shot(pg, sec, f"{OUT}/{name}-{size}-open.png", w)
            pg.close()
        pg = ctx.new_page(); pg.goto(BASE + "/", wait_until="networkidle", timeout=90000); settle(pg)
        sec = pg.locator("section.hfaq-rv").first; sec.scroll_into_view_if_needed(); pg.wait_for_timeout(2500); settle_fixed(pg)
        shot(pg, sec, f"{OUT}/home-{size}.png", w); pg.close(); ctx.close()
    b.close()
