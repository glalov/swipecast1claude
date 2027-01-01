import re, datetime, subprocess, os, sys, tempfile, shutil, time

BUILD_VERSION = datetime.datetime.utcnow().strftime("%Y%m%d-%H%M%S")
MON_CSS = open("assets/mon/mon.css", encoding="utf-8").read()
MON_JS = open("assets/mon/snow.js", encoding="utf-8").read() + "\n" + open("assets/mon/newyear.js", encoding="utf-8").read() + "\n" + open("assets/mon/mon.js", encoding="utf-8").read()  # snow and New Year first: mon.js starts them
JSC = "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc"
BABEL_CACHE = os.path.expanduser("~/.castslate_babel_standalone.js")
# Self-hosted @font-face rules for DM Sans + Source Serif 4 (2026-10-21). Their
# latin files are preloaded in the head so they download alongside app.js instead
# of after React mounts (~19s on a slow connection, which made headings change
# shape late). Same files/axes Google served — no visual change. Other subsets in
# this CSS still point at fonts.gstatic.com and only load if those characters appear.
SELF_FONTS_CSS = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor/fonts/fonts.css"), encoding="utf-8").read().strip()
# Icon stylesheet + small icon font made by tools/build-icons.py (its two file names, one per line).
ICONS_CSS, ICONS_FONT = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor/icons/current.txt"), encoding="utf-8").read().split()
SELF_FONT_PRELOADS = ["/vendor/fonts/dmsans-latin-206ef647.woff2", "/vendor/fonts/serif-latin-0d04bb72.woff2", "/vendor/fonts/fraunces-latin-9fe3e924.woff2"]
SELF_FONT_PRELOAD_TAGS = "\n".join(f'  <link rel="preload" as="font" type="font/woff2" href="{u}" crossorigin/>' for u in SELF_FONT_PRELOADS)

# ── Download Babel standalone if not cached ──────────────────────────────────
def ensure_babel():
    if os.path.exists(BABEL_CACHE) and os.path.getsize(BABEL_CACHE) > 2_000_000:
        return True
    print("  Downloading Babel standalone (~3MB, cached for future builds)…")
    try:
        r = subprocess.run(
            ["curl", "-s", "--max-time", "60",
             "https://cdn.jsdelivr.net/npm/@babel/standalone/babel.min.js",
             "-o", BABEL_CACHE],
            capture_output=True, timeout=70
        )
        return r.returncode == 0 and os.path.getsize(BABEL_CACHE) > 2_000_000
    except Exception as e:
        print(f"  WARNING: Could not download Babel: {e}")
        return False

# ── Compile JSX → plain JS using jsc + Babel ─────────────────────────────────
def compile_jsx(jsx_source):
    if not os.path.exists(JSC):
        return None, "jsc not found"
    if not ensure_babel():
        return None, "Babel standalone unavailable"

    # Write JSX to a temp file (avoids shell quoting issues)
    tmp_jsx = tempfile.NamedTemporaryFile(suffix=".jsx", delete=False, mode="w", encoding="utf-8")
    tmp_jsx.write(jsx_source)
    tmp_jsx.close()

    # Build the JSC compile script
    shim = """
var globalThis=this,global=this,window=this;
var process={env:{NODE_ENV:'production'},version:'v18.0.0'};
var console={log:function(){},warn:function(){},error:function(){},debug:function(){},info:function(){},trace:function(){}};
var performance={now:function(){return 0;}};
"""
    compile_script = shim + open(BABEL_CACHE, encoding="utf-8").read() + f"""
var src = readFile({repr(tmp_jsx.name)});
try {{
  var result = Babel.transform(src, {{
    presets: ['react'],
    plugins: [['transform-react-jsx', {{runtime:'classic'}}]],
    comments: false,
    compact: true
  }});
  print(result.code);
}} catch(e) {{
  print('BABEL_ERROR:' + e.message);
}}
"""
    tmp_script = tempfile.NamedTemporaryFile(suffix=".js", delete=False, mode="w", encoding="utf-8")
    tmp_script.write(compile_script)
    tmp_script.close()

    try:
        result = subprocess.run(
            [JSC, tmp_script.name],
            capture_output=True, text=True, timeout=120
        )
        output = result.stdout
        if output.startswith("BABEL_ERROR:"):
            return None, output[len("BABEL_ERROR:"):].strip()
        if not output.strip():
            return None, f"jsc produced no output (stderr: {result.stderr[:200]})"
        return output, None
    except subprocess.TimeoutExpired:
        return None, "Babel compilation timed out (>120s)"
    except Exception as e:
        return None, str(e)
    finally:
        os.unlink(tmp_jsx.name)
        os.unlink(tmp_script.name)


# ── Prepare JSX source ────────────────────────────────────────────────────────
jsx_raw = open("swipecast-full.jsx", "r", encoding="utf-8").read()
jsx_raw = re.sub(r'^\s*import\s+.*?from\s+["\'][^"\']+["\'];?\s*\n', '', jsx_raw, count=1, flags=re.MULTILINE)
jsx_raw = jsx_raw.replace("export default function App", "function App")
jsx_raw += "\nReactDOM.createRoot(document.getElementById('root')).render(React.createElement(CsRoot, null));\n"
# SEO crawler block (#cs-seo, sits NEXT TO #root) goes as soon as the app mounts.
jsx_raw += "\ntry{var __seo=document.getElementById('cs-seo');if(__seo)__seo.remove();}catch(_){}\n"

# ── Compile at build time, with retries ──────────────────────────────────────
# Production MUST ship the pre-compiled app.js. The in-browser Babel path
# (app.jsx) is a LOCAL-DEV convenience only, opt-in via --dev — that file is
# untracked, so committing/deploying it 404s the app bundle and downs the whole
# site (this is exactly what happened on 2026-07-08). Guardrails below make a
# failed compile abort loudly instead of silently shipping a broken build.
DEV_RUNTIME_BABEL = ("--dev" in sys.argv) or (os.environ.get("CASTSLATE_DEV") == "1")
MAX_ATTEMPTS = 5

# ── Split bundle (2026-12-21) ────────────────────────────────────────────────
# The admin area (casting generator data + admin pages, ~40% of the source) is compiled into its own file,
# admin.js, loaded only when an admin opens the Admin page (CsAdminLazy in the JSX). Every visitor downloads
# and runs a much smaller app.js. Both files are classic scripts, so admin.js sees app.js's top-level names.
# Guard: nothing outside the block may use a name declared inside it, except AdminPage (through CsAdminLazy);
# otherwise the build stops, because that name would not exist for visitors.
ADMIN_START, ADMIN_END = "// @@CS-ADMIN-CHUNK-START", "// @@CS-ADMIN-CHUNK-END"
admin_raw = None
_ma = re.search(r'^' + re.escape(ADMIN_START) + r'$', jsx_raw, flags=re.M)
_mb = re.search(r'^' + re.escape(ADMIN_END) + r'$', jsx_raw, flags=re.M)
if not DEV_RUNTIME_BABEL and _ma and _mb:
    _a = _ma.start(); _b = _mb.end()
    admin_raw = jsx_raw[_a:_b]
    _main = jsx_raw[:_a] + jsx_raw[_b:]
    _names = re.findall(r'^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)', admin_raw, flags=re.M)
    _names = [x or y for x, y in _names]
    _leaks = [n for n in _names if n != "AdminPage" and re.search(r'(?<![\w$.])' + re.escape(n) + r'(?![\w$])', _main)]
    if _leaks or "AdminPage" not in _names:
        print(f"  ✗ BUILD ABORTED — admin split: names used outside the admin block: {_leaks or 'AdminPage missing'}")
        print("    Move the shared code out of the @@CS-ADMIN-CHUNK block. NO files were changed.")
        sys.exit(1)
    jsx_raw = _main

def compile_with_retries(src, what):
    out, err = None, None
    for attempt in range(1, MAX_ATTEMPTS + 1):
        out, err = compile_jsx(src)
        if out:
            note = "" if attempt == 1 else f" — succeeded on attempt {attempt}"
            print(f"  ✓ {what} pre-compiled ({len(out):,} chars){note}")
            return out, None
        print(f"  ⚠ {what} compile attempt {attempt}/{MAX_ATTEMPTS} failed: {err}")
        if attempt < MAX_ATTEMPTS:
            wait = 2 * attempt
            print(f"    retrying in {wait}s (compile failures are usually transient)…")
            time.sleep(wait)
    return None, err

compiled_js, compile_err = None, None
compiled_admin = None
if DEV_RUNTIME_BABEL:
    print("  --dev: skipping build-time compile (in-browser Babel — LOCAL PREVIEW ONLY)")
else:
    print("  Compiling JSX…")
    compiled_js, compile_err = compile_with_retries(jsx_raw, "JSX")
    if compiled_js and admin_raw is not None:
        compiled_admin, compile_err = compile_with_retries(admin_raw, "Admin JSX")
        if not compiled_admin or "function AdminPage(" not in compiled_admin:
            compiled_js = None
            compile_err = compile_err or "admin.js has no AdminPage"

if compiled_js:
    USE_BABEL_RUNTIME = False
elif DEV_RUNTIME_BABEL:
    USE_BABEL_RUNTIME = True
else:
    # HARD STOP before any output file is written — the current, working build
    # stays untouched on disk, so a transient failure can never ship a broken
    # site or leave a deployable-but-broken artifact behind.
    print("")
    print(f"  ✗ BUILD ABORTED — JSX compilation failed after {MAX_ATTEMPTS} attempts.")
    print(f"    Last error: {compile_err}")
    print("    NO files were changed; the deployed build is untouched, so nothing")
    print("    broken can be committed or pushed.")
    print("    → Re-run  python3 build-html.py  (transient jsc failures usually clear).")
    print("    → Local preview only (never commit):  python3 build-html.py --dev")
    sys.exit(1)

# ── Externalize the app bundle into a single file ─────────────────────────────
# The app is identical for every route — only the <head> SEO tags differ. By
# loading the app from one external file we can pre-render a tiny self-canonical
# HTML file per crawlable route without duplicating the (huge) app on disk.
if not USE_BABEL_RUNTIME:
    APP_FILE = "app.js"
    compiled_js = compiled_js.replace("__CS_BUILD_VERSION__", BUILD_VERSION)
    open(APP_FILE, "w", encoding="utf-8").write(compiled_js)
    if compiled_admin:
        open("admin.js", "w", encoding="utf-8").write(compiled_admin)
    # Sequenced boot (see loader below): the intro owns the main thread for
    # its opening beat. All payloads start DOWNLOADING at t=0 via preload
    # hints; EXECUTION of react -> react-dom -> supabase -> client init ->
    # app.js begins ~0.9s after the first painted frame, so compiling the
    # multi-MB app can never eat the logo fade. The ready-gated curtain
    # absorbs the wait, so total time-to-site is unchanged.
    BOOT_LOADER = '''  <script>
    (function(){
      var STEPS=[
        "/vendor/react.production.min.js",
        "/vendor/react-dom.production.min.js",
        "/vendor/supabase.min.js",
        "INIT",
        "__APPSRC__"
      ];
      function step(){
        var it=STEPS.shift();
        if(it===undefined)return;
        if(it==="INIT"){
          try{window.__CS_INIT_SB();}catch(e){}
          step();
          return;
        }
        if(it.indexOf("/app.js")>-1&&!appWaited){appWaited=true;waitApp(function(){try{if(window.__csBannerGo)window.__csBannerGo();}catch(e){}setTimeout(function(){add(it);},0);});return;}
        add(it);
      }
      function add(it){
        var sc=document.createElement('script');
        sc.src=it;
        /* 2026-12-18: the curtain reads __csAppRan to tell "app.js still downloading" (keep the logo up) from "app.js ran
           but no site appeared" (let the curtain fall). */
        var isApp=it.indexOf("/app.js")>-1;
        sc.onload=function(){if(isApp)window.__csAppRan=Date.now();step();};
        sc.onerror=function(){if(isApp)window.__csAppRan=Date.now();step();};   /* keep booting; init + app have their own guards */
        document.body.appendChild(sc);
      }
      /* 2026-12-17: app.js is added only once its preload has finished downloading (it downloads from t=0 either way, so
         nothing waits longer). In that gap the homepage banner gets its turn to start downloading (window.__csBannerGo),
         instead of sharing the line with app.js for the whole download. 20 s cap, as a floor only (the load event always
         comes, success or error). Browsers without preload: added straight away. */
      var appWaited=false;
      function waitApp(cb){
        var done=false,f=function(){if(done)return;done=true;cb();};
        var ln=null;try{ln=document.querySelector('link[rel="preload"][href*="/app.js"]');}catch(e){}
        var ok=false;try{ok=!!(ln&&ln.relList&&ln.relList.supports&&ln.relList.supports('preload'));}catch(e){}
        if(!ok||window.__csAppPre){f();return;}
        ln.addEventListener('load',f);ln.addEventListener('error',f);
        setTimeout(f,20000);
      }
      var fired=false;
      function once(){if(fired)return;fired=true;step();}
      var noHold=false;
      try{noHold=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;}catch(e){}
      if(window.__CS_MEMBER_HOST)noHold=true;
      if(noHold||!document.getElementById('cs-intro')){once();return;}
      /* ?intro=v2 test (2026-12-03): measured in Chrome, the pen worker froze ~0.77s while app.js ran, so on the
         first page of a visit app.js waits until the pen has finished drawing (the turn after it is compositor-timed). */
      function boot(){
        /* 2026-12-29: the arrows opening replaced the pen and lost this wait (app.js froze Safari ~0.43s while the name slid
           out). Tied to the opening's own class now, so it holds whenever the arrows play. */
        var hold=(window.__csV2&&document.querySelector('#cs-intro.cs-ar'))?1640:900;
        requestAnimationFrame(function(){setTimeout(once,hold);});
        setTimeout(once,hold+700);   /* hidden tab: rAF never fires - boot anyway */
      }
      /* loaded in the background by Chrome (prerender): start with the opening, when the page is on screen (its listener was added first) */
      if(document.prerendering)document.addEventListener('prerenderingchange',boot,{once:true});else boot();
    })();
  </script>'''
    app_tag = BOOT_LOADER.replace("__APPSRC__", f"/app.js?v={BUILD_VERSION}")
    head_vendor = ''
    preload_tags = f'''  <link rel="preload" as="script" href="/vendor/react.production.min.js"/>
  <link rel="preload" as="script" href="/vendor/react-dom.production.min.js"/>
  <link rel="preload" as="script" href="/vendor/supabase.min.js"/>
  <script>/* Homepage: ask for the news (13 KB) the moment app.js is in, not after it has started (2026-12-30), so the news is there when the page opens instead of pushing it down later. app.js picks the answers up (csEarlyGet). */
  window.__csEarly=function(){{if(window.__csE||location.pathname!=="/"||!window.fetch)return;var g=function(u){{var p=fetch(u);p.catch(function(){{}});return p;}};window.__csE={{"/api/public-info?part=core":g("/api/public-info?part=core")}};}};</script>
  <link rel="preload" as="script" href="/app.js?v={BUILD_VERSION}" onload="window.__csAppPre=1;window.__csEarly&&__csEarly()" onerror="window.__csAppPre=1"/>'''
    sb_tag = ''
    babel_cdn = ''
else:
    # Reached ONLY via --dev. Writes an UNTRACKED app.jsx loaded through
    # in-browser Babel — a LOCAL PREVIEW artifact. Never commit or deploy it.
    print("  ⚠ DEV BUILD: in-browser Babel (app.jsx) — DO NOT COMMIT OR DEPLOY.")
    APP_FILE = "app.jsx"
    open(APP_FILE, "w", encoding="utf-8").write(jsx_raw)
    # Babel standalone supports `src` on text/babel scripts.
    # Dev fallback: original immediate tags, init runs right after supabase.
    app_tag = ('  <script>window.__CS_INIT_SB();</script>\n'
               f'  <script type="text/babel" data-presets="react" src="/app.jsx?v={BUILD_VERSION}" defer></script>')
    head_vendor = ('  <script src="/vendor/react.production.min.js" defer></script>\n'
                   '  <script src="/vendor/react-dom.production.min.js" defer></script>')
    preload_tags = ''
    sb_tag = '  <script src="/vendor/supabase.min.js"></script>\n'
    babel_cdn = '  <script src="https://cdn.jsdelivr.net/npm/@babel/standalone/babel.min.js"></script>'

pre_compiled_flag = str(not USE_BABEL_RUNTIME).lower()
SITE = "https://www.castslate.com"

# ── Per-route asset preloads ──────────────────────────────────────────────────
# Images inside the app cannot be DISCOVERED until app.js has downloaded, waited
# out the intro hold (~0.9s, see BOOT_LOADER) and rendered — so an <img> below
# the fold starts its request several seconds into the page, and paints while
# the visitor is already reading past it. A preload hint in the head is the fix:
# the browser starts the fetch during HTML parse, in parallel with the vendor
# scripts, so the bytes are in cache before React ever mounts the element.
# Keep this route-scoped — preloading the studio strip on all 18 routes would
# spend the budget on pages that never show it.
STUDIO_LOGOS = ["netflix", "hbo", "disney", "sony", "paramount", "marvel"]
CDX_STUDIO_LOGOS = ["warner-mono", "universal-pad", "miramax", "newline", "dcstudios", "columbia"]
ROUTE_PRELOADS = {
    "/agency-directory": [(f"/logos/{n}.svg", "image") for n in STUDIO_LOGOS],
    "/casting-directory": [(f"/logos/{n}.svg", "image") for n in CDX_STUDIO_LOGOS]
                        + [(f"/assets/cdx-cards/cdx-card-{i}.jpg", "image") for i in (1, 2, 3)],    "/contact": [("/assets/contact/contact-map-navy-streets2.svg", "image")],
}

def route_preload_tags(path):
    return "".join(
        f'\n  <link rel="preload" as="{kind}" href="{href}"/>'
        for href, kind in ROUTE_PRELOADS.get(path, [])
    )

