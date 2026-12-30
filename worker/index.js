// CastSlate on Cloudflare Workers (2026-12-15): the same site Vercel serves, from the same repo.
//
// Static files (every page, app.js, photos, ...) are served by Cloudflare's static hosting straight
// from the repo root, free and unlimited, with the headers in _headers. Only the paths listed in
// wrangler.jsonc "run_worker_first" reach this code; each one maps to what vercel.json did:
//
//   /casting/:slug, /casting-calls/:key, /classes, /classes/:slug, /blog, /blog/:slug, /events,
//   /news, /sitemap.xml        page functions from api/ (unchanged Vercel code, run via node-adapter),
//                              kept at the edge as long as their own s-maxage says (cache.js)
//   /api/castings-feed         worker/feed.js   (R2 binding instead of S3 keys)
//   /api/public-info          worker/public-info.js (settings, classes, news, events: one saved copy)
//   /api/event-photo          worker/image.js  (film event photos at the size shown)
//   /api/storage, r2-put/get   worker/storage.js (uploads without R2 keys)
//   /api/casting-card, blog-card  worker/cards.js (pictures drawn by Supabase og-card, kept on R2)
//   /_vercel/image             worker/image.js  (photo resizer the app already calls)
//   videos                     worker/video.js  (byte ranges, so iPhone video plays)
//   /api/tv                    worker/track.js  (visit ping; adds country/state/city, no IP)
//   /robots.txt                the real file, except on the private test address: "Disallow: /"
//   /, /browse-castings        the static page plus links to the live castings (live-links.js);
//                              on a member's own domain, "/" is api/member-site.js
//                              (the actor's link previews), as middleware.js did on Vercel
//
// Free plan: 100,000 Worker requests a day and 10 ms of CPU each. Static files don't count.
import { runNode } from "./node-adapter.js";
import { withEdgeCache } from "./cache.js";
import { castingsFeed } from "./feed.js";
import { storageApi, r2Put, r2Get } from "./storage.js";
import { shareCard } from "./cards.js";
import { resizeImage, eventPhoto } from "./image.js";
import { publicInfo } from "./public-info.js";
import { serveVideo } from "./video.js";
import { trackView } from "./track.js";
import castingOg from "../api/casting-og.js";
import landing from "../api/landing.js";
import lists from "../api/lists.js";
import blog from "../api/blog.js";
import sitemap from "../api/sitemap.js";
import memberSite from "../api/member-site.js";
import { pageWithLiveLinks } from "./live-links.js";

const VIDEO = /^\/(assets\/video|assets\/banner|video-formats)\/.+\.(mp4|m4v|webm|mov)$/i;
const isTestHost = (host) => host.endsWith(".workers.dev") || host === "cf-test.castslate.com" || host === "localhost" || host === "127.0.0.1";
// Our own names (same list as middleware.js on Vercel). Any other host that reaches this Worker is a
// Premium member's own domain, sent here by Cloudflare for SaaS (worker/README.txt, "Member domains").
const OURS = /(^|\.)castslate\.com$|\.workers\.dev$|\.vercel\.app$|^localhost$|^127\.0\.0\.1$/;

// Same as the catch-all header rule in vercel.json; _headers gives static files the same.
function finish(resp, url) {
  const r = new Response(resp.body, resp);
  const h = r.headers;
  if (!h.has("X-Content-Type-Options")) h.set("X-Content-Type-Options", "nosniff");
  if (!h.has("X-Frame-Options")) h.set("X-Frame-Options", "SAMEORIGIN");
  if (!h.has("Referrer-Policy")) h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  // Vercel adds this to every answer; browsers then never try http:// again (http itself is sent to
  // https by a Cloudflare Redirect Rule, see worker/README.txt).
  h.set("Strict-Transport-Security", "max-age=63072000");
  if (isTestHost(url.hostname)) h.set("X-Robots-Tag", "noindex, nofollow");
  return r;
}

