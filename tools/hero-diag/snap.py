"""Capture what React renders at the top of the homepage for a signed-out first visit, at several widths.
Diagnostic only (hero-diag branch, never merged).  usage: snap.py BASEURL OUTDIR"""
import asyncio, json, os, sys
from playwright.async_api import async_playwright

BASE, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)
BLOCK = ["**/functions/v1/track-view*", "**/functions/v1/media-health*", "**/connect.facebook.net/**",
         "**/googletagmanager.com/**", "**/google-analytics.com/**", "**/googleads.g.doubleclick.net/**"]
INIT = r"""
(() => {
  const R = window.__snap = {};
  const grab = (tag) => {
    const top = document.querySelector('.site-top');
    const main = document.querySelector('main') || document.querySelector('#root');
    const st = document.querySelector('.app > style');
    const boxes = [];
    const add = (sel) => document.querySelectorAll(sel).forEach((e, i) => { const r = e.getBoundingClientRect(); boxes.push([sel + '#' + i, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]); });
    ['.site-top', '.marquee-stripe', '.featured-class-stripe', 'nav.nav', 'main', 'main > *', 'h1', '.fci-veil'].forEach(add);
    R[tag] = {t: Math.round(performance.now()), top: top ? top.outerHTML : null,
      main0: main ? Array.from(main.children).slice(0, 2).map(c => c.outerHTML) : null,
      css: st ? st.textContent : null, boxes, htmlClass: document.documentElement.className, bodyClass: document.body.className,
      bodyStyle: document.body.getAttribute('style'), sy: scrollY, docH: document.documentElement.scrollHeight};
  };
  const mo = new MutationObserver(() => {
    const r = document.getElementById('root');
    if (r && r.childElementCount && !R.mount) { mo.disconnect(); grab('mount'); }
  });
  mo.observe(document, {subtree: true, childList: true});
  window.__grab = grab;
})();
"""
WIDTHS = [(360, 740, True), (390, 844, True), (430, 932, True), (768, 1024, True), (1024, 768, False), (1280, 800, False), (1440, 900, False), (1920, 1080, False)]

async def one(p, w, h, mob):
    b = await p.chromium.launch(channel="chrome", args=["--autoplay-policy=no-user-gesture-required"])
    kw = dict(viewport={"width": w, "height": h}, device_scale_factor=2 if mob else 1, is_mobile=mob, has_touch=mob)
    if mob:
        kw["user_agent"] = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    ctx = await b.new_context(**kw)
    for pat in BLOCK:
        await ctx.route(pat, lambda r: r.abort())
    await ctx.add_init_script(INIT)
    page = await ctx.new_page()
    await page.goto(BASE + "/", wait_until="commit", timeout=60000)
    await page.wait_for_function("() => window.__snap && window.__snap.mount", timeout=60000)
    await page.screenshot(path=f"{OUT}/w{w}-mount.png")
    await page.wait_for_function("() => window.__CS_INTRO_DONE === true", timeout=60000)
    await page.wait_for_timeout(300)
    await page.evaluate("() => window.__grab('fell')")
    await page.screenshot(path=f"{OUT}/w{w}-fell.png")
    await page.wait_for_timeout(6000)
    await page.evaluate("() => window.__grab('steady')")
    await page.screenshot(path=f"{OUT}/w{w}-steady.png")
    o = await page.evaluate("() => window.__snap")
    json.dump(o, open(f"{OUT}/w{w}.json", "w"))
    print(w, {k: (v["t"], v["boxes"][:6]) for k, v in o.items()})
    await b.close()

async def main():
    async with async_playwright() as p:
        for w, h, mob in WIDTHS:
            try:
                await one(p, w, h, mob)
            except Exception as ex:
                print("FAILED", w, ex)
asyncio.run(main())
