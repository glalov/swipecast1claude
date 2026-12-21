"""HomeEcho film trace (smooth-diag only): why the 'Seen full-screen' film sits still."""
import asyncio, json, os, subprocess, sys, time
from playwright.async_api import async_playwright
sys.path.insert(0, os.path.dirname(__file__))
from measure import BLOCK, PROFILES
TRACE = r"""() => { const v = document.querySelector('.he video'); const r = document.querySelector('.he');
  const n = window.__csNet && window.__csNet.stats ? window.__csNet.stats() : null;
  const vids = Array.from(document.querySelectorAll('video')).map(x => (x.getAttribute('src')||'').replace(/^https?:\/\/[^/]+/,'').slice(-28) + ':' + x.readyState + (x.paused?'p':'P'));
  if (!v) return {t: Math.round(performance.now()), none: true, y: scrollY};
  const b = v.buffered; const rc = r.getBoundingClientRect(); const vr = v.getBoundingClientRect();
  return {t: Math.round(performance.now()), y: Math.round(scrollY), sec: [Math.round(rc.top), Math.round(rc.bottom)], vr: [Math.round(vr.top), Math.round(vr.height)],
    src: (v.getAttribute('src')||'').slice(-40), q: v.__csQ||0, rs: v.readyState, ns: v.networkState, paused: v.paused, ct: +v.currentTime.toFixed(2),
    buf: b.length ? +b.end(b.length-1).toFixed(1) : 0, dur: +(v.duration||0).toFixed(1), net: n, mode: typeof csVidMode !== 'undefined' ? csVidMode : null,
    poster: (document.querySelector('.he-poster')||{}).style ? document.querySelector('.he-poster').style.visibility : null, vids }; }"""
async def main():
    base = sys.argv[1]; engine = os.environ.get("ENGINE", "desktop"); prof = os.environ.get("PROFILE", "4G")
    kbps, rtt, cpu = PROFILES[prof]; port = 23000
    px = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(__file__), "throttle_proxy.py"), str(port), str(kbps), str(rtt)]); await asyncio.sleep(0.8)
    async with async_playwright() as p:
        args = ["--autoplay-policy=no-user-gesture-required", "--proxy-bypass-list=<-loopback>"]
        b = await p.chromium.launch(channel="chrome", args=args, proxy={"server": f"http://127.0.0.1:{port}"})
        if engine == "phone":
            ctx = await b.new_context(viewport={"width": 393, "height": 760}, device_scale_factor=2.75, is_mobile=True, has_touch=True,
                user_agent="Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", ignore_https_errors=True)
        else:
            ctx = await b.new_context(viewport={"width": 1440, "height": 900}, ignore_https_errors=True)
        for pat in BLOCK: await ctx.route(pat, lambda r: r.abort())
        page = await ctx.new_page()
        await page.goto(base + "/", wait_until="commit", timeout=120000)
        t0 = time.time()
        while time.time() - t0 < 60:
            await page.wait_for_timeout(1000)
            if await page.evaluate("() => !!document.querySelector('.he video')"): break
        await page.wait_for_timeout(5000)
        for i in range(16):
            if engine == "desktop": await page.mouse.wheel(0, 700)
            else: await page.evaluate("() => window.scrollBy({top: innerHeight * 0.85, behavior: 'smooth'})")
            for _ in range(5):
                await page.wait_for_timeout(500)
                print("HE " + json.dumps(await page.evaluate(TRACE)), flush=True)
        await b.close()
    px.kill()
asyncio.run(main())
