"""Swipe-through test (diagnostic, Dec 2026): a first visit on a throttled line, the visitor taps Skip every
1.5 s once the page is up, 11 times. For each new front card: how long its photo stayed blank."""
import asyncio, sys
from playwright.async_api import async_playwright
BLOCK = ["**/functions/v1/track-view*", "**/functions/v1/media-health*", "**/connect.facebook.net/**",
         "**/googletagmanager.com/**", "**/google-analytics.com/**", "**/googleads.g.doubleclick.net/**"]
FRONT = "() => { const c=[...document.querySelectorAll('.s-card')].find(e=>e.querySelector('.s-card-info')); const im=c&&c.querySelector('img'); return im?{src:(im.currentSrc||im.getAttribute('src')||'').split('/').pop(), ok:im.complete&&im.naturalWidth>0}:null; }"

async def throttle(ctx, page, mbps, lat, cpu):
    cdp = await ctx.new_cdp_session(page)
    await cdp.send("Network.enable")
    await cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": lat, "downloadThroughput": mbps * 125000, "uploadThroughput": 125000, "connectionType": "cellular4g"})
    if cpu > 1:
        await cdp.send("Emulation.setCPUThrottlingRate", {"rate": cpu})

async def run(p, base, name, vw, vh, dpr, mobile, ua, mbps, lat, cpu, dwell=1500, warm=False):
    b = await p.chromium.launch(channel="chrome")
    ctx = await b.new_context(viewport={"width": vw, "height": vh}, device_scale_factor=dpr, is_mobile=mobile, has_touch=mobile, user_agent=ua)
    for pat in BLOCK:
        await ctx.route(pat, lambda r: r.abort())
    if warm:   # an earlier visit on the same slow line, then today's visit (app.js and what loaded then come from cache)
        w = await ctx.new_page(); await throttle(ctx, w, mbps, lat, cpu)
        await w.goto(base + "/", wait_until="commit", timeout=90000)
        await w.wait_for_function("() => window.__CS_REACT_MOUNTED", timeout=90000, polling=200)
        await w.wait_for_timeout(20000); await w.close()
        name += " RETURN VISIT"
    page = await ctx.new_page()
    cdp = await ctx.new_cdp_session(page)
    await cdp.send("Network.enable")
    await cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": lat, "downloadThroughput": mbps * 125000, "uploadThroughput": 125000, "connectionType": "cellular4g"})
    if cpu > 1:
        await cdp.send("Emulation.setCPUThrottlingRate", {"rate": cpu})
    t0 = asyncio.get_event_loop().time()
    await page.goto(base + "/", wait_until="commit", timeout=90000)
    await page.wait_for_function("() => !document.getElementById('cs-intro') && document.querySelector('button[title=Pass]')", timeout=90000, polling=100)
    up = round((asyncio.get_event_loop().time() - t0) * 1000)
    first = await page.evaluate(FRONT); t1 = asyncio.get_event_loop().time()
    while not (first and first["ok"]) and asyncio.get_event_loop().time() - t1 < 20:
        await page.wait_for_timeout(50); first = await page.evaluate(FRONT)
    fb = round((asyncio.get_event_loop().time() - t1) * 1000)
    name += f" (first card {first and first['src']} blank {fb} ms after the page showed)"
    await page.wait_for_timeout(1500)
    rows = []
    for i in range(11):
        await page.click("button[title=Pass]", timeout=10000)
        await page.wait_for_timeout(280)
        t = asyncio.get_event_loop().time(); f = None
        while True:
            f = await page.evaluate(FRONT)
            if f and f["ok"]: break
            if asyncio.get_event_loop().time() - t > 20: break
            await page.wait_for_timeout(50)
        blank = round((asyncio.get_event_loop().time() - t) * 1000)
        rows.append((f and f["src"], blank))
        await page.wait_for_timeout(max(0, dwell - blank))
    blanks = [r[1] for r in rows]
    print(f"\n===== {name} {base} ({mbps} Mbit/s) page up {up} ms =====")
    print(f"  cards {len(rows)}  blank>1s {sum(x>1000 for x in blanks)}  blank>5s {sum(x>5000 for x in blanks)}  worst {max(blanks)} ms  total blank {sum(blanks)} ms")
    print("  " + "  ".join(f"{s}:{w}" for s, w in rows))
    await b.close()

async def main():
    android = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36"
    win = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
    async with async_playwright() as p:
        for base in sys.argv[1:]:
            await run(p, base, "android phone 2 Mbit", 411, 716, 1.75, True, android, 2, 150, 4, 1500, True)
            await run(p, base, "windows desktop 2 Mbit", 1920, 959, 1, False, win, 2, 100, 1, 1500, True)
            await run(p, base, "android phone 1 Mbit 250ms", 411, 716, 1.75, True, android, 1, 250, 4, 2000)
asyncio.run(main())
