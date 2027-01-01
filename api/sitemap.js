// Dynamic sitemap.xml for CastSlate
//
// Why this exists: the sitemap used to be a hand-maintained static file listing
// 18 marketing pages. Every casting page (/casting/:slug) was invisible to
// Google — not because the pages are unindexable (api/casting-og.js already
// gives each one a real <title>, description and canonical), but simply because
// nothing ever told a crawler they existed. This function rebuilds the sitemap
// on request from the database, so a casting is discoverable the hour it opens
// and drops out of the sitemap when it closes, with no deploy in between.
//
// Wired up in vercel.json: /sitemap.xml rewrites here, and the static
// sitemap.xml file was removed (vercel.json rewrites are evaluated AFTER the
// filesystem, so a static file of the same name would silently win).
//
// Fails safe: if Supabase is unreachable or slow, we still emit the static
// pages below rather than an error or an empty urlset — an empty sitemap tells
// Google the site has no pages, which is worse than an out-of-date one.

const SUPABASE_URL =
  process.env.SUPABASE_URL || "https://api.castslate.com";
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";

const ORIGIN = "https://www.castslate.com";

// Sitemaps cap at 50,000 URLs / 50MB. We're nowhere near it, but bound the
// query so a data problem can never produce a malformed giant document.
const MAX_CASTINGS = 5000;

// The marketing pages, unchanged from the old static sitemap. Private/auth
// routes stay out — they're disallowed in robots.txt.
const STATIC_PAGES = [
  { loc: "/", changefreq: "daily", priority: "1.0" },
  { loc: "/browse-castings", changefreq: "daily", priority: "0.9" },
  { loc: "/pricing", changefreq: "weekly", priority: "0.8" },
  { loc: "/classes", changefreq: "weekly", priority: "0.8" },
  { loc: "/actor-toolkit", changefreq: "weekly", priority: "0.8" },
  { loc: "/manager-mode", changefreq: "monthly", priority: "0.8" },
  { loc: "/tapelink", changefreq: "monthly", priority: "0.8" },
  { loc: "/agency-directory", changefreq: "monthly", priority: "0.9", lastmod: "2026-10-01" }, // FAQ + full crawler text added
  { loc: "/casting-directory", changefreq: "monthly", priority: "0.9", lastmod: "2026-12-22" }, // launched 2026-10-04, re-checked monthly
  { loc: "/first-frame", changefreq: "monthly", priority: "0.7", lastmod: "2026-11-13" }, // launched 2026-11-13
  { loc: "/news", changefreq: "daily", priority: "0.7", lastmod: "2026-11-25" }, // news archive launched 2026-11-25
  { loc: "/events", changefreq: "daily", priority: "0.7", lastmod: "2026-11-25" }, // Industry Events (live since 2026-11-08); was missing from the sitemap
  { loc: "/newsletter", changefreq: "monthly", priority: "0.6", lastmod: "2026-11-21" }, // launched 2026-11-21
  { loc: "/school-directory", changefreq: "monthly", priority: "0.8", lastmod: "2026-12-22" }, // launched 2026-10-11, free to browse
  { loc: "/acting-classes-nyc", changefreq: "monthly", priority: "0.8", lastmod: "2026-12-31" }, // city guide
  { loc: "/acting-classes-los-angeles", changefreq: "monthly", priority: "0.8", lastmod: "2026-12-31" }, // city guide
  { loc: "/talent-agencies-nyc", changefreq: "monthly", priority: "0.8", lastmod: "2026-12-31" }, // city guide
  { loc: "/talent-agencies-los-angeles", changefreq: "monthly", priority: "0.8", lastmod: "2026-12-31" }, // city guide
  { loc: "/login", changefreq: "monthly", priority: "0.5" },
  { loc: "/register-talent", changefreq: "monthly", priority: "0.7" },
  { loc: "/register-cd", changefreq: "monthly", priority: "0.5" },
  { loc: "/resources", changefreq: "weekly", priority: "0.7" },
  { loc: "/trust-safety", changefreq: "monthly", priority: "0.7" },
  { loc: "/studios", changefreq: "monthly", priority: "0.7", lastmod: "2026-12-21" },
  { loc: "/fair-casting", changefreq: "monthly", priority: "0.5", lastmod: "2026-12-21" },
  { loc: "/about", changefreq: "monthly", priority: "0.6" },
  { loc: "/blog", changefreq: "weekly", priority: "0.6" },
  { loc: "/careers", changefreq: "monthly", priority: "0.5" },
  { loc: "/contact", changefreq: "monthly", priority: "0.5" },
  { loc: "/faq", changefreq: "monthly", priority: "0.5" },
  { loc: "/terms", changefreq: "yearly", priority: "0.3" },
  { loc: "/privacy", changefreq: "yearly", priority: "0.3" },
];

function escapeXml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// W3C datetime (YYYY-MM-DD) is all Google reads for <lastmod>; a bad value makes
// it ignore the tag for the whole file, so drop anything unparseable.
function toLastmod(value) {
  if (!value) return null;
  const d = new Date(value);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

// Only castings a visitor can actually open: published, still open, and past
// their scheduled go-live. Listing a URL that redirects or 404s costs crawl
// budget and is reported as an error in Search Console.
async function fetchCastings() {
  const nowIso = new Date().toISOString();
  const url =
    `${SUPABASE_URL}/rest/v1/castings` +
    `?select=slug,updated_at,created_at,type,location,union_status,expires_at,deadline,title,tagline` +
    `&status=eq.open&published=eq.true` +
    `&slug=not.is.null` +
    `&or=(go_live_at.is.null,go_live_at.lte.${encodeURIComponent(nowIso)})` +
    `&order=created_at.desc` +
    `&limit=${MAX_CASTINGS}`;

  // Don't let a hanging database call hold the crawler (or the function) open.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(url, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error("castings " + resp.status);
    const rows = await resp.json();
    if (!Array.isArray(rows)) throw new Error("castings: not a list");
    return rows;
  } finally {
    clearTimeout(timer);
  }
}

