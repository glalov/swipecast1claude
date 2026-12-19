"""Throttled first-visit photo timing for the homepage (diagnostic, Dec 2026).
For every photo that comes on screen: how long it stayed blank (same rule as the
media-health report: on screen >= 40x40 px until loaded), its size and when its
download started and ended. Prints a table per run."""
import asyncio, json, sys
from playwright.async_api import async_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "https://www.castslate.com"
BLOCK = ["**/functions/v1/track-view*", "**/functions/v1/media-health*", "**/connect.facebook.net/**",
         "**/googletagmanager.com/**", "**/google-analytics.com/**", "**/googleads.g.doubleclick.net/**"]
INIT = r"""
(() => {
  const T = () => performance.now();
  const rec = window.__pd = new Map();
  const io = new IntersectionObserver(es => es.forEach(e => {
    const r = e.boundingClientRect; e.target.__in = e.isIntersecting && r.width >= 40 && r.height >= 40; }));
  const seen = new WeakSet();
  setInterval(() => {
    for (const im of document.images) {
      const s = im.currentSrc || im.src || '';
      if (!s || /\.svg|^data:/.test(s)) continue;
      if (!seen.has(im)) { seen.add(im); io.observe(im); }
      let p = rec.get(im);
      if (p && p.src !== s) { p.replaced = true; rec.delete(im); rec.set({}, p); p = null; }
      if (!p) { if (!im.__in || document.hidden) continue; p = {src: s, first: T(), done: null, cls: im.className || im.parentElement && im.parentElement.className || ''}; rec.set(im, p); }
      if (p.done === null && im.complete && im.naturalWidth > 0) p.done = T();
      p.el = im;
    }
  }, 100);
  const info = im => { if (!im) return {};
    const r = im.getBoundingClientRect(); let fixed = false, op = 1, hid = false;
    for (let e = im; e && e.nodeType === 1; e = e.parentElement) { const cs = getComputedStyle(e);
      if (cs.position === 'fixed') fixed = true; op *= parseFloat(cs.opacity || '1'); if (cs.visibility === 'hidden' || cs.display === 'none') hid = true; }
    const x = Math.min(innerWidth - 2, Math.max(1, r.left + r.width / 2)), y = Math.min(innerHeight - 2, Math.max(1, r.top + r.height / 2));
    const top = document.elementFromPoint(x, y); const cover = top && top !== im && !im.contains(top) ? (top.className && top.className.baseVal === undefined ? String(top.className).slice(0, 20) : top.tagName) : '';
    return {conn: im.isConnected, fixed, op: Math.round(op * 100) / 100, hid, lazy: im.loading || '', inview: r.bottom > 0 && r.top < innerHeight, cover};
  };
  window.__pdInfo = info;
  window.__pdOut = () => { const now = T(); const res = {}; performance.getEntriesByType('resource').forEach(r => { res[r.name] = r; });
    return [...rec.values()].map(p => { const abs = new URL(p.src, location.href).href; const r = res[abs];
      return {src: p.src.replace(location.origin, '').slice(0, 110), cls: String(p.cls).slice(0, 30), on: Math.round(p.first), blank: Math.round((p.done ?? now) - p.first),
        kb: r ? Math.round((r.transferSize || r.encodedBodySize) / 1024) : null, start: r ? Math.round(r.startTime) : null, end: r ? Math.round(r.responseEnd) : null,
        done: p.done !== null, ...window.__pdInfo(p.el)}; }); };
})();
"""

