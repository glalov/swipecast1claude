// Keeps a page function's answer at Cloudflare's edge for as long as its own Cache-Control "s-maxage"
// says (Vercel's CDN did the same). Most visits to a casting page, the sitemap or a landing page are
// then answered from the cache: no Supabase call, almost no Worker CPU.
//
// The browser still gets the function's Cache-Control (max-age=0, must-revalidate), so it always asks
// again. Every deploy starts a fresh set of cache keys (ns = the deploy's version id), so an old page
// that points at an older app.js is never served after a deploy; Vercel's CDN cleared itself on deploy
// the same way. Only 200 answers to GET are kept. Tracking parameters (utm_*, fbclid, gclid, ...) are
// left out of the key: they never change the page.
const TRACKING = /^(utm_[a-z]+|fbclid|gclid|gbraid|wbraid|msclkid|mc_cid|mc_eid|igshid|ttclid|_ga)$/i;

// Cloudflare's zone setting "Browser Cache TTL" (default 4 hours) rewrites a cached answer's max-age=0 to
// max-age=14400 when it comes back out of the cache (seen 2026-12-15 on cf-test.castslate.com): browsers
// would then keep the castings list and pages for 4 hours. The page's own Cache-Control is saved next to
// the cached copy under this name and put back on every hit, whatever that setting says.
const ORIG_CC = "X-Cs-Cache-Control";

function sMaxAge(cc) {
  const m = /(?:^|,)\s*s-maxage\s*=\s*(\d+)/i.exec(String(cc || ""));
  return m ? parseInt(m[1], 10) : 0;
}

// Vercel kept s-maxage / stale-while-revalidate for its own CDN and sent browsers the rest; do the same,
// so no proxy between Cloudflare and a visitor keeps a page for 10 minutes.
function forBrowser(resp) {
  const cc = resp.headers.get("Cache-Control");
  if (!cc || !/s-maxage|stale-while-revalidate/i.test(cc)) return resp;
  const kept = cc.split(",").map((d) => d.trim()).filter((d) => d && !/^(s-maxage|stale-while-revalidate)\s*=/i.test(d));
  const r = new Response(resp.body, resp);
  r.headers.set("Cache-Control", kept.join(", ") || "no-cache");
  return r;
}

export function cacheKey(request, ns, extra) {
  const url = new URL(request.url);
  for (const k of [...url.searchParams.keys()]) if (TRACKING.test(k)) url.searchParams.delete(k);
  if (extra) for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
  url.searchParams.set("__cfv", ns);
  url.searchParams.sort();
  return new Request(url.toString(), { method: "GET" });
}

export async function withEdgeCache(request, ctx, ns, produce, extraKey) {
  if (request.method !== "GET" && request.method !== "HEAD") return produce();
  const key = cacheKey(request, ns, extraKey);
  const cache = caches.default;

  const hit = await cache.match(key);
  if (hit) {
    const r = new Response(request.method === "HEAD" ? null : hit.body, hit);
    const orig = r.headers.get(ORIG_CC);
    if (orig) r.headers.set("Cache-Control", orig);
    r.headers.delete(ORIG_CC);
    r.headers.set("X-Edge-Cache", "HIT");
    return forBrowser(r);
  }
  const resp = await produce();
  if (request.method === "GET" && resp.status === 200 && sMaxAge(resp.headers.get("Cache-Control")) > 0 && !resp.headers.has("Set-Cookie")) {
    const copy = resp.clone();
    const stored = new Response(copy.body, copy);
    stored.headers.set(ORIG_CC, resp.headers.get("Cache-Control"));
    ctx.waitUntil(cache.put(key, stored).catch(() => {}));
  }
  return forBrowser(resp);
}
