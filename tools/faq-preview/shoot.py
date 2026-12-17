# Temporary preview (2026-12-17): screenshots of the directory Q&A sections from a local build.
# Branch-only; removed before merge.
import sys, os
from playwright.sync_api import sync_playwright
BASE = sys.argv[1]; OUT = sys.argv[2]; os.makedirs(OUT, exist_ok=True)
PAGES = [("agency", "/agency-directory"), ("casting", "/casting-directory"), ("school", "/school-directory")]
SIZES = [("desktop", 1440, 900, 1), ("phone", 390, 844, 3)]
def settle(pg):
    pg.wait_for_timeout(6000)
    pg.add_style_tag(content=".cs-asst,.asst-launch,[class*='assist-launch'],[class*='launcher']{display:none!important}")
with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome")
    for size, w, h, dpr in SIZES:
        ctx = b.new_context(viewport={"width": w, "height": h}, device_scale_factor=dpr)
        for name, path in PAGES:
            pg = ctx.new_page(); pg.goto(BASE + path, wait_until="networkidle", timeout=90000); settle(pg)
            sec = pg.locator(".agdx-qa").first
            sec.scroll_into_view_if_needed(); pg.wait_for_timeout(1200)
            sec.screenshot(path=f"{OUT}/{name}-{size}.png")
            pg.locator(".agdx-qa details>summary").first.click(); pg.wait_for_timeout(1400)
            sec.screenshot(path=f"{OUT}/{name}-{size}-open.png")
            pg.close()
        pg = ctx.new_page(); pg.goto(BASE + "/", wait_until="networkidle", timeout=90000); settle(pg)
        sec = pg.locator("section.hfaq-rv").first; sec.scroll_into_view_if_needed(); pg.wait_for_timeout(2500)
        sec.screenshot(path=f"{OUT}/home-{size}.png"); pg.close(); ctx.close()
    b.close()