# ── HTML template ─────────────────────────────────────────────────────────────
# title / desc / canonical are per-route; everything else is shared. The app
# still patches these client-side on SPA navigation via setPageSEO(), but the
# initial server-served HTML now declares the correct canonical for each URL,
# which is what Google indexes.
def render_page(title, desc, canonical, extra_preload="", seo_more="", head_ld=""):
    # Crawler text block (2026-09-30): the page's own heading + summary, NEXT TO
    # #root (never inside — the intro curtain and boot watchdog read any child of
    # #root as "React mounted"). Visually hidden; the app removes it on mount.
    import html as _h
    _seo_h1 = _h.escape(title.split(" | ")[0], quote=False)
    _seo_p = _h.escape(desc, quote=False)
    return f'''<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <!-- Member domains (2026-11-29): a Premium actor's own domain (ninaross.com) is served by
       this same site. Anything that isn't castslate.com / *.vercel.app / localhost is a
       member domain: the app shows only that actor's page, with no intro, pixel, ads tag
       or assistant. On localhost, ?cs_member_host=<domain> simulates one for testing. -->
  <script>
  (function(){{
    try{{
      var h=location.hostname.toLowerCase(),m=null;
      var local=/^(localhost|127\.0\.0\.1|\[::1\])$/.test(h);
      if(local)m=(new URLSearchParams(location.search).get('cs_member_host')||'').toLowerCase().replace(/^www\\./,'')||null;
      else if(!/(^|\.)castslate\.com$|\.vercel\.app$/.test(h))m=h.replace(/^www\./,'');
      if(m){{window.__CS_MEMBER_HOST=m;window.__CS_CASTORIA_OFF=true;document.documentElement.className+=' cs-member';}}
      /* No-flash (owner 2026-12-01, Google clicks): paint the page black from the very first frame, before the
         black intro curtain exists, so there is never a white/other-colour blink. Removed the moment the curtain
         starts falling (go) or the intro is skipped (csIntroDone). */
      else{{var rm=false;try{{rm=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;}}catch(e){{}}if(!rm)document.documentElement.className+=' cs-pre';}}
    }}catch(e){{}}
  }})();
  </script>
  <!-- Full-screen film opening on the homepage (assets/mon, owner, live 2026-12-22). /?mon=0 = the previous homepage. -->
  <script>window.__csMon=!window.__CS_MEMBER_HOST&&!/[?&]mon=0(&|$)/.test(location.search);if(window.__csMon&&(location.pathname==='/'||location.pathname==='/index.html'))document.documentElement.className+=' mon';</script>
  <style>{MON_CSS}</style>
  <style>html.cs-pre,html.cs-pre body{{background:#0A0A0A}}.cs-member #cs-intro,.cs-member #cs-seo,.cs-member #cs-stub-launch,.cs-member #cs-loading .logo{{display:none!important}}</style>
  <title>{title}</title>
  <meta name="description" content="{desc}"/>
  <meta name="robots" content="index, follow"/>
  <meta name="theme-color" content="#6366f1"/>
  <meta name="google-site-verification" content="yMDmFzYmFlDLSIqxjBMRSD-Lzmsk57k9rr2UZUdjBbM"/>
  <meta name="msvalidate.01" content="A52953180F28A4CBCD8D5EB0B1928C68"/>
  <!-- Meta Pixel Code (Facebook / Instagram ads — pixel ID 771635836224410) -->
  <!-- Gated on the cookie panel's advertising choice. Consent here is OPT-OUT
       (CPRA), not opt-in like GDPR: with no saved record the visitor has made no
       choice, so the pixel loads exactly as it always has. It is suppressed only
       on an explicit opt-out — "do not sell or share", or advertising switched
       off and saved. When suppressed we simply never define fbq, so the in-app
       fbq('track',...) calls elsewhere become no-ops on their own rather than
       needing a guard at every call site. Must stay inline and synchronous in
       the head: a deferred check would race the pixel it is meant to stop. -->
  <script>
  (function(){{
    if(window.__CS_MEMBER_HOST)return;
    try{{
      var raw=localStorage.getItem('sc_cookie_prefs_v1');
      if(raw){{
        var p=JSON.parse(raw)||{{}};
        if(p.doNotSell===true||p.social===false||p.marketing===false)return;
      }}
    }}catch(e){{}}
  !function(f,b,e,v,n,t,s)
  {{if(f.fbq)return;n=f.fbq=function(){{n.callMethod?
  n.callMethod.apply(n,arguments):n.queue.push(arguments)}};
  if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
  n.queue=[];t=b.createElement(e);t.async=!0;
  t.src=v;s=b.getElementsByTagName(e)[0];
  s.parentNode.insertBefore(t,s)}}(window, document,'script',
  'https://connect.facebook.net/en_US/fbevents.js');
  fbq('init', '771635836224410');
  fbq('track', 'PageView');
  }})();
  </script>
  <noscript><img height="1" width="1" style="display:none"
  src="https://www.facebook.com/tr?id=771635836224410&amp;ev=PageView&amp;noscript=1"/></noscript>
  <!-- End Meta Pixel Code -->
  <!-- Google Ads tag — conversion tracking for Premium purchases only.
       Same opt-out gate as the Meta pixel above (CPRA: loads unless the visitor
       explicitly opted out of "do not sell" or marketing). Loading it on every
       page matters: it stores the ad click id (gclid) when someone lands from an
       ad, so a Premium purchase days later is still credited to that click.
       Empty GADS_ID = tag not loaded at all; the purchase event in the app then
       no-ops because window.gtag is never defined. -->
  <script>
  (function(){{
    var GADS_ID='AW-18251715235';
    var GADS_PURCHASE_LABEL='TvbMCOupivkcEKOljP9D';
    if(!GADS_ID||window.__CS_MEMBER_HOST)return;
    try{{
      var raw=localStorage.getItem('sc_cookie_prefs_v1');
      if(raw){{
        var p=JSON.parse(raw)||{{}};
        if(p.doNotSell===true||p.marketing===false)return;
      }}
    }}catch(e){{}}
    window.dataLayer=window.dataLayer||[];
    window.gtag=function(){{dataLayer.push(arguments);}};
    gtag('js',new Date());
    gtag('config',GADS_ID);
    if(GADS_PURCHASE_LABEL)window.SC_GADS_PURCHASE=GADS_ID+'/'+GADS_PURCHASE_LABEL;
    var t=document.createElement('script');t.async=true;
    t.src='https://www.googletagmanager.com/gtag/js?id='+GADS_ID;
    document.head.appendChild(t);
  }})();
  </script>
  <!-- End Google Ads tag -->
  <link rel="canonical" href="{canonical}"/>
  <!-- Open Graph -->
  <meta property="og:site_name" content="CastSlate"/>
  <meta property="og:type" content="website"/>
  <meta property="og:title" content="{title}"/>
  <meta property="og:description" content="{desc}"/>
  <meta property="og:url" content="{canonical}"/>
  <!-- Share image (owner 2026-11-25): on-set photo with an open clapper. Google crops it to a small square, which a text card could not survive. -->
  <meta property="og:image" content="https://www.castslate.com/assets/og/castslate-on-set.jpg"/>
  <meta property="og:image:secure_url" content="https://www.castslate.com/assets/og/castslate-on-set.jpg"/>
  <meta property="og:image:type" content="image/jpeg"/>
  <meta property="og:image:width" content="1200"/>
  <meta property="og:image:height" content="630"/>
  <meta property="og:image:alt" content="Actors on a film set with an open clapperboard — CastSlate casting calls"/>
  <!-- Twitter / X Card -->
  <meta name="twitter:card" content="summary_large_image"/>
  <meta name="twitter:title" content="{title}"/>
  <meta name="twitter:description" content="{desc}"/>
  <meta name="twitter:image" content="https://www.castslate.com/assets/og/castslate-on-set.jpg"/>
  <!-- Favicon -->
  <link rel="icon" href="/favicon.ico?v=6" sizes="any"/>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg?v=6"/>
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png?v=6"/>
  <link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png?v=6"/>
  <link rel="apple-touch-icon" href="/apple-touch-icon.png?v=6"/>
  <!-- Site webfonts, warmed during the intro: preconnect + async CSS so the
       fonts are downloaded while the logo/curtain plays and text never
       re-flows ("fonts appearing" stutter) after the site is revealed. The
       app CSS @imports these same URLs, which are already cached by then. -->
  <link rel="preconnect" href="https://fonts.googleapis.com"/>
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
  <!-- DM Sans + Source Serif 4 are self-hosted and preloaded (see SELF_FONTS_CSS). -->
{SELF_FONT_PRELOAD_TAGS}
  <style id="cs-self-fonts">{SELF_FONTS_CSS}</style>
  <!-- One request, not four. Google Fonts serves every family from a single
       css2 call, and on a phone hotspot each separate stylesheet was its own
       round trip before any text could paint. -->
  <link rel="preload" as="style" href="https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@1,9..40,400&amp;family=Playfair+Display:ital,wght@0,500;0,600;0,700;1,500&amp;family=Poppins:wght@500;600;700;800&amp;family=Roboto:wght@400;500;600&amp;display=swap" onload="this.onload=null;this.rel='stylesheet'"/>
  <!-- Tabler line-icon webfont (replaces emoji UI icons). Loaded async so a
       slow line can never block the first paint — the intro must start
       instantly; icons are only consumed after React mounts anyway. -->
  <link rel="preload" as="style" href="/vendor/icons/{ICONS_CSS}" onload="this.onload=null;this.rel='stylesheet'"/>
  <noscript><link rel="stylesheet" href="/vendor/icons/{ICONS_CSS}"/></noscript>
  <!-- Structured Data: WebSite -->
  <script type="application/ld+json">
  {{"@context":"https://schema.org","@type":"WebSite","@id":"https://www.castslate.com/#website","name":"CastSlate","alternateName":["Cast Slate","CastSlate Casting"],"url":"https://www.castslate.com/","inLanguage":"en-US","publisher":{{"@id":"https://www.castslate.com/#organization"}}}}
  </script>
  <!-- Structured Data: Organization -->
  <script type="application/ld+json">
  {{"@context":"https://schema.org","@type":"Organization","@id":"https://www.castslate.com/#organization","name":"CastSlate","alternateName":"Cast Slate","url":"https://www.castslate.com","logo":{{"@type":"ImageObject","url":"https://www.castslate.com/logo-512.png","width":512,"height":512}},"description":"CastSlate is a casting platform where actors, models and performers find auditions and apply to roles, and filmmakers post castings for free and review submissions one profile at a time. Focused on New York and Los Angeles.","email":"team@castslate.com","contactPoint":{{"@type":"ContactPoint","contactType":"customer support","email":"team@castslate.com","url":"https://www.castslate.com/contact","availableLanguage":"English"}},"areaServed":[{{"@type":"City","name":"New York"}},{{"@type":"City","name":"Los Angeles"}},{{"@type":"Country","name":"United States"}}],"knowsAbout":["Casting calls","Auditions","Acting","Film casting","Talent submissions"],"sameAs":["https://www.facebook.com/people/CastSlate/61590920810941/","https://www.crunchbase.com/organization/castslate"]}}
  </script>
  <!-- Structured Data: WebApplication -->
  <script type="application/ld+json">
  {{"@context":"https://schema.org","@type":"WebApplication","name":"CastSlate","url":"https://www.castslate.com","applicationCategory":"EntertainmentApplication","operatingSystem":"Web","offers":{{"@type":"Offer","price":"0","priceCurrency":"USD","description":"Free actor account. Premium plans from $10.75/month."}},"description":"A modern casting platform where actors submit to roles and casting directors review talent one profile at a time."}}
  </script>
{head_ld}{head_vendor}{preload_tags}{extra_preload}
  <!-- QR codes generated via api.qrserver.com — no JS library needed -->
{babel_cdn}
  <!-- BUILD: {BUILD_VERSION} -->
  <meta name="build-version" content="{BUILD_VERSION}"/>
  <script>
    /* Force reload when a new deploy lands (build version changed in localStorage).
       BFCache restore is handled by the React onPageShow handler — do NOT hard-reload
       here, as that restarts the full auth cycle and causes "random logout" flicker. */
    (function(){{
      try{{
        /* Never on Google's return page: reloading there cut a sign-in in half (2026-12-31). */
        if(location.pathname==="/auth/google")return;
        var B="{BUILD_VERSION}";
        var prev=localStorage.getItem("sc_bv");
        localStorage.setItem("sc_bv",B);
        if(prev&&prev!==B){{
          /* Reload at most once per build per session — prevents an infinite
             reload loop if two CDN edges briefly serve different builds. */
          if(sessionStorage.getItem("sc_reload_build")!==B){{
            sessionStorage.setItem("sc_reload_build",B);
            window.location.reload();
          }}
        }}
      }}catch(e){{/* storage blocked (private mode / disabled) — never block boot */}}
    }})();
  </script>
  <style>
    @keyframes cs-spin{{to{{transform:rotate(360deg)}}}}
    #cs-loading{{
      position:fixed;top:0;right:0;bottom:0;left:0;background:#1B1C20;
      display:-webkit-flex;display:flex;-webkit-flex-direction:column;flex-direction:column;
      -webkit-align-items:center;align-items:center;-webkit-justify-content:center;justify-content:center;
      gap:18px;z-index:99999;-webkit-transition:opacity .3s;transition:opacity .3s;
    }}
    #cs-loading.hide{{opacity:0;pointer-events:none;}}
    /* Shell words come from CSS (data-t), not page text, so search engines never quote
       "Loading… Something went wrong" as a page description (2026-10-20). */
    #cs-loading [data-t]::before,#cs-error [data-t]::before{{content:attr(data-t);}}
    #cs-loading .spinner{{
      width:42px;height:42px;border-radius:50%;
      border:3px solid rgba(255,255,255,0.08);
      border-top-color:#6366f1;
      animation:cs-spin .8s linear infinite;
    }}
    #cs-loading .label{{color:rgba(255,255,255,0.45);font-size:13px;font-family:-apple-system,sans-serif;letter-spacing:.3px;}}
    #cs-loading .logo{{color:#fff;font-size:22px;font-weight:800;font-family:-apple-system,sans-serif;letter-spacing:-0.5px;display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;gap:10px;}}
    #cs-loading .logo-i{{width:36px;height:36px;background:#fff;border-radius:8px;display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;-webkit-justify-content:center;justify-content:center;flex-shrink:0;}}
    #cs-error{{
      display:none;position:fixed;top:0;right:0;bottom:0;left:0;background:#1B1C20;
      -webkit-align-items:center;align-items:center;-webkit-justify-content:center;justify-content:center;
      -webkit-flex-direction:column;flex-direction:column;
      gap:12px;padding:32px;text-align:center;z-index:99999;
    }}
    #cs-error .err-title{{color:#fff;font-size:18px;font-weight:700;font-family:-apple-system,sans-serif;}}
    #cs-error .err-msg{{color:rgba(255,255,255,0.5);font-size:13px;font-family:-apple-system,sans-serif;line-height:1.6;max-width:480px;}}
    #cs-error .err-detail{{color:#888;font-size:11px;font-family:monospace;margin-top:10px;padding:10px;background:rgba(255,255,255,0.05);border-radius:6px;text-align:left;max-width:480px;max-height:120px;overflow-y:auto;word-break:break-all;display:none;}}
    #cs-error button{{background:#6366f1;color:#fff;border:none;border-radius:8px;padding:12px 24px;font-size:14px;font-weight:600;cursor:pointer;font-family:-apple-system,sans-serif;margin-top:8px;}}
    /* Intro reveal — logo eases out of black, then the site is revealed.
       Plays on every page load (refresh, address-bar entry, new tab); the
       reduced-motion guard in the inline script below skips it for users who
       prefer reduced motion. */
    #cs-intro{{
      position:fixed;top:0;right:0;bottom:0;left:0;z-index:100000;overflow:hidden;
      display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;-webkit-justify-content:center;justify-content:center;
    }}
    #cs-intro-bg{{
      position:absolute;top:0;right:0;bottom:0;left:0;background:#0A0A0A;z-index:1;overflow:hidden;
      display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;-webkit-justify-content:center;justify-content:center;
      will-change:transform;
    }}
    #cs-intro.cs-go #cs-intro-bg{{-webkit-animation:cs-bg-down 1.6s ease forwards;animation:cs-bg-down 1.6s ease forwards;}}
    /* Counter-moving holder: it rises at the exact speed the curtain (#cs-intro-bg)
       falls, so the logo stays perfectly still on screen while the curtain's
       overflow:hidden edge cuts down through it. Logo never travels with the curtain. */
    #cs-intro .cs-intro-hold{{
      position:absolute;top:0;right:0;bottom:0;left:0;
      display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;-webkit-justify-content:center;justify-content:center;
      will-change:transform;
    }}
    #cs-intro.cs-go .cs-intro-hold{{-webkit-animation:cs-mark-up 1.6s ease forwards;animation:cs-mark-up 1.6s ease forwards;}}
    /* Moonlight (owner, 2026-12-23; 2026-12-24 owner picked "Softest, gentle centre": even along the whole edge, faint wide lift in the middle). homepage only. A soft cool glow just above the falling edge, so the black curtain
       is visible over the dark film. Sibling of the curtain (which clips), moves with the same keyframes. Transform/opacity only. */
    #cs-intro .cs-edge{{display:none;}}
    html.mon #cs-intro .cs-edge{{display:block;position:absolute;top:0;right:0;bottom:0;left:0;z-index:3;pointer-events:none;will-change:transform;}}
    #cs-intro .cs-edge i{{position:absolute;left:0;right:0;bottom:100%;height:170px;opacity:0;-webkit-transition:opacity .3s ease;transition:opacity .3s ease;will-change:opacity;background:radial-gradient(85% 100% at 50% 100%,rgba(196,212,236,.06),rgba(196,212,236,.022) 45%,rgba(196,212,236,0) 80%),linear-gradient(to top,rgba(196,212,236,.08),rgba(196,212,236,.034) 36%,rgba(196,212,236,.01) 68%,rgba(196,212,236,0));}}
    html.mon #cs-intro.cs-go .cs-edge{{-webkit-animation:cs-bg-down 1.6s ease forwards;animation:cs-bg-down 1.6s ease forwards;}}
    #cs-intro.cs-go .cs-edge i{{opacity:1;}}
    #cs-intro .cs-intro-mark{{
      display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;gap:16px;
      opacity:0;-webkit-transform:translateY(28px) scale(.965);transform:translateY(28px) scale(.965);
      /* Own compositor layer: the breathe scale runs exactly while the app
         bundle executes on cold loads; without this the text re-rasters
         between frames under load and visibly flickers ("blinks"). */
      will-change:transform,opacity;-webkit-backface-visibility:hidden;backface-visibility:hidden;
      /* The viewpoint for the cube's 3D turn: centre of the whole logo, 700px away. It sits inside the cs-turn keyframes
         (2026-12-24) because Safari ignored `perspective` on this element and the card squashed flat on iPhones.
         --cs-px = from the box centre to the logo centre = (gap + name) / 2. */
      --cs-px:126px;
    }}
    /* Animations begin only on .cs-ready — added on the second painted frame,
       so the fade always starts from a frame the user actually saw and can
       never be silently eaten by early main-thread work. */
    #cs-intro.cs-ready .cs-intro-mark{{
      -webkit-animation:cs-intro-in .3s cubic-bezier(.2,.7,.2,1) .05s forwards,cs-breathe 1.3s ease-in-out 1.05s infinite alternate;animation:cs-intro-in .3s cubic-bezier(.2,.7,.2,1) .05s forwards,cs-breathe 1.3s ease-in-out 1.05s infinite alternate;
    }}
    #cs-intro .cs-intro-box{{position:relative;overflow:hidden;width:74px;height:74px;background:#fff;border-radius:16px;display:-webkit-flex;display:flex;-webkit-align-items:center;align-items:center;-webkit-justify-content:center;justify-content:center;flex-shrink:0;box-shadow:0 8px 40px rgba(255,255,255,0.10);}}
    /* (2026-11-17) The flat 2D cs-spin is gone: one meaningful motion, the 3D turn below. */
    /* The name is DM Sans 800 drawn as shapes (owner, 2026-11-02), so it matches the
       nav logo on every device with no font to load. Never use a webfont here: DM Sans
       as text finished downloading MID-INTRO on cold first loads and re-rendered the
       name ("blink"). Sizes are in em so the media query below still scales it. */
    #cs-intro .cs-intro-name{{position:relative;display:block;flex-shrink:0;font-size:52px;width:4.539em;height:1.302em;}}
    #cs-intro .cs-intro-name svg{{display:block;width:100%;height:100%;}}
    @media (max-width:359px){{#cs-intro .cs-intro-name{{font-size:49px;}}#cs-intro .cs-intro-mark{{--cs-px:119px;}}}}
    /* Desktop sizing: the lockup scales with the screen (about 30vw wide, 52px
       type floor = the old size, 720px-wide cap) and sits at ~47% of the screen
       height instead of dead centre. Phones/tablets (<1024px) keep the original
       fixed sizes. Everything is in em off the .cs-intro-mark font-size, so the
       box, gap and name stay in proportion. */
    @media (min-width:1024px){{
      #cs-intro .cs-intro-hold{{box-sizing:border-box;padding-bottom:6vh;}}
      #cs-intro .cs-intro-mark{{font-size:clamp(52px,4.74vw,113px);gap:.3077em;--cs-px:2.4234em;}}
      #cs-intro .cs-intro-box{{width:1.4231em;height:1.4231em;border-radius:.3077em;}}
      #cs-intro .cs-intro-name{{font-size:1em;}}
    }}
    @-webkit-keyframes cs-intro-in{{to{{opacity:1;-webkit-transform:none;transform:none;}}}}
    @keyframes cs-intro-in{{to{{opacity:1;-webkit-transform:none;transform:none;}}}}
    @-webkit-keyframes cs-breathe{{from{{-webkit-transform:scale(1);transform:scale(1);}}to{{-webkit-transform:scale(1.016);transform:scale(1.016);}}}}
    @keyframes cs-breathe{{from{{-webkit-transform:scale(1);transform:scale(1);}}to{{-webkit-transform:scale(1.016);transform:scale(1.016);}}}}
    @-webkit-keyframes cs-mark-out{{to{{opacity:0;}}}}
    @keyframes cs-mark-out{{to{{opacity:0;}}}}
    @-webkit-keyframes cs-bg-down{{to{{-webkit-transform:translateY(101%);transform:translateY(101%);}}}}
    @keyframes cs-bg-down{{to{{-webkit-transform:translateY(101%);transform:translateY(101%);}}}}
    @-webkit-keyframes cs-mark-up{{to{{-webkit-transform:translateY(-101%);transform:translateY(-101%);}}}}
    @keyframes cs-mark-up{{to{{-webkit-transform:translateY(-101%);transform:translateY(-101%);}}}}
    @-webkit-keyframes cs-spin{{from{{-webkit-transform:rotate(0);transform:rotate(0);}}to{{-webkit-transform:rotate(360deg);transform:rotate(360deg);}}}}
    @keyframes cs-spin{{from{{-webkit-transform:rotate(0);transform:rotate(0);}}to{{-webkit-transform:rotate(360deg);transform:rotate(360deg);}}}}
    /* ── The opening: a flat spin, then a real turn ────────────────────────
       TWO stages, deliberately. cs-spin at 600ms is the flat 2D rotate that was
       always here; cs-turn at ready+1000ms is a 3D perspective turn, with a hard
       highlight raking the face and a hairline of that same light carried on
       through the wordmark. It spins as a graphic, then turns as an object.
       ⚠️ SPECIFICITY. cs-turn's selector MUST carry #cs-intro, exactly as
       cs-spin's does. A weaker `.cs-flash .cs-intro-box` loses to
       `#cs-intro.cs-ready .cs-intro-box`, and because cs-ready is never removed
       the flat spin would keep winning and the 3D turn would silently never
       play - only its pseudo-element highlights would, which looks like light
       moving across a cube that is not turning. That exact bug cost a round.
       The glyph is symmetric on BOTH axes, so rotateY(180deg) never mirrors it.
       Finishes by ~1760ms and the curtain cannot move before MIN (2260ms), so
       the 500ms beat after it is guaranteed and the wipe never clips it.
       Reduced-motion users never reach any of this - #cs-intro is removed. */
    #cs-intro .cs-intro-box svg{{position:relative;z-index:2;}}

    /* ── First page of a visit: the logo is DRAWN IN LIGHT first (owner 2026-12-01, version B of
       opener-demo.html, after the A24 2013 logo). Thin white lines trace the box and the arrows, a
       light bar wipes the name in, then the box fills white; then the usual 3D turn + rake + hairline
       and the curtain. Same sizes as the normal intro on every device: nothing here sets a size, the
       box and name keep their own rules. Later pages in the visit get the normal intro (no .cs-draw). */
    /* SMOOTH + same look as demo B (owner 2026-12-01): every moving part is transform or opacity only, so it runs on the
       compositor and never hitches while app.js loads. The box outline is "traced" by four edges that grow in turn
       (scaleX/scaleY), the arrows by dark covers sliding off each half (from the tip in), the name by a dark cover with a
       light edge sliding off it. No stroke-dashoffset / clip-path / left animations (main thread = stutter). */
    #cs-intro .cs-draw-ol,#cs-intro .cs-draw-bg,#cs-intro .cs-draw-sw,#cs-intro .cs-draw-cv,#cs-intro .cs-de,#cs-intro .cs-dh,#cs-intro .cs-draw-rect,#cs-intro .cs-draw-nc{{display:none;}}
    #cs-intro.cs-draw .cs-intro-box{{background:transparent;box-shadow:none;}}
    #cs-intro.cs-draw .cs-draw-bg{{display:block;position:absolute;top:0;right:0;bottom:0;left:0;background:#fff;z-index:1;opacity:0;will-change:opacity;}}
    #cs-intro.cs-draw .cs-intro-box>svg.cs-arrow{{opacity:0;will-change:opacity;}}
    #cs-intro.cs-draw .cs-draw-ol,#cs-intro.cs-draw .cs-draw-rect{{display:block;position:absolute;top:0;left:0;width:100%;height:100%;overflow:visible;will-change:opacity;}}
    #cs-intro.cs-draw .cs-draw-ol{{z-index:4;}}
    #cs-intro.cs-draw .cs-draw-rect{{z-index:7;opacity:0;}}
    #cs-intro.cs-draw .cs-draw-ol path,#cs-intro.cs-draw .cs-draw-rect rect{{fill:none;stroke:#fff;stroke-linejoin:round;}}
    #cs-intro.cs-draw .cs-draw-ol path{{stroke-width:.6;}}
    #cs-intro.cs-draw .cs-draw-rect rect{{stroke-width:.7;}}
    #cs-intro.cs-draw .cs-dh{{display:block;position:absolute;top:0;bottom:0;width:50%;overflow:hidden;z-index:5;}}
    #cs-intro.cs-draw .cs-dh.l{{left:0;}}#cs-intro.cs-draw .cs-dh.r{{right:0;}}
    #cs-intro.cs-draw .cs-dh i{{position:absolute;top:0;bottom:0;left:0;width:100%;background:#0A0A0A;will-change:transform;}}
    #cs-intro.cs-draw .cs-de{{display:block;position:absolute;background:#fff;z-index:6;will-change:transform,opacity;}}
    #cs-intro.cs-draw .cs-de.t{{top:0;left:20%;right:20%;height:2.2%;-webkit-transform-origin:0 50%;transform-origin:0 50%;-webkit-transform:scaleX(0);transform:scaleX(0);}}
    #cs-intro.cs-draw .cs-de.rr{{right:0;top:20%;bottom:20%;width:2.2%;-webkit-transform-origin:50% 0;transform-origin:50% 0;-webkit-transform:scaleY(0);transform:scaleY(0);}}
    #cs-intro.cs-draw .cs-de.b{{bottom:0;left:20%;right:20%;height:2.2%;-webkit-transform-origin:100% 50%;transform-origin:100% 50%;-webkit-transform:scaleX(0);transform:scaleX(0);}}
    #cs-intro.cs-draw .cs-de.ll{{left:0;top:20%;bottom:20%;width:2.2%;-webkit-transform-origin:50% 100%;transform-origin:50% 100%;-webkit-transform:scaleY(0);transform:scaleY(0);}}
    #cs-intro.cs-draw .cs-intro-name{{position:relative;}}
    #cs-intro.cs-draw .cs-draw-nc{{display:block;position:absolute;top:-18%;bottom:-18%;left:-1%;width:103%;background:#0A0A0A;z-index:5;pointer-events:none;will-change:transform,opacity;}}
    #cs-intro.cs-draw .cs-draw-nc:before{{content:"";position:absolute;top:8%;bottom:8%;left:0;width:2px;background:#fff;box-shadow:0 0 18px 4px rgba(255,255,255,.55);}}
    /* timeline (from .cs-ready): box edges .15-.75s, arrows .5-1.0s, name .8-1.55s, fill 1.5s */
    #cs-intro.cs-draw.cs-ready .cs-de.t{{-webkit-animation:csd-sx .15s linear .15s forwards;animation:csd-sx .15s linear .15s forwards;}}
    #cs-intro.cs-draw.cs-ready .cs-de.rr{{-webkit-animation:csd-sy .15s linear .3s forwards;animation:csd-sy .15s linear .3s forwards;}}
    #cs-intro.cs-draw.cs-ready .cs-de.b{{-webkit-animation:csd-sx .15s linear .45s forwards;animation:csd-sx .15s linear .45s forwards;}}
    #cs-intro.cs-draw.cs-ready .cs-de.ll{{-webkit-animation:csd-sy .15s linear .6s forwards;animation:csd-sy .15s linear .6s forwards;}}
    #cs-intro.cs-draw.cs-ready .cs-draw-rect{{-webkit-animation:csd-in .12s ease .72s forwards,csd-out .3s ease 1.55s forwards;animation:csd-in .12s ease .72s forwards,csd-out .3s ease 1.55s forwards;}}
    #cs-intro.cs-draw.cs-ready .cs-de{{opacity:1;}}
    #cs-intro.cs-draw.cs-ready .cs-dh.l i{{-webkit-animation:csd-offr .5s cubic-bezier(.4,0,.2,1) .5s forwards;animation:csd-offr .5s cubic-bezier(.4,0,.2,1) .5s forwards;}}
    #cs-intro.cs-draw.cs-ready .cs-dh.r i{{-webkit-animation:csd-offl .5s cubic-bezier(.4,0,.2,1) .58s forwards;animation:csd-offl .5s cubic-bezier(.4,0,.2,1) .58s forwards;}}
    #cs-intro.cs-draw.cs-ready .cs-draw-nc{{-webkit-animation:csd-name .75s cubic-bezier(.5,0,.3,1) .8s forwards;animation:csd-name .75s cubic-bezier(.5,0,.3,1) .8s forwards;}}
    #cs-intro.cs-draw.cs-ready .cs-draw-ol{{-webkit-animation:csd-out .3s ease 1.55s forwards;animation:csd-out .3s ease 1.55s forwards;}}
    #cs-intro.cs-draw.cs-ready .cs-draw-bg,#cs-intro.cs-draw.cs-ready .cs-intro-box>svg.cs-arrow{{-webkit-animation:csd-in .25s ease 1.5s forwards;animation:csd-in .25s ease 1.5s forwards;}}
    /* the four edges hand over to the full rounded outline once traced, so they fade as it appears */
    #cs-intro.cs-draw.cs-ready .cs-de.ll{{-webkit-animation:csd-sy .15s linear .6s forwards,csd-out .12s ease .78s forwards;animation:csd-sy .15s linear .6s forwards,csd-out .12s ease .78s forwards;}}

    /* PEN (owner 2026-12-01, demo B2 "Light pen"): a point of light draws the box, the arrows and every letter, then it
       ignites. The drawing runs in a Web Worker on an OffscreenCanvas, i.e. NOT on the main thread, so it cannot stutter
       while app.js loads. Browsers without OffscreenCanvas/Worker keep the compositor-only version above (.cs-draw only). */
    #cs-intro.cs-pen .cs-intro-mark{{position:relative;}}
    #cs-intro.cs-pen .cs-de,#cs-intro.cs-pen .cs-dh,#cs-intro.cs-pen .cs-draw-rect,#cs-intro.cs-pen .cs-draw-ol,#cs-intro.cs-pen .cs-draw-nc{{display:none;}}
    #cs-intro.cs-pen .cs-intro-name>svg{{opacity:0;will-change:opacity;}}
    #cs-intro.cs-pen.cs-ready .cs-intro-name>svg{{-webkit-animation:csd-rise .66s linear 1.02s forwards;animation:csd-rise .66s linear 1.02s forwards;}}
    #cs-intro.cs-pen.cs-ready .cs-draw-bg,#cs-intro.cs-pen.cs-ready .cs-intro-box>svg.cs-arrow{{-webkit-animation:csd-rise .66s linear 1.02s forwards;animation:csd-rise .66s linear 1.02s forwards;}}
    #cs-intro .cs-pen-cv{{will-change:opacity;}}
    /* identical to demo B2: the logo appears in place (no rise, no breathing), lifts once when it ignites, and the turn
       has only the rake on the box (no hairline through the name) */
    #cs-intro.cs-pen .cs-intro-mark{{-webkit-transform:none;transform:none;}}
    #cs-intro.cs-pen.cs-ready .cs-intro-mark{{-webkit-animation:cs-intro-in .3s cubic-bezier(.2,.7,.2,1) .05s forwards,csd-lift .5s cubic-bezier(.3,1.4,.5,1) 1.47s;animation:cs-intro-in .3s cubic-bezier(.2,.7,.2,1) .05s forwards,csd-lift .5s cubic-bezier(.3,1.4,.5,1) 1.47s;}}
    #cs-intro.cs-pen .cs-intro-glow{{display:none;}}
    @-webkit-keyframes csd-lift{{0%{{-webkit-transform:scale(1);transform:scale(1);}}40%{{-webkit-transform:scale(1.025);transform:scale(1.025);}}100%{{-webkit-transform:scale(1);transform:scale(1);}}}}
    @keyframes csd-lift{{0%{{-webkit-transform:scale(1);transform:scale(1);}}40%{{-webkit-transform:scale(1.025);transform:scale(1.025);}}100%{{-webkit-transform:scale(1);transform:scale(1);}}}}
    #cs-intro.cs-pen.cs-ready .cs-pen-cv{{-webkit-animation:csd-out .36s ease 1.66s forwards;animation:csd-out .36s ease 1.66s forwards;}}
    /* 2026-12-02 glow that stays (owner, demo glow-stays.html v2): after the flash the pen glow hands over to a
       soft static halo (letters .4, card .2 so the white block doesn't bloom). The card halo turns with the card;
       both go out as the curtain falls. Static box-shadow/filter, only opacity + transform animate. Pen mode only. */
    #cs-intro .cs-box-halo,#cs-intro .cs-name-halo{{display:none;}}
    #cs-intro.cs-pen .cs-intro-box{{z-index:1;}}
    #cs-intro.cs-pen .cs-intro-name>svg{{position:relative;z-index:1;}}
    #cs-intro.cs-pen .cs-box-halo{{display:block;position:absolute;z-index:0;pointer-events:none;background:#fff;opacity:0;will-change:transform,opacity;
      box-shadow:0 0 11px rgba(255,255,255,.95),0 0 28px rgba(200,230,255,.75);}}
    #cs-intro.cs-pen .cs-name-halo{{display:block;position:absolute;top:0;left:0;width:100%;height:100%;z-index:0;pointer-events:none;opacity:0;will-change:opacity;}}
    #cs-intro .cs-name-halo svg{{fill:#fff;-webkit-filter:drop-shadow(0 0 5px rgba(255,255,255,.95)) drop-shadow(0 0 14px rgba(200,230,255,.8));filter:drop-shadow(0 0 5px rgba(255,255,255,.95)) drop-shadow(0 0 14px rgba(200,230,255,.8));}}
    #cs-intro.cs-pen.cs-ready .cs-name-halo{{-webkit-animation:cs-halo-in .5s ease 1.53s forwards;animation:cs-halo-in .5s ease 1.53s forwards;}}
    #cs-intro.cs-pen.cs-ready .cs-box-halo{{-webkit-animation:cs-bhalo-in .5s ease 1.53s forwards;animation:cs-bhalo-in .5s ease 1.53s forwards;}}
    #cs-intro.cs-pen.cs-ready.cs-flash .cs-box-halo{{-webkit-animation:cs-bhalo-in .5s ease 1.53s forwards,cs-turn .7s cubic-bezier(.42,0,.2,1) forwards;animation:cs-bhalo-in .5s ease 1.53s forwards,cs-turn .7s cubic-bezier(.42,0,.2,1) forwards;}}
    #cs-intro.cs-pen.cs-ready.cs-go .cs-name-halo{{-webkit-animation:cs-halo-out .9s ease forwards;animation:cs-halo-out .9s ease forwards;}}
    #cs-intro.cs-pen.cs-ready.cs-go .cs-box-halo{{-webkit-animation:cs-bhalo-out .9s ease forwards;animation:cs-bhalo-out .9s ease forwards;}}
    @-webkit-keyframes cs-halo-in{{from{{opacity:0;}}to{{opacity:.4;}}}}@keyframes cs-halo-in{{from{{opacity:0;}}to{{opacity:.4;}}}}
    @-webkit-keyframes cs-halo-out{{from{{opacity:.4;}}to{{opacity:0;}}}}@keyframes cs-halo-out{{from{{opacity:.4;}}to{{opacity:0;}}}}
    @-webkit-keyframes cs-bhalo-in{{from{{opacity:0;}}to{{opacity:.2;}}}}@keyframes cs-bhalo-in{{from{{opacity:0;}}to{{opacity:.2;}}}}
    @-webkit-keyframes cs-bhalo-out{{from{{opacity:.2;}}to{{opacity:0;}}}}@keyframes cs-bhalo-out{{from{{opacity:.2;}}to{{opacity:0;}}}}
    @-webkit-keyframes csd-sx{{to{{-webkit-transform:scaleX(1);transform:scaleX(1);}}}}@keyframes csd-sx{{to{{-webkit-transform:scaleX(1);transform:scaleX(1);}}}}
    @-webkit-keyframes csd-sy{{to{{-webkit-transform:scaleY(1);transform:scaleY(1);}}}}@keyframes csd-sy{{to{{-webkit-transform:scaleY(1);transform:scaleY(1);}}}}
    @-webkit-keyframes csd-offr{{to{{-webkit-transform:translate3d(101%,0,0);transform:translate3d(101%,0,0);}}}}@keyframes csd-offr{{to{{-webkit-transform:translate3d(101%,0,0);transform:translate3d(101%,0,0);}}}}
    @-webkit-keyframes csd-offl{{to{{-webkit-transform:translate3d(-101%,0,0);transform:translate3d(-101%,0,0);}}}}@keyframes csd-offl{{to{{-webkit-transform:translate3d(-101%,0,0);transform:translate3d(-101%,0,0);}}}}
    @-webkit-keyframes csd-name{{0%{{-webkit-transform:translate3d(0,0,0);transform:translate3d(0,0,0);opacity:1;}}92%{{opacity:1;}}100%{{-webkit-transform:translate3d(100%,0,0);transform:translate3d(100%,0,0);opacity:0;}}}}
    @keyframes csd-name{{0%{{-webkit-transform:translate3d(0,0,0);transform:translate3d(0,0,0);opacity:1;}}92%{{opacity:1;}}100%{{-webkit-transform:translate3d(100%,0,0);transform:translate3d(100%,0,0);opacity:0;}}}}
    @-webkit-keyframes csd-out{{to{{opacity:0;}}}}@keyframes csd-out{{to{{opacity:0;}}}}
    @-webkit-keyframes csd-rise{{0%{{opacity:0.000;}}4%{{opacity:0.000;}}8%{{opacity:0.002;}}12%{{opacity:0.008;}}16%{{opacity:0.019;}}20%{{opacity:0.038;}}24%{{opacity:0.065;}}28%{{opacity:0.102;}}32%{{opacity:0.149;}}36%{{opacity:0.204;}}40%{{opacity:0.267;}}44%{{opacity:0.337;}}48%{{opacity:0.412;}}52%{{opacity:0.490;}}56%{{opacity:0.568;}}60%{{opacity:0.645;}}64%{{opacity:0.717;}}68%{{opacity:0.784;}}72%{{opacity:0.843;}}76%{{opacity:0.894;}}80%{{opacity:0.934;}}84%{{opacity:0.964;}}88%{{opacity:0.984;}}92%{{opacity:0.995;}}96%{{opacity:0.999;}}100%{{opacity:1.000;}}}}@keyframes csd-rise{{0%{{opacity:0.000;}}4%{{opacity:0.000;}}8%{{opacity:0.002;}}12%{{opacity:0.008;}}16%{{opacity:0.019;}}20%{{opacity:0.038;}}24%{{opacity:0.065;}}28%{{opacity:0.102;}}32%{{opacity:0.149;}}36%{{opacity:0.204;}}40%{{opacity:0.267;}}44%{{opacity:0.337;}}48%{{opacity:0.412;}}52%{{opacity:0.490;}}56%{{opacity:0.568;}}60%{{opacity:0.645;}}64%{{opacity:0.717;}}68%{{opacity:0.784;}}72%{{opacity:0.843;}}76%{{opacity:0.894;}}80%{{opacity:0.934;}}84%{{opacity:0.964;}}88%{{opacity:0.984;}}92%{{opacity:0.995;}}96%{{opacity:0.999;}}100%{{opacity:1.000;}}}}
    @-webkit-keyframes csd-in{{to{{opacity:1;}}}}@keyframes csd-in{{to{{opacity:1;}}}}
    #cs-intro .cs-intro-box::after{{content:"";position:absolute;top:-40%;right:-40%;bottom:-40%;left:-40%;pointer-events:none;z-index:3;opacity:0;
      background:linear-gradient(108deg,transparent 34%,rgba(255,255,255,0.25) 44%,#fff 50%,rgba(255,255,255,0.25) 56%,transparent 66%);
      -webkit-transform:translateX(-140%);transform:translateX(-140%);}}
    #cs-intro .cs-intro-box::before{{content:"";position:absolute;top:0;right:0;bottom:0;left:0;border-radius:inherit;pointer-events:none;z-index:1;
      background:linear-gradient(145deg,rgba(255,255,255,0) 40%,rgba(120,130,150,0.18) 100%);opacity:0;}}
    #cs-intro .cs-intro-box{{will-change:transform;}}
    /* transform-only keyframes (2026-11-17): a box-shadow step here made the whole turn main-thread and it hitched whenever app.js was executing. */
    #cs-intro.cs-flash .cs-intro-box{{-webkit-animation:cs-turn .7s cubic-bezier(.42,0,.2,1) forwards;animation:cs-turn .7s cubic-bezier(.42,0,.2,1) forwards;}}
    #cs-intro.cs-flash .cs-intro-box::after{{-webkit-animation:cs-rake .7s cubic-bezier(.42,0,.3,1) forwards;animation:cs-rake .7s cubic-bezier(.42,0,.3,1) forwards;}}
    #cs-intro.cs-flash .cs-intro-box::before{{-webkit-animation:cs-shade .7s ease-in-out forwards;animation:cs-shade .7s ease-in-out forwards;}}
    @-webkit-keyframes cs-turn{{0%{{-webkit-transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(0) scale(1);transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(0) scale(1);}}50%{{-webkit-transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(180deg) scale(1.05);transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(180deg) scale(1.05);}}100%{{-webkit-transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(360deg) scale(1);transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(360deg) scale(1);}}}}
    @keyframes cs-turn{{0%{{-webkit-transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(0) scale(1);transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(0) scale(1);}}50%{{-webkit-transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(180deg) scale(1.05);transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(180deg) scale(1.05);}}100%{{-webkit-transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(360deg) scale(1);transform:translateX(var(--cs-px)) perspective(700px) translateX(calc(var(--cs-px) * -1)) rotateY(360deg) scale(1);}}}}
    @-webkit-keyframes cs-rake{{0%{{opacity:0;-webkit-transform:translateX(-140%);transform:translateX(-140%);}}20%{{opacity:1;}}70%{{opacity:1;}}100%{{opacity:0;-webkit-transform:translateX(140%);transform:translateX(140%);}}}}
    @keyframes cs-rake{{0%{{opacity:0;-webkit-transform:translateX(-140%);transform:translateX(-140%);}}20%{{opacity:1;}}70%{{opacity:1;}}100%{{opacity:0;-webkit-transform:translateX(140%);transform:translateX(140%);}}}}
    /* 2026-12-24 (owner: no shine in the arrow on the phone): it crossed in ~70ms, 2-4 phone frames. Half the travel = twice as long; desktop unchanged. */
    @-webkit-keyframes cs-rake-m{{0%{{opacity:0;-webkit-transform:translateX(-75%);transform:translateX(-75%);}}20%{{opacity:1;}}70%{{opacity:1;}}100%{{opacity:0;-webkit-transform:translateX(75%);transform:translateX(75%);}}}}
    @keyframes cs-rake-m{{0%{{opacity:0;-webkit-transform:translateX(-75%);transform:translateX(-75%);}}20%{{opacity:1;}}70%{{opacity:1;}}100%{{opacity:0;-webkit-transform:translateX(75%);transform:translateX(75%);}}}}
    @-webkit-keyframes cs-shade{{0%,100%{{opacity:0;}}50%{{opacity:1;}}}}
    @keyframes cs-shade{{0%,100%{{opacity:0;}}50%{{opacity:1;}}}}
    /* The hairline through the wordmark: a glowing DUPLICATE of the word,
       revealed through a moving mask and layered over the untouched base text.
       A background-clip:text gradient cannot do this - it would need a band
       brighter than white, so the resting wordmark would have to be dimmed off
       #fff permanently. This only ever ADDS light, so the logo's rest state is
       untouched. Same reason the very first attempt at a glint on the white
       cube face was invisible. */
    /* The hairline through the wordmark (rebuilt 2026-11-17 so it can never stutter): a glowing copy of the
       word sits STILL inside a narrow soft-edged window; the window slides right while the copy inside slides
       left by the same amount, so the light travels across letters that never move. Only transform and
       opacity animate - both run on the compositor, unaffected by the app bundle starting up. The old
       version animated mask-position under a drop-shadow filter, which repaints every frame on the main
       thread and froze whenever app.js was executing (cached repeat visits). */
    #cs-intro .cs-intro-glow{{position:absolute;left:0;top:-.7em;width:100%;height:calc(100% + 1.4em);pointer-events:none;opacity:0;overflow:hidden;will-change:opacity;}}
    /* 2026-12-02 (owner, second-opening.html version B): the thin bright hairline looked amateur; now a wide, soft,
       eased pass of light (40% window, fully soft edges, peak .6), then the same soft glow as the main opening. */
    #cs-intro .cs-glow-win{{position:absolute;top:0;bottom:0;left:0;width:40%;overflow:hidden;will-change:transform;
      -webkit-transform:translateX(-100%);transform:translateX(-100%);
      -webkit-mask-image:linear-gradient(90deg,transparent 0,#000 50%,transparent 100%);mask-image:linear-gradient(90deg,transparent 0,#000 50%,transparent 100%);}}
    #cs-intro .cs-glow-in{{position:absolute;top:0;bottom:0;left:0;width:250%;will-change:transform;-webkit-transform:translateX(40%);transform:translateX(40%);}}
    #cs-intro .cs-glow-in svg{{position:absolute;left:0;top:.7em;width:100%;height:calc(100% - 1.4em);
      -webkit-filter:drop-shadow(0 0 6px rgba(255,255,255,.9)) drop-shadow(0 0 16px rgba(200,230,255,.6));filter:drop-shadow(0 0 6px rgba(255,255,255,.9)) drop-shadow(0 0 16px rgba(200,230,255,.6));}}
    #cs-intro.cs-flash .cs-intro-glow{{-webkit-animation:cs-hair-o .95s cubic-bezier(.45,0,.25,1) .12s forwards;animation:cs-hair-o .95s cubic-bezier(.45,0,.25,1) .12s forwards;}}
    #cs-intro.cs-flash .cs-glow-win{{-webkit-animation:cs-hair-w .95s cubic-bezier(.45,0,.25,1) .12s forwards;animation:cs-hair-w .95s cubic-bezier(.45,0,.25,1) .12s forwards;}}
    #cs-intro.cs-flash .cs-glow-in{{-webkit-animation:cs-hair-i .95s cubic-bezier(.45,0,.25,1) .12s forwards;animation:cs-hair-i .95s cubic-bezier(.45,0,.25,1) .12s forwards;}}
    @-webkit-keyframes cs-hair-o{{0%{{opacity:0;}}25%{{opacity:.6;}}75%{{opacity:.6;}}100%{{opacity:0;}}}}
    @keyframes cs-hair-o{{0%{{opacity:0;}}25%{{opacity:.6;}}75%{{opacity:.6;}}100%{{opacity:0;}}}}
    @-webkit-keyframes cs-hair-w{{from{{-webkit-transform:translateX(-100%);transform:translateX(-100%);}}to{{-webkit-transform:translateX(250%);transform:translateX(250%);}}}}
    @keyframes cs-hair-w{{from{{-webkit-transform:translateX(-100%);transform:translateX(-100%);}}to{{-webkit-transform:translateX(250%);transform:translateX(250%);}}}}
    @-webkit-keyframes cs-hair-i{{from{{-webkit-transform:translateX(40%);transform:translateX(40%);}}to{{-webkit-transform:translateX(-100%);transform:translateX(-100%);}}}}
    @keyframes cs-hair-i{{from{{-webkit-transform:translateX(40%);transform:translateX(40%);}}to{{-webkit-transform:translateX(-100%);transform:translateX(-100%);}}}}
    /* second opening (no pen): the same soft glow as the main opening settles in as the sweep passes, turns with the card, out with the curtain */
    #cs-intro .cs-intro-mark{{position:relative;}}
    #cs-intro:not(.cs-pen) .cs-intro-box{{z-index:1;}}
    #cs-intro:not(.cs-pen) .cs-intro-name>svg{{position:relative;z-index:1;}}
    #cs-intro:not(.cs-pen) .cs-intro-glow{{z-index:2;}}
    #cs-intro:not(.cs-pen) .cs-box-halo{{display:block;position:absolute;z-index:0;pointer-events:none;background:#fff;opacity:0;will-change:transform,opacity;
      box-shadow:0 0 11px rgba(255,255,255,.95),0 0 28px rgba(200,230,255,.75);}}
    #cs-intro:not(.cs-pen) .cs-name-halo{{display:block;position:absolute;top:0;left:0;width:100%;height:100%;z-index:0;pointer-events:none;opacity:0;will-change:opacity;}}
    #cs-intro:not(.cs-pen).cs-flash .cs-name-halo{{-webkit-animation:cs-halo-in .5s ease .45s forwards;animation:cs-halo-in .5s ease .45s forwards;}}
    #cs-intro:not(.cs-pen).cs-flash .cs-box-halo{{-webkit-animation:cs-bhalo-in .5s ease .45s forwards,cs-turn .7s cubic-bezier(.42,0,.2,1) forwards;animation:cs-bhalo-in .5s ease .45s forwards,cs-turn .7s cubic-bezier(.42,0,.2,1) forwards;}}
    #cs-intro:not(.cs-pen).cs-flash.cs-go .cs-name-halo{{-webkit-animation:cs-halo-out .9s ease forwards;animation:cs-halo-out .9s ease forwards;}}
    #cs-intro:not(.cs-pen).cs-flash.cs-go .cs-box-halo{{-webkit-animation:cs-bhalo-out .9s ease forwards;animation:cs-bhalo-out .9s ease forwards;}}
    /* ?intro=v2 TEST (2026-12-03, owner: occasional stutter on reload): the turn and everything tied to it are
       scheduled from cs-ready with CSS delays (--td = 820+EXTRA ms, set in csReady), so the compositor starts them
       on time even if app.js is busy on the main thread. The rules are the same with or without .cs-flash, so the
       JS class (still added for the curtain logic) restarts nothing. Halos hand over to the cs-go rules via :not(.cs-go). */
    #cs-intro.cs-sched.cs-ready .cs-intro-box{{-webkit-animation:cs-turn var(--sp,.7s) cubic-bezier(.42,0,.2,1) var(--td) forwards;animation:cs-turn var(--sp,.7s) cubic-bezier(.42,0,.2,1) var(--td) forwards;}}
    #cs-intro.cs-sched.cs-ready .cs-intro-box::after{{-webkit-animation:cs-rake var(--sp,.7s) cubic-bezier(.42,0,.3,1) var(--td) forwards;animation:cs-rake var(--sp,.7s) cubic-bezier(.42,0,.3,1) var(--td) forwards;}}
    #cs-intro.cs-sched.cs-ready .cs-intro-box::before{{-webkit-animation:cs-shade var(--sp,.7s) ease-in-out var(--td) forwards;animation:cs-shade var(--sp,.7s) ease-in-out var(--td) forwards;}}
    #cs-intro.cs-sched.cs-ready .cs-intro-glow{{-webkit-animation:cs-hair-o .95s cubic-bezier(.45,0,.25,1) var(--tg) forwards;animation:cs-hair-o .95s cubic-bezier(.45,0,.25,1) var(--tg) forwards;}}
    #cs-intro.cs-sched.cs-ready .cs-glow-win{{-webkit-animation:cs-hair-w .95s cubic-bezier(.45,0,.25,1) var(--tg) forwards;animation:cs-hair-w .95s cubic-bezier(.45,0,.25,1) var(--tg) forwards;}}
    #cs-intro.cs-sched.cs-ready .cs-glow-in{{-webkit-animation:cs-hair-i .95s cubic-bezier(.45,0,.25,1) var(--tg) forwards;animation:cs-hair-i .95s cubic-bezier(.45,0,.25,1) var(--tg) forwards;}}
    /* ARROWS (owner 2026-12-28, picked "2 - Arrows + spin" from _logo-opening-demo/combined.html, replaced the pen drawing):
       first page of a visit, for everyone. Two solid arrows meet, the card opens where they touched, the name slides out from
       behind it (csArrows, transform-only Web Animations on .cs-ar-st), then the real logo takes over in the same spot and
       does its usual turn, shine and glow. */
    #cs-intro.cs-ar .cs-intro-mark,#cs-intro.cs-ar.cs-ready .cs-intro-mark{{opacity:0;-webkit-transform:none;transform:none;-webkit-animation:none;animation:none;}}
    #cs-intro.cs-ar.cs-ready .cs-intro-mark{{-webkit-animation:cs-ar-on .02s linear 1.344s forwards,cs-breathe 1.3s ease-in-out 6s infinite alternate;animation:cs-ar-on .02s linear 1.344s forwards,cs-breathe 1.3s ease-in-out 6s infinite alternate;}}
    @-webkit-keyframes cs-ar-on{{to{{opacity:1;}}}}
    @keyframes cs-ar-on{{to{{opacity:1;}}}}
    .cs-ar-st,.cs-ar-st div,.cs-ar-st svg{{position:absolute;display:block;}}
    .cs-ar-st div{{will-change:transform;}}
    /* ?intro=v2 (owner 2026-12-03, lift-demo version 3): the old csd-lift grew 2.5% and sprang back with an overshoot
       below 1, which read as the letters moving backwards. Now a 1.8% swell that settles slowly and evenly, no spring. */
    @-webkit-keyframes csd-lift2{{0%{{-webkit-transform:scale(1);transform:scale(1);-webkit-animation-timing-function:cubic-bezier(.2,.7,.3,1);animation-timing-function:cubic-bezier(.2,.7,.3,1);}}30%{{-webkit-transform:scale(1.018);transform:scale(1.018);-webkit-animation-timing-function:cubic-bezier(.45,0,.55,1);animation-timing-function:cubic-bezier(.45,0,.55,1);}}100%{{-webkit-transform:scale(1);transform:scale(1);}}}}
    @keyframes csd-lift2{{0%{{-webkit-transform:scale(1);transform:scale(1);-webkit-animation-timing-function:cubic-bezier(.2,.7,.3,1);animation-timing-function:cubic-bezier(.2,.7,.3,1);}}30%{{-webkit-transform:scale(1.018);transform:scale(1.018);-webkit-animation-timing-function:cubic-bezier(.45,0,.55,1);animation-timing-function:cubic-bezier(.45,0,.55,1);}}100%{{-webkit-transform:scale(1);transform:scale(1);}}}}
    #cs-intro.cs-sched.cs-pen.cs-ready .cs-intro-mark{{-webkit-animation:cs-intro-in .3s cubic-bezier(.2,.7,.2,1) .05s forwards,csd-lift2 1.3s linear 1.47s;animation:cs-intro-in .3s cubic-bezier(.2,.7,.2,1) .05s forwards,csd-lift2 1.3s linear 1.47s;}}
    #cs-intro.cs-sched.cs-pen.cs-ready:not(.cs-go) .cs-box-halo{{-webkit-animation:cs-bhalo-in .5s ease 1.53s forwards,cs-turn var(--sp,.7s) cubic-bezier(.42,0,.2,1) var(--td) forwards;animation:cs-bhalo-in .5s ease 1.53s forwards,cs-turn var(--sp,.7s) cubic-bezier(.42,0,.2,1) var(--td) forwards;}}
    #cs-intro.cs-sched.cs-ready:not(.cs-pen):not(.cs-go) .cs-name-halo{{-webkit-animation:cs-halo-in .5s ease var(--th) forwards;animation:cs-halo-in .5s ease var(--th) forwards;}}
    #cs-intro.cs-sched.cs-ready:not(.cs-pen):not(.cs-go) .cs-box-halo{{-webkit-animation:cs-bhalo-in .5s ease var(--th) forwards,cs-turn var(--sp,.7s) cubic-bezier(.42,0,.2,1) var(--td) forwards;animation:cs-bhalo-in .5s ease var(--th) forwards,cs-turn var(--sp,.7s) cubic-bezier(.42,0,.2,1) var(--td) forwards;}}
    @media (max-width:1023px){{
      #cs-intro.cs-sched.cs-ready .cs-intro-box::after{{-webkit-animation-name:cs-rake-m;animation-name:cs-rake-m;}}
      #cs-intro .cs-name-halo svg{{-webkit-filter:drop-shadow(0 0 4px rgba(255,255,255,.95)) drop-shadow(0 0 11px rgba(200,230,255,.8));filter:drop-shadow(0 0 4px rgba(255,255,255,.95)) drop-shadow(0 0 11px rgba(200,230,255,.8));}}
      #cs-intro .cs-box-halo{{box-shadow:0 0 8px rgba(255,255,255,.95),0 0 21px rgba(200,230,255,.75)!important;}}
    }}
    /* Moonlight behind the logo (owner 2026-12-24, picked "Moonlight" over "Softer moonlight" in _premium-pen-demo): pen opening on the
       homepage only. Comes up as the logo turns white, waits for the falling curtain edge, then rides down with it. Transform/opacity only. */
    #cs-intro .cs-carry{{position:absolute;left:50%;top:50%;width:min(1100px,130vw);height:240px;margin:-120px 0 0 max(-550px,-65vw);z-index:3;pointer-events:none;opacity:0;will-change:transform,opacity;background:radial-gradient(50% 50% at 50% 50%,rgba(206,224,255,.30) 0,rgba(206,224,255,.13) 38%,rgba(206,224,255,0) 100%);}}
    @media (prefers-reduced-motion: reduce){{#cs-intro{{display:none;}}}}
  </style>
</head>
<body>
  <script>
    window.__csV2=!/[?&]intro=old(&|$)/.test(location.search); /* v2 intro LIVE for everyone since 2026-12-03 (owner): compositor-timed turn, app.js waits for the pen, videos wait for the curtain, soft lift. ?intro=old = previous intro for comparison */
    /* Home banner (moon-set) video starts downloading HERE, in the first bytes
       of the page, instead of after the 4 MB app bundle has loaded and run
       (that wait was the 3-20s frozen start on Safari). The React banner adopts
       this exact element (window.__csMoonVid), so nothing downloads twice.
       Size by real screen pixels: Retina laptops/desktops get the sharp 2560px
       file, normal screens 1920px, phones 1280px. Never a low-res copy. */
    (function(){{
      function pick(){{
        var w=window.innerWidth||1280,d=window.devicePixelRatio||1,ph=false;
        try{{ph=window.matchMedia("(max-width: 768px)").matches;}}catch(e){{}}
        if(window.__csMon)return w<=600?"/assets/banner/moon-film-p4-c.mp4":(window.innerHeight||800)*1.1*d>1250?"/assets/banner/moon-film-d4-xl-c.mp4":"/assets/banner/moon-film-d4-c.mp4";
        if(ph)return "/assets/banner/moon-set-v6-m.mp4";
        return (w*0.68*d>1800)?"/assets/banner/moon-set-v6-xl.mp4":"/assets/banner/moon-set-v6.mp4"; /* v6 2026-12-10: same frames, half the bytes (Apple Store first-visit fix) */
      }}
      /* "-c" files (2026-12-30): the same films, every picture byte identical, with their index split into half-second blocks
         (tools/media/rechunk.py). Safari plays a block only once ALL of it is in, and the old files had 1 MB blocks (the light
         copies one single block), so on iPhone the cosmonaut stood still until 1 MB, or the whole light file, had arrived. */
      window.__csMoonPick=pick;
      try{{
        var p=location.pathname;
        if(p!=="/"&&p!=="/index.html")return;
        if(window.__CS_MEMBER_HOST)return; /* actor's own domain: no CastSlate banner video */
        /* 2026-12-10 (owner, Apple Store Macs in Chrome: cosmonaut "frozen, never started" while every other video played):
           those Macs had Reduce Motion on, and this banner was the ONLY homepage video that switched itself off for it
           (still image = looks broken). It now plays like the reel and the films. */
        var v=document.createElement("video");
        /* Banner timing log (2026-12-05): ?vdbg=1 shows it on screen so the owner can read it on a real phone. */
        var VT=window.__csVT=[];var vt=function(m){{try{{VT.push([Math.round(performance.now()),m]);}}catch(e){{}}}};
        ["loadstart","loadedmetadata","loadeddata","canplay","canplaythrough","playing","waiting","stalled","suspend","error"].forEach(function(n){{v.addEventListener(n,function(){{vt(n+" rs"+v.readyState);}});}});
        var vtFirst=function(){{if(v.currentTime>0){{vt("moving t="+v.currentTime.toFixed(2));v.removeEventListener("timeupdate",vtFirst);}}}};v.addEventListener("timeupdate",vtFirst);
        window.addEventListener("cs:turn",function(){{vt("curtain turn");}});window.addEventListener("cs:intro-done",function(){{vt("intro done");}});
        v.className="fcs-video";
        v.muted=true;v.defaultMuted=true;
        ["muted","playsinline","webkit-playsinline","loop","autoplay"].forEach(function(a){{v.setAttribute(a,"");}});
        v.setAttribute("aria-hidden","true");v.setAttribute("tabindex","-1");
        var csPoster=window.__csMon?"/assets/mon/moon-film-"+((window.innerWidth||1280)<=600?"p4":"d4")+".jpg":"/assets/banner/moon-set-v4.jpg";v.setAttribute("poster",csPoster);
        try{{v.disableRemotePlayback=true;}}catch(e){{}}
        v.preload="auto";
        /* ANDROID ONLY: slow connections the browser can report (navigator.connection)
           start the banner clip only once the front deck photo is in (cs:hero-ready),
           the window load, or 25s — the sharp poster shows until then. On a slow phone
           the 3 MB clip was starving app.js and the photos (page 20s -> 13s, main photo
           35s -> 26s in testing). iPhone/Mac Safari and every fast or unknown connection
           start it right here, exactly as before. (2026-10-20, owner-approved) */
        /* SLOW-MODE (2026-11-21): the banner clip needs ~1.7 Mbit/s and is 6 MB. On a weak connection
           (any device) it froze for good once the rest of the page started loading, and it slowed app.js
           down by more than half (0.5 Mbit/s: page at 57s). So: decide when the HTML has arrived, from how
           fast it came (plus navigator.connection where it exists). Slow -> the banner keeps its still and
           only starts if, after the page has loaded, app.js proves the line can carry it (>=2.5 Mbit/s). */
        var csC=navigator.connection,csConnSlow=false;
        try{{csConnSlow=!!(csC&&(csC.saveData||/^(slow-2g|2g|3g)$/.test(csC.effectiveType||"")||(/Android/i.test(navigator.userAgent||"")&&typeof csC.downlink==="number"&&csC.downlink>0&&csC.downlink<2)));}}catch(e){{}}
        var csKbps=function(re){{var best=0;try{{performance.getEntriesByType("navigation").concat(performance.getEntriesByType("resource")).forEach(function(e){{if(re&&!re.test(e.name))return;var ms=e.responseEnd-e.responseStart;if(e.transferSize>8000&&ms>15){{var k=e.transferSize*8/ms;if(/\/app\.js/.test(e.name))k*=1.25;if(k>best)best=k;}}}});}}catch(e){{}}return best;}};
        /* app.js readings x1.25 (2026-12-21): app.js is 43% smaller since the admin split and reads 3-19% slower on the same
           line; the factor keeps every banner/photo choice as before. Same factor as CS_APP_KF in swipecast-full.jsx. */
        /* 2026-12-03 (owner: the cosmonaut must already be playing when the curtain opens): the file downloads right away and plays
           from ~0.7s (the pending v.play() at the end of this script), so it is running long before the curtain falls. Measured:
           pen still 0 frame gaps with it playing. cs:turn / cs:intro-done are only backups. Never hold this clip behind the curtain. */
        /* 2026-12-05 (owner's iPhone 11 readout: clock running t=11s, picture frozen ~20s): on iOS the clip must not start
           playing inside the 4x2 holder below; WebKit keeps the tiny box's frame after React moves it into the banner. iOS only
           downloads here; the banner (FeaturedClassBanner) starts it once it is in place (~0.6s, still under the curtain). */
        var csIOS=/iP(hone|ad|od)/.test(navigator.userAgent||"")||(navigator.platform==="MacIntel"&&navigator.maxTouchPoints>1);
        /* 2026-12-10 (owner's MacBook Safari ?vdbg=1: clock running from 1.6s, picture frozen for seconds) = the same stale
           frame on Mac. EVERY browser now only downloads in the holder; the banner starts it once it is in place. */
        var csHeld=function(){{return v.parentNode&&v.parentNode.id==="cs-moon-hold";}};
        /* 2026-12-17 (owner: "make sure all videos on main page work too"): measured on a cold first visit, the banner file
           (1.6 MB phone, 3.9 MB desktop) downloaded at the same time as app.js (1.5 MB) and halved its speed. The banner
           cannot be seen before app.js has drawn the page (the curtain covers it), so it only slowed everything down:
           5 Mbit/s phone, app.js 6.7 s instead of ~2.8 s and the curtain lifted at 10.4 s. Now the banner starts the
           moment app.js has arrived (cached on repeat visits, so no wait). Its size follows app.js's own speed, the same
           rule the app uses for every clip (CS_VID_LITE_KBPS): under 5 Mbit/s the light copy, under 12 Mbit/s the 3 MB
           desktop file instead of the 3.9 MB XL one (on a 9 Mbit/s laptop the XL file, starting this late, stuttered
           once the reel clips began). The poster (still first frame) is unchanged. 12 s backstop. */
        var csAppIn=function(){{if(window.__CS_REACT_MOUNTED)return true;try{{if(!window.performance||!performance.getEntriesByType)return true;var es=performance.getEntriesByType("resource");for(var i=0;i<es.length;i++){{if(/\/app\.js/.test(es[i].name)&&es[i].responseEnd>0)return true;}}}}catch(e){{return true;}}return false;}};
        /* The boot loader below calls window.__csBannerGo the moment app.js has downloaded, BEFORE it runs app.js (which
           blocks the page for 1-2 s on a phone), so the banner is already loading, still in its hidden holder, when the
           page is drawn. The 100 ms check is only the backup. */
        var csGoWait=false,csLate=function(){{if(!csGoWait||v.getAttribute("src"))return;csGoWait=false;var a=csKbps(/app\.js/);vt("app.js in "+Math.round(a)+"k");if(a>0&&a<5000&&window.__csMoonGoLite){{window.__csMoonGoLite();vt("src "+v.getAttribute("src"));}}else{{var u=pick();if(a>0&&a<12000&&/-xl(-c)?\.mp4/.test(u))u=window.__csMon?"/assets/banner/moon-film-d4-c.mp4":"/assets/banner/moon-set-v6.mp4";csGoNow(u);vt("src "+u);}}var k=function(){{v.removeEventListener("canplay",k);if(!csHeld()&&v.paused){{try{{var q=v.play();if(q&&q.catch)q.catch(function(){{}});}}catch(e){{}}}}}};v.addEventListener("canplay",k);}};
        window.__csBannerGo=csLate;
        /* 2026-12-21: app.js now often arrives before this check runs (it is 43% smaller); it then takes the same size rule as
           a late start (csLate: light copy under 5 Mbit/s), so the banner file per line speed is the same as before the split. */
        var csGo=function(){{if(v.getAttribute("src")||csGoWait)return;if(csAppIn()){{csGoWait=true;csLate();return;}}csGoWait=true;vt("banner waits for app.js");var w0=Date.now(),iv=setInterval(function(){{if(!csGoWait||v.getAttribute("src")){{clearInterval(iv);return;}}if(!csAppIn()&&Date.now()-w0<12000)return;clearInterval(iv);csLate();}},100);}};
        var csGoNow=function(u){{if(v.getAttribute("src"))return;v.src=u||pick();var pl=function(){{if(csHeld())return;try{{var q=v.play();if(q&&q.catch)q.catch(function(){{}});}}catch(e){{}}}};if(window.__csV2&&!window.__CS_INTRO_DONE&&!window.__csTurned){{window.addEventListener("cs:turn",pl);window.addEventListener("cs:intro-done",pl);}}else pl();}};
        /* Slow line (owner 2026-12-01, Starbucks): play a small 1 MB copy of the banner instead of leaving a still that looks frozen. */
        /* 2026-12-13: phones get a REAL light copy (960px, 0.9 MB; the old "lite" was the same 1.65 MB as the phone file, so slow
           Android phones gained nothing and lost what they had already downloaded). A clip that is already 40%+ downloaded keeps going. */
        window.__csMoonGoLite=function(){{var cur=v.getAttribute("src")||"",ph=/moon-set-v6-m\.mp4|moon-film-p4-c\.mp4/.test(pick());var L=window.__csMon?(ph?"/assets/banner/moon-film-p4-lite-c.mp4":"/assets/banner/moon-film-d4-lite-c.mp4"):ph?"/assets/banner/moon-set-v6-lite.mp4":"/assets/banner/moon-set-v5-lite-1280.mp4";if(cur.indexOf(L)>-1)return;try{{var d=v.duration,bf=v.buffered;if(cur&&d>0&&bf&&bf.length&&bf.end(bf.length-1)>=d*0.4)return;}}catch(e){{}}v.src=L;if(csHeld())return;try{{var q=v.play();if(q&&q.catch)q.catch(function(){{}});}}catch(e){{}}}};
        /* 2026-12-17 (owner: "Fix the photos too"): on a slow line the front deck photo only started once app.js had arrived
           and drawn the page, then took another 2-4 s on 2 Mbit/s (an empty card). Start its small copy (70 KB) now, next to
           app.js; the deck shows this same file on its first card (LANDING_SWIPE_DEMO, swipecast-full.jsx). If the deck's
           first card ever changes, the app simply ignores this file. */
        var csDeckPre=function(){{if(window.__csDeckFront)return;var u="/assets/landing/slow/otis-langford.jpg";window.__csDeckFront=u;try{{var im=new Image();im.decoding="async";im.src=u;window.__csDeckImg=im;}}catch(e){{}}vt("deck photo "+u);}};
        var csDecide=function(){{
          var k=csKbps(null),slow=csConnSlow||(k>0&&k<1000); /* tiny HTML reads low on ANY line; only a very low reading counts */
          window.__csSlowNet=slow;vt("decide html="+Math.round(k)+"k conn="+(csC?(csC.effectiveType||"?")+"/"+(csC.downlink||"?"):"none")+" slow="+slow);
          if(!slow){{csGo();vt("src "+v.getAttribute("src"));return;}}
          window.__csMoonWait=true;
          /* 2026-12-05 (owner: banner started very late on good mobile): the ~30 KB HTML can read under 1 Mbit/s on a fine
             phone line (first bytes of a new connection are slow), which held the banner until the whole page had loaded.
             Second opinion from the 150 KB poster, which arrives in well under a second on a good line: if it came in at
             >=1.5 Mbit/s (or from cache), the line is fine -> undo slow mode and start the banner now. Truly slow lines
             (connection API says so, or the poster is slow too) keep the old path. */
          var settled=false;
          var slowPath=function(){{if(settled)return;settled=true;vt("slow path");csDeckPre();
            /* 2026-12-30: not before 6 s. The page's own files now finish sooner, and the film must not start any earlier into
               app.js than it did. Making it wait for all of app.js was tried: the page opened 2 s sooner on a 1.6 Mbit/s line, but
               on an iPhone the film was then still for 1.5 to 5.7 s. */
            var after=function(){{setTimeout(function(){{var a=csKbps(/app\.js/);vt("load app="+Math.round(a)+"k");if(a>=2500)csGo();else window.__csMoonGoLite();vt("src "+v.getAttribute("src"));}},Math.max(1500,6000-performance.now()));}};var fired=false,once=function(){{if(fired)return;fired=true;after();}};if(document.readyState==="complete")once();else{{window.addEventListener("load",once);setTimeout(once,4500);}}}};
          var probe=function(dt){{if(settled||csConnSlow)return;var kp=0,cached=false;try{{performance.getEntriesByType("resource").forEach(function(e){{if(!/moon-set-v4\.jpg|moon-film-[pd]4\.jpg/.test(e.name))return;var ms=e.responseEnd-e.responseStart;if(e.transferSize===0&&e.decodedBodySize>0)cached=true;else if(e.transferSize>8000&&ms>0)kp=Math.max(kp,e.transferSize*8/ms);}});}}catch(e){{}}
            if(!cached&&!kp&&dt>=0&&dt<=900)cached=true; /* Safari: poster from memory cache leaves no timing entry; it arrived fast = line is fine */
            if(!cached&&kp>0&&kp<2500)csDeckPre(); /* under 2.5 Mbit/s the deck uses the small photos (csSlowNet), even when the banner may play */
            vt("poster "+(cached?"cached":Math.round(kp)+"k")+" dt="+dt);
            if(cached||kp>=1500){{settled=true;window.__csSlowNet=false;window.__csMoonWait=false;csGo();vt("src "+v.getAttribute("src"));}}else slowPath();}};
          if(csConnSlow)slowPath();
          else{{var im=new Image(),t0=performance.now();im.onload=function(){{var dt=Math.round(performance.now()-t0);setTimeout(function(){{probe(dt);}},0);}};im.src=csPoster;setTimeout(slowPath,4000);}}
        }};
        if(document.readyState!=="loading")csDecide();
        else document.addEventListener("readystatechange",function f(){{if(document.readyState!=="loading"){{document.removeEventListener("readystatechange",f);csDecide();}}}});
        var h=document.createElement("div");
        h.id="cs-moon-hold";h.setAttribute("aria-hidden","true");
        h.style.cssText="position:fixed;left:0;top:0;width:4px;height:2px;overflow:hidden;opacity:0.01;pointer-events:none;z-index:-1;";
        h.appendChild(v);document.body.appendChild(h);
        window.__csMoonVid=v;
        if(/[?&]vdbg=1/.test(location.search))setTimeout(function(){{try{{var r=performance.getEntriesByType("resource"),f=function(re){{var e=r.filter(function(x){{return re.test(x.name);}})[0];return e?Math.round(e.responseStart)+"-"+Math.round(e.responseEnd)+"ms "+Math.round((e.transferSize||0)/1024)+"KB":"none";}};
          var bx=document.createElement("pre");bx.style.cssText="position:fixed;left:6px;right:6px;top:6px;z-index:2147483646;background:rgba(0,0,0,.86);color:#9f9;font:11px/1.35 monospace;padding:8px;border-radius:8px;white-space:pre-wrap;max-height:70vh;overflow:auto";
          bx.textContent=VT.map(function(x){{return x[0]+"  "+x[1];}}).join("\\n")+"\\napp.js "+f(/app\.js/)+"\\nbanner "+f(/moon-(set-v[56]|film)[^?]*\.mp4/)+"\\nposter "+f(/moon-(set-v4|film-[pd]4)\.jpg/)+"\\nnow t="+(v.currentTime||0).toFixed(2)+" paused="+v.paused+" rs="+v.readyState+"\\n"+navigator.userAgent.slice(0,90)+"\\n(tap to close)";
          bx.onclick=function(){{bx.remove();}};document.body.appendChild(bx);}}catch(e){{}}}},12000);
        if(!csHeld())try{{var q=v.play();if(q&&q.catch)q.catch(function(){{}});}}catch(e){{}}
      }}catch(e){{}}
    }})();
  </script>
  <!-- Intro reveal — logo fades in & the cube spins, then the black curtain (#cs-intro-bg)
       slides down at an even pace. The logo sits in a counter-moving holder so it stays
       perfectly still; the curtain's clipping edge cuts down through the logo, wiping it
       away top-down (no fade, no movement) while revealing the site (~4.0s). The whole
       overlay is removed from the DOM afterward so nothing can linger. Plays on every page load. -->
  <div id="cs-intro" aria-hidden="true" data-nosnippet>
    <div class="cs-edge"><i></i></div>
    <div id="cs-intro-bg">
      <div class="cs-intro-hold">
        <div class="cs-intro-mark">
          <span class="cs-box-halo"></span><div class="cs-intro-box"><span class="cs-draw-bg"></span><svg class="cs-arrow" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="74" height="74" style="display:block;width:100%;height:100%"><path d="M4,16 L12,9 L12,12 L20,12 L20,9 L28,16 L20,23 L20,20 L12,20 L12,23 Z" fill="#0A0A0A"/></svg><span class="cs-dh l"><i></i></span><span class="cs-dh r"><i></i></span><span class="cs-de t"></span><span class="cs-de rr"></span><span class="cs-de b"></span><span class="cs-de ll"></span><svg class="cs-draw-rect" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" aria-hidden="true"><rect x=".35" y=".35" width="31.3" height="31.3" rx="6.6"/></svg><svg class="cs-draw-ol" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" aria-hidden="true"><path d="M4,16 L12,9 L12,12 L16,12"/><path d="M4,16 L12,23 L12,20 L16,20"/><path d="M28,16 L20,9 L20,12 L16,12"/><path d="M28,16 L20,23 L20,20 L16,20"/></svg></div>
          <span class="cs-intro-name"><span class="cs-name-halo" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -992 4564 1302" aria-hidden="true"><use href="#cs-wm"/></svg></span><span class="cs-draw-nc" aria-hidden="true"></span><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -992 4564 1302" role="img" aria-label="CastSlate"><path id="cs-wm" fill="#fff" d="M384.6 12Q279.1 12 203 -33.5Q126.8 -79 85.8 -160.5Q44.8 -242 44.8 -348.7Q44.8 -456.1 85.8 -537.9Q126.8 -619.7 203 -665.9Q279.1 -712 384.6 -712Q512.7 -712 594.6 -648.2Q676.4 -584.5 696.3 -468.3H542.7Q530.2 -523.6 489.9 -554.4Q449.6 -585.2 383.5 -585.2Q321.7 -585.2 277.9 -556.5Q234 -527.8 210.7 -474.9Q187.5 -422 187.5 -348.7Q187.5 -276.1 210.7 -223.5Q234 -170.9 277.9 -142.5Q321.7 -114.1 383.5 -114.1Q449.6 -114.1 489.7 -142.3Q529.8 -170.5 542.5 -222.3H696.3Q676.6 -112.9 594.7 -50.5Q512.7 12 384.6 12ZM952 12Q889 12 847.8 -8.2Q806.6 -28.4 786.6 -62.7Q766.6 -96.9 766.6 -138.1Q766.6 -183.5 790 -218.2Q813.3 -252.9 861.2 -272.8Q909.1 -292.8 982 -292.8H1105.7Q1105.7 -328.4 1096.1 -351.4Q1086.5 -374.4 1065.8 -386Q1045.2 -397.5 1011.8 -397.5Q974.6 -397.5 948.1 -381.3Q921.6 -365.1 915.6 -332.1H780Q785.5 -386.6 816.1 -426.5Q846.8 -466.5 897.9 -488.7Q949 -511 1012.5 -511Q1083.8 -511 1136.2 -487.4Q1188.5 -463.9 1217.1 -418.7Q1245.7 -373.5 1245.7 -308V0H1128.2L1112.2 -75.6Q1101.7 -56.3 1086.5 -40.4Q1071.2 -24.5 1051.3 -12.7Q1031.5 -0.8 1006.8 5.6Q982.2 12 952 12ZM986.1 -95.7Q1011.6 -95.7 1031.4 -104.4Q1051.2 -113.2 1065.4 -128.7Q1079.7 -144.2 1088.2 -164.5Q1096.7 -184.8 1099.9 -207.8V-208.5H998.3Q969.4 -208.5 950.7 -201.1Q932.1 -193.7 923.3 -180.7Q914.5 -167.7 914.5 -150.5Q914.5 -132.6 923.5 -120.3Q932.4 -108 948.5 -101.8Q964.7 -95.7 986.1 -95.7ZM1551.7 12Q1483.7 12 1432.6 -10.2Q1381.5 -32.4 1351.6 -70.9Q1321.7 -109.5 1316.8 -158.6H1456.2Q1460.8 -140.9 1472.8 -126.2Q1484.9 -111.5 1504.4 -103Q1523.9 -94.4 1549.4 -94.4Q1575.7 -94.4 1592.3 -101.7Q1608.8 -109 1616.8 -120.8Q1624.7 -132.7 1624.7 -145.5Q1624.7 -165.5 1612.8 -175.8Q1600.9 -186.1 1578 -192.9Q1555.2 -199.8 1523.6 -206.8Q1489.7 -214.6 1455.5 -224.8Q1421.3 -234.9 1393.4 -250.6Q1365.6 -266.4 1348.9 -291.1Q1332.1 -315.9 1332.1 -352.7Q1332.1 -397.1 1356.5 -433.2Q1380.8 -469.2 1427 -490.1Q1473.1 -511 1538 -511Q1629.3 -511 1682.9 -469.8Q1736.6 -428.6 1746 -356.7H1614.7Q1609.3 -379.1 1589.4 -391.5Q1569.4 -404 1537.5 -404Q1503.5 -404 1485.4 -391.6Q1467.3 -379.3 1467.3 -360.8Q1467.3 -347.4 1479.9 -337.2Q1492.5 -327 1515.4 -319.7Q1538.3 -312.4 1569.5 -305.2Q1626 -292.8 1669.7 -277.9Q1713.5 -262.9 1739.2 -234.7Q1764.9 -206.6 1764.8 -153.1Q1765.7 -105.5 1739.5 -68.1Q1713.3 -30.7 1665.5 -9.3Q1617.8 12 1551.7 12ZM2066.4 0Q2013.1 0 1972.7 -16.9Q1932.2 -33.8 1909.9 -72.8Q1887.6 -111.7 1887.6 -179V-382.3H1802.3V-499H1887.6L1903.1 -636.6H2027.4V-499H2158.5V-382.3H2027.6V-177.7Q2027.6 -144.9 2042.1 -131.9Q2056.6 -119 2091.7 -119H2156.8V0ZM2491 12Q2415.2 12 2355.3 -14.1Q2295.4 -40.1 2260.9 -90.1Q2226.4 -140.1 2224.4 -211.3H2372.9Q2374.2 -180.6 2388.7 -156.7Q2403.2 -132.8 2429.1 -119.1Q2455 -105.3 2490.3 -105.3Q2520.6 -105.3 2543.1 -115.1Q2565.7 -124.8 2578.4 -143.1Q2591 -161.4 2591 -187Q2591 -216.3 2576.4 -235.9Q2561.8 -255.6 2536.4 -269.4Q2510.9 -283.3 2478 -294.5Q2445 -305.8 2408.6 -317.9Q2326.7 -345.2 2283 -390.1Q2239.4 -435 2239.4 -510.3Q2239.4 -573.8 2270.1 -618.7Q2300.8 -663.6 2355.1 -687.8Q2409.4 -712 2478.7 -712Q2550.2 -712 2604.2 -687.3Q2658.3 -662.6 2689.8 -616.9Q2721.3 -571.1 2723.3 -507.7H2572.8Q2572.2 -530.9 2560.1 -550.5Q2548 -570.2 2526.8 -582.2Q2505.6 -594.3 2477 -594.3Q2451.9 -595.3 2431.4 -586.6Q2410.9 -578 2398.9 -561.3Q2386.9 -544.7 2386.9 -519.6Q2386.9 -495.3 2398.9 -478.5Q2410.8 -461.7 2432.5 -449.7Q2454.2 -437.8 2483.1 -427.4Q2512.1 -417 2546.2 -405.9Q2599.1 -388.2 2643.1 -363.7Q2687.1 -339.2 2713.5 -300Q2739.8 -260.7 2739.8 -196.5Q2739.8 -140.7 2711.1 -93.3Q2682.3 -45.9 2627.1 -17Q2571.9 12 2491 12ZM2825 0V-720H2965V0ZM3241 12Q3178 12 3136.8 -8.2Q3095.6 -28.4 3075.6 -62.7Q3055.6 -96.9 3055.6 -138.1Q3055.6 -183.5 3079 -218.2Q3102.3 -252.9 3150.2 -272.8Q3198.1 -292.8 3271 -292.8H3394.7Q3394.7 -328.4 3385.1 -351.4Q3375.5 -374.4 3354.8 -386Q3334.2 -397.5 3300.8 -397.5Q3263.6 -397.5 3237.1 -381.3Q3210.6 -365.1 3204.6 -332.1H3069Q3074.5 -386.6 3105.1 -426.5Q3135.8 -466.5 3186.9 -488.7Q3238 -511 3301.5 -511Q3372.8 -511 3425.2 -487.4Q3477.5 -463.9 3506.1 -418.7Q3534.7 -373.5 3534.7 -308V0H3417.2L3401.2 -75.6Q3390.7 -56.3 3375.5 -40.4Q3360.2 -24.5 3340.3 -12.7Q3320.5 -0.8 3295.8 5.6Q3271.2 12 3241 12ZM3275.1 -95.7Q3300.6 -95.7 3320.4 -104.4Q3340.2 -113.2 3354.4 -128.7Q3368.7 -144.2 3377.2 -164.5Q3385.7 -184.8 3388.9 -207.8V-208.5H3287.3Q3258.4 -208.5 3239.7 -201.1Q3221.1 -193.7 3212.3 -180.7Q3203.5 -167.7 3203.5 -150.5Q3203.5 -132.6 3212.5 -120.3Q3221.4 -108 3237.5 -101.8Q3253.7 -95.7 3275.1 -95.7ZM3856.4 0Q3803.1 0 3762.7 -16.9Q3722.2 -33.8 3699.9 -72.8Q3677.6 -111.7 3677.6 -179V-382.3H3592.3V-499H3677.6L3693.1 -636.6H3817.4V-499H3948.5V-382.3H3817.6V-177.7Q3817.6 -144.9 3832.1 -131.9Q3846.6 -119 3881.7 -119H3946.8V0ZM4267.8 12Q4191.1 12 4132.4 -20.4Q4073.6 -52.7 4040.6 -110.6Q4007.6 -168.5 4007.6 -244.4Q4007.6 -322.5 4040.1 -382.4Q4072.7 -442.4 4131.3 -476.7Q4189.8 -511 4267.9 -511Q4342.5 -511 4399.2 -478.6Q4455.8 -446.3 4487.8 -390.5Q4519.7 -334.7 4519.7 -263.2Q4519.7 -253.2 4519.4 -240.8Q4519 -228.4 4517.4 -215.1H4107.3V-299.4H4377.6Q4374.8 -344.1 4344.3 -371.1Q4313.7 -398.2 4268.4 -398.2Q4234.5 -398.2 4206.4 -382.8Q4178.2 -367.5 4161.9 -336.8Q4145.6 -306.1 4145.6 -259V-229.7Q4145.6 -191.4 4160.7 -162.6Q4175.8 -133.8 4203.3 -118Q4230.8 -102.1 4266.5 -102.1Q4302.2 -102.1 4325.9 -117.5Q4349.6 -132.8 4362.2 -157.4H4505.1Q4490.8 -109.8 4457.4 -71.4Q4423.9 -33 4375.7 -10.5Q4327.4 12 4267.8 12Z"/></svg><span class="cs-intro-glow"><span class="cs-glow-win"><span class="cs-glow-in"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -992 4564 1302" preserveAspectRatio="none"><use href="#cs-wm"/></svg></span></span></span></span>
        </div>
      </div>
    </div>
  </div>
  <script>
    /* Fired the moment the curtain has FINISHED falling, so anything that
       wants its own beat after the reveal can wait on a real signal instead
       of guessing a timeout. Castoria's launcher uses it to drop in. */
    window.__CS_INTRO_DONE=false;
    function csIntroDone(){{
      try{{document.documentElement.classList.remove('cs-pre');}}catch(e){{}}
      if(window.__CS_INTRO_DONE)return;
      window.__CS_INTRO_DONE=true;
      try{{document.documentElement.classList.add('cs-lf-go');}}catch(e){{}}
      window.__CS_INTRO_DONE_AT=Date.now();
      try{{window.dispatchEvent(new Event('cs:intro-done'));}}catch(e){{}}
    }}
    /* 2026-12-24 (owner: "the pen logo plays again on the first refresh"): while an address is typed, Chrome loads the page
       in the background (prerender) and throws away what it saved in sessionStorage there, so the once-per-visit note was
       lost. The whole opening now starts when the page is really on screen. */
    function csIntroRun(){{
      var el=document.getElementById('cs-intro');
      if(!el){{csIntroDone();return;}}
      var skip=false;
      try{{if(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches)skip=true;}}catch(e){{}}
      if(skip){{if(el.parentNode)el.parentNode.removeChild(el);csIntroDone();return;}}
      /* Start the logo animations from the second painted frame so the fade
         is always visible; fallback covers hidden tabs where rAF never fires. */
      var raf=window.requestAnimationFrame||function(f){{setTimeout(f,16);}};
      /* The flash is armed off cs-ready, not off t0, so it always sits the same
         distance after the logo appears no matter when the first frame landed.
         The t0 backstop covers the 400ms fallback path below, and the `flashed`
         guard means whichever fires first wins. It is a no-op once the curtain
         has gone, so a fast boot can never flash into an empty screen. */
      /* First page of the visit gets the drawn-in-light opening (.cs-draw): 1300ms longer before the turn and the curtain. */
      var csFirst=false;
      try{{ if(!sessionStorage.getItem('cs_open_draw')){{ csFirst=true; sessionStorage.setItem('cs_open_draw','1'); }} }}catch(e){{}}
      /* The arrows opening. Everything is laid out at its LARGEST size and scaled down, so it stays sharp; every movement is a
         transform, so it keeps running smoothly while app.js loads. false = not supported, the plain drawing (.cs-draw) plays. */
      var csArGo=null,SPD=1.6; /* owner 2026-12-28 picked "2 - Faster" (_logo-opening-demo/speed.html): arrows 1.6x, spin 660ms, curtain about 2.2s after the start (was 3.2) */
      function csArrows(){{
        try{{
          if(!el.animate)return false;
          var hold=el.querySelector('.cs-intro-hold'),mark=el.querySelector('.cs-intro-mark'),box=el.querySelector('.cs-intro-box'),nm=el.querySelector('.cs-intro-name'),wm=document.getElementById('cs-wm');
          if(!hold||!mark||!box||!nm||!wm)return false;
          el.classList.add('cs-ar');
          var h=hold.getBoundingClientRect(),b=box.getBoundingClientRect(),n=nm.getBoundingClientRect(),W=h.width,B=b.width;
          if(!B||!n.width){{el.classList.remove('cs-ar');return false;}}
          var G=n.left-b.right,cy=b.top+b.height/2-h.top,x1=b.left+B/2-h.left,x0=W/2,S=Math.min(W*.34,300)/.75,u=S/32;
          var cl=function(v){{return v<0?0:v>1?1:v;}},io=function(p){{return p<.5?4*p*p*p:1-Math.pow(-2*p+2,3)/2;}},sg=function(t,a,z){{return cl((t-a)/(z-a));}};
          var arr=function(t){{return Math.pow(1-sg(t,.05,1),3.4);}},op=function(t){{return io(sg(t,1,1.5));}},zm=function(t){{return 1+(S/B-1)*(1-io(sg(t,1.05,1.75)));}},sl=function(t){{return io(sg(t,1.4,2.15));}};
          var px=function(v){{return v.toFixed(2)+'px';}},T=function(v){{return 'translate3d('+px(v)+',0,0)';}};
          var st=document.createElement('div');st.className='cs-ar-st';st.style.cssText='top:0;right:0;bottom:0;left:0;overflow:hidden;';
          var mk=function(par,css){{var d=document.createElement('div');d.style.cssText=css;par.appendChild(d);return d;}};
          var svg=function(par,inner){{par.innerHTML='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" style="left:0;top:0;width:'+px(S)+';height:'+px(S)+'" aria-hidden="true">'+inner+'</svg>';return par.firstChild;}};
          var full='left:0;top:0;width:'+px(S)+';height:'+px(S)+';';
          /* the name: a window that travels with the card's right edge, the word counter-moves inside it */
          var nwL=x1+B/2+G*.35,nw=mk(st,'overflow:hidden;left:'+px(nwL)+';top:'+px(n.top-h.top)+';width:'+px(W+n.width)+';height:'+px(n.height)+';');
          var ni=mk(nw,'left:'+px(G*.65)+';top:0;width:'+px(n.width)+';height:'+px(n.height)+';');
          ni.innerHTML='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -992 4564 1302" style="left:0;top:0;width:100%;height:100%" aria-hidden="true"><use href="#cs-wm"/></svg>';
          /* the card and arrows */
          var g=mk(st,'left:'+px(x1-S/2)+';top:'+px(cy-S/2)+';width:'+px(S)+';height:'+px(S)+';');
          var al=mk(g,full),ar=mk(g,full);
          svg(al,'<path fill="#fff" d="M4,16L12,9L12,12L16.4,12L16.4,20L12,20L12,23Z"/>');svg(ar,'<path fill="#fff" d="M28,16L20,9L20,12L15.6,12L15.6,20L20,20L20,23Z"/>');
          var card='<rect width="32" height="32" rx="'+(32*parseFloat(getComputedStyle(box).borderTopLeftRadius)/B).toFixed(3)+'" fill="#fff"/><path fill="#0A0A0A" d="M4,16L12,9L12,12L20,12L20,9L28,16L20,23L20,20L12,20L12,23Z"/>';
          /* each half: a still frame (cl/cr) > a window sliding out from the middle > the card, counter-moving so it stands still */
          var hf='overflow:hidden;top:0;height:'+px(S)+';',cL=mk(g,hf+'left:0;width:'+px(S/2+6)+';'),cR=mk(g,hf+'left:'+px(S/2)+';width:'+px(S/2)+';');
          var wl=mk(cL,hf+'left:0;width:'+px(S/2+6)+';'),wr=mk(cR,hf+'left:0;width:'+px(S/2)+';');
          var il=mk(wl,full),ir=mk(wr,'left:'+px(-S/2)+';top:0;width:'+px(S)+';height:'+px(S)+';');svg(il,card);svg(ir,card);
          /* a black strip over the join of the two halves, then one whole card once it is open: no line down the middle in Safari */
          var jn=mk(g,'background:#0A0A0A;left:'+px(S/2-3)+';top:'+px(12.2*u)+';width:6px;height:'+px(7.6*u)+';'),wh=mk(g,full);svg(wh,card);
          hold.appendChild(st);
          /* 2026-12-29: Firefox hides its new-tab bookmarks bar just after this is laid out, so the page grows ~27px and the real logo
             re-centres while this one stayed put: a 13px drop at the hand-over. Follow the real logo's centre on every resize. */
          var fit=function(){{var r=box.getBoundingClientRect(),dy=r.top+r.height/2-hold.getBoundingClientRect().top-cy;st.style.top=px(dy);st.style.bottom=px(-dy);}};
          window.addEventListener('resize',fit);
          var far=W/2+S*.45,D=2200,run=function(e,f,o){{var k=[];for(var i=0;i<=110;i++){{var q=f(i/110*D/1000);q.offset=i/110;k.push(q);}}var a=e.animate(k,{{duration:D/SPD,fill:'both',easing:'linear'}});a.pause();return a;}};
          var tf=function(f){{return function(t){{return {{transform:f(t)}};}};}},half=S/2+8;
          var on=function(f){{return function(t){{return {{opacity:f(t)?1:0}};}};}}; /* parts that are not in use are switched off, so Safari can't show a hairline at their edges */
          var A=[
            run(cL,on(function(t){{return t>1&&t<1.54;}})),run(cR,on(function(t){{return t>1&&t<1.54;}})),run(jn,on(function(t){{return op(t)>.03&&t<1.54;}})),run(wh,on(function(t){{return t>=1.5;}})),
            run(g,tf(function(t){{return T((x0-x1)*(1-sl(t)))+' scale('+(zm(t)*B/S).toFixed(5)+')';}})),
            run(al,function(t){{return {{transform:T(-far*arr(t)),opacity:t<1.52?1:0}};}}),run(ar,function(t){{return {{transform:T(far*arr(t)),opacity:t<1.52?1:0}};}}),
            run(wl,tf(function(t){{return T(half*(1-op(t)));}})),run(il,tf(function(t){{return T(-half*(1-op(t)));}})),
            run(wr,tf(function(t){{return T(-half*(1-op(t)));}})),run(ir,tf(function(t){{return T(half*(1-op(t)));}})),
            run(nw,tf(function(t){{return T((x0-x1)*(1-sl(t)));}})),
            run(ni,function(t){{var p=sl(t),o=sg(p,.1,.8);return {{transform:T(-n.width*.45*(1-p)),opacity:(o*o*(3-2*o)).toFixed(4)}};}}),
            st.animate([{{opacity:1}},{{opacity:1,offset:.962}},{{opacity:0}}],{{duration:2260/SPD,fill:'both'}})];
          A[A.length-1].pause();
          csArGo=function(){{A.forEach(function(a){{a.play();}});fit();setTimeout(function(){{window.removeEventListener('resize',fit);if(st.parentNode)st.parentNode.removeChild(st);}},2700/SPD);}};
          return true;
        }}catch(e){{el.classList.remove('cs-ar');var q=el.querySelector('.cs-ar-st');if(q)q.parentNode.removeChild(q);return false;}}
      }}
      var csAr=csFirst&&csArrows();
      if(csFirst&&!csAr)el.classList.add('cs-draw');
      try{{var hb0=el.querySelector('.cs-box-halo'),bx0=el.querySelector('.cs-intro-box');if(hb0&&bx0){{hb0.style.left=bx0.offsetLeft+'px';hb0.style.top=bx0.offsetTop+'px';hb0.style.width=bx0.offsetWidth+'px';hb0.style.height=bx0.offsetHeight+'px';hb0.style.borderRadius=getComputedStyle(bx0).borderRadius;}}}}catch(e){{}}
      var EXTRA=csAr?610:csFirst?1130:0,FALL=csAr?790:850; /* arrows end at 1.34s and the real logo is in; spin at ready+820+EXTRA (1.43s); FALL = spin start to curtain */
      if(csAr)el.style.setProperty('--sp','660ms');
      var flashed=false,flashedAt=0;
      function csFlash(){{ if(flashed||gone)return; flashed=true; flashedAt=(V2&&readyAt)?readyAt+TD:Date.now(); el.classList.add('cs-flash'); window.__csTurned=true; try{{window.dispatchEvent(new Event('cs:turn'));}}catch(e){{}}
        /* every page (owner 2026-12-01): the curtain falls the moment the 700ms box turn ends, no pause.
           Only if the site behind is ready; otherwise the poll below lets it fall as soon as it is. */
        setTimeout(function(){{ if(appReady())goWhenQuiet(V2?flashedAt+FALL:Date.now()+300); }},FALL-300); }}  /* 700ms turn + a fixed 150ms beat so the spin lands (owner 2026-12-01) */
      var V2=!!window.__csV2,TD=820+EXTRA,readyAt=0;
      if(V2){{ /* test link: any video that starts behind the curtain waits until it has fallen */
        var held=[],onp=function(e){{var t=e.target;if(window.__CS_INTRO_DONE||!t||t.tagName!=='VIDEO'||t===window.__csMoonVid)return;try{{t.pause();}}catch(_){{}}if(held.indexOf(t)<0)held.push(t);}};
        document.addEventListener('play',onp,true);
        window.addEventListener('cs:intro-done',function(){{document.removeEventListener('play',onp,true);held.forEach(function(v){{try{{var q=v.play();if(q&&q.catch)q.catch(function(){{}});}}catch(_){{}}}});}});
      }}
      /* moonlight: .cs-carry, see its CSS */
      var carry=null,carryY=0;
      function csCarryIn(){{
        try{{
          if(!document.documentElement.classList.contains('mon')||!el.animate)return;
          var m=el.querySelector('.cs-intro-mark').getBoundingClientRect(),c=document.createElement('div');
          c.className='cs-carry';c.setAttribute('aria-hidden','true');carryY=m.top+m.height/2;c.style.top=carryY+'px';el.appendChild(c);carry=c;
          c.animate([{{opacity:0}},{{opacity:.6}}],{{duration:900,delay:1240,easing:'ease',fill:'both'}});
        }}catch(e){{}}
      }}
      function csCarryFall(){{ /* the curtain's own curve (ease, 1.6s): still until the edge reaches it, then down with the edge */
        if(!carry)return;
        try{{
          var bz=function(p){{var a=0,b=1,t=0;for(var i=0;i<24;i++){{t=(a+b)/2;if(3*(1-t)*(1-t)*t*.25+3*(1-t)*t*t*.25+t*t*t<p)a=t;else b=t;}}return 3*(1-t)*(1-t)*t*.1+3*(1-t)*t*t+t*t*t;}};
          var H=el.clientHeight||window.innerHeight,k=[];
          for(var i=0;i<=40;i++){{var p=i/40,d=Math.max(0,bz(p)*H*1.01-carryY);
            k.push({{offset:p,transform:'translate3d(0,'+d+'px,0) scale('+(1+.5*d/H)+',1)',opacity:d?Math.max(0,.6+.25*Math.min(1,d/(H*.12))-.85*Math.pow(d/(H-carryY),1.6)):.6}});}}
          carry.animate(k,{{duration:1600,fill:'both'}});
        }}catch(e){{}}
      }}
      function csReady(){{
        if(el.classList.contains('cs-ready'))return;
        if(V2){{readyAt=Date.now();el.style.setProperty('--td',TD+'ms');el.style.setProperty('--tg',(TD+120)+'ms');el.style.setProperty('--th',(TD+450)+'ms');el.classList.add('cs-sched');}}
        el.classList.add('cs-ready');
        if(csArGo)csArGo();
        setTimeout(csFlash,820+EXTRA);
      }}
      raf(function(){{raf(csReady);}});
      setTimeout(csReady,400);
      /* 2026-12-02 fix (owner: "the curtain sometimes falls quicker"): this backstop used to call csFlash at t0+880+EXTRA. When the first frames came in late (busy first load) cs-ready landed ~1.4s in, so the backstop fired the turn ~1s after the logo appeared, mid pen drawing, and the curtain fell ~1.6s early. Now everything counts from cs-ready; this only makes sure cs-ready happens. */
      setTimeout(function(){{ if(!el.classList.contains('cs-ready'))csReady(); }},880+EXTRA);
      /* The curtain falls only when BOTH are true: the minimum beat has
         played (logo rise, cube spin, flash, then a 500ms beat on the flare -
         MIN below, 1940ms; this comment used to say 2.9s, from before the
         July halving) AND the app behind it has
         actually painted. On a slow connection the logo simply keeps
         breathing until the site is ready, so the reveal always lands on
         a live page — never on a loading spinner or a half-built layout.
         Hard 15s cap so a failed boot can never trap the curtain. */
      /* MIN holds the flare on screen for half a second before the curtain
         moves. The flash is armed at ready+1000ms (t0 backstop 1060ms) and
         runs .38s, so its latest possible finish is 1440ms; 1940 puts a clean
         500ms beat after it on every path. Raising or lowering this is the ONLY
         thing that changes that pause - the effect's own timing is independent.
         2330 = 1060 (latest start) + 770 + 500, where 770 is whichever of the
         two finishes last: the cube's 700ms turn, or the hairline, which starts
         220ms in and runs 550ms. Was 2260 with a 400ms hairline (it ended inside
         the turn and cost nothing), 1940 when the effect was a 380ms flash, and
         1450 before that with no beat at all.
         2026-10-22: owner chose 1900 + a slow 1.6s fall on WME's own `ease`
         curve (tuned in castslate-curtain-speed-demo.html). The beat after
         the hairline is now ~100ms; the slower fall carries the moment. */
      /* 2026-12-18 (owner, iPhone on 1-2 bars): CAP used to drop the curtain at 15 s whatever was happening, so on a slow
         line the logo fell onto the grey Loading screen and the site popped in 10-70 s later with no curtain. Now past
         15 s the curtain holds (logo keeps breathing) for as long as app.js is still downloading, and falls once the
         site has drawn, as on any other line. Still never trapped: it falls 6 s after app.js has run with no site
         (a failed boot shows the Loading screen as before), and at HARD (2 min) no matter what. */
      var t0=Date.now(),MIN=1720+EXTRA,CAP=15000,HARD=120000,gone=false,goAt=0;
      function capHit(){{
        var e=Date.now()-t0;
        if(e>=HARD)return true;
        if(e<CAP)return false;
        var ran=window.__csAppRan;
        return !!ran&&Date.now()-ran>=6000;
      }}
      var dashFrom=0,bitsFrom=0;
      function appReady(){{
        /* A member going to their dashboard: wait until it is really there, not a loader (2026-12-30).
           5 s at most for the page, then 1.5 s at most for the small sections in it. */
        if(window.__CS_REACT_MOUNTED&&window.__csDashWait){{
          if(!dashFrom)dashFrom=Date.now();
          if(window.__csLoaders>0){{ if(Date.now()-dashFrom<5000)return false; }}
          else if(window.__csBits>0){{ if(!bitsFrom)bitsFrom=Date.now(); if(Date.now()-bitsFrom<1500)return false; }}
        }}
        if(window.__CS_REACT_MOUNTED)return true;
        var r=document.getElementById('root');
        return !!(r&&r.childElementCount>0);
      }}
      /* Unconditional removal. Nothing about it depends on an animation
         having run, an event having fired, or an earlier timer having
         survived - it is the floor under every path below. */
      var watch=0;
      function kill(){{
        gone=true;
        if(watch){{clearInterval(watch);watch=0;}}
        if(el&&el.parentNode)el.parentNode.removeChild(el);
        csIntroDone();
      }}
      /* Quiet-moment fall (owner 2026-12-01, live for everyone): the curtain waits for a quiet moment.
         The site behind is ready -> switch the background to cream while the curtain is still closed ->
         wait for 3 smooth frames in a row (browser no longer busy, max 700ms) -> fall. The nav-logo flip
         waits until the curtain has finished, so the fall is the only thing moving. */
      var CS_CF=!/[?&]cf=0(&|$)/.test(location.search),cfWaiting=false; /* ON for everyone since 2026-12-01; ?cf=0 = old behaviour for comparison */
      function goWhenQuiet(at){{
        if(!CS_CF){{go();return;}}
        if(gone||cfWaiting)return;cfWaiting=true;
        try{{document.documentElement.classList.remove('cs-pre');}}catch(e){{}}
        /* 2026-12-18: when the site arrives late (slow line: it draws long after the cube's turn), the curtain used to
           fall ~1 s after a 1-2 s first draw, while the page was still busy. Late arrivals now wait for a longer calm
           run (6 smooth frames, at least 400 ms after the site appeared, at most 1.6 s). On-time arrivals unchanged. */
        var late=!!flashedAt&&Date.now()>flashedAt+1500,since=Date.now();
        var fired=false,fire=function(){{if(fired)return;fired=true;var w=(at||0)-Date.now();if(w>0)setTimeout(go,w);else go();}};
        setTimeout(fire,late?1600:700);
        var calm=0,last=0;
        var tick=function(now){{ if(fired)return; if(last){{ calm=(now-last)<20?calm+1:0; }} last=now;
          if(calm>=(late?6:3)&&(!late||Date.now()-since>=400)){{ if(window.requestIdleCallback)requestIdleCallback(fire,{{timeout:250}}); else fire(); return; }}
          raf(tick); }};
        raf(tick);
      }}
      function go(){{
        if(gone)return;
        try{{document.documentElement.classList.remove('cs-pre');}}catch(e){{}}
        gone=true;goAt=Date.now();
        try{{sessionStorage.setItem('cs_open_draw','1');}}catch(e){{}} /* again here, for browsers that preload without saying so */
        el.classList.add('cs-go');csCarryFall();
        /* nav logo turns over (white -> black) as the curtain uncovers it (2026-11-17) */
        if(!CS_CF){{try{{document.documentElement.classList.add('cs-lf-go');}}catch(e){{}}}}
        /* 1600ms is the curtain's own fall duration (cs-bg-down), so this is
           the frame it is actually clear - not when the node is removed. */
        setTimeout(csIntroDone,1600);
        setTimeout(kill,1750);
        /* The fall is a CSS animation, and CSS animations do not advance
           while the tab is hidden - so a curtain that started dropping in a
           background tab would still be solid black on return. Wall-clock
           belt and braces: the node is gone by then either way. */
        setTimeout(kill,2600);
      }}
      /* Wall-clock watchdogs. The poll below re-arms itself with setTimeout;
         if any single timer is dropped or clamped (hidden tab, throttled
         mobile Safari) the chain would stop and the black curtain would stay
         on screen forever. These two do not re-arm and cannot be starved. */
      watch=setInterval(function(){{ if(Date.now()-t0<CAP)return; if(gone){{ if(Date.now()-goAt>=1750)kill(); return; }} if(capHit())go(); }},500);
      setTimeout(kill,HARD+2000);
      document.addEventListener('visibilitychange',function(){{
        if(document.visibilityState!=='visible')return;
        var e=Date.now()-t0;
        /* Fall already begun but frozen while hidden - if its 1600ms is long
           past in wall-clock terms, take the node out rather than resume. */
        if(gone){{ if(Date.now()-goAt>=1750)kill(); }}
        else if(e>=MIN&&flashed&&appReady())goWhenQuiet(flashedAt+FALL);
      }});
      (function poll(){{
        if(gone)return;
        var e=Date.now()-t0;
        if(capHit()){{go();return;}}
        if(e>=MIN&&flashed&&appReady()){{goWhenQuiet(flashedAt+FALL);return;}} /* 850 = the 700ms turn + 150ms beat, same as the flash path */
        setTimeout(poll,120);
      }})();
    }}
    if(document.prerendering)document.addEventListener('prerenderingchange',csIntroRun,{{once:true}});else csIntroRun();
  </script>
  <!-- Loading indicator — shown until React mounts -->
  <div id="cs-loading" data-nosnippet>
    <div class="logo">
      <div class="logo-i"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="20" height="20"><path d="M4,16 L12,9 L12,12 L20,12 L20,9 L28,16 L20,23 L20,20 L12,20 L12,23 Z" fill="#1B1C20"/></svg></div>
      <span data-t="CastSlate"></span>
    </div>
    <div class="spinner"></div>
    <div class="label" data-t="Loading…"></div>
  </div>
  <!-- Error screen — shown if something goes wrong before React mounts -->
  <div id="cs-error" data-nosnippet>
    <div class="logo" style="color:#fff;font-size:20px;font-weight:800;font-family:-apple-system,sans-serif;display:-webkit-flex;display:flex;align-items:center;gap:10px;margin-bottom:4px;">
      <div style="width:32px;height:32px;background:#fff;border-radius:7px;display:-webkit-flex;display:flex;align-items:center;justify-content:center;"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="18" height="18"><path d="M4,16 L12,9 L12,12 L20,12 L20,9 L28,16 L20,23 L20,20 L12,20 L12,23 Z" fill="#1B1C20"/></svg></div>
      <span data-t="CastSlate"></span>
    </div>
    <div class="err-title" data-t="Something went wrong"></div>
    <div class="err-msg" data-t="CastSlate couldn&#39;t start. Please try refreshing the page."></div>
    <div class="err-detail" id="cs-err-detail"></div>
    <button onclick="window.location.reload()" data-t="Reload"></button>
  </div>
  <div id="root"></div>
  <script>{MON_JS}</script>
  <div id="cs-seo" style="position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);border:0"><h1>{_seo_h1}</h1><p>{_seo_p}</p>{seo_more}</div>
  <!-- Crawlable fallback for search engines that don't execute JavaScript -->
  <noscript>
    <div style="font-family:sans-serif;max-width:800px;margin:40px auto;padding:0 24px;color:#1B1C20;">
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:32px;">
        <div style="width:40px;height:40px;background:#1A1A2E;border-radius:10px;display:flex;align-items:center;justify-content:center;">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="22" height="22"><path d="M4,16 L12,9 L12,12 L20,12 L20,9 L28,16 L20,23 L20,20 L12,20 L12,23 Z" fill="white"/></svg>
        </div>
        <strong style="font-size:22px;font-weight:800;letter-spacing:-0.5px;">CastSlate</strong>
      </div>
      <h1 style="font-size:28px;font-weight:800;margin:0 0 12px;">Casting, finally built for actors.</h1>
      <p style="font-size:16px;line-height:1.7;margin:0 0 24px;color:#444;">
        CastSlate is a modern casting platform where actors get seen, submit to roles, and casting teams review talent one profile at a time.
        Free forever for actors. Premium plans from $10.75/month for unlimited submissions.
        Used by actors, casting directors, filmmakers, and production companies for film, TV, theater, and commercial casting calls and auditions.
      </p>
      <h2 style="font-size:18px;font-weight:700;margin:0 0 12px;">Quick Links</h2>
      <ul style="list-style:none;padding:0;margin:0 0 24px;display:flex;flex-wrap:wrap;gap:12px;">
        <li><a href="/browse-castings" style="color:#6366f1;font-weight:600;">Browse Castings</a></li>
        <li><a href="/pricing" style="color:#6366f1;font-weight:600;">Pricing</a></li>
        <li><a href="/actor-toolkit" style="color:#6366f1;font-weight:600;">Actor Toolkit</a></li>
        <li><a href="/classes" style="color:#6366f1;font-weight:600;">Acting Classes</a></li>
        <li><a href="/resources" style="color:#6366f1;font-weight:600;">Resources</a></li>
        <li><a href="/manager-mode" style="color:#6366f1;font-weight:600;">Manager Mode</a></li>
        <li><a href="/about" style="color:#6366f1;font-weight:600;">About</a></li>
        <li><a href="/blog" style="color:#6366f1;font-weight:600;">Blog</a></li>
        <li><a href="/contact" style="color:#6366f1;font-weight:600;">Contact</a></li>
        <li><a href="/faq" style="color:#6366f1;font-weight:600;">FAQ</a></li>
        <li><a href="/terms" style="color:#6366f1;font-weight:600;">Terms of Service</a></li>
        <li><a href="/privacy" style="color:#6366f1;font-weight:600;">Privacy Policy</a></li>
      </ul>
      <p style="font-size:13px;color:#888;">JavaScript is required to use CastSlate. Please enable JavaScript in your browser.</p>
    </div>
  </noscript>
  <script>
    /* ── Runtime error infrastructure ────────────────────────────────────────
       The crash screen means "the app did NOT start" — NOT merely "an error
       fired." A single stray error (browser extension, injected assistant
       script, a cross-origin "Script error.", a benign ResizeObserver loop)
       must never blank an app that was about to render fine. So error handlers
       only LOG; a polling verify-mount check is the ONLY thing that shows the
       crash screen, and only when React genuinely rendered nothing in time.
       Errors AFTER React mounts are caught per-section by ErrorBoundary.
    ──────────────────────────────────────────────────────────────────────── */
    window.__CS_LOADING_STARTED = Date.now();
    window.__CS_REACT_MOUNTED   = false;
    window.__SC_ERR             = [];
    window.__CS_PRE_COMPILED    = {pre_compiled_flag};

    window.__CS_HIDE_LOADING = function(){{
      var el = document.getElementById('cs-loading');
      if(el){{ el.classList.add('hide'); setTimeout(function(){{el.style.display='none';}},350); }}
    }};

    var showDebug = (window.location.search||'').indexOf('debug')!==-1;

    function csShowCrash(msg){{
      var ld=document.getElementById('cs-loading'); if(ld) ld.style.display='none';
      var er=document.getElementById('cs-error');   if(er) er.style.display='flex';
      if(showDebug && msg){{
        var d=document.getElementById('cs-err-detail');
        if(d){{d.style.display='block';d.textContent=msg;}}
      }}
    }}

    /* Noise we never count as a real failure (browser/extension chatter). */
    function csIsBenign(msg){{ return /ResizeObserver loop|^Script error\\.?$/i.test(msg||''); }}

    /* Log uncaught errors for diagnostics only — do NOT show the crash screen
       here. The verify-mount poll below decides whether the app truly failed. */
    window.addEventListener('error', function(e){{
      var msg = (e.message||'unknown') + '\\n' + (e.filename||'?') + ':' + (e.lineno||0);
      if(!csIsBenign(e.message)) window.__SC_ERR.push({{type:'error', msg:msg, ts:new Date().toISOString()}});
      console.error('[CS error]', msg);
    }});
    window.addEventListener('unhandledrejection', function(e){{
      var msg = (e.reason && e.reason.message) ? e.reason.message : String(e.reason||'unknown rejection');
      window.__SC_ERR.push({{type:'rejection', msg:msg, ts:new Date().toISOString()}});
      console.error('[CS unhandled rejection]', msg);
    }});

    /* Verify-mount — the ONLY path to the crash screen. Poll until React mounts
       (flag set by App's first effect, or #root has painted children). Show the
       crash UI only if nothing rendered within the grace window — a genuine
       startup failure, never a stray error on an otherwise-healthy load.
       30s grace is generous for slow mobile networks; a fast boot clears it
       within a couple hundred ms. */
    /* SLOW WIFI (2026-11-21): on ~0.5 Mbit/s app.js alone takes ~35-55s, so the old fixed 30s check showed
       "Something went wrong" on a healthy load that was simply still downloading (and it stayed up after the
       site appeared). Now: while app.js is still on its way (no finished resource entry yet) and the browser
       is online, keep waiting (up to 3 min) and say "Slow connection, still loading…". Once app.js has
       arrived, allow 20s more to start. If the app mounts after the error screen was shown, hide it again. */
    (function(){{
      var T0=Date.now(), HARD=T0+180000, slowShown=false, appDoneAt=0, crashed=false;
      function appArrived(){{
        try{{var es=performance.getEntriesByType('resource');for(var i=0;i<es.length;i++){{if(/\/app\.js/.test(es[i].name)&&es[i].responseEnd>0)return true;}}}}catch(e){{}}
        return false;
      }}
      function mounted(){{
        if(window.__CS_REACT_MOUNTED) return true;
        var root=document.getElementById('root');
        if(root && root.childElementCount>0){{ window.__CS_REACT_MOUNTED=true; return true; }}
        return false;
      }}
      (function poll(){{
        if(mounted()){{
          if(crashed){{ var er=document.getElementById('cs-error'); if(er) er.style.display='none'; }}
          return;
        }}
        var now=Date.now();
        if(!appDoneAt && appArrived()) appDoneAt=now;
        if(!crashed){{
          var online=(navigator.onLine!==false);
          var fail = appDoneAt ? (now-appDoneAt>20000 && now-T0>30000) : (now>=HARD || (!online && now-T0>30000));
          if(!fail && !appDoneAt && !slowShown && now-T0>12000){{
            slowShown=true;
            var lb=document.querySelector('#cs-loading .label'); if(lb) lb.setAttribute('data-t','Slow connection, still loading…');
          }}
          if(fail){{
            crashed=true;
            var elapsed=Math.round((now-window.__CS_LOADING_STARTED)/1000);
            var errList=window.__SC_ERR.map(function(e){{return e.msg;}}).join('\\n');
            csShowCrash('App did not start within '+elapsed+'s.\\n'+(errList||'No JS errors captured — likely a network issue.'));
          }}
        }}
        if(crashed && now-T0>480000) return;
        setTimeout(poll, crashed?1000:400);
      }})();
    }})();
  </script>
{sb_tag}  <script>
    /* Supabase client init — invoked by the sequenced boot loader below (or
       immediately in the runtime-Babel dev fallback) after the library has
       executed and before app.js runs. Supabase must never load with defer —
       see the Jul 1 "Supabase unavailable" login outage (commit 3a5088b). */
    window.__CS_INIT_SB = function(){{
    window.SC_CONFIG = {{
      SUPABASE_URL: "https://api.castslate.com",
      SUPABASE_ANON_KEY: "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc",
      ADMIN_EMAIL: "officecasting01@gmail.com"
    }};
    /* Password-reset links land as /#access_token=…&type=recovery. createClient
       reads that hash, clears it and fires PASSWORD_RECOVERY during its async
       init, often before the app has subscribed, so the app missed it and just
       signed the member in (member report 2026-12-14). Note it here, before
       createClient touches the URL; the app reads window.__csRecovery. */
    try {{ if (/[#&?]type=recovery(&|$)/.test((location.hash||"") + "&" + (location.search||""))) window.__csRecovery = true; }} catch(e) {{}}
    /* Guard against CDN failure — createClient is a no-op stub if Supabase didn't load */
    try {{
      /* Same storage name as before the move to our own server (2026-12-31), so members stay
         signed in. A session made by the old server is marked expired first: the new server
         then swaps it for a fresh one instead of refusing it. */
      var csAuthKey = "sb-mvqhqbjjvgkftninjcby-auth-token";
      try {{
        var csOld = JSON.parse(localStorage.getItem(csAuthKey) || "null");
        if (csOld && csOld.access_token && csOld.refresh_token) {{
          var csClaims = JSON.parse(atob(csOld.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
          if (/\.supabase\.co/.test(csClaims.iss || "")) {{ csOld.expires_at = 1; localStorage.setItem(csAuthKey, JSON.stringify(csOld)); }}
        }}
      }} catch(e) {{}}
      window.sb = window.supabase.createClient(window.SC_CONFIG.SUPABASE_URL, window.SC_CONFIG.SUPABASE_ANON_KEY, {{ auth: {{ storageKey: csAuthKey }} }});
    }} catch(e) {{
      console.error("[CastSlate] Supabase CDN failed to load:", e.message);
      window.sb = {{
        from: function(){{ return {{select:function(){{return Promise.resolve({{data:[],error:new Error("Supabase unavailable")}});}},insert:function(){{return Promise.resolve({{data:null,error:new Error("Supabase unavailable")}});}},update:function(){{return Promise.resolve({{data:null,error:new Error("Supabase unavailable")}});}},delete:function(){{return Promise.resolve({{data:null,error:new Error("Supabase unavailable")}});}},eq:function(){{return this;}},neq:function(){{return this;}},single:function(){{return this;}},maybeSingle:function(){{return Promise.resolve({{data:null,error:null}});}},order:function(){{return this;}},limit:function(){{return this;}},in:function(){{return this;}},contains:function(){{return this;}},ilike:function(){{return this;}},is:function(){{return this;}},or:function(){{return this;}},count:function(){{return this;}},head:function(){{return this;}}}}}},
        auth: {{
          getSession:function(){{return Promise.resolve({{data:{{session:null}},error:null}});}},
          getUser:function(){{return Promise.resolve({{data:{{user:null}},error:null}});}},
          signInWithPassword:function(){{return Promise.resolve({{data:null,error:new Error("Supabase unavailable")}});}},
          signUp:function(){{return Promise.resolve({{data:null,error:new Error("Supabase unavailable")}});}},
          signOut:function(){{return Promise.resolve({{error:null}});}},
          onAuthStateChange:function(cb){{return {{data:{{subscription:{{unsubscribe:function(){{}}}}}}}};}},
          updateUser:function(){{return Promise.resolve({{data:null,error:new Error("Supabase unavailable")}});}}
        }},
        functions: {{ invoke: function(){{ return Promise.resolve({{data:null,error:null}}); }} }},
        channel: function(){{ return {{on:function(){{return this;}},subscribe:function(){{return this;}},unsubscribe:function(){{}}}}; }},
        removeChannel: function(){{}}
      }};
    }}
    }};
  </script>
{app_tag}
  <!-- Castoria — the virtual assistant. Loaded lazily: it is a large, entirely
       optional asset, so it must never compete with the app for bandwidth on
       first paint. We wait for React to mount, then for the browser to be idle,
       and we skip it entirely on Save-Data or a 2g connection. The widget
       renders itself into a shadow root, so nothing it ships can touch site CSS. -->
  <script>
  (function(){{
    try{{
      var c=navigator.connection||{{}};
      if(c.saveData===true)return;
      if(/^(slow-)?2g$/.test(c.effectiveType||''))return;
    }}catch(e){{}}
    var fired=false;
    function load(){{
      if(fired||window.__CS_CASTORIA_OFF)return; fired=true;
      var s=document.createElement('script');
      s.src='/castoria.js?v={BUILD_VERSION}';
      s.async=true;
      document.body.appendChild(s);
    }}
    window.__CS_LOAD_CASTORIA=load;

    /* ── Launcher stub ───────────────────────────────────────────────────
       castoria.js is 161KB br and loads lazily behind app.js (744KB br), so
       on a slow connection it can arrive 10s+ in — and the launcher's drop
       was inheriting that, which is why it sometimes appeared on time and
       sometimes long after the page. This is a few hundred bytes of inline
       button that drops on schedule no matter what the network is doing.
       The real widget removes it the moment it mounts. */
    (function(){{
      var b=document.createElement('button');
      b.id='cs-stub-launch';
      b.type='button';
      b.setAttribute('aria-label','Message Super Assistant');
      b.innerHTML='<svg class="spark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.8 4.9L18.7 9.7 13.8 11.5 12 16.4 10.2 11.5 5.3 9.7 10.2 7.9z"/><path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/></svg><span class="lbl">Ask CastSlate</span><span class="dot"></span>';
      var st=document.createElement('style');
      /* Concierge pill (owner 2026-11-16) - must match .launch in the castoria demo source. */
      st.textContent='#cs-stub-launch{{position:fixed;right:22px;bottom:22px;height:48px;padding:0 20px 0 16px;border:0;border-radius:999px;'
        +'background:#1A1A2E;color:#fff;cursor:pointer;display:flex;align-items:center;gap:10px;z-index:2147482999;'
        +'font-family:"DM Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;font-size:15px;font-weight:600;letter-spacing:.005em;white-space:nowrap;'
        +'box-shadow:0 1px 0 rgba(255,255,255,.08) inset,0 10px 30px rgba(14,12,11,.22);'
        +'opacity:0;visibility:hidden;transform:translateY(8px);transition:opacity .45s ease,transform .45s cubic-bezier(.2,.7,.2,1)}}'
        +'#cs-stub-launch.drop{{opacity:1;visibility:visible;transform:none}}'
        +'#cs-stub-launch .spark{{width:18px;height:18px;flex:none;display:block}}'
        +'#cs-stub-launch .dot{{width:7px;height:7px;border-radius:50%;background:#4CC38A;box-shadow:0 0 0 3px rgba(76,195,138,.18);margin-left:2px}}'
        +'@media(max-width:560px){{#cs-stub-launch{{right:14px;bottom:14px;width:52px;height:52px;padding:0;justify-content:center}}'
        +'#cs-stub-launch .lbl,#cs-stub-launch .dot{{display:none}}#cs-stub-launch .spark{{width:22px;height:22px}}}}'
        +'@media(prefers-reduced-motion:reduce){{#cs-stub-launch{{transition:none;transform:none}}}}';
      document.head.appendChild(st);
      document.body.appendChild(b);

      var dropped=false;
      function drop(){{ if(dropped)return; dropped=true; b.classList.add('drop'); }}
      function schedule(){{
        var at=window.__CS_INTRO_DONE_AT||Date.now();
        setTimeout(drop,Math.max(0,1500-(Date.now()-at)));
      }}
      if(window.__CS_INTRO_DONE)schedule();
      else window.addEventListener('cs:intro-done',schedule,{{once:true}});
      setTimeout(drop,8000);
      /* Tapping before the real widget exists must still open it: flag the
         intent - castoria honours __CS_CASTORIA_OPEN_NOW on mount - and stop
         waiting for idle. */
      b.addEventListener('click',function(){{
        window.__CS_CASTORIA_OPEN_NOW=true;
        b.style.pointerEvents='none';
        load();
      }});
    }})();
    /* Whichever comes first: the browser goes idle, the visitor touches or
       scrolls the page, or a short timeout. The launcher used to appear only
       after a 4s idle callback, so on a phone it turned up somewhere around
       the first scroll — which read as "it appears when I scroll down". */
    /* Never before the page has opened (2026-12-30): on a slow phone this 146 KB file shared the line with the page's own
       code and first photo. The launcher button on screen is the stub above, so nothing looks different, and a tap on
       it still loads the assistant at once. */
    var soonAt=Date.now();
    function soon(){{ if(window.__CS_INTRO_DONE||!document.getElementById('cs-intro')||Date.now()-soonAt>15000)load(); else setTimeout(soon,200); }}
    ['scroll','touchstart','pointerdown','keydown'].forEach(function(ev){{
      window.addEventListener(ev,soon,{{once:true,passive:true}});
    }});
    /* Hard floor, not gated on React. The launcher is the only affordance the
       assistant has, so it must be on screen by the time the intro curtain
       lifts — waiting for the app to mount put it ~6s in on a phone. */
    setTimeout(soon,1500);
    function whenIdle(){{
      if(window.requestIdleCallback)requestIdleCallback(soon,{{timeout:1200}});
      else setTimeout(soon,900);
      setTimeout(soon,2500);
    }}
    function waitForApp(tries){{
      if(window.__CS_REACT_MOUNTED)return whenIdle();
      if(tries>40)return whenIdle();
      setTimeout(function(){{waitForApp(tries+1);}},150);
    }}
    if(document.readyState==='complete')waitForApp(0);
    else window.addEventListener('load',function(){{waitForApp(0);}});
  }})();
  </script>
</body>
</html>'''

