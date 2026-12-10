"""CastSlate first-visit media check (added 2026-12-10 after the Apple Store report).

Opens each page as a brand-new visitor (fresh browser context: no cache, no cookies,
not logged in) in WebKit (Safari's engine), Chrome and Firefox, at desktop, iPhone and
iPad sizes, then walks down the page like a reader and FAILS when:

  * a decorative video (autoplay/loop, no controls) that is on screen does not advance
    (played time grows by less than 0.3 s) within 5 s of coming into view;
  * a visible image is still empty (naturalWidth === 0) 6 s after coming into view;
  * a media file (mp4 / image) the page uses answers with anything other than 200/206,
    or an mp4 does not honour a Range request with 206 + Content-Range;
  * more than 4 video downloads run at once while the visitor is still at the top of the
    page (the original bug: a first visit fired 8-10 parallel mp4 downloads that starved
    the headshots sharing the same connection);
  * after leaving the homepage inside the app, homepage clips are still downloading
    2.5 s later or start new downloads, or the next page's headshot takes over 5 s.

Analytics and ad beacons are blocked so test runs never count as visitors.

Usage (from the repo root):
  python3 -m venv .venv && .venv/bin/pip install playwright==1.60.0
  .venv/bin/playwright install webkit firefox chrome
  .venv/bin/python tests/media/check_media.py                      # production
  .venv/bin/python tests/media/check_media.py --base http://127.0.0.1:8000 --engines webkit

Exit code 0 = all good, 1 = at least one failure (details printed and saved to --out).
"""
import argparse, asyncio, json, os, sys, time
from urllib.parse import urlparse
from playwright.async_api import async_playwright

BLOCK = ["**/functions/v1/track-view*", "**/functions/v1/media-health*", "**/connect.facebook.net/**", "**/facebook.com/tr*",
         "**/googleads.g.doubleclick.net/**", "**/google.com/rmkt/**", "**/google.com/pagead/**",
         "**/googletagmanager.com/**", "**/www.google.com/ccm/**", "**/google-analytics.com/**"]
DEVICES = {"desktop": None, "iphone": "iPhone 15", "ipad": "iPad Pro 11"}
VIDEO_WINDOW = 5.0      # seconds a video gets to start once on screen (the brief)
IMAGE_WINDOW = 6.0      # seconds an on-screen image gets to show
NAV_HEADSHOT = 5.0      # seconds the next page's headshot gets after leaving the homepage
HOME_ONLY_CLIPS = ("/video-formats/", "actor-journey", "casting-director-set")
MAX_PARALLEL_MP4 = 4    # banner + 2 queued clips (+1 for an overlapping Safari range request)

# Everything on screen right now: videos that are meant to play, and images that should show.
SNAP = r"""() => {
  const H = innerHeight, W = innerWidth;
  const seen = el => {
    const r = el.getBoundingClientRect();
    if (r.width < 24 || r.height < 24 || r.bottom <= 0 || r.top >= H || r.right <= 0 || r.left >= W) return false;
    let o = 1;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      o *= parseFloat(cs.opacity || '1');
    }
    return o > 0.5;
  };
  const id = el => { if (!el.__mid) el.__mid = 'm' + (++window.__midSeq || (window.__midSeq = 1)); return el.__mid; };
  const played = v => { let s = 0; try { for (let i = 0; i < v.played.length; i++) s += v.played.end(i) - v.played.start(i); } catch (_) {} return s; };
  const vids = [...document.querySelectorAll('video')]
    .filter(v => !v.controls && (v.autoplay || v.loop || v.hasAttribute('autoplay')) && !v.__csOff && !v.__csRest && seen(v))
    .map(v => ({ id: id(v), src: (v.currentSrc || v.getAttribute('src') || v.getAttribute('data-src') || '').replace(location.origin, ''),
                 played: played(v), t: v.currentTime, paused: v.paused, rs: v.readyState, ns: v.networkState,
                 err: v.error ? v.error.code : 0 }));
  const imgs = [...document.querySelectorAll('img')]
    .filter(i => (i.currentSrc || i.getAttribute('src')) && seen(i))
    .map(i => ({ id: id(i), src: (i.currentSrc || i.src).replace(location.origin, ''), ok: i.complete && i.naturalWidth > 0,
                 alt: (i.alt || '').slice(0, 40) }));
  const media = [...document.querySelectorAll('video[src],video source[src],video[poster],img[src]')]
    .map(e => e.currentSrc || e.getAttribute('src') || e.getAttribute('poster'))
    .concat([...document.querySelectorAll('video[poster]')].map(v => v.poster))
    .filter(Boolean).map(u => { try { return new URL(u, location.href).href; } catch (_) { return null; } })
    .filter(u => u && u.startsWith(location.origin));
  return { vids, imgs, media, y: scrollY, max: document.documentElement.scrollHeight - H, H };
}"""


