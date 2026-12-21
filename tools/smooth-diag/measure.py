"""Slow-line smoothness diagnostic (smooth-diag branch only, never merged).
Cold visit to each page through a throttled line, then scroll it like a visitor. Records, per page:
when the page appears, every on-screen video's still time / freezes, blank on-screen photos,
main-thread hitches (long tasks, frame gaps while scrolling) and bytes by type.
usage: measure.py BASEURL   env ENGINE (phone|desktop|webkit), PROFILE, PAGES, LABEL"""
import asyncio, json, os, subprocess, sys, time
from playwright.async_api import async_playwright

BLOCK = ["**/functions/v1/track-view*", "**/functions/v1/media-health*", "**/functions/v1/track*", "**/api/track*",
         "**/connect.facebook.net/**", "**/googletagmanager.com/**", "**/google-analytics.com/**",
         "**/googleads.g.doubleclick.net/**", "**/clarity.ms/**"]
PROFILES = {"3G": (750, 300, 4), "slow4G": (1600, 150, 4), "4G": (9000, 60, 2), "fast": (50000, 20, 1), "2.5M": (2500, 120, 2), "3.2M": (3200, 100, 2), "5M": (5000, 80, 2), "7M": (7000, 60, 2), "12M": (12000, 40, 1), "20M": (20000, 30, 1), "2M": (2000, 150, 2), "4M": (4000, 100, 2), "9M": (9000, 60, 2)}
INIT = r"""
(() => {
  const T = () => Math.round(performance.now());
  const R = window.__sm = {ev:{}, vids:[], longN:0, longMs:0, longMax:0, gaps:0, gapMax:0, imgBlankMax:0, imgBlankSum:0, imgs:{}};
  const mark = (k) => { if (R.ev[k] == null) R.ev[k] = T(); };
  try { new PerformanceObserver(l => l.getEntries().forEach(e => { if (e.duration >= 100) { R.longN++; R.longMs += e.duration; R.longMax = Math.max(R.longMax, e.duration); } })).observe({type:'longtask', buffered:true}); } catch(_) {}
  addEventListener('cs:intro-done', () => mark('curtainGone'));
  let lastF = 0; R.scrolling = false;
  const raf = (t) => { if (R.scrolling && lastF) { const g = t - lastF; if (g > 100) { R.gaps++; R.gapMax = Math.max(R.gapMax, g); } } lastF = t; requestAnimationFrame(raf); };
  requestAnimationFrame(raf);
  const seen = new WeakMap();
  const vis = (el) => {
    const r = el.getBoundingClientRect(); if (r.width < 40 || r.height < 40) return false;
    const H = innerHeight, W = innerWidth;
    const a = Math.max(0, Math.min(r.bottom, H) - Math.max(r.top, 0)) * Math.max(0, Math.min(r.right, W) - Math.max(r.left, 0));
    if (a < 0.5 * r.width * r.height && a < 0.4 * W * H) return false;
    const x = Math.min(Math.max((Math.max(r.left,0)+Math.min(r.right,W))/2,1),W-1), y = Math.min(Math.max((Math.max(r.top,0)+Math.min(r.bottom,H))/2,1),H-1);
    const hit = document.elementFromPoint(x, y); if (!hit) return false;
    let p = el; for (let i = 0; i < 4 && p && p !== document.body; i++) { if (p === hit || p.contains(hit)) break; p = p.parentElement; if (i === 3) return false; }
    if (!(p === hit || (p && p.contains(hit)))) return false;
    let n = el; while (n && n !== document.body) { const cs = getComputedStyle(n); if (cs.visibility === 'hidden' || +cs.opacity < 0.2 || cs.display === 'none') return false; n = n.parentElement; }
    return true;
  };
  let prev = T();
  setInterval(() => {
    const now = T(), dt = now - prev; prev = now;
    const root = document.getElementById('root'); if (root && root.childElementCount) mark('mount');
    const curtain = document.getElementById('cs-intro');
    const covered = curtain && getComputedStyle(curtain).display !== 'none' && !R.ev.curtainGone && +getComputedStyle(curtain).opacity > 0.1;
    if (!covered && R.ev.mount != null) mark('shown');
    if (covered) return;
    document.querySelectorAll('video').forEach(v => {
      let s = seen.get(v);
      if (!s) { s = {src:'', firstVis:null, firstMove:null, stillMs:0, freezeMs:0, freezes:0, run:0, restMs:0, lastT:-1, waiting:0}; seen.set(v, s); R.vids.push(s); v.addEventListener('waiting', () => s.waiting++); }
      const src = (v.currentSrc || v.getAttribute('src') || ''); if (src && !s.src) s.src = src.replace(/^https?:\/\/[^/]+/, '').replace(/^blob:.*/, 'blob');
      if (src && src.indexOf('blob:') !== 0) s.src = src.replace(/^https?:\/\/[^/]+/, '').slice(0, 70);
      if (!vis(v)) { s.run = 0; s.lastT = v.currentTime; return; }
      if (s.firstVis == null) s.firstVis = now;
      const ct = v.currentTime, moved = ct !== s.lastT && !v.paused && v.readyState >= 2;
      s.lastT = ct;
      if (moved) { if (s.firstMove == null) s.firstMove = now; if (s.run >= 500) s.freezes++; s.run = 0; return; }
      if (s.firstMove == null) { s.stillMs += dt; return; }
      if (v.paused || v.__csRest) { s.restMs += dt; s.run = 0; return; }
      s.run += dt; if (s.run >= 300) s.freezeMs += dt;
    });
    document.querySelectorAll('img').forEach(im => {
      const r = im.getBoundingClientRect(); if (r.width < 60 || r.height < 60 || r.bottom <= 0 || r.top >= innerHeight) return;
      if (im.loading === 'lazy' && !im.complete && !im.currentSrc) {}
      const k = (im.currentSrc || im.src || '').slice(-60); if (!k) return;
      if (im.complete && im.naturalWidth > 0) { if (R.imgs[k] != null) { delete R.imgs[k]; } return; }
      if (!vis(im)) return;
      R.imgs[k] = (R.imgs[k] || 0) + dt; R.imgBlankMax = Math.max(R.imgBlankMax, R.imgs[k]);
    });
  }, 100);
  window.__smOut = () => {
    const by = {video:0, js:0, img:0, other:0}; let tot = 0, appjs = null, html = null;
    performance.getEntriesByType('resource').forEach(r => { const b = r.transferSize || 0; tot += b;
      const k = /\.(mp4|webm)/.test(r.name) ? 'video' : /\.js(\?|$)/.test(r.name) ? 'js' : /\.(jpe?g|png|webp|avif|gif)|_vercel\/image/.test(r.name) ? 'img' : 'other'; by[k] += b;
      if (/\/app\.js/.test(r.name)) appjs = [Math.round(b/1024), Math.round(r.responseEnd)]; });
    const n = performance.getEntriesByType('navigation')[0]; if (n) html = Math.round(n.responseEnd);
    return {ev:R.ev, html, appjs, kb:Math.round(tot/1024), byKb:Object.fromEntries(Object.entries(by).map(([k,v])=>[k,Math.round(v/1024)])),
      longN:R.longN, longMs:Math.round(R.longMs), longMax:Math.round(R.longMax), gaps:R.gaps, gapMax:Math.round(R.gapMax), imgBlankMax:Math.round(R.imgBlankMax),
      vids:R.vids.filter(s=>s.firstVis!=null).map(s=>({src:s.src, vis:s.firstVis, move:s.firstMove, still:Math.round(s.stillMs), freezeMs:Math.round(s.freezeMs), freezes:s.freezes, rest:Math.round(s.restMs), waiting:s.waiting}))};
  };
})();
"""

