"""Smoke test of a local copy (smooth-smoke branch only, never merged): pages mount with no new errors,
admin.js loads on demand without clashing with app.js."""
import asyncio, json, sys
from playwright.async_api import async_playwright
PAGES = ["/", "/browse-castings", "/classes", "/login", "/register-talent", "/agency-directory", "/casting-directory",
         "/school-directory", "/studios", "/manager-mode", "/pricing", "/faq", "/first-frame", "/tapelink"]
async def check(p, engine, base, label):
    b = await (p.webkit.launch() if engine == "webkit" else p.chromium.launch(channel="chrome"))
    for path in PAGES:
        ctx = await b.new_context(viewport={"width": 1280, "height": 860})
        page = await ctx.new_page(); errs = []
        page.on("pageerror", lambda e: errs.append("PAGEERROR " + str(e)[:200]))
        page.on("console", lambda m: errs.append("CONSOLE " + m.text[:160]) if m.type == "error" else None)
        try:
            await page.goto(base + path, wait_until="load", timeout=60000)
            await page.wait_for_timeout(6000)
            mounted = await page.evaluate("() => !!(document.getElementById('root') && document.getElementById('root').childElementCount)")
            txt = await page.evaluate("() => (document.getElementById('root')||{}).innerText ? document.getElementById('root').innerText.length : 0")
            extra = {}
            if path == "/":
                extra = await page.evaluate("""async () => { const r = {before: typeof AdminPage, acgBefore: typeof ACG};
                    try { if (typeof csLoadAdmin === 'function') { await csLoadAdmin(); } r.after = typeof AdminPage; r.acg = typeof ACG !== 'undefined' && typeof ACG.generateBatch; } catch (e) { r.err = String(e); }
                    r.scripts = Array.from(document.scripts).map(s => s.src).filter(s => /app\\.js|admin\\.js/.test(s)).map(s => s.replace(/^https?:\\/\\/[^/]+/, ''));
                    return r; }""")
                await page.wait_for_timeout(1500)
            print("SMOKE " + json.dumps({"label": label, "engine": engine, "page": path, "mounted": mounted, "textLen": txt, "errors": errs[:8], **extra}), flush=True)
        except Exception as ex:
            print("SMOKE " + json.dumps({"label": label, "engine": engine, "page": path, "fail": str(ex)[:200], "errors": errs[:8]}), flush=True)
        await ctx.close()
    await b.close()
async def main():
    async with async_playwright() as p:
        for engine in ("chrome", "webkit"):
            for arg in sys.argv[1:]:
                label, base = arg.split("=", 1)
                await check(p, engine, base, label)
asyncio.run(main())