class Run:
    def __init__(self, base, out, mbps=0):
        self.base, self.out, self.mbps = base.rstrip("/"), out, mbps
        self.results, self.failures = [], []
        self.media_urls, self.bad_responses = set(), []

    def tag(self, engine):
        return f" @{self.mbps:g}Mbps" if self.mbps and engine == "chromium" else ""

    def fail(self, where, what, detail=None):
        self.failures.append({"where": where, "what": what, "detail": detail})
        print(f"  FAIL  {where}: {what}" + (f"  {json.dumps(detail)[:300]}" if detail else ""), flush=True)


async def new_context(p, engine, device, chromium_channel):
    launch = {"headless": True}
    if engine == "chromium" and chromium_channel:
        launch["channel"] = chromium_channel          # real Chrome: plays H.264 like visitors' Chrome
    browser = await getattr(p, engine).launch(**launch)
    kw = dict(p.devices[DEVICES[device]]) if DEVICES[device] else {"viewport": {"width": 1440, "height": 900}}
    if engine == "firefox":
        kw.pop("is_mobile", None)
    kw.pop("default_browser_type", None)
    ctx = await browser.new_context(**kw)
    for pat in BLOCK:
        await ctx.route(pat, lambda r: r.abort())
    return browser, ctx


async def open_page(run, ctx, engine):
    page = await ctx.new_page()
    if run.mbps and engine == "chromium":
        # Busy shop / café wifi: every request on the page shares this much bandwidth.
        cdp = await ctx.new_cdp_session(page)
        await cdp.send("Network.enable")
        await cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": 40,
                       "downloadThroughput": run.mbps * 125000, "uploadThroughput": 2 * 125000})
    return page


async def wait_app_ready(page):
    # App rendered and the opening curtain (homepage only) finished, max 12 s.
    try:
        await page.wait_for_function(
            "() => document.querySelector('#root') && document.querySelector('#root').children.length > 0 "
            "&& (!window.__csV2 || window.__CS_INTRO_DONE || !document.querySelector('.s-card'))",
            timeout=12000)
    except Exception:
        pass


async def check_viewport(run, page, where, checked_vids):
    """Give every on-screen video 5 s to advance and every on-screen image 6 s to show."""
    t0 = time.time()
    first = await page.evaluate(SNAP)
    start = {v["id"]: v for v in first["vids"] if v["id"] not in checked_vids}
    moved, last = set(), first
    while time.time() - t0 < max(VIDEO_WINDOW, IMAGE_WINDOW):
        await page.wait_for_timeout(250)
        last = await page.evaluate(SNAP)
        for v in last["vids"]:
            s = start.get(v["id"])
            if s and v["played"] - s["played"] >= 0.3:
                moved.add(v["id"])
        vids_done = all(i in moved for i in start) or time.time() - t0 >= VIDEO_WINDOW
        imgs_done = all(i["ok"] for i in last["imgs"])
        if vids_done and imgs_done:
            break
    run.media_urls.update(first["media"]); run.media_urls.update(last["media"])
    now = {v["id"]: v for v in last["vids"]}
    for vid, s in start.items():
        checked_vids.add(vid)
        if vid not in moved and vid in now:            # still on screen and never advanced
            run.fail(where, "video did not play within 5 s", now[vid])
    for i in last["imgs"]:
        if not i["ok"]:
            run.fail(where, "visible image still empty after 6 s", i)
    return last