async def one(p, engine, prof, base, path):
    kbps, rtt, cpu = PROFILES[prof]
    port = 20000 + int(time.time() * 1000) % 5000
    px = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(__file__), "throttle_proxy.py"), str(port), str(kbps), str(rtt)])
    await asyncio.sleep(0.8)
    o = None
    try:
        args = ["--autoplay-policy=no-user-gesture-required", "--proxy-bypass-list=<-loopback>"]
        if engine == "phone":
            b = await p.chromium.launch(channel="chrome", args=args, proxy={"server": f"http://127.0.0.1:{port}"})
            ctx = await b.new_context(viewport={"width": 393, "height": 760}, device_scale_factor=2.75, is_mobile=True, has_touch=True,
                user_agent="Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", ignore_https_errors=True)
        elif engine == "desktop":
            b = await p.chromium.launch(channel="chrome", args=args, proxy={"server": f"http://127.0.0.1:{port}"})
            ctx = await b.new_context(viewport={"width": 1440, "height": 900}, ignore_https_errors=True)
        else:
            b = await p.webkit.launch(proxy={"server": f"http://127.0.0.1:{port}"})
            ctx = await b.new_context(**p.devices["iPhone 13"], ignore_https_errors=True)
            if "127.0.0.1" in base: base = base.replace("127.0.0.1", "x-local.vercel.app")
        for pat in BLOCK:
            await ctx.route(pat, lambda r: r.abort())
        await ctx.add_init_script(INIT)
        page = await ctx.new_page()
        if engine != "webkit" and cpu > 1:
            cdp = await ctx.new_cdp_session(page)
            await cdp.send("Emulation.setCPUThrottlingRate", {"rate": cpu})
        t0 = time.time()
        await page.goto(base + path, wait_until="commit", timeout=180000)
        cap = {"3G": 100, "slow4G": 70, "4G": 40, "fast": 30}[prof]
        while time.time() - t0 < cap:
            await page.wait_for_timeout(1000)
            ev = await page.evaluate("() => window.__sm.ev")
            if ev.get("shown") is not None: break
        await page.wait_for_timeout(4000)
        # scroll like a visitor: one screen every 2.5 s, to the bottom (max 14 screens)
        await page.evaluate("() => { window.__sm.scrolling = true; }")
        for _ in range(14):
            h = await page.evaluate("() => [scrollY + innerHeight, document.documentElement.scrollHeight]")
            if h[0] >= h[1] - 5: break
            if engine == "desktop": await page.mouse.wheel(0, 700)
            else: await page.evaluate("() => window.scrollBy({top: innerHeight * 0.85, behavior: 'smooth'})")
            await page.wait_for_timeout(2500)
        await page.evaluate("() => { window.__sm.scrolling = false; window.scrollTo({top: 0}); }")
        await page.wait_for_timeout(3000)
        o = await page.evaluate("() => window.__smOut()")
        o["wall"] = round(time.time() - t0, 1)
        await b.close()
    finally:
        px.kill()
    return o

async def main():
    base = sys.argv[1].rstrip("/")
    engine = os.environ.get("ENGINE", "phone"); prof = os.environ.get("PROFILE", "slow4G")
    label = os.environ.get("LABEL", "live")
    pages = os.environ.get("PAGES", "/").split(",")
    async with async_playwright() as p:
        for path in pages:
            if path == "@casting":
                path = os.environ.get("CASTING", "/browse-castings")
            try:
                o = await one(p, engine, prof, base, path)
            except Exception as ex:
                o = {"error": str(ex)[:200]}
            print("RESULT " + json.dumps({"label": label, "engine": engine, "profile": prof, "page": path, **(o or {})}), flush=True)

asyncio.run(main())
