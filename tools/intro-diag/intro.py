"""Cold first visit on a throttled line: does the opening (logo drawing, cube turn, curtain fall) play smoothly,
and what is the page doing while it plays. Diagnostic only (Dec 2026, never merged).
usage: intro.py LABEL=BASEURL [LABEL=BASEURL ...]   (env PROFILES, ENGINES to narrow)"""
import asyncio, json, os, subprocess, sys, time
from playwright.async_api import async_playwright

BLOCK = ["**/functions/v1/track-view*", "**/functions/v1/media-health*", "**/connect.facebook.net/**",
         "**/googletagmanager.com/**", "**/google-analytics.com/**", "**/googleads.g.doubleclick.net/**"]
INIT = r"""
(() => {
  const T = () => Math.round(performance.now());
  const R = window.__id = {frames: [], ev: {}, lt: [], loaf: []};
  const mark = (k) => { if (R.ev[k] == null) R.ev[k] = T(); };
  addEventListener('cs:turn', () => mark('turn'));
  addEventListener('cs:intro-done', () => mark('done'));
  let last = 0;
  const loop = (now) => { R.frames.push(Math.round(now)); if (R.ev.done == null || now < R.ev.done + 3000) requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  const mo = new MutationObserver(() => {
    const el = document.getElementById('cs-intro');
    if (el) {
      mark('introEl');
      if (el.classList.contains('cs-ready')) mark('ready');
      if (el.classList.contains('cs-go')) { mark('go'); R.appReadyAtGo = !!(window.__CS_REACT_MOUNTED || ((document.getElementById('root')||{}).childElementCount > 0)); }
      if (el.classList.contains('cs-pen')) R.pen = true;
      if (el.classList.contains('cs-draw')) R.draw = true;
    } else if (R.ev.introEl != null) mark('removed');
    const r = document.getElementById('root'); if (r && r.childElementCount) mark('mount');
  });
  mo.observe(document, {subtree: true, childList: true, attributes: true, attributeFilter: ['class']});
  try { new PerformanceObserver(l => l.getEntries().forEach(e => R.lt.push([Math.round(e.startTime), Math.round(e.duration)]))).observe({type: 'longtask', buffered: true}); } catch (e) {}
  try { new PerformanceObserver(l => l.getEntries().forEach(e => R.loaf.push([Math.round(e.startTime), Math.round(e.duration), Math.round(e.blockingDuration||0),
        (e.scripts||[]).slice(0,3).map(s => (s.sourceURL||'').split('/').pop().split('?')[0] + ':' + (s.invoker||'').slice(0,40) + ':' + Math.round(s.duration)).join(' | ')]))).observe({type: 'long-animation-frame', buffered: true}); } catch (e) {}
  setInterval(() => {
    const l = document.getElementById('cs-loading');
    if (l && R.ev.done != null && R.loaderAtDone == null) { const cs = getComputedStyle(l); R.loaderAtDone = cs.display !== 'none' && !l.classList.contains('hide'); }
  }, 50);
  window.__idOut = () => {
    const res = performance.getEntriesByType('resource').concat(performance.getEntriesByType('navigation'))
      .filter(r => /app\.js|react|supabase\.min|index|castslate\.com\/$|vercel\.app:\d+\/$|moon-set|\.woff2|tabler|fonts\.googleapis/.test(r.name))
      .map(r => [r.name.replace(/^https?:\/\/[^/]+/, '').slice(0, 60), Math.round((r.transferSize||r.encodedBodySize||0)/1024), Math.round(r.startTime), Math.round(r.responseEnd)]);
    return {ev: R.ev, frames: R.frames, lt: R.lt, loaf: R.loaf, pen: !!R.pen, draw: !!R.draw, appReadyAtGo: R.appReadyAtGo, loaderAtDone: R.loaderAtDone, res, ua: navigator.userAgent.slice(0, 60)};
  };
})();
"""

def phases(o):
    e = o["ev"]; out = []
    r, t, g, d = e.get("ready"), e.get("turn"), e.get("go"), e.get("done")
    if r is not None: out.append(("draw", r, r + 1750))
    if t is not None: out.append(("turn", t, t + 900))
    if t is not None and g is not None and g > t + 900: out.append(("wait", t + 900, g))
    if g is not None: out.append(("fall", g, g + 1600))
    return out

