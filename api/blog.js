// Blog pages for crawlers: /blog and /blog/:slug (owner 2026-12-08).
//
// The blog is client-rendered, so before this every post lived inside /blog with
// no address of its own and Google saw none of the text. This serves the same
// blog.html shell, with the post's own title, description, canonical, Article +
// Breadcrumb JSON-LD and the FULL post text in #cs-seo (next to #root, never
// inside it). /blog itself gets a crawlable list of links to every post.
// Real visitors still boot the app normally; BlogPage opens the post from the URL.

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

function readShell() {
  for (const f of ["blog.html", "index.html"]) {
    for (const p of [path.join(process.cwd(), f), path.join(__dirname, "..", f), "/var/task/" + f]) {
      try { return fs.readFileSync(p, "utf8"); } catch (_) {}
    }
  }
  return null;
}

// Supabase not answering is NOT "this page doesn't exist". On 2026-12-21 Google visited a new post during
// a freeze, got a permanent redirect to /blog and dropped the post. So a failed read throws, and the
// answer is 503 "try again later" (Google keeps what it had and comes back). The body is still the normal
// page, so a visitor's app loads as always. Never cached.
async function rest(q) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/blog_posts?${q}`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw new Error("blog_posts " + r.status);
  const rows = await r.json();
  if (!Array.isArray(rows)) throw new Error("blog_posts: not a list");
  return rows;
}
function tryLater(res, html) {
  res.statusCode = 503;
  res.setHeader("Retry-After", "600");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(html);
}

function setHead(html, { title, desc, url, type, image }) {
  const T = attr(title), D = attr(desc), U = attr(url);
  const rep = (re, tag) => { html = html.replace(re, tag); };
  rep(/<title>[\s\S]*?<\/title>/i, `<title>${T}</title>`);
  rep(/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i, `<meta name="description" content="${D}"/>`);
  rep(/<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i, `<link rel="canonical" href="${U}"/>`);
  rep(/<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:title" content="${T}"/>`);
  rep(/<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:description" content="${D}"/>`);
  rep(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:url" content="${U}"/>`);
  if (type) rep(/<meta\s+property="og:type"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:type" content="${type}"/>`);
  rep(/<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:title" content="${T}"/>`);
  rep(/<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:description" content="${D}"/>`);
  if (image) {
    // Per-post share card from api/blog-card.js (owner 2026-12-13): every post looks different in a feed.
    const I = attr(image);
    rep(/<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:image" content="${I}"/>`);
    rep(/<meta\s+property="og:image:secure_url"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:image:secure_url" content="${I}"/>`);
    rep(/<meta\s+property="og:image:type"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:image:type" content="image/png"/>`);
    rep(/<meta\s+property="og:image:alt"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:image:alt" content="${T}"/>`);
    rep(/<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:image" content="${I}"/>`);
  }
  return html;
}

function putBlock(html, block, extraHead) {
  // Drop the shell's generic block, then put ours right after the empty #root.
  html = html.replace(/\s*<div id="cs-seo"[^>]*><h1>[\s\S]*?<\/p><\/div>/, "");
  if (extraHead) html = html.replace("</head>", `  ${extraHead}\n</head>`);
  if (html.includes('<div id="root"></div>')) html = html.replace('<div id="root"></div>', '<div id="root"></div>\n  ' + block);
  return html;
}

const ymd = (d) => { try { return new Date(d).toISOString(); } catch (_) { return undefined; } };

function postPage(html, p) {
  const url = `${ORIGIN}/blog/${p.slug}`;
  const desc = truncate(p.excerpt || p.body, 200);
  const card = `${ORIGIN}/api/blog-card?slug=${encodeURIComponent(p.slug)}`;
  html = setHead(html, { title: `${p.title} | CastSlate Blog`, desc, url, type: "article", image: card });
  const paras = String(p.body || "").split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean);
  const block = `<div id="cs-seo" style="${SEO_STYLE}"><article><h1>${text(p.title)}</h1>` +
    `<p>${text(p.excerpt || "")}</p>` +
    (p.image ? `<img src="${ORIGIN}${attr(p.image)}" alt="${attr(p.title)}" width="1200" height="800">` : "") + paras.map((t) => `<p>${text(t)}</p>`).join("") +
    `<p><a href="${ORIGIN}/blog">More from the CastSlate Blog</a> · <a href="${ORIGIN}/browse-castings">Browse casting calls</a></p></article></div>`;
  const article = {
    "@context": "https://schema.org", "@type": "BlogPosting",
    headline: truncate(p.title, 110), description: desc, url, mainEntityOfPage: url,
    articleSection: p.category || undefined,
    datePublished: ymd(p.published_at || p.sort_at), dateModified: ymd(p.updated_at || p.published_at || p.sort_at),
    author: { "@type": "Organization", name: "CastSlate", url: ORIGIN + "/" },
    publisher: { "@type": "Organization", name: "CastSlate", url: ORIGIN + "/", logo: { "@type": "ImageObject", url: ORIGIN + "/apple-touch-icon.png" } },
    image: p.image ? [card, ORIGIN + p.image] : card,
  };
  const crumbs = { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [
    { "@type": "ListItem", position: 1, name: "Blog", item: ORIGIN + "/blog" },
    { "@type": "ListItem", position: 2, name: p.title, item: url },
  ] };
  return putBlock(html, block, ld(article) + "\n  " + ld(crumbs));
}

function listPage(html, posts) {
  if (!posts.length) return html;
  const block = `<div id="cs-seo" style="${SEO_STYLE}"><h1>CastSlate Blog: Casting News &amp; Actor Tips</h1>` +
    `<p>Practical guides for actors and filmmakers from the CastSlate team.</p><ul>` +
    posts.map((p) => `<li><a href="${ORIGIN}/blog/${p.slug}">${text(p.title)}</a> ${text(truncate(p.excerpt, 160))}</li>`).join("") +
    `</ul></div>`;
  return putBlock(html, block, "");
}

module.exports = async (req, res) => {
  const slug = String((req.query && req.query.slug) || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
  const shell = readShell();
  if (!shell) { res.statusCode = 302; res.setHeader("Location", "/index.html"); res.end(); return; }
  let html = shell;
  try {
    if (slug) {
      const rows = await rest(`slug=eq.${encodeURIComponent(slug)}&status=eq.published&select=title,slug,category,excerpt,body,published_at,sort_at,updated_at,image&limit=1`);
      if (!rows.length) {
        // Unknown or unpublished post: send people (and Google) to the blog.
        res.statusCode = 301; res.setHeader("Location", "/blog"); res.end(); return;
      }
      html = postPage(shell, rows[0]);
    } else {
      html = listPage(shell, await rest("status=eq.published&select=title,slug,excerpt&order=sort_at.desc&limit=500"));
    }
  } catch (e) { console.error("[blog]", slug, e && e.message); return tryLater(res, shell); }
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate, s-maxage=600, stale-while-revalidate=60");
  res.end(html);
};
