"""Which video files does a first visit get? (smooth-diag only) Homepage, N cold visits; reports banner file,
video mode, measured line speed and every clip file after 20 s, plus /login clip."""
import asyncio, json, os, subprocess, sys, time
from playwright.async_api import async_playwright
sys.path.insert(0, os.path.dirname(__file__))
from measure import BLOCK, PROFILES
Q = r"""() => { const o = {};
  try { o.mode = csVidMode; } catch (e) { o.mode = 'n/a'; }
  try { o.k = Math.round(csLineKbps()); o.slow = csSlowNet(); } catch (e) {}
  o.shellSlow = window.__csSlowNet;
  o.vids = Array.from(document.querySelectorAll('video')).map(v => (v.currentSrc || v.getAttribute('src') || '').replace(/^https?:\/\/[^/]+/, '')).filter(Boolean).map(s => s.startsWith('blob:') ? 'blob' : s);
  o.app = (performance.getEntriesByType('resource').find(r => /\/app\.js/.test(r.name)) || {}); o.app = o.app.responseEnd ? [Math.round(o.app.transferSize/1024), Math.round(o.app.responseStart), Math.round(o.app.responseEnd)] : null;
  o.vt = (window.__csVT || []).slice(0, 14);
  return o; }"""
async def main():
    base = sys.argv[1]; engine = os.environ.get("ENGINE"); prof = os.environ.get("PROFILE"); label = os.environ.get("LABEL")
    async with async_playwright() as p:
      for prof in prof.split("+"):
        kbps, rtt, cpu = PROFILES[prof]
        for path in os.environ.get("MPAGES", "/,/login").split(","):
            for rep in range(int(os.environ.get("REPS", "4"))):
                port = 24000 + rep + (100 if path != "/" else 0) + 10 * list(PROFILES).index(prof)
                px = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(__file__), "throttle_proxy.py"), str(port), str(kbps), str(rtt)]); await asyncio.sleep(0.8)
                b0 = base
                try:
                    args = ["--autoplay-policy=no-user-gesture-required", "--proxy-bypass-list=<-loopback>"]
                    if engine == "webkit":
                        b = await p.webkit.launch(proxy={"server": f"http://127.0.0.1:{port}"}); ctx = await b.new_context(**p.devices["iPhone 13"], ignore_https_errors=True)
                        b0 = base.replace("127.0.0.1", "x-local.vercel.app")
                    elif engine == "phone":
                        b = await p.chromium.launch(channel="chrome", args=args, proxy={"server": f"http://127.0.0.1:{port}"})
                        ctx = await b.new_context(viewport={"width": 393, "height": 760}, device_scale_factor=2.75, is_mobile=True, has_touch=True,
                            user_agent="Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", ignore_https_errors=True)
                    else:
                        b = await p.chromium.launch(channel="chrome", args=args, proxy={"server": f"http://127.0.0.1:{port}"}); ctx = await b.new_context(viewport={"width": 1440, "height": 900}, ignore_https_errors=True)
                    for pat in BLOCK: await ctx.route(pat, lambda r: r.abort())
                    page = await ctx.new_page()
                    await page.goto(b0 + path, wait_until="commit", timeout=120000)
                    await page.wait_for_timeout(int(os.environ.get("WAITMS","20000")))
                    o = await page.evaluate(Q)
                    await b.close()
                except Exception as ex:
                    o = {"error": str(ex)[:150]}
                px.kill()
                print("MODE " + json.dumps({"label": label, "engine": engine, "profile": prof, "page": path, "rep": rep, **o}), flush=True)
asyncio.run(main())