async def run(p, name, vw, vh, dpr, mobile, ua, mbps, lat, cpu=1, warm=False):
    b = await p.chromium.launch(channel="chrome")
    ctx = await b.new_context(viewport={"width": vw, "height": vh}, device_scale_factor=dpr, is_mobile=mobile,
                              has_touch=mobile, user_agent=ua)
    for pat in BLOCK:
        await ctx.route(pat, lambda r: r.abort())
    await ctx.add_init_script(INIT)
    if warm:   # an earlier visit on the same slow line: cache and service worker filled, then today's visit
        w = await ctx.new_page()
        wc = await ctx.new_cdp_session(w)
        await wc.send("Network.enable")
        await wc.send("Network.emulateNetworkConditions", {"offline": False, "latency": lat, "downloadThroughput": mbps * 125000, "uploadThroughput": 125000, "connectionType": "cellular4g"})
        await w.goto(BASE + "/", wait_until="commit", timeout=90000)
        await w.wait_for_function("() => window.__CS_REACT_MOUNTED", timeout=90000, polling=200)
        await w.wait_for_timeout(20000)
        for _ in range(9):
            await w.evaluate("() => scrollBy(0, Math.round(innerHeight * 0.6))")
            await w.wait_for_timeout(800)
        await w.close()
        name += " RETURN VISIT"
    page = await ctx.new_page()
    hdrs = {}
    page.on("response", lambda r: hdrs.__setitem__(r.url.replace(BASE, "")[:100], (r.status, r.headers.get("cache-control"), r.headers.get("cf-cache-status"), r.from_service_worker)) if r.request.resource_type == "image" else None)
    cdp = await ctx.new_cdp_session(page)
    await cdp.send("Network.enable")
    await cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": lat,
                   "downloadThroughput": mbps * 125000, "uploadThroughput": 1 * 125000, "connectionType": "cellular4g"})
    if cpu > 1:
        await cdp.send("Emulation.setCPUThrottlingRate", {"rate": cpu})
    await page.goto(BASE + "/", wait_until="commit", timeout=90000)
    await page.wait_for_function("() => window.__CS_REACT_MOUNTED", timeout=90000, polling=200)
    mounted = await page.evaluate("() => Math.round(performance.now())")
    await page.wait_for_timeout(4000)
    for _ in range(6):                      # a reader: 4 s at the top after the site draws, then half a screen every 2 s
        await page.evaluate("() => scrollBy(0, Math.round(innerHeight * 0.5))")
        await page.wait_for_timeout(2000)
    await page.wait_for_timeout(5000)
    name += f" [react mounted {mounted} ms]"
    out = await page.evaluate("() => window.__pdOut()")
    allimg = await page.evaluate("""() => performance.getEntriesByType('resource').filter(r => r.initiatorType==='img' || /\\.(jpe?g|png|webp)|_vercel\\/image/.test(r.name))
        .map(r => [r.name.replace(location.origin,'').slice(0,100), Math.round((r.transferSize||r.encodedBodySize)/1024), Math.round(r.startTime), Math.round(r.responseEnd)])""")
    other = await page.evaluate("""() => performance.getEntriesByType('resource').filter(r => !(r.initiatorType==='img' || /\\.(jpe?g|png|webp)|_vercel\\/image/.test(r.name)))
        .map(r => [r.name.replace(location.origin,'').slice(0,90), Math.round((r.transferSize||r.encodedBodySize)/1024), Math.round(r.startTime), Math.round(r.responseEnd)]).filter(x=>x[1]>20)""")
    print(f"\n===== {name} ({vw}x{vh}, {mbps} Mbit/s, {lat} ms) =====")
    slow = [o for o in out if o["blank"] > 5000]
    print(f"photos seen {len(out)}, blank 5s+ {len(slow)}, worst {max([o['blank'] for o in out] or [0])} ms")
    for o in sorted(out, key=lambda o: o["on"]):
        print(f"  on {o['on']:>6}  blank {o['blank']:>6}{' !' if o['blank']>5000 else '  '} {o['kb'] or '?':>5}KB  dl {o['start']}-{o['end']}  {o['src']}  [{o['cls']}] conn={o.get('conn')} fixed={o.get('fixed')} op={o.get('op')} hid={o.get('hid')} lazy={o.get('lazy')} inview={o.get('inview')} cover={o.get('cover')}")
    print("  -- all image downloads (path, KB, start, end) --")
    for r in sorted(allimg, key=lambda r: r[2]):
        print("    ", r)
    print("  -- image responses (status, cache-control, cf, from sw) --")
    for k, v in hdrs.items():
        print("    ", k, v)
    print("  -- other downloads > 20KB --")
    for r in sorted(other, key=lambda r: r[2]):
        print("    ", r)
    await b.close()

async def main():
    global BASE
    base_runs = sys.argv[1:] or [BASE]
    android = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    win = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    async with async_playwright() as p:
        for BASE in base_runs:
            await run(p, f"{BASE} android phone 2 Mbit cpu4", 411, 716, 1.75, True, android, 2, 150, 4, True)
            await run(p, f"{BASE} windows desktop 2 Mbit", 1920, 959, 1, False, win, 2, 100, 1, True)

asyncio.run(main())