# ── Pre-rendered routes ───────────────────────────────────────────────────────
# Each indexable public route gets a static file whose served HTML declares its
# OWN canonical (and matching title/description). Keep this list in sync with
# sitemap.xml and the rewrites in vercel.json. Private/auth routes are NOT
# pre-rendered — they fall through to index.html and are noindex via robots.txt.
# title/desc are copied verbatim from PAGE_SEO in swipecast-full.jsx so the
# server HTML and the client-side setPageSEO() agree exactly.
ROUTES = [
    ("index.html",            "/",                "CastSlate: Casting Calls, Auditions & Acting Jobs — Film, TV & Theater", "CastSlate is a modern casting platform where actors get seen, submit to roles, and casting teams review talent one profile at a time. Free forever for actors."),
    ("browse-castings.html",  "/browse-castings", "Casting Calls & Auditions in NYC and Nationwide | CastSlate", "Browse open casting calls for film, TV, theater, and commercials. Submit your actor profile to roles that match your look and skills."),
    ("pricing.html",          "/pricing",         "Pricing — Free to Join, Premium from $10.75/mo | CastSlate", "CastSlate is free forever for actors. Upgrade to Premium from $10.75/mo for unlimited submissions, Actor Slate Video, Actor Business Card, Manager Mode, and more. See all plans and what's included."),
    ("classes.html",          "/classes",         "Acting Classes in NYC & Online | CastSlate", "Online and in-person acting classes taught by working industry professionals. Sharpen your craft and get camera-ready."),
    ("actor-toolkit.html",    "/actor-toolkit",   "Actor Toolkit: Agencies, Castings & Career Tools | CastSlate", "There's no secret actor toolkit — just talent, and the right places to be found. Find agencies, apply to castings that fit, and run your own career with CastSlate."),
    ("resources.html",        "/resources",       "Resources for Actors & Casting Directors | CastSlate", "Guides and resources for actors and casting directors on the CastSlate platform."),
    ("trust-safety.html",     "/trust-safety",    "Casting Standards: Trust & Safety for Actors | CastSlate", "The standards every casting on CastSlate meets: no audition fees, approved casting teams, clear pay labels and audition rules that keep performers safe."),
    ("pay-talent.html",       "/pay-talent",      "CastSlate Pay: Coming Soon | CastSlate", "Coming soon: a way for productions to pay actors where they cast them. CastSlate Pay is not open yet. Request early access."),
    ("about.html",            "/about",           "About CastSlate — The Casting Platform Built for Actors", "CastSlate is a modern casting platform built for working actors and the industry professionals who discover them."),
    ("blog.html",             "/blog",            "Casting News & Actor Tips — CastSlate Blog", "Casting industry news, actor tips, and platform updates from the CastSlate team."),
    ("careers.html",          "/careers",         "Careers at CastSlate", "Join the team building the future of casting. Open roles at CastSlate."),
    ("contact.html",          "/contact",         "Contact CastSlate", "Get in touch with the CastSlate team. We're here to help actors, casting directors, and production companies."),
    ("faq.html",              "/faq",             "FAQ — How CastSlate Works for Actors & Casting Directors", "Frequently asked questions about CastSlate — how it works, account types, submissions, and pricing."),
    ("terms.html",            "/terms",           "Terms of Service | CastSlate", "CastSlate Terms of Service — the rules and guidelines for using the CastSlate casting platform."),
    ("privacy.html",          "/privacy",         "Privacy Policy | CastSlate", "CastSlate Privacy Policy — how we collect, use, and protect your personal information."),
    ("accessibility.html",    "/accessibility",   "Accessibility | CastSlate", "How CastSlate works to be usable by everyone: the WCAG 2.2 AA standard we aim to meet, what works today, where we are still improving, and how to get help."),
    ("casting-policy.html",   "/casting-policy",  "Casting Policy | CastSlate", "The few kinds of castings CastSlate never accepts because they put real people in danger, and what happens when a casting breaks these rules."),
    ("fair-casting.html",     "/fair-casting",    "Fair Casting & Inclusion | CastSlate", "CastSlate has zero tolerance for discrimination and harassment. How role requirements work, how your personal details stay private, and how to report a problem."),
    ("studios.html",          "/studios",         "Casting for Studios & Production Companies | CastSlate", "Post your breakdown for free, review actor submissions role by role, collect self-tapes in one place and let every actor know where they stand."),
    ("news.html",             "/news",            "Film, TV & Theater News for Actors | CastSlate", "Industry news for actors from the trades: film, TV, theater and casting headlines, updated daily and archived by month."),
    ("events.html",           "/events",          "Industry Events for Actors in New York and Los Angeles | CastSlate", "Film festivals, screenings, panels and mixers in New York and Los Angeles, curated every month to help actors and filmmakers meet in person."),
    ("manager-mode.html",     "/manager-mode",    "Manager Mode — Career Check-ins for Actors | CastSlate", "CastSlate Manager Mode is a premium weekly career check-in that helps actors improve their profiles, understand casting lanes, and receive one focused task each week to become more castable."),
    ("agency-directory.html", "/agency-directory", "Talent Agency & Management Directory \u2014 650+ Agencies in LA & NYC", "CastSlate's Premium directory of 650+ talent agencies and management companies across Los Angeles, Beverly Hills and New York. Office addresses, websites, SAG-AFTRA franchised status, company size, and how each one takes submissions."),
    ("casting-directory.html", "/casting-directory", "Casting Companies Directory \u2014 Active Casting Offices in LA, NYC & Across the US", "CastSlate's Premium directory of active casting offices, re-checked by hand every month, in Los Angeles, New York and other US film cities: each office's own submission policy, website and mailing address, with the offices that accept headshots listed first."),
    ("school-directory.html", "/school-directory", "Acting & Film School Directory \u2014 Acting Schools, Studios & Film Programs in LA & NYC", "Free to browse: every active acting school, studio, conservatory and film program in Los Angeles and New York, checked by hand, with the techniques and classes each one teaches. A free account unlocks one school in each city; Premium unlocks them all."),
    ("first-frame.html",     "/first-frame",     "First Frame: Hand-Picked Headshot Photographers in NYC & LA | CastSlate", "First Frame is CastSlate's hand-picked list of 85 active actor-headshot photographers in New York and Los Angeles, reviewed by our team. CastSlate earns nothing from it: no commission, no referral fees and no paid placements."),
    ("newsletter.html",      "/newsletter",      "Casting Calls by Email: Get New Roles in Your Inbox | CastSlate", "Get open casting calls by email from CastSlate: film, TV, theater and commercial roles with age range, location and pay. Occasional emails, one-click unsubscribe."),
    ("tapelink.html",         "/tapelink",        "TapeLink: Self-Tape Auditions Built Into Casting", "TapeLink is CastSlate's built-in self-tape workflow. Casting directors attach sides, set self-tape instructions and take limits, and receive actor tapes through the same role page. Actors practice, record, and submit without leaving the platform."),
    ("acting-classes-nyc.html", "/acting-classes-nyc", "Acting Classes in NYC: 101 Schools, Costs & Free Trials | CastSlate", "Acting classes in New York City: where the 101 schools are, what they teach, what they cost, and the 21 that offer a free audit or trial class."),
    ("acting-classes-los-angeles.html", "/acting-classes-los-angeles", "Acting Classes in Los Angeles: 172 Schools & Costs | CastSlate", "Acting classes in Los Angeles: where the 172 schools are, what they teach, what they cost, and the 44 that offer a free audit or trial class."),
    ("talent-agencies-nyc.html", "/talent-agencies-nyc", "Talent Agencies in NYC: Who Takes New Actors | CastSlate", "Talent agencies in New York City: 97 agencies and 100 management companies, where their offices are, and how new actors should write to them."),
    ("talent-agencies-los-angeles.html", "/talent-agencies-los-angeles", "Talent Agencies in Los Angeles for New Actors | CastSlate", "Talent agencies in Los Angeles: 290 agencies and 238 management companies, where their offices are, and how new actors should write to them."),
    ("login.html", "/login", "Sign In | CastSlate", "Sign in to your CastSlate account to browse castings, manage your profile, and submit to roles."),
    ("register-talent.html", "/register-talent", "Create Your Free Actor Profile | CastSlate", "Create your free CastSlate actor profile. Get seen by casting directors for film, TV, theater, and commercial roles."),
    ("register-cd.html", "/register-cd", "Post a Casting Call | CastSlate", "Post your casting call on CastSlate and review actor submissions one at a time. Start for free."),
]