function urlEntry({ loc, lastmod, changefreq, priority }) {
  const parts = [`    <loc>${escapeXml(ORIGIN + loc)}</loc>`];
  if (lastmod) parts.push(`    <lastmod>${lastmod}</lastmod>`);
  if (changefreq) parts.push(`    <changefreq>${changefreq}</changefreq>`);
  if (priority) parts.push(`    <priority>${priority}</priority>`);
  return `  <url>\n${parts.join("\n")}\n  </url>`;
}

module.exports = async (req, res) => {
  // If any list can't be read, answer 503 instead of a sitemap with pages missing: Google then keeps
  // the last full one (2026-12-22; a freeze used to serve a sitemap without castings for an hour).
  let castings = [], failed = null;
  try {
    castings = await fetchCastings();
  } catch (e) {
    failed = e;
  }

  const entries = STATIC_PAGES.map(urlEntry);

  // Search landing pages (/casting-calls/<key>, api/landing.js): listed only
  // when at least 3 live castings match, so Google never gets a thin page.
  try {
    const { PAGES, matches, matchRules, fetchDbPages } = require("./landing.js");
    const nowIso = new Date().toISOString(), today = nowIso.slice(0, 10);
    const live = castings.filter((c) =>
      (!c.expires_at || c.expires_at > nowIso) && (!c.deadline || String(c.deadline).slice(0, 10) >= today));
    // lastmod = the newest matching casting (2026-12-25), so Google sees the page change when a
    // casting is added and comes back sooner.
    const newest = (rows) => rows.reduce((m, c) => { const d = toLastmod(c.updated_at || c.created_at); return d && (!m || d > m) ? d : m; }, null);
    for (const key of Object.keys(PAGES)) {
      const hit = live.filter((c) => matches(c, key));
      if (hit.length >= 3) {
        entries.push(urlEntry({ loc: `/casting-calls/${key}`, lastmod: newest(hit), changefreq: "daily", priority: "0.8" }));
      }
    }
    // Pages the weekly SEO agent created (seo_landing_pages), same >= 3 rule.
    for (const d of await fetchDbPages()) {
      if (PAGES[d.key] || !/^[a-z0-9-]+$/.test(d.key)) continue;
      const hit = live.filter((c) => matchRules(c, d));
      if (hit.length >= 3) {
        entries.push(urlEntry({ loc: `/casting-calls/${d.key}`, lastmod: newest(hit), changefreq: "daily", priority: "0.7" }));
      }
    }
  } catch (e) { failed = failed || e; }

  // Only castings that are still live (2026-10-02). Expired ones used to stay in
  // here because their status remains "open" after the date passes, so Google
  // kept showing closed castings. Same live rule as Browse / the landing pages.
  const nowIso2 = new Date().toISOString(), today2 = nowIso2.slice(0, 10);
  const liveCastings = castings.filter((c) =>
    (!c.expires_at || c.expires_at > nowIso2) && (!c.deadline || String(c.deadline).slice(0, 10) >= today2));
  const seen = new Set();
  for (const c of liveCastings) {
    const slug = String(c.slug || "").trim();
    // Same character class api/casting-og.js sanitizes to, so we never publish
    // a URL that function would reject.
    if (!slug || !/^[a-zA-Z0-9_-]+$/.test(slug)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    entries.push(
      urlEntry({
        loc: `/casting/${slug}`,
        lastmod: toLastmod(c.updated_at || c.created_at),
        changefreq: "daily",
        priority: "0.8",
      })
    );
  }

  // Every published blog post has its own page since 2026-12-08 (api/blog.js).
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/blog_posts?status=eq.published&slug=not.is.null&select=slug,updated_at,published_at,sort_at&order=sort_at.desc&limit=1000`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw new Error("blog_posts " + r.status);
    const posts = await r.json();
    for (const p of Array.isArray(posts) ? posts : []) {
      if (!/^[a-z0-9-]+$/.test(String(p.slug || ""))) continue;
      entries.push(urlEntry({ loc: `/blog/${p.slug}`, lastmod: toLastmod(p.updated_at || p.published_at || p.sort_at), changefreq: "monthly", priority: "0.6" }));
    }
  } catch (e) { failed = failed || e; }

  // Class pages (/classes/<slug>, api/lists.js) since 2026-12-08.
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/classes?active=eq.true&is_visible=neq.false&slug=not.is.null&select=slug,updated_at`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw new Error("classes " + r.status);
    const rows = await r.json();
    for (const c of Array.isArray(rows) ? rows : []) {
      if (!/^[a-z0-9-]+$/.test(String(c.slug || ""))) continue;
      entries.push(urlEntry({ loc: `/classes/${c.slug}`, lastmod: toLastmod(c.updated_at), changefreq: "weekly", priority: "0.6" }));
    }
  } catch (e) { failed = failed || e; }

  if (failed) {
    console.error("[sitemap]", failed && failed.message);
    res.statusCode = 503;
    res.setHeader("Retry-After", "600");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end("The sitemap is unavailable for a moment. Please try again later.");
    return;
  }

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    entries.join("\n") +
    `\n</urlset>\n`;

  res.statusCode = 200;
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  // One hour at the edge: new castings surface quickly, but a crawler hitting
  // this repeatedly doesn't hammer the database.
  res.setHeader(
    "Cache-Control",
    "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400"
  );
  res.setHeader("X-Casting-Count", String(seen.size));
  res.end(xml);
};
