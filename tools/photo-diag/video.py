"""Cold first visit, throttled: when the homepage banner (cosmonaut) starts moving vs when the curtain lifts,
and whether each looping clip moved or froze while on screen. Diagnostic only (Dec 2026)."""
import asyncio, sys
from playwright.async_api import async_playwright

BLOCK = ["**/functions/v1/track-view*", "**/functions/v1/media-health*", "**/connect.facebook.net/**",
         "**/googletagmanager.com/**", "**/google-analytics.com/**", "**/googleads.g.doubleclick.net/**"]
INIT = r"""
(() => {
  const T = () => Math.round(performance.now());
  const R = window.__vd = {mount: null, turn: null, done: null, bmove: null, bsrc: null, clips: new Map()};
  addEventListener('cs:turn', () => { R.turn = T(); });
  addEventListener('cs:intro-done', () => { R.done = T(); });
  const io = new IntersectionObserver(es => es.forEach(e => { e.target.__vin = e.isIntersecting; }));
  const seen = new WeakSet();
  setInterval(() => {
    const t = T();
    if (R.mount === null) { const r = document.getElementById('root'); if (r && r.childElementCount) R.mount = t; }
    const b = window.__csMoonVid;
    if (b && R.bmove === null) { const p = b.parentNode; if (p && p.id !== 'cs-moon-hold' && !b.paused && b.currentTime > 0.05) { R.bmove = t; R.bsrc = (b.currentSrc || '').split('/').pop(); } }
    const vids = document.getElementsByTagName('video');
    for (const v of vids) {
      if (!seen.has(v)) { seen.add(v); io.observe(v); }
      let c = R.clips.get(v);
      if (!c) { c = {k: '', on: 0, firstOn: null, moved: null, last: v.currentTime, still: 0, freezes: 0, maxStill: 0, stalls: 0}; R.clips.set(v, c); v.addEventListener('waiting', () => c.stalls++); }
      c.k = v === b ? 'BANNER ' + (v.currentSrc || '').split('/').pop() : (v.currentSrc || v.getAttribute('src') || v.getAttribute('data-src') || '?').split('/').pop().split('?')[0] + '#' + [...vids].indexOf(v);
      const vis = v.__vin && !document.hidden && v.isConnected && v.getBoundingClientRect().width > 40;
      const ct = v.currentTime;
      if (vis) { c.on += 100; if (c.firstOn === null) c.firstOn = t; }
      if (c.moved === null && ct > 0.05 && !v.paused) c.moved = t;
      if (vis && c.moved !== null && !v.paused && !v.ended) {
        if (Math.abs(ct - c.last) < 0.001) { c.still += 100; if (c.still === 1000) c.freezes++; c.maxStill = Math.max(c.maxStill, c.still); } else c.still = 0;
      } else c.still = 0;
      c.last = ct;
    }
  }, 100);
  window.__vdOut = () => ({mount: R.mount, turn: R.turn, done: R.done, bmove: R.bmove, bsrc: R.bsrc, vt: (window.__csVT || []).map(x => x.join(' ')),
    clips: [...R.clips.values()].filter(c => c.on >= 1000).map(c => ({k: c.k, firstOn: c.firstOn, moved: c.moved, on: c.on, freezes: c.freezes, maxStill: c.maxStill, stalls: c.stalls}))});
})();
"""

async def run(p, base, name, vw, vh, dpr, mobile, ua, mbps, lat, cpu):
    b = await p.chromium.launch(channel="chrome", args=["--autoplay-policy=no-user-gesture-required"])
    ctx = await b.new_context(viewport={"width": vw, "height": vh}, device_scale_factor=dpr, is_mobile=mobile, has_touch=mobile, user_agent=ua)
    for pat in BLOCK:
        await ctx.route(pat, lambda r: r.abort())
    await ctx.add_init_script(INIT)
    page = await ctx.new_page()
    cdp = await ctx.new_cdp_session(page)
    await cdp.send("Network.enable")
    await cdp.send("Network.setCacheDisabled", {"cacheDisabled": True})
    await cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": lat, "downloadThroughput": mbps * 125000, "uploadThroughput": 2 * 125000})
    if cpu > 1:
        await cdp.send("Emulation.setCPUThrottlingRate", {"rate": cpu})
    await page.goto(base + "/", wait_until="commit", timeout=90000)
    await page.wait_for_timeout(9000)
    for _ in range(14):
        await page.evaluate("() => scrollBy(0, Math.round(innerHeight * 0.5))")
        await page.wait_for_timeout(1500)
    o = await page.evaluate("() => window.__vdOut()")
    res = await page.evaluate("""() => performance.getEntriesByType('resource').filter(r => /\\.mp4|app\\.js|moon-set/.test(r.name))
        .map(r => [r.name.replace(location.origin,'').slice(0,70), Math.round((r.transferSize||r.encodedBodySize)/1024), Math.round(r.startTime), Math.round(r.responseStart), Math.round(r.responseEnd)])""")
    print(f"\n===== {name} {base} ({vw}x{vh}, {mbps} Mbit/s, {lat} ms, cpu x{cpu}) =====")
    late = (o['bmove'] - o['done']) if (o['bmove'] and o['done']) else None
    print(f"  react mounted {o['mount']}  curtain turn {o['turn']}  curtain gone {o['done']}  BANNER MOVING {o['bmove']} ({o['bsrc']})  vs curtain gone: {late}")
    for c in o['clips']:
        w = (c['moved'] - c['firstOn']) if c['moved'] and c['firstOn'] else 'never'
        print(f"  clip {c['k'][:44]:44} on screen {c['firstOn']}  moving {c['moved']}  wait {w}  seen {c['on']}  freezes(1s+) {c['freezes']}  longest still {c['maxStill']}  stalls {c['stalls']}")
    print("  files (path, KB, start, first byte, end):")
    for r in sorted(res, key=lambda r: r[2]):
        print("    ", r)
    print("  banner log:", " | ".join(o['vt'][:30]))
    await b.close()

async def main():
    bases = sys.argv[1:] or ["https://www.castslate.com"]
    android = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    async with async_playwright() as p:
        for base in bases:
            await run(p, base, "phone good 4G", 393, 760, 2.75, True, android, 12, 50, 4)
            await run(p, base, "phone fair 4G", 393, 760, 2.75, True, android, 5, 90, 4)
            await run(p, base, "phone weak", 393, 760, 2.75, True, android, 2, 150, 4)
            await run(p, base, "desktop wifi", 1440, 900, 2, False, mac, 40, 20, 1)
            await run(p, base, "desktop 4G hotspot", 1440, 900, 2, False, mac, 9, 60, 2)

asyncio.run(main())