async def walk_page(run, ctx, engine, device, path):
    where = f"{engine}/{device}{run.tag(engine)} {path}"
    page = await open_page(run, ctx, engine)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)[:200]))

    def on_resp(r):
        u = r.url
        if r.request.resource_type in ("media", "image") and u.startswith(run.base) and r.status not in (200, 204, 206, 304):
            run.bad_responses.append({"where": where, "url": u, "status": r.status})
    page.on("response", on_resp)
    live, peak, at_top = set(), [0, []], [True]

    def mp4_start(r):
        if ".mp4" in r.url:
            live.add(r)
            if at_top[0] and len(live) > peak[0]:     # the first-visit burst, before the reader scrolls
                peak[0], peak[1] = len(live), sorted({x.url.split("/")[-1].split("?")[0] for x in live})
    page.on("request", mp4_start)
    page.on("requestfinished", lambda r: live.discard(r))
    page.on("requestfailed", lambda r: live.discard(r))
    t0 = time.time()
    await page.goto(run.base + path, wait_until="domcontentloaded", timeout=60000)
    await wait_app_ready(page)
    checked, steps, n_vids, n_imgs, vsrc = set(), 0, set(), set(), set()
    while True:
        snap = await check_viewport(run, page, where, checked)
        n_vids.update(v["id"] for v in snap["vids"]); n_imgs.update(i["id"] for i in snap["imgs"])
        vsrc.update(v["src"].split("/")[-1].split("?")[0] for v in snap["vids"])
        steps += 1
        if snap["y"] >= snap["max"] - 2 or steps >= 40:
            break
        at_top[0] = False
        await page.evaluate("() => scrollBy(0, Math.round(innerHeight * 0.8))")
        await page.wait_for_timeout(300)
    if errors:
        run.fail(where, "JavaScript error on page", errors[:3])
    if peak[0] > MAX_PARALLEL_MP4:
        run.fail(where, f"{peak[0]} video downloads ran at once on arrival (max {MAX_PARALLEL_MP4})", peak[1])
    fails_here = [f for f in run.failures if f["where"] == where]
    if fails_here and run.out:
        try:
            await page.screenshot(path=os.path.join(run.out, f"{engine}-{device}-{path.strip('/') or 'home'}.png"))
        except Exception:
            pass
    run.results.append({"where": where, "ok": not fails_here, "videos": len(n_vids), "images": len(n_imgs),
                        "screens": steps, "secs": round(time.time() - t0, 1), "clips": sorted(vsrc),
                        "peak_parallel_mp4": peak[0], "peak_files": peak[1]})
    print(f"  {'ok  ' if not fails_here else 'BAD '}  {where}: {len(n_vids)} videos, {len(n_imgs)} images over "
          f"{steps} screens in {time.time() - t0:.0f}s, peak {peak[0]} mp4 at once on arrival  {sorted(vsrc)}", flush=True)
    await page.close()


async def leave_home(run, ctx, engine, device):
    """Cold homepage, then go to the Agency Directory inside the app (the Apple Store path)."""
    where = f"{engine}/{device}{run.tag(engine)} / -> /agency-directory"
    page = await open_page(run, ctx, engine)
    started, live = [], set()

    def st(r):
        if ".mp4" in r.url:
            started.append((time.time(), r.url)); live.add(r)
    page.on("request", st)
    page.on("requestfinished", lambda r: live.discard(r))
    page.on("requestfailed", lambda r: live.discard(r))
    await page.goto(run.base + "/", wait_until="domcontentloaded", timeout=60000)
    await wait_app_ready(page)
    await page.wait_for_timeout(3000)
    t_nav = time.time()
    await page.evaluate("""() => { const a=[...document.querySelectorAll('a[href]')].find(a=>a.getAttribute('href')==='/agency-directory');
        if (a) a.click(); else { history.pushState(null,'','/agency-directory'); dispatchEvent(new PopStateEvent('popstate')); } }""")
    shown, leftover = None, None
    while time.time() - t_nav < 10:
        await page.wait_for_timeout(250)
        st = await page.evaluate("""() => { const i=[...document.querySelectorAll('img')].filter(i=>{const r=i.getBoundingClientRect();
              return r.width>80&&r.height>80&&r.bottom>0&&r.top<innerHeight;});
              return {n:i.length, empty:i.filter(x=>!(x.complete&&x.naturalWidth>0)).map(x=>(x.currentSrc||x.src).split('/').pop())}; }""")
        if leftover is None and time.time() - t_nav >= 2.5:
            leftover = sorted({r.url.replace(run.base, "") for r in live if any(k in r.url for k in HOME_ONLY_CLIPS)})
        if st["n"] and not st["empty"] and shown is None:
            shown = time.time() - t_nav
        if shown is not None and leftover is not None:
            break
    if leftover is None:
        leftover = sorted({r.url.replace(run.base, "") for r in live if any(k in r.url for k in HOME_ONLY_CLIPS)})
    late = [u.replace(run.base, "") for t, u in started if t - t_nav > 1.5 and any(k in u for k in HOME_ONLY_CLIPS)]
    if shown is None or shown > NAV_HEADSHOT:
        run.fail(where, f"headshots after leaving the homepage took {'>10' if shown is None else round(shown, 1)} s", st)
    if late:
        run.fail(where, "homepage clips started new downloads after leaving the homepage", sorted(set(late))[:6])
    if leftover:
        run.fail(where, "homepage clips still downloading 2.5 s after leaving the homepage", leftover[:6])
    ok = shown is not None and shown <= NAV_HEADSHOT and not late and not leftover
    run.results.append({"where": where, "ok": ok, "headshot_secs": None if shown is None else round(shown, 1)})
    print(f"  {'ok  ' if ok else 'BAD '}  {where}: headshots in {'-' if shown is None else round(shown, 1)} s, "
          f"{len(late)} late + {len(leftover)} leftover homepage clip downloads", flush=True)
    await page.close()


