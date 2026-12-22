// Crawler text for /classes, /classes/:slug, /events and /news (owner 2026-12-08).
//
// These pages are client-rendered, so Google read 27-38 words on each list page,
// and every class "page" told Google it was the homepage. This serves the page's
// own built shell (classes.html / events.html / news.html) with a #cs-seo block
// (next to #root, never inside it) holding the real list, and for a class its own
// title, description, canonical and text. Visitors still boot the app normally.

const fs = require("fs");
const path = require("path");

const SUPABASE_URL = process.env.SUPABASE_URL || "https://mvqhqbjjvgkftninjcby.supabase.co";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";
const ORIGIN = "https://www.castslate.com";
const SEO_STYLE = "position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);border:0";

const attr = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const text = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ld = (o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, "\\u003c")}</script>`;
function truncate(s, max) {
  s = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + "…";
}
const paras = (s) => String(s || "").split(/\n\s*\n/).map((t) => t.replace(/\*\*/g, "").trim()).filter(Boolean);

function readShell(file) {
  for (const f of [file, "index.html"]) {
    for (const p of [path.join(process.cwd(), f), path.join(__dirname, "..", f), "/var/task/" + f]) {
      try { return fs.readFileSync(p, "utf8"); } catch (_) {}
    }
  }
  return null;
}

// Supabase not answering is NOT "this page doesn't exist". On 2026-12-21 Google visited a new blog post during
// a freeze, got a permanent redirect to /blog and dropped the post. So a failed read throws, and the
// answer is 503 "try again later" (Google keeps what it had and comes back). The body is still the normal
// page, so a visitor's app loads as always. Never cached.
async function rest(table, q) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${q}`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` }, signal: ctl.signal,
    });
    if (!r.ok) throw new Error(table + " " + r.status);
    const rows = await r.json();
    if (!Array.isArray(rows)) throw new Error(table + ": not a list");
    return rows;
  } finally { clearTimeout(timer); }
}
function tryLater(res, html) {
  res.statusCode = 503;
  res.setHeader("Retry-After", "600");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(html);
}

function setHead(html, { title, desc, url }) {
  const T = attr(title), D = attr(desc), U = attr(url);
  const rep = (re, tag) => { html = html.replace(re, tag); };
  rep(/<title>[\s\S]*?<\/title>/i, `<title>${T}</title>`);
  rep(/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i, `<meta name="description" content="${D}"/>`);
  rep(/<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i, `<link rel="canonical" href="${U}"/>`);
  rep(/<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:title" content="${T}"/>`);
  rep(/<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:description" content="${D}"/>`);
  rep(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:url" content="${U}"/>`);
  rep(/<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:title" content="${T}"/>`);
  rep(/<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:description" content="${D}"/>`);
  return html;
}

// Keep the shell's own h1 + intro, add our content after it (one #cs-seo only).
function addToBlock(html, inner, extraHead) {
  const m = html.match(/<div id="cs-seo"([^>]*)>(<h1>[\s\S]*?<\/p>)<\/div>/);
  if (m) html = html.replace(m[0], `<div id="cs-seo"${m[1]}>${m[2]}${inner}</div>`);
  else if (html.includes('<div id="root"></div>')) html = html.replace('<div id="root"></div>', `<div id="root"></div>\n  <div id="cs-seo" style="${SEO_STYLE}">${inner}</div>`);
  if (extraHead) html = html.replace("</head>", `  ${extraHead}\n</head>`);
  return html;
}
function replaceBlock(html, inner, extraHead) {
  html = html.replace(/\s*<div id="cs-seo"[^>]*><h1>[\s\S]*?<\/p><\/div>/, "");
  if (html.includes('<div id="root"></div>')) html = html.replace('<div id="root"></div>', `<div id="root"></div>\n  <div id="cs-seo" style="${SEO_STYLE}">${inner}</div>`);
  if (extraHead) html = html.replace("</head>", `  ${extraHead}\n</head>`);
  return html;
}

const CLASS_COLS = "slug,title,short_description,full_description,instructor_name,instructor_bio,category,level,price,sale_price,format,location_name,location_city_state,online_note,start_date";
const classPlace = (c) => [c.location_name, c.location_city_state].filter(Boolean).join(", ") || (c.online_note ? "Online" : "");

async function classes(shell, slug) {
  if (slug) {
    const rows = await rest("classes", `slug=eq.${encodeURIComponent(slug)}&active=eq.true&is_visible=neq.false&select=${CLASS_COLS}&limit=1`);
    if (!rows.length) return { redirect: "/classes" };
    const c = rows[0];
    const url = `${ORIGIN}/classes/${c.slug}`;
    const place = classPlace(c);
    const title = `${c.title}${c.instructor_name ? ` with ${c.instructor_name}` : ""} | Acting Classes | CastSlate`;
    const desc = truncate(c.short_description || c.full_description || `${c.title} on CastSlate.`, 200);
    let html = setHead(shell, { title, desc, url });
    const facts = [c.category, c.level, c.format, place, c.sale_price || c.price].filter(Boolean).map(text).join(" · ");
    const inner = `<article><h1>${text(c.title)}</h1>` +
      (c.instructor_name ? `<p>Taught by ${text(c.instructor_name)}</p>` : "") +
      (facts ? `<p>${facts}</p>` : "") +
      `<p>${text(c.short_description || "")}</p>` +
      paras(c.full_description).map((t) => `<p>${text(t)}</p>`).join("") +
      (c.instructor_bio ? `<h2>About the instructor</h2>` + paras(c.instructor_bio).map((t) => `<p>${text(t)}</p>`).join("") : "") +
      `<p><a href="${ORIGIN}/classes">See all acting classes on CastSlate</a></p></article>`;
    const crumbs = { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [
      { "@type": "ListItem", position: 1, name: "Acting Classes", item: ORIGIN + "/classes" },
      { "@type": "ListItem", position: 2, name: c.title, item: url },
    ] };
    return { html: replaceBlock(html, inner, ld(crumbs)) };
  }
  const rows = await rest("classes", `active=eq.true&is_visible=neq.false&select=${CLASS_COLS}&order=display_order.asc.nullslast&limit=100`);
  if (!rows.length) return { html: shell };
  const inner = `<h2>Classes</h2><ul>` + rows.filter((c) => c.slug).map((c) =>
    `<li><a href="${ORIGIN}/classes/${c.slug}">${text(c.title)}</a>${c.instructor_name ? ` with ${text(c.instructor_name)}` : ""}` +
    `${classPlace(c) ? ` (${text(classPlace(c))})` : ""}. ${text(truncate(c.short_description, 200))}</li>`).join("") + `</ul>`;
  return { html: addToBlock(shell, inner) };
}

function fmtDay(d) {
  if (!d) return "";
  const t = new Date(String(d).length <= 10 ? `${d}T12:00:00Z` : d);
  return isNaN(t) ? "" : t.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

async function events(shell) {
  const today = new Date().toISOString().slice(0, 10);
  const rows = await rest("film_events", `status=eq.published&ends_on=gte.${today}&select=title,city,category,starts_on,ends_on&order=starts_on.asc&limit=80`);
  if (!rows.length) return { html: shell };
  const byCity = {};
  const CITY = { "new-york": "New York", "los-angeles": "Los Angeles" };
  for (const e of rows) { const c = CITY[e.city] || e.city || "Other"; (byCity[c] = byCity[c] || []).push(e); }
  // Titles, city and dates only (the full listing is part of Premium in the app).
  const inner = Object.keys(byCity).map((city) => `<h2>Upcoming film events in ${text(city)}</h2><ul>` +
    byCity[city].map((e) => `<li>${text(e.title)}${e.category ? ` (${text(e.category)})` : ""}${e.starts_on ? `, ${fmtDay(e.starts_on)}${e.ends_on && e.ends_on !== e.starts_on ? ` to ${fmtDay(e.ends_on)}` : ""}` : ""}</li>`).join("") +
    `</ul>`).join("");
  return { html: addToBlock(shell, inner) };
}

async function news(shell) {
  const rows = await rest("news_articles", `published=eq.true&slug=not.is.null&select=slug,headline,category,source_name,source_url&order=created_at.desc&limit=40`);
  if (!rows.length) return { html: shell };
  const inner = `<h2>Latest film, TV and theater news</h2><ul>` + rows.map((a) =>
    // Owner 2026-12-14: story pages /news/<slug> are noindex (template text); link the publisher's article instead.
    `<li>${a.source_url ? `<a href="${attr(a.source_url)}" rel="nofollow noopener">${text(a.headline)}</a>` : text(a.headline)}${a.source_name ? ` (${text(a.source_name)})` : ""}</li>`).join("") + `</ul>`;
  return { html: addToBlock(shell, inner) };
}

module.exports = async (req, res) => {
  const kind = String((req.query && req.query.kind) || "");
  const slug = String((req.query && req.query.slug) || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
  const file = { classes: "classes.html", events: "events.html", news: "news.html" }[kind];
  const shell = file && readShell(file);
  if (!shell) { res.statusCode = 302; res.setHeader("Location", "/"); res.end(); return; }
  let out = { html: shell };
  try {
    if (kind === "classes") out = await classes(shell, slug);
    else if (kind === "events") out = await events(shell);
    else if (kind === "news") out = await news(shell);
  } catch (e) { console.error("[lists]", kind, slug, e && e.message); return tryLater(res, shell); }
  if (out.redirect) { res.statusCode = 301; res.setHeader("Location", out.redirect); res.end(); return; }
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate, s-maxage=600, stale-while-revalidate=60");
  res.end(out.html || shell);
};