function seg(path, prefix) {
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length).replace(/\/$/, "");
  return rest && !rest.includes("/") ? decodeURIComponent(rest) : null;
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const ns = (env.CF_VERSION_METADATA && env.CF_VERSION_METADATA.id) || "local";
  const page = (handler, query, shells) =>
    withEdgeCache(request, ctx, ns, () => runNode(handler, request, env, { query, shells }));

  // castslate.com -> www.castslate.com (vercel.json "redirects"). Static files get the same from a
  // Cloudflare Redirect Rule, set when the site switches over.
  if (url.hostname === "castslate.com") {
    url.hostname = "www.castslate.com";
    return Response.redirect(url.toString(), 308);
  }

  // "/" (wrangler.jsonc run_worker_first): on our own names, the static homepage exactly as before.
  // On a member's own domain, the same page with the actor's link-preview tags (api/member-site.js,
  // what middleware.js did on Vercel). The app itself spots the member domain in the browser.
  if (path === "/") {
    let host = url.hostname.toLowerCase();
    // Test hook, private test addresses only: ?cs_member_host=x.com acts like that member domain.
    const sim = isTestHost(host) ? url.searchParams.get("cs_member_host") : null;
    if (sim) host = sim.toLowerCase();
    // On our own names: the static homepage with links to the live castings (live-links.js).
    else if (OURS.test(host)) return withEdgeCache(request, ctx, ns, () => pageWithLiveLinks(request, env));
    host = host.replace(/^www\./, "");
    if (!/^[a-z0-9.-]{3,253}$/.test(host)) return env.ASSETS.fetch(request);
    return page(memberSite, { host }, ["index.html"]);
  }

  // Browse: the static page with links to the live castings (live-links.js), like the homepage.
  if (path === "/browse-castings" || path === "/browse-castings/") {
    return withEdgeCache(request, ctx, ns, () => pageWithLiveLinks(request, env));
  }

  if (VIDEO.test(path)) return serveVideo(request, env, ctx, ns);

  if (path === "/robots.txt") {
    if (isTestHost(url.hostname)) {
      return new Response("User-agent: *\nDisallow: /\n", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }
    return env.ASSETS.fetch(request);
  }

  if (path === "/sitemap.xml" || path === "/api/sitemap") return page(sitemap, {}, []);

  let v;
  if ((v = seg(path, "/casting/")) !== null) return page(castingOg, { slug: v }, ["index.html"]);
  if ((v = seg(path, "/casting-calls/")) !== null) return page(landing, { key: v }, ["index.html"]);
  if (path === "/classes" || path === "/classes/") return page(lists, { kind: "classes" }, ["classes.html", "index.html"]);
  if ((v = seg(path, "/classes/")) !== null) return page(lists, { kind: "classes", slug: v }, ["classes.html", "index.html"]);
  if (path === "/events" || path === "/events/") return page(lists, { kind: "events" }, ["events.html", "index.html"]);
  if (path === "/news" || path === "/news/") return page(lists, { kind: "news" }, ["news.html", "index.html"]);
  if (path === "/blog" || path === "/blog/") return page(blog, {}, ["blog.html", "index.html"]);
  if ((v = seg(path, "/blog/")) !== null) return page(blog, { slug: v }, ["blog.html", "index.html"]);

  if (path === "/_vercel/image") {
    const fmt = /image\/webp/.test(request.headers.get("accept") || "") ? "webp" : "orig";
    return withEdgeCache(request, ctx, "img", () => resizeImage(request), { _fmt: fmt });
  }

  if (path.startsWith("/api/")) {
    switch (path.replace(/\/$/, "")) {
      case "/api/tv": return trackView(request, ctx); // visit ping + approximate place (track.js)
      case "/api/castings-feed": return withEdgeCache(request, ctx, ns, () => castingsFeed(request, env, ctx));
      case "/api/public-info": return withEdgeCache(request, ctx, ns, () => publicInfo(request, env, ctx));
      case "/api/event-photo": {
        const fmt = /image\/webp/.test(request.headers.get("accept") || "") ? "webp" : "orig";
        return withEdgeCache(request, ctx, "img", () => eventPhoto(request), { _fmt: fmt });
      }
      case "/api/storage": return storageApi(request, env);
      case "/api/r2-put": return r2Put(request, env);
      case "/api/r2-get": return r2Get(request, env);
      case "/api/casting-card": return withEdgeCache(request, ctx, ns, () => shareCard("casting", request, env, ctx));
      case "/api/blog-card": return withEdgeCache(request, ctx, ns, () => shareCard("blog", request, env, ctx));
      case "/api/casting-og": return page(castingOg, {}, ["index.html"]);
      case "/api/landing": return page(landing, {}, ["index.html"]);
      case "/api/lists": return page(lists, {}, ["classes.html", "events.html", "news.html", "index.html"]);
      case "/api/blog": return page(blog, {}, ["blog.html", "index.html"]);
      case "/api/member-site": return page(memberSite, {}, ["index.html"]);
    }
    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  // Anything else that reaches the Worker: the static files decide (the app's index.html for app pages).
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      return finish(await route(request, env, ctx), url);
    } catch (e) {
      console.error("[worker]", url.pathname, e && e.stack ? e.stack : e);
      return new Response("Something went wrong. Please try again.", {
        status: 500, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
  },
};
