"""Cold first visit: when does the cosmonaut start moving, and when can the visitor first SEE it
(curtain gone and the "Be Inspired" veil parted)?  Diagnostic only (hero-diag branch, never merged).
usage: timing.py LABEL=BASEURL [...]   env PROFILES, ENGINES, REPS"""
import asyncio, os, subprocess, sys, time
from playwright.async_api import async_playwright

BLOCK = ["**/functions/v1/track-view*", "**/connect.facebook.net/**",
         "**/googletagmanager.com/**", "**/google-analytics.com/**", "**/googleads.g.doubleclick.net/**"]
INIT = r"""
(() => {
  const T = () => Math.round(performance.now());
  const R = window.__tm = {ev: {}, samples: []};
  const mark = (k) => { if (R.ev[k] == null) R.ev[k] = T(); };
  addEventListener('cs:turn', () => mark('turn'));
  addEventListener('cs:intro-done', () => mark('curtainGone'));
  const tick = () => {
    const el = document.getElementById('cs-intro');
    if (el && el.classList.contains('cs-go')) mark('curtainFall');
    const r = document.getElementById('root'); if (r && r.childElementCount) mark('mount');
    const v = window.__csMoonVid;
    if (v) {
      if (v.getAttribute('src')) mark('bannerSrc');
      const held = !v.parentNode || v.parentNode.id === 'cs-moon-hold';
      if (!held) mark('bannerInPlace');
      if (!v.paused && v.currentTime > 0.05) mark('playing');
      if (!held && !v.paused && v.currentTime > 0.05) mark('movingInBanner');
    }
    const veil = document.querySelector('.fci-veil');
    const stripe = document.querySelector('.featured-class-stripe');
    if (veil) mark('veilOn');
    if (stripe && stripe.classList.contains('fci-go')) mark('veilPlay');
    if (R.ev.veilOn != null && !veil) mark('veilGone');
    if (stripe && R.ev.curtainGone != null && R.ev.veilOn == null) mark('noVeil');
    const seen = R.ev.curtainGone != null && (R.ev.veilGone != null || R.ev.noVeil != null);
    if (seen && R.ev.firstSeen == null) { mark('firstSeen'); R.ctAtSeen = v ? v.currentTime : null; R.pausedAtSeen = v ? v.paused : null; }
    if (R.ev.firstSeen != null && R.ctAfter == null && T() > R.ev.firstSeen + 1000) R.ctAfter = v ? v.currentTime : null;
    if (R.ev.firstSeen == null || T() < R.ev.firstSeen + 1500) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.__tmOut = () => {
    const res = performance.getEntriesByType('resource').filter(r => /app\.js|moon-set/.test(r.name))
      .map(r => [r.name.replace(/^https?:\/\/[^/]+/, '').slice(0, 40), Math.round((r.transferSize||r.encodedBodySize||0)/1024), Math.round(r.startTime), Math.round(r.responseEnd)]);
    return {ev: R.ev, ctAtSeen: R.ctAtSeen, ctAfter: R.ctAfter, pausedAtSeen: R.pausedAtSeen, res};
  };
})();
"""