# ── Agencies Directory: FAQ for Google (2026-10-01) ─────────────────────────
# The questions/answers are read straight from AGD_FAQ in swipecast-full.jsx, so
# the visible FAQ and what Google reads can never drift apart. They go into the
# page's crawler text block and a schema.org FAQPage in <head>.
def _agd_seo():
    import html as _h, json as _j, re as _re
    m = _re.search(r"const AGD_FAQ=(\[.*?\]);\n", open("swipecast-full.jsx", encoding="utf-8").read(), _re.S)
    if not m:
        print("  ! AGD_FAQ not found in the JSX — /agency-directory built without FAQ text")
        return "", ""
    faq = _j.loads(m.group(1))
    e = lambda t: _h.escape(t, quote=False)
    # The page's own visible copy (hero, section headings, cards, field list), read
    # from AgencyDirectoryPage so Google gets exactly what visitors read. Anything
    # holding a JSX expression ({...}) is skipped rather than half-rendered.
    src = open("swipecast-full.jsx", encoding="utf-8").read()
    pa, pb = src.find("function AgencyDirectoryPage("), src.find("function StudiosPage(")
    page = src[pa:pb] if pa >= 0 and pb > pa else ""
    clean = lambda x: " ".join(x.split()) if x and "{" not in x and "<" not in x else ""
    body = []
    for cls in ("agd-h1", "agd-coasts", "agd-lede"):
        x = _re.search(r'className="%s"[^>]*>(.*?)</' % cls, page, _re.S)
        if x and clean(x.group(1)): body.append(f"<p>{e(clean(x.group(1)))}</p>")
    for x in _re.finditer(r'className="agd-h2"[^>]*>(.*?)</h2>(?:\s*<p className="agd-sub"[^>]*>(.*?)</p>)?', page, _re.S):
        h2, sub = clean(x.group(1)), clean(x.group(2) or "")
        if h2 and not h2.startswith("Questions actors ask"):  # the FAQ heading goes with the Q&A below
            body.append(f"<h2>{e(h2)}</h2>" + (f"<p>{e(sub)}</p>" if sub else ""))
    for x in _re.finditer(r"<h5>(.*?)</h5><p>(.*?)</p>", page, _re.S):
        if clean(x.group(1)) and clean(x.group(2)): body.append(f"<h3>{e(clean(x.group(1)))}</h3><p>{e(clean(x.group(2)))}</p>")
    fm = _re.search(r"const AGD_FIELDS=(\[.*?\]);\n", src, _re.S)
    if fm:
        try: body.append("<ul>" + "".join(f"<li>{e(a)}: {e(b)}</li>" for a, b in _j.loads(fm.group(1))) + "</ul>")
        except Exception: pass
    more = ("".join(body) +
            "<p>354 talent agencies and 309 management companies in Los Angeles, Beverly Hills and New York, "
            "with office addresses, websites, SAG-AFTRA franchised status, company size and how each takes submissions.</p>"
            "<h2>Questions actors ask about agents and managers</h2>"
            + "".join(f"<h3>{e(it[0])}</h3>" + "".join(f"<p>{e(p).replace('**', '')}</p>" for p in it[1].split(chr(10)*2)) for it in faq))
    ld = {"@context": "https://schema.org", "@type": "FAQPage",
          "mainEntity": [{"@type": "Question", "name": it[0], "acceptedAnswer": {"@type": "Answer", "text": it[1].replace("**", "").replace(chr(10)*2, " ")}} for it in faq]}
    head = '  <script type="application/ld+json">' + _j.dumps(ld, ensure_ascii=False).replace("</", "<\\/") + "</script>\n"
    return more, head
