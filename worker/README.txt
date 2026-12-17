CastSlate on Cloudflare (started 2026-12-15)
============================================

Why: Vercel Pro costs $20 a month. Cloudflare Workers Free serves the same site for $0. Static
files are free and unlimited there; only the paths that need code count toward 100,000 requests a day
(about 10% of that is used today).

Status: LIVE. www.castslate.com and castslate.com are served by Cloudflare since 2026-12-15
(DNS records switched to "Proxied"). Undo: set both records back to "DNS only" and Vercel serves
the site again at once. Vercel stays as the spare until the owner downgrades it.

Alarm: .github/workflows/site-check.yml runs tools/site-check/check.py about every 15 minutes
(website, a casting page, castings list, a photo, Supabase sign-in + database; second try after a
minute). Something down = a failed run (GitHub emails the owner "Run failed: Site check") plus an
open "site-down" issue; reminder every 6 h while down; the issue closes itself when it works again.

What runs where
---------------
- Static files (every page, app.js, photos, videos): Cloudflare static hosting, from the repo root,
  exactly like Vercel's outputDirectory ".". Headers: _headers (copy of vercel.json "headers").
- Code (only the paths in wrangler.jsonc "run_worker_first"): worker/index.js. It runs the SAME
  api/*.js page functions Vercel runs (worker/node-adapter.js + worker/fs-shim.js), so the two hosts
  can't drift apart. Where Vercel used something Cloudflare doesn't have, there is a Cloudflare copy:
    worker/feed.js     /api/castings-feed  (reads R2 directly, no keys)
    worker/storage.js  /api/storage        (uploads go through the Worker, no R2 keys; same rules)
    worker/cards.js    /api/casting-card, /api/blog-card  (drawn by Supabase og-card, kept on R2)
    worker/image.js    /_vercel/image      (Cloudflare image resizing; same address the app uses)
    worker/video.js    videos              (byte ranges, so iPhone/Safari video plays)
- Share pictures are drawn by the Supabase function og-card (supabase/functions/og-card). Its fonts
  and the blog photo live at https://media.castslate.com/og-assets/ (copies of api/_fonts, api/_og).
- Keep in step: api/castings-feed.js <-> worker/feed.js (SELECT list), api/storage.js <->
  worker/storage.js (RULES), api/casting-card.js + api/blog-card.js <-> og-card.

Deploy
------
Automatic: every push to main is deployed by Cloudflare Workers Builds (GitHub connected 2026-12-15;
dashboard: Workers & Pages > castslate > Settings > Builds). Deploy command, never the default:
  cat .vercelignore worker/assetsignore.txt > .assetsignore && npx wrangler@4 deploy
The plain default ("npx wrangler deploy") would also serve api/ source, tools/, supabase/ etc.
The committed .assetsignore is a second guard; that command rebuilds it every time, so edit
.vercelignore or worker/assetsignore.txt, not .assetsignore. Preview-branch builds are OFF.
Check a deploy: Workers & Pages > castslate > Deployments, or the app.js?v= stamp on the site.

By hand (same result, from this computer):
  worker/deploy.sh             deploys what is COMMITTED (git HEAD), never other local files
  worker/deploy.sh --dry-run   builds only

One-time setup (done once, in this order)
-----------------------------------------
1. Owner: run `npx wrangler login` in Terminal and approve in the browser.
2. Signing key for uploads, made and stored without anyone seeing it:
     openssl rand -base64 48 | tr -d '\n' | npx wrangler secret put STORAGE_SIGNING_KEY
3. Fonts and photo for og-card:
     for f in api/_fonts/dmsans-500.woff api/_fonts/dmsans-700.woff api/_fonts/dmsans-800.woff \
              api/_og/fraunces-500.ttf api/_og/blog-photo.jpg; do
       npx wrangler r2 object put "castslate-media/og-assets/$(basename $f)" --file "$f" --remote
     done
4. worker/deploy.sh, then test on https://castslate.<account>.workers.dev
   In a browser that address forwards to www.castslate.com: the page treats any host that isn't
   castslate.com as a member's own domain (__CS_MEMBER_HOST in index.html). curl checks work there;
   for phones, wrangler.jsonc adds cf-test.castslate.com (noindex, robots Disallow).
   (that address sends "noindex" and robots.txt "Disallow: /", so Google never lists it).

Switching www.castslate.com over (ONLY after the owner approves)
-----------------------------------------------------------------
Ready since 2026-12-15:
- Cloudflare Images > Transformations: on for castslate.com.
- wrangler.jsonc has the route www.castslate.com/* (does nothing while www is "DNS only").
- Redirect Rule "castslate.com to www (same as Vercel)": host castslate.com ->
  https://www.castslate.com + same path, query kept, 308 (exactly what Vercel sends today).
- Redirect Rule "http to https (www, cf-test)": plain http:// on those hosts -> https://, same path,
  query kept, 308 (Vercel does the same). The zone setting "Always Use HTTPS" stays off so
  media.castslate.com is untouched. HSTS (max-age=63072000, as Vercel) comes from _headers and
  worker/index.js finish().
- Automatic deploys on push (Deploy, above).
The switch itself, in Cloudflare > castslate.com > DNS > Records:
  1. www  (CNAME ...vercel-dns-017.com): Edit > Proxy status ON (orange cloud) > Save.
  2. castslate.com  (A 216.198.79.1): Edit > Proxy status ON > Save.
Undo: the same two records back to "DNS only" (grey cloud). Vercel keeps serving meanwhile.
- Member custom domains (middleware.js): none exist today (profile_domains is empty); on Cloudflare
  they would need "Cloudflare for SaaS". Not built.

Leaving Vercel (checked 2026-12-17)
-----------------------------------
Vercel serves no visitors now: both names resolve to Cloudflare, Vercel shows them as "misconfigured"
and logged no function runs in the 24 h before this check. What still touches Vercel:
- Member own domains (supabase/functions/custom-domain): adds a member's domain to the Vercel project
  and has them point it at Vercel. No member uses it (profile_domains is empty), but it is offered in
  the app and only works while Vercel is live. Before cancelling: hide it, or rebuild it on
  Cloudflare for SaaS (custom hostnames on the castslate.com zone).
- Every push to main still builds on Vercel too (harmless, it is the spare).
- The undo above (DNS back to "DNS only") only works while both domains stay on Vercel.
- Root deploy.sh / rollback.sh messages still say "Vercel will redeploy"; a push now deploys both.
To leave for good, in this order: hide or move member domains; Vercel > swipecast1claude > Settings >
Git > Disconnect; remove www.castslate.com and castslate.com from the Vercel project; cancel Pro.
After that the undo is gone, so update the UNDO text in tools/site-check/check.py.

Known small differences from Vercel
-----------------------------------
- /pricing.html, /index.html and /acting-school redirect once to /pricing, / and /acting-school/
  (Vercel served them directly). Same pages.
- JavaScript files are sent as text/javascript (Vercel: application/javascript). Both are correct.