async def run(p, engine, label, base, prof):
    name, kbps, rtt, cpu = prof
    port = 18080 + int(time.time() * 1000) % 1000
    px = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(__file__), "throttle_proxy.py"), str(port), str(kbps), str(rtt)])
    await asyncio.sleep(0.8)
    try:
        if engine == "chromium":
            b = await p.chromium.launch(channel="chrome", ignore_default_args=["--enable-automation"], args=["--autoplay-policy=no-user-gesture-required", "--proxy-bypass-list=<-loopback>", "--disable-blink-features=AutomationControlled"], proxy={"server": f"http://127.0.0.1:{port}"})
            ctx = await b.new_context(viewport={"width": 393, "height": 760}, device_scale_factor=2.75, is_mobile=True, has_touch=True,
                user_agent="Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", ignore_https_errors=True)
        elif engine == "desktop":
            b = await p.chromium.launch(channel="chrome", ignore_default_args=["--enable-automation"], args=["--autoplay-policy=no-user-gesture-required", "--proxy-bypass-list=<-loopback>", "--disable-blink-features=AutomationControlled"], proxy={"server": f"http://127.0.0.1:{port}"})
            ctx = await b.new_context(viewport={"width": 1440, "height": 900}, ignore_https_errors=True)
        else:
            b = await p.webkit.launch(proxy={"server": f"http://127.0.0.1:{port}"})
            ctx = await b.new_context(**p.devices["iPhone 13"], ignore_https_errors=True)
            if "127.0.0.1" in base: base = base.replace("127.0.0.1", "x-local.vercel.app")
        for pat in BLOCK:
            await ctx.route(pat, lambda r: r.abort())
        beacons = []
        async def mh(route):
            try: beacons.append(route.request.post_data)
            except Exception: pass
            await route.fulfill(status=200, body="ok")
        await ctx.route("**/functions/v1/media-health*", mh)
        def onreq(rq):
            if "media-health" in rq.url and rq.method == "POST":
                try:
                    pd = rq.post_data
                    if pd and pd not in beacons: beacons.append(pd)
                except Exception: pass
        ctx.on("request", onreq)
        await ctx.add_init_script(INIT)
        if os.environ.get("BEACON") == "1":
            await ctx.add_init_script("try{Object.defineProperty(Navigator.prototype,'webdriver',{get:()=>false});}catch(e){}try{Navigator.prototype.sendBeacon=undefined;delete Navigator.prototype.sendBeacon;}catch(e){}")
        page = await ctx.new_page()
        if engine != "webkit" and cpu > 1:
            cdp = await ctx.new_cdp_session(page)
            await cdp.send("Emulation.setCPUThrottlingRate", {"rate": cpu})
        t0 = time.time(); o = None
        await page.goto(base + "/", wait_until="commit", timeout=120000)
        while time.time() - t0 < 90:
            await page.wait_for_timeout(1000)
            o = await page.evaluate("() => window.__tmOut()")
            if o["ctAfter"] is not None and (os.environ.get("BEACON") != "1" or beacons): break
        if os.environ.get("BEACON") == "1" and not beacons:
            try: await page.evaluate("() => window.dispatchEvent(new Event('pagehide'))"); await page.wait_for_timeout(1500)
            except Exception: pass
        await b.close()
    finally:
        px.kill()
    e = o["ev"] if o else {}
    def g(k): return e.get(k)
    late = None
    if g("firstSeen") is not None:
        mv = g("movingInBanner")
        late = (mv is None or mv > g("firstSeen"))
    print(f"{engine:8} {label:6} {name:9} mount {g('mount')}  fall {g('curtainFall')}  gone {g('curtainGone')}  veil {g('veilPlay')}->{g('veilGone')}  "
          f"FIRST SEEN {g('firstSeen')}  | banner src {g('bannerSrc')} playing {g('playing')} in-place {g('bannerInPlace')} METRIC {g('movingInBanner')}  "
          f"t@seen {o and o['ctAtSeen']} +1s {o and o['ctAfter']}  {'NOT MOVING WHEN SEEN' if late else 'moving when seen'}")
    print("      files", o and o["res"])
    import json as _j
    for bc in beacons:
        try:
            d = _j.loads(bc); print(f"      BEACON start {d.get('banner_start_ms')} wait {d.get('banner_wait_ms')} first {d.get('first_visit')} file {d.get('banner_file')} vis {d.get('visible_ms')}  -> seen-moving {g('movingInBanner') is not None and g('firstSeen') is not None and g('movingInBanner') <= g('firstSeen')}")
        except Exception as ex: print("      BEACON?", str(bc)[:200])
    return o

async def main():
    targets = [a.split("=", 1) for a in sys.argv[1:]]
    profs = [("1 bar", 400, 500, 4), ("2 bars", 1000, 300, 4), ("weak 3G", 2000, 150, 4), ("5 Mbit", 5000, 80, 2), ("12 Mbit", 12000, 40, 2), ("fast", 50000, 20, 1)]
    want = os.environ.get("PROFILES"); engines = os.environ.get("ENGINES", "webkit,chromium,desktop").split(",")
    reps = int(os.environ.get("REPS", "1"))
    if want: profs = [x for x in profs if x[0] in want.split(",")]
    async with async_playwright() as p:
        for prof in profs:
            for engine in engines:
                for label, base in targets:
                    for _ in range(reps):
                        try:
                            await run(p, engine, label, base, prof)
                        except Exception as ex:
                            print(f"{engine} {label} {prof[0]} FAILED: {ex}")
asyncio.run(main())