async def check_urls(run, ctx):
    """Every same-origin mp4 must answer 206 to a Range request; every image must answer 200."""
    page = await ctx.new_page()
    await page.goto(run.base + "/robots.txt", wait_until="domcontentloaded", timeout=60000)
    urls = sorted(u for u in run.media_urls if urlparse(u).path.split(".")[-1].lower() in
                  ("mp4", "jpg", "jpeg", "png", "webp", "avif", "gif", "svg"))
    res = await page.evaluate("""async urls => Promise.all(urls.map(async u => {
        const mp4 = /\\.mp4(\\?|$)/i.test(u);
        try {
          const r = await fetch(u, {cache: 'no-store', headers: mp4 ? {Range: 'bytes=0-1'} : {}});
          const out = {u, mp4, status: r.status, cr: r.headers.get('content-range') || '', ct: r.headers.get('content-type') || ''};
          try { await r.body.cancel(); } catch (_) {}
          return out;
        } catch (e) { return {u, mp4, status: 0, err: String(e).slice(0, 80)}; }
    }))""", urls)
    bad = 0
    for r in res:
        if r["mp4"] and not (r["status"] == 206 and r.get("cr", "").startswith("bytes 0-1/")):
            run.fail("media URL", "mp4 does not support Range (want 206 + Content-Range)", r); bad += 1
        elif not r["mp4"] and r["status"] != 200:
            run.fail("media URL", f"image answered {r['status']}", r); bad += 1
    for b in run.bad_responses:
        run.fail(b["where"], f"media answered {b['status']} during page load", b["url"])
    print(f"  {'ok  ' if not bad else 'BAD '}  media URLs: {len(res)} checked "
          f"({sum(1 for r in res if r['mp4'])} mp4 with Range), {bad} bad", flush=True)
    await page.close()


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="https://www.castslate.com")
    ap.add_argument("--engines", default="webkit,chromium,firefox")
    ap.add_argument("--devices", default="desktop,iphone,ipad")
    ap.add_argument("--pages", default="/,/agency-directory,/manager-mode")
    ap.add_argument("--chromium-channel", default="chrome", help="'' for Playwright's own Chromium (no H.264)")
    ap.add_argument("--no-nav", action="store_true", help="skip the leave-the-homepage check")
    ap.add_argument("--throttle-mbps", type=float, default=0,
                    help="Chrome only: share this much bandwidth across the page (e.g. 8 = busy shop wifi)")
    ap.add_argument("--out", default="media-check-report")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    run = Run(a.base, a.out, a.throttle_mbps)
    async with async_playwright() as p:
        for engine in a.engines.split(","):
            for device in a.devices.split(","):
                print(f"[{engine} / {device}]", flush=True)
                for path in a.pages.split(","):
                    browser, ctx = await new_context(p, engine, device, a.chromium_channel)   # cold: first visit
                    try:
                        await walk_page(run, ctx, engine, device, path)
                    except Exception as e:
                        run.fail(f"{engine}/{device} {path}", "page could not be checked", str(e)[:300])
                    await browser.close()
                if not a.no_nav and "/" in a.pages.split(","):
                    browser, ctx = await new_context(p, engine, device, a.chromium_channel)
                    try:
                        await leave_home(run, ctx, engine, device)
                    except Exception as e:
                        run.fail(f"{engine}/{device} nav", "navigation check could not run", str(e)[:300])
                    await browser.close()
        browser, ctx = await new_context(p, a.engines.split(",")[0], "desktop", a.chromium_channel)
        await check_urls(run, ctx)
        await browser.close()
    report = {"base": a.base, "when": time.strftime("%Y-%m-%d %H:%M:%S"), "results": run.results, "failures": run.failures}
    with open(os.path.join(a.out, "report.json"), "w") as f:
        json.dump(report, f, indent=1)
    gh = os.environ.get("GITHUB_STEP_SUMMARY")
    if gh:
        with open(gh, "a") as f:
            f.write(f"## Media check: {a.base}\n\n| Check | Result |\n|---|---|\n")
            for r in run.results:
                f.write(f"| {r['where']} | {'ok' if r['ok'] else '**FAIL**'} |\n")
            for x in run.failures:
                f.write(f"\n- **{x['where']}**: {x['what']} `{json.dumps(x['detail'])[:200]}`")
    for x in run.failures:                       # GitHub annotation lines (visible on the commit)
        if os.environ.get("GITHUB_ACTIONS"):
            print(f"::error title=Media check::{x['where']}: {x['what']}")
    print(f"\n{len(run.results)} checks, {len(run.failures)} failures", flush=True)
    sys.exit(1 if run.failures else 0)


if __name__ == "__main__":
    asyncio.run(main())