_AGD_MORE, _AGD_LD = _agd_seo()

# Casting + School Directory: the pages' own visible copy and questions for Google
# (2026-12-22), read from the JSX so it can never drift. No office or school names.
def _faq_ld(qa):
    import json as _j
    ld = {"@context": "https://schema.org", "@type": "FAQPage",
          "mainEntity": [{"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": a}} for q, a in qa]}
    return '  <script type="application/ld+json">' + _j.dumps(ld, ensure_ascii=False).replace("</", "<\\/") + "</script>\n"

def _cdx_seo():
    import html as _h, json as _j, re as _re
    src = open("swipecast-full.jsx", encoding="utf-8").read()
    m = _re.search(r"const CDX_FAQ=(\[.*?\]);\n", src, _re.S)
    i = src.find("const CASTING_OFFICES=[")
    pa, pb = src.find("function CastingDirectoryPage("), src.find("PAGE: TALENT DASHBOARD", src.find("function CastingDirectoryPage("))
    if not m or i < 0 or pa < 0 or pb < 0:
        print("  ! CDX_FAQ / CASTING_OFFICES not found in the JSX — /casting-directory built without its text")
        return "", ""
    rows = [_j.loads(l.strip().rstrip(",")) for l in src[i:src.find("\n];", i)].split("\n") if l.strip().startswith("{")]
    acc = [r for r in rows if r.get("p") in ("mail", "both", "email", "web")]
    mail = [r for r in rows if r.get("p") in ("mail", "both")]
    city = lambda rs, c: sum(c in r["c"] for r in rs)
    N = {"ALL": len(rows), "ACC": len(acc), "MAIL": len(mail), "MAIL_NY": city(mail, "NY"), "MAIL_LA": city(mail, "LA")}
    page = src[pa:pb].replace("{n}", str(N["ALL"])).replace("{acc}", str(N["ACC"]))
    e = lambda t: _h.escape(_h.unescape(t), quote=False)
    clean = lambda x: " ".join(x.split()) if x and "{" not in x and "<" not in x else ""
    body = []
    for cls in ("agd-h1", "agd-lede", "agdx-coast"):
        x = _re.search(r'className="%s"[^>]*>(.*?)</' % cls, page, _re.S)
        if x and clean(x.group(1)): body.append(f"<p>{e(clean(x.group(1)))}</p>")
    body.append(f"<p>{N['ALL']} active casting offices: {city(rows, 'LA')} in Los Angeles, {city(rows, 'NY')} in New York, and more in other US film cities. {N['ACC']} accept headshots.</p>")
    for x in _re.finditer(r'className="agd-h2"[^>]*>(.*?)</h2>(?:\s*<p className="agd-sub"[^>]*>(.*?)</p>)?', page, _re.S):
        h2, sub = clean(x.group(1)), clean(x.group(2) or "")
        if h2 and not h2.startswith("Questions actors ask"):
            body.append(f"<h2>{e(h2)}</h2>" + (f"<p>{e(sub)}</p>" if sub else ""))
    for x in _re.finditer(r"<h5[^>]*>(.*?)</h5><p>(.*?)</p>", page, _re.S):
        h5 = clean(_re.sub(r"<span className=\"cdx-prem-pill\">.*?</span>|<[^>]+>", "", x.group(1)))
        if h5 and clean(x.group(2)): body.append(f"<h3>{e(h5)}</h3><p>{e(clean(x.group(2)))}</p>")
    qa = [(q, _re.sub(r"\{([A-Z_]+)\}", lambda k: str(N[k.group(1)]), a)) for q, a in _j.loads(m.group(1))]
    return ("".join(body) + "<h2>Questions actors ask about casting directors</h2>"
            + "".join(f"<h3>{e(q)}</h3><p>{e(a)}</p>" for q, a in qa)), _faq_ld(qa)

