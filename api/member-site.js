// Link previews for a Premium member's own domain (jennajames.com etc.).
//
// Why this exists: on a member's domain the app shell (index.html) carries CastSlate's own
// title / description / og:image, and link previews (iMessage, WhatsApp, Instagram, Facebook,
// LinkedIn) and Google's first read never run the app, so they showed "CastSlate: Casting
// Calls…" instead of the actor. middleware.js sends "/" on member hosts here; this serves the
// SAME index.html with the actor's name, headshot and description in the <head>.
// Visitors still boot the full app normally (MemberSite). On ANY problem the unchanged shell
// is served, so the worst case is the old generic preview, never a broken page.

const fs = require("fs");
const path = require("path");

const SUPABASE_URL = process.env.SUPABASE_URL || "https://mvqhqbjjvgkftninjcby.supabase.co";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";

function esc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function cut(s, max) {
  const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + "…";
}
function readIndexHtml() {
  for (const p of [path.join(process.cwd(), "index.html"), path.join(__dirname, "..", "index.html"), "/var/task/index.html"]) {
    try { return fs.readFileSync(p, "utf8"); } catch (_) {}
  }
  return null;
}
async function sb(pathAndQuery, init) {
  const r = await fetch(SUPABASE_URL + pathAndQuery, {
    ...(init || {}),
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}`, "Content-Type": "application/json" },
  });
  if (!r.ok) return null;
  return r.json();
}

function inject(html, { host, name, desc, image }) {
  const T = esc(`${name} · Actor`), D = esc(desc), U = esc(`https://www.${host}/`), N = esc(name);
  const tag = (re, out) => { html = re.test(html) ? html.replace(re, out) : html; };
  tag(/<title>[\s\S]*?<\/title>/i, `<title>${T}</title>`);
  tag(/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i, `<meta name="description" content="${D}"/>`);
  tag(/<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i, `<link rel="canonical" href="${U}"/>`);
  tag(/<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:title" content="${T}"/>`);
  tag(/<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:description" content="${D}"/>`);
  tag(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:url" content="${U}"/>`);
  tag(/<meta\s+property="og:site_name"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:site_name" content="${N}"/>`);
  tag(/<meta\s+property="og:type"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:type" content="profile"/>`);
  tag(/<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:title" content="${T}"/>`);
  tag(/<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:description" content="${D}"/>`);
  if (image) {
    const I = esc(image);
    tag(/<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:image" content="${I}"/>`);
    tag(/<meta\s+property="og:image:secure_url"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:image:secure_url" content="${I}"/>`);
    tag(/<meta\s+property="og:image:alt"\s+content="[^"]*"\s*\/?>/i, `<meta property="og:image:alt" content="${esc(name + ", headshot")}"/>`);
    tag(/<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/i, `<meta name="twitter:image" content="${I}"/>`);
    // A headshot isn't the shell's 1200x630 PNG: drop the fixed size/type so crawlers read the real ones.
    html = html
      .replace(/\s*<meta\s+property="og:image:width"\s+content="[^"]*"\s*\/?>/i, "")
      .replace(/\s*<meta\s+property="og:image:height"\s+content="[^"]*"\s*\/?>/i, "")
      .replace(/\s*<meta\s+property="og:image:type"\s+content="[^"]*"\s*\/?>/i, "");
  }
  // The shell's hidden crawler text is CastSlate's homepage line; say who this site is instead.
  html = html.replace(/<div id="cs-seo"([^>]*)><h1>[\s\S]*?<\/p><\/div>/, `<div id="cs-seo"$1><h1>${N}</h1><p>${D}</p></div>`);
  return html;
}

module.exports = async (req, res) => {
  const html = readIndexHtml();
  if (!html) { res.statusCode = 302; res.setHeader("Location", "/index.html"); res.end(); return; }
  let out = html;
  try {
    const host = String((req.query && req.query.host) || "").toLowerCase().replace(/^www\./, "").replace(/[^a-z0-9.-]/g, "").slice(0, 253);
    if (host) {
      // Preview deployments only: ?test_slug= stands in for a connected domain (no DB row needed).
      const testSlug = process.env.VERCEL_ENV === "preview" && req.query && req.query.test_slug ? String(req.query.test_slug).replace(/[^a-zA-Z0-9_-]/g, "") : "";
      const site = testSlug ? { slug: testSlug, active: true } : await sb("/rest/v1/rpc/member_site_for_host", { method: "POST", body: JSON.stringify({ p_host: host }) });
      if (site && site.slug && site.active) {
        const rows = await sb(`/rest/v1/profiles?public_slug=eq.${encodeURIComponent(site.slug)}&visible=eq.true&select=display_name,headshot_url,location,union_status,bio,profile_look&limit=1`);
        const p = Array.isArray(rows) && rows[0] ? rows[0] : {};
        const name = cut(p.display_name || site.name || "", 80);
        if (name) {
          const tagline = p.profile_look && typeof p.profile_look === "object" ? cut(p.profile_look.tagline || "", 90) : "";
          const where = p.location ? `Actor in ${cut(p.location, 60)}` : "Actor";
          const desc = cut([tagline, `${where}. Headshots, reel, résumé and credits.`].filter(Boolean).join(" · "), 200);
          const image = /^https:\/\//i.test(p.headshot_url || "") ? p.headshot_url : "";
          out = inject(html, { host, name, desc, image });
        }
      }
    }
  } catch (_) {
    out = html; // never break the page: worst case is the generic preview
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  // Same policy as casting-og: browsers always revalidate (app.js?v= stamp), edge keeps it 10 min.
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate, s-maxage=600, stale-while-revalidate=60");
  res.end(out);
};
