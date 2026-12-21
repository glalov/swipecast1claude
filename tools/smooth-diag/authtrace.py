"""Sign-in clip trace (smooth-diag only): what happens around a 'freeze' on /login."""
import asyncio, json, os, subprocess, sys, time
from playwright.async_api import async_playwright
sys.path.insert(0, os.path.dirname(__file__))
from measure import BLOCK, PROFILES
INIT = r"""(() => { const L = window.__at = []; const t0 = performance.now();
  const hook = (v) => { if (v.__atH) return; v.__atH = 1; ['loadstart','loadedmetadata','loadeddata','canplay','canplaythrough','play','playing','pause','waiting','stalled','suspend','seeking','seeked','emptied','error'].forEach(n => v.addEventListener(n, () => L.push([Math.round(performance.now()), 'ev', n, +v.currentTime.toFixed(2), v.readyState, (v.getAttribute('src')||'').slice(-26)]))); };
  setInterval(() => { document.querySelectorAll('video').forEach(v => { hook(v); const b = v.buffered;
    L.push([Math.round(performance.now()), 'st', +v.currentTime.toFixed(2), v.readyState, v.paused ? 'p' : 'P', b.length ? +b.end(b.length-1).toFixed(1) : 0, v.isConnected ? 'in' : 'out', v.classList.contains('is-on') ? 'on' : '-', getComputedStyle(v).opacity]); }); }, 250);
})();"""
async def main():
    base = sys.argv[1]; engine = os.environ.get("ENGINE"); prof = os.environ.get("PROFILE"); label = os.environ.get("LABEL")
    kbps, rtt, cpu = PROFILES[prof]; port = 25000
    px = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(__file__), "throttle_proxy.py"), str(port), str(kbps), str(rtt)]); await asyncio.sleep(0.8)
    async with async_playwright() as p:
        b0 = base
        if engine == "webkit":
            b = await p.webkit.launch(proxy={"server": f"http://127.0.0.1:{port}"}); ctx = await b.new_context(**p.devices["iPhone 13"], ignore_https_errors=True)
            b0 = base.replace("127.0.0.1", "x-local.vercel.app")
        else:
            b = await p.chromium.launch(channel="chrome", args=["--autoplay-policy=no-user-gesture-required", "--proxy-bypass-list=<-loopback>"], proxy={"server": f"http://127.0.0.1:{port}"})
            ctx = await b.new_context(viewport={"width": 393, "height": 760}, device_scale_factor=2.75, is_mobile=True, has_touch=True, ignore_https_errors=True)
        for pat in BLOCK: await ctx.route(pat, lambda r: r.abort())
        await ctx.add_init_script(INIT)
        page = await ctx.new_page()
        await page.goto(b0 + "/login", wait_until="commit", timeout=120000)
        await page.wait_for_timeout(int(os.environ.get("ATWAITMS", "45000")))
        L = await page.evaluate("() => window.__at")
        last = None
        for x in L:
            if x[1] == 'st':
                key = tuple(x[3:])
                if key == last and x[2] == prevct: continue
                last = key; prevct = x[2]
            else: prevct = None
            print("AT " + label + " " + json.dumps(x), flush=True)
        await b.close()
    px.kill()
prevct = None
asyncio.run(main())