def _fsd_seo():
    import html as _h, json as _j, re as _re
    src = open("swipecast-full.jsx", encoding="utf-8").read()
    m = _re.search(r'const SCHOOL_DIR_HTML=(".*?");?\n', src, _re.S)
    if not m:
        print("  ! SCHOOL_DIR_HTML not found in the JSX — /school-directory built without its text")
        return "", ""
    page = _j.loads(m.group(1))
    txt = lambda x: " ".join(_h.unescape(_re.sub(r"<[^>]+>", "", _re.sub(r"</p>|<br ?/?>", " ", x))).split())
    e = lambda t: _h.escape(t, quote=False)
    qa = [(txt(q), txt(a)) for q, a in _re.findall(r"<details><summary><span>(.*?)</span>.*?<div class=\"a\">(.*?)</div></details>", page, _re.S)]
    rest = page[:page.find('<div class="agd-faq">')]
    body = []
    for x in _re.finditer(r"<(h1|h2|h5|p)\b[^>]*>(.*?)</\1>", rest, _re.S):
        t = txt(x.group(2))
        if len(t) < 4 or t.startswith("Questions actors ask"): continue
        tag = {"h1": "p", "h2": "h2", "h5": "h3", "p": "p"}[x.group(1)]
        body.append(f"<{tag}>{e(t)}</{tag}>")
    return ("".join(body) + "<h2>Questions actors ask about acting classes and student films</h2>"
            + "".join(f"<h3>{e(q)}</h3><p>{e(a)}</p>" for q, a in qa)), _faq_ld(qa)
