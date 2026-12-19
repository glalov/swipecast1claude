"""Return visit, banner played from the video cache (sw-video.js): how fast the cache answers Safari's range
requests, and whether the banner freezes. usage: swdiag.py LABEL=BASEURL ... (env ENGINES)"""
import asyncio, os, sys, time
from playwright.async_api import async_playwright
BLOCK = ["**/functions/v1/**", "**/connect.facebook.net/**", "**/googletagmanager.com/**", "**/google-analytics.com/**"]
PROBE = r"""() => {
  const v = window.__csMoonVid; const res = performance.getEntriesByType('resource').filter(r => /\.mp4/.test(r.name));
  const ban = res.filter(r => /assets\/banner/.test(r.name));
  return {freezes: v ? (v.__csFreezes||0) : null, ct: v ? Math.round(v.currentTime*100)/100 : null, paused: v ? v.paused : null, rs: v ? v.readyState : null,
    src: v ? (v.getAttribute('src')||'').split('/').pop() : null, waits: window.__swW||0,
    ban: ban.map(r => [Math.round(r.startTime), Math.round(r.responseStart - r.requestStart), Math.round(r.responseEnd - r.startTime), r.workerStart > 0]),
    allmp4: res.length, sw: !!(navigator.serviceWorker && navigator.serviceWorker.controller)};
}"""
async def visit(ctx, base, n):
    page = await ctx.new_page()
    await page.add_init_script("window.__swW=0;document.addEventListener('waiting',()=>{window.__swW++},true);")
    for pat in BLOCK: await page.route(pat, lambda r: r.abort())
    await page.goto(base + "/", wait_until="load", timeout=60000)
    await page.wait_for_timeout(n)
    o = await page.evaluate(PROBE); await page.close(); return o
async def main():
    targets = [a.split("=", 1) for a in sys.argv[1:]]
    engines = os.environ.get("ENGINES", "webkit,chromium").split(",")
    async with async_playwright() as p:
        for engine in engines:
            for label, base in targets:
                for rep in range(int(os.environ.get("REPS", "3"))):
                    try:
                        if engine == "chromium":
                            b = await p.chromium.launch(channel="chrome", args=["--autoplay-policy=no-user-gesture-required"])
                            ctx = await b.new_context(viewport={"width": 393, "height": 760}, device_scale_factor=2.75, is_mobile=True, has_touch=True)
                        else:
                            b = await p.webkit.launch(); ctx = await b.new_context(**p.devices["iPhone 13"])
                        first = await visit(ctx, base, 22000)   # fast line, idle -> page hands the clips to the cache
                        await asyncio.sleep(8)                   # let the cache finish saving
                        again = await visit(ctx, base, 15000)    # return visit: banner from the cache
                        print(f"{engine:8} {label:5} rep{rep}  first: sw={first['sw']} src={first['src']} freezes={first['freezes']}")
                        print(f"{'':15}  return: sw={again['sw']} src={again['src']} ct={again['ct']} paused={again['paused']} rs={again['rs']} freezes={again['freezes']} waiting={again['waits']}")
                        print(f"{'':15}  banner requests (start, wait for first byte, total ms, via cache): {again['ban'][:12]}")
                        await b.close()
                    except Exception as ex:
                        print(engine, label, rep, "FAILED", ex)
asyncio.run(main())