def gaps(frames, a, b):
    fs = [f for f in frames if a - 100 <= f <= b + 100]
    gs = [(fs[i], fs[i + 1] - fs[i]) for i in range(len(fs) - 1) if fs[i + 1] > a and fs[i] < b]
    if not gs: return "no frames at all", 0
    worst = max(gs, key=lambda x: x[1]); bad = [x for x in gs if x[1] > 50]
    return f"frames {len(gs)}  worst gap {worst[1]} ms at {worst[0]}  gaps>50ms {len(bad)} ({sum(x[1] for x in bad)} ms)", worst[1]

async def run(p, engine, label, base, prof):
    name, kbps, rtt, cpu = prof
    port = 18080 + int(time.time() * 1000) % 1000
    px = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(__file__), "throttle_proxy.py"), str(port), str(kbps), str(rtt)])
    await asyncio.sleep(0.8)
    try:
        if engine == "chromium":
            b = await p.chromium.launch(channel="chrome", args=["--autoplay-policy=no-user-gesture-required", "--proxy-bypass-list=<-loopback>"], proxy={"server": f"http://127.0.0.1:{port}"})
            ctx = await b.new_context(viewport={"width": 393, "height": 760}, device_scale_factor=2.75, is_mobile=True, has_touch=True,
                user_agent="Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", ignore_https_errors=True)
        else:
            b = await p.webkit.launch(proxy={"server": f"http://127.0.0.1:{port}"})
            ctx = await b.new_context(**p.devices["iPhone 13"], ignore_https_errors=True)
        for pat in BLOCK:
            await ctx.route(pat, lambda r: r.abort())
        await ctx.add_init_script(INIT)
        if "nopen" in label:
            await ctx.add_init_script("try{delete HTMLCanvasElement.prototype.transferControlToOffscreen;}catch(e){}")
        if engine == "chromium" and "-local.vercel.app" in base:
            base = "http://127.0.0.1:" + base.rsplit(":", 1)[1]
        page = await ctx.new_page()
        if engine == "chromium" and cpu > 1:
            cdp = await ctx.new_cdp_session(page)
            await cdp.send("Emulation.setCPUThrottlingRate", {"rate": cpu})
        t0 = time.time()
        await page.goto(base + "/", wait_until="commit", timeout=120000)
        o = None
        while time.time() - t0 < 120:
            await page.wait_for_timeout(1000)
            o = await page.evaluate("() => window.__idOut()")
            ev = o["ev"]
            if ev.get("done") is not None and ev.get("mount") is not None and ev["done"] + 3500 < (o["frames"][-1] if o["frames"] else 0):
                break
            if ev.get("done") is not None and ev.get("mount") is not None and time.time() - t0 > 90:
                break
        o = await page.evaluate("() => window.__idOut()")
        await b.close()
    finally:
        px.kill()
    e = o["ev"]
    print(f"\n===== {engine:8} {label:9} {name} ({kbps} kbit/s, {rtt} ms, cpu x{cpu}) pen={o['pen']} draw={o['draw']} =====")
    print(f"  intro el {e.get('introEl')}  ready {e.get('ready')}  turn {e.get('turn')}  FALL {e.get('go')}  done {e.get('done')}  removed {e.get('removed')}  REACT MOUNT {e.get('mount')}")
    print(f"  site ready when curtain fell: {o['appReadyAtGo']}   loading screen showing when curtain gone: {o['loaderAtDone']}")
    for ph, a, z in phases(o):
        s, w = gaps(o["frames"], a, z)
        lts = [x for x in o["loaf"] if x[0] < z and x[0] + x[1] > a] or [x for x in o["lt"] if x[0] < z and x[0] + x[1] > a]
        print(f"  {ph:5} {a:>6}-{z:<6} {s}")
        for x in lts[:6]:
            print(f"        busy {x}")
    print("  files (path, KB, start, end):")
    for r in sorted(o["res"], key=lambda r: r[2]):
        print("    ", r)
    return o

async def main():
    targets = [a.split("=", 1) for a in sys.argv[1:]]
    profs = [("1 bar", 400, 500, 4), ("2 bars", 1000, 300, 4), ("weak 3G", 2000, 150, 4), ("fast", 50000, 20, 1)]
    want = os.environ.get("PROFILES"); engines = os.environ.get("ENGINES", "webkit,chromium").split(",")
    if want: profs = [x for x in profs if x[0] in want.split(",")]
    async with async_playwright() as p:
        for prof in profs:
            for engine in engines:
                for label, base in targets:
                    try:
                        await run(p, engine, label, base, prof)
                    except Exception as ex:
                        print(f"\n===== {engine} {label} {prof[0]} FAILED: {ex}")
asyncio.run(main())