_CDX_MORE, _CDX_LD = _cdx_seo()
_FSD_MORE, _FSD_LD = _fsd_seo()

# /faq crawler copy (2026-10-06): every FAQ_CATEGORIES question + answer as plain
# HTML in #cs-seo, plus FAQPage JSON-LD, so Google (and its AI answers) can read
# "Is CastSlate legit?" etc. without running the app. Read straight from the JSX
# so the copy can never drift from what visitors see.
def _faq_seo():
    import re as _re, json as _j, html as _h
    src = open("swipecast-full.jsx", encoding="utf-8").read()
    a, b = src.find("const FAQ_CATEGORIES=["), src.find("function FaqPage(")
    if a < 0 or b < a:
        print("  ! FAQ_CATEGORIES not found in the JSX — /faq built without FAQ text")
        return "", ""
    block = src[a:b]
    e = lambda t: _h.escape(t, quote=False)
    body, qa = [], []
    for cat in _re.finditer(r'\{id:"[^"]+",label:"([^"]+)".*?items:\[(.*?)\n  \]\}', block, _re.S):
        body.append(f"<h2>{e(cat.group(1))}</h2>")
        for it in _re.finditer(r'\{q:"((?:[^"\\]|\\.)*)",a:"((?:[^"\\]|\\.)*)"\}', cat.group(2)):
            q, ans = _j.loads('"' + it.group(1) + '"'), _j.loads('"' + it.group(2) + '"')
            qa.append((q, ans))
            body.append(f"<h3>{e(q)}</h3>" + "".join(f"<p>{e(x)}</p>" for x in ans.split("\n\n")))
    if not qa:
        print("  ! no FAQ items parsed — /faq built without FAQ text")
        return "", ""
    ld = {"@context": "https://schema.org", "@type": "FAQPage",
          "mainEntity": [{"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": ans.replace("\n\n", " ")}} for q, ans in qa]}
    head = '  <script type="application/ld+json">' + _j.dumps(ld, ensure_ascii=False).replace("</", "<\\/") + "</script>\n"
    return "".join(body), head
_FAQ_MORE, _FAQ_LD = _faq_seo()

# /resources crawler copy (2026-12-08): every guide chapter in RESOURCE_CONTENT as
# plain HTML in #cs-seo. Before this Google read ~23 words of a ~3,300-word page.
# One page on purpose: several chapters share topics with blog posts, so separate
# chapter URLs would compete with them. Read from the JSX so it never drifts.
def _res_seo():
    import re as _re, json as _j, html as _h
    src = open("swipecast-full.jsx", encoding="utf-8").read()
    a = src.find("const RESOURCE_CONTENT={")
    b = src.find("\n};", a)
    if a < 0 or b < a:
        print("  ! RESOURCE_CONTENT not found — /resources built without guide text")
        return ""
    e = lambda t: _h.escape(t, quote=False)
    out = []
    for m in _re.finditer(r'\n  "((?:[^"\\]|\\.)*)":\["((?:[^"\\]|\\.)*)","((?:[^"\\]|\\.)*)"\]', src[a:b]):
        title, body = _j.loads('"' + m.group(1) + '"'), _j.loads('"' + m.group(3) + '"')
        out.append(f"<h2>{e(title)}</h2>")
        for para in body.split("\n\n"):
            para = para.strip()
            if not para: continue
            hm = _re.match(r"^\*\*(.+?)\*\*\s*\n?(.*)$", para, _re.S)
            if hm:
                out.append(f"<h3>{e(hm.group(1))}</h3>")
                para = hm.group(2).strip()
            if para:
                out.append("<p>" + e(para.replace("**", "")).replace("\n", "<br>") + "</p>")
    if not out:
        print("  ! no resource chapters parsed — /resources built without guide text")
        return ""
    return "".join(out)
_RES_MORE = _res_seo()

# /studios + /fair-casting crawler copy (2026-12-21): the page's own visible headings,
# paragraphs and list items, read from the JSX so Google gets what visitors read.
# Decorative mock-ups (aria-hidden) and anything with a JSX expression are skipped.
def _page_text_seo(fn):
    import re as _re, html as _h
    src = open("swipecast-full.jsx", encoding="utf-8").read()
    a = src.find("function " + fn + "(")
    b = src.find("\nfunction ", a + 10)
    if a < 0 or b < a:
        print(f"  ! {fn} not found in the JSX - built without page text")
        return ""
    block = src[a:b]
    block = _re.sub(r'<div className="stx-(?:mock|pcard)[^>]*aria-hidden="true">.*?(?=\n    </div></header>|\n      <div className="stx-fu">)', "", block, flags=_re.S)
    block = _re.sub(r'<C c="[^"]*" h="([^"]*)">(.*?)</C>', r"<h3>\1</h3><p>\2</p>", block, flags=_re.S)
    block = _re.sub(r'<div className="fci-tag[^"]*">(.*?)</div>', r"<h3>\1</h3>", block)  # "Welcome" / "Never allowed" must stay with their lists
    out = []
    for m in _re.finditer(r"<(h1|h2|h3|p|li)(?:\s[^>]*)?>(.*?)</\1>", block, _re.S):
        tag, inner = m.group(1), m.group(2)
        inner = _re.sub(r"<a [^>]*onClick=\{[^}]*\}[^>]*>", "", inner)
        inner = _re.sub(r"<i>\d+</i>", "", inner).replace("</b><span>", ": ").replace("<br/>", " ")
        t = " ".join(_h.unescape(_re.sub(r"<[^>]+>", "", inner)).split())
        if not t or "{" in t or "=>" in t: continue
        tag = "h2" if tag == "h1" else tag  # the block already opens with the page's h1
        out.append(f"<{tag}>{_h.escape(t, quote=False)}</{tag}>")
    if not out:
        print(f"  ! no text parsed from {fn}")
    return "".join(out)
_STUDIOS_MORE, _FAIR_MORE = _page_text_seo("StudiosPage"), _page_text_seo("FairCastingPage")

# City guides (2026-12-31): /acting-classes-nyc and friends. The page's own text and questions,
# read from CITY_GUIDES in the JSX so Google reads what visitors read. No school or agency names.
def _city_seo():
    import html as _h, json as _j, re as _re
    src = open("swipecast-full.jsx", encoding="utf-8").read()
    m = _re.search(r"const CITY_GUIDES=(\{.*\});\n", src)
    l = _re.search(r"const CITY_GUIDE_LINKS=(\{.*\});\n", src)
    if not m or not l:
        print("  ! CITY_GUIDES not found in the JSX - city guides built without their text")
        return {}, {}
    G, L = _j.loads(m.group(1)), _j.loads(l.group(1))
    e = lambda t: _h.escape(str(t), quote=False)
    link = lambda k: f'<li><a href="{SITE}/{k}">{e(L[k])}</a></li>'
    pages, rows = {}, {}
    for k, g in G.items():
        d, dn = ("school-directory", "School Directory") if g["kind"] == "school" else ("agency-directory", "Agencies Directory")
        b = [f"<h2>{e(g['h1'])}</h2><p>{e(g['lede'])}</p>"]
        b.append("<ul>" + "".join(f"<li>{e(n)}: {e(v)}</li>" for v, n in g["facts"]) + "</ul>")
        b.append(f"<h2>{e(g['mapH'])}</h2><ul>" + "".join(f"<li>{e(n)}: {e(v)}</li>" for n, v in g["map"]) + f"</ul><p>{e(g['mapNote'])}</p>")
        b.append(f"<h2>{e(g['kindH'])}</h2><p>{e(g['kindP'])}</p>" + "".join(f"<h3>{e(n)} ({e(v)})</h3><p>{e(t)}</p>" for n, v, t in g["kinds"]))
        for h, items in ((g["cityH"], g["diff"]), (g["pickH"], g["pick"])):
            b.append(f"<h2>{e(h)}</h2>" + "".join(f"<h3>{e(x)}</h3><p>{e(y)}</p>" for x, y in items))
        b.append("<h2>Questions actors ask</h2>" + "".join(f"<h3>{e(q)}</h3><p>{e(a)}</p>" for q, a in g["qa"]))
        b.append(f'<ul><li><a href="{SITE}/{d}">{dn}</a></li>' + "".join(link(o) for o in L if o != k) + f'<li><a href="{SITE}/casting-calls/new-york">Casting calls in New York</a></li></ul>')
        pages["/" + k] = ("".join(b), _faq_ld(g["qa"]))
        rows["/" + d] = rows.get("/" + d, "") + link(k)
    return pages, {p: f"<ul>{r}</ul>" for p, r in rows.items()}
_CITY_PAGES, _CITY_ROWS = _city_seo()

for filename, path, title, desc in ROUTES:
    canonical = SITE + ("/" if path == "/" else path)
    extra = (_AGD_MORE, _AGD_LD) if path == "/agency-directory" else (_CDX_MORE, _CDX_LD) if path == "/casting-directory" else (_FSD_MORE, _FSD_LD) if path == "/school-directory" else (_FAQ_MORE, _FAQ_LD) if path == "/faq" else (_RES_MORE, "") if path == "/resources" else (_STUDIOS_MORE, "") if path == "/studios" else (_FAIR_MORE, "") if path == "/fair-casting" else _CITY_PAGES.get(path, ("", ""))
    extra = (extra[0] + _CITY_ROWS.get(path, ""), extra[1])  # links from the two directories to their city guides
    open(filename, "w", encoding="utf-8").write(
        render_page(title, desc, canonical, route_preload_tags(path), *extra))

# ── Deploy-safety self-check ─────────────────────────────────────────────────
# A production build must load the pre-compiled /app.js. If index.html ever
# ends up on the in-browser Babel path, stop loudly — that build 404s on Vercel
# (app.jsx is untracked) and would take the whole site down.
if not USE_BABEL_RUNTIME:
    _idx = open("index.html", encoding="utf-8").read()
    _bad = [t for t in ("text/babel", "/app.jsx", "@babel/standalone") if t in _idx]
    if _bad or "/app.js?v=" not in _idx:
        print("")
        print("  ✗ BUILD ABORTED — index.html failed the production self-check.")
        print(f"    Problem: {_bad or ['missing /app.js reference']}")
        print("    This build would 404 the app bundle. Not deploying.")
        sys.exit(1)
    print("  ✓ Deploy-safety check passed — all routes load /app.js")
else:
    print("")
    print("  ##################################################################")
    print("  #  DEV BUILD — in-browser Babel via UNTRACKED app.jsx.            #")
    print("  #  DO NOT git add / commit / push. It 404s on Vercel and downs    #")
    print("  #  production. Re-run without --dev for a deployable build.       #")
    print("  ##################################################################")

mode = "pre-compiled JS" if not USE_BABEL_RUNTIME else "runtime Babel (DEV — do not deploy)"
print(f"Done — BUILD: {BUILD_VERSION} [{mode}]")
print(f"  App bundle: {APP_FILE}")
print(f"  Pre-rendered {len(ROUTES)} routes (self-canonical):")
for filename, path, title, desc in ROUTES:
    print(f"    {path:24s} → {filename}")


# FF_DATA host check (2026-11-16): photographer photos go through Vercel's image resizer, which only
# accepts hosts listed in vercel.json images.remotePatterns. A missing host still works (the page
# falls back to the full-size original) but loads slowly, so say so.
try:
    import json as _j, re as _r
    from urllib.parse import urlparse as _up
    _src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "swipecast-full.jsx"), encoding="utf-8").read()
    _m = _r.search(r'const FF_DATA=(\[.*?\]);\n', _src, _r.S)
    _ok = {p["hostname"] for p in _j.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "vercel.json")))["images"]["remotePatterns"]}
    _miss = sorted({_up(x.get("img") or "").netloc for x in _j.loads(_m.group(1))} - _ok - {""})
    if _miss:
        print("\n  WARNING: photographer image hosts missing from vercel.json images.remotePatterns:", ", ".join(_miss))
except Exception as _e:
    print("\n  (FF_DATA host check skipped:", _e, ")")
