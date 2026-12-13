// Social preview image (1200x630 PNG) for one blog post (owner 2026-12-13, option B):
// cream panel on the left with "CastSlate Blog · <category>", the post title in
// Fraunces and "By The Reader"; an on-set still from the homepage film on the
// right with the CastSlate logo tile. api/blog.js points og:image here, so every
// post looks different when shared on Reddit, Facebook, X or LinkedIn.
//
//   /api/blog-card?slug=<slug>   card for one published post
//   /api/blog-card               generic blog card
//
// Fails safe like api/casting-card.js: unknown slug or Supabase error renders the
// generic card, never an error.

const fs = require("fs");
const path = require("path");

const SUPABASE_URL = process.env.SUPABASE_URL || "https://mvqhqbjjvgkftninjcby.supabase.co";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";

const NAVY = "#1A1A2E";
const CREAM = "#F7F5F0";
const TEAL = "#33826A";
const BROWN = "#433B32";

function readFile(dir, file) {
  for (const p of [path.join(__dirname, dir, file), path.join(process.cwd(), "api", dir, file)]) {
    try { return fs.readFileSync(p); } catch (_) { /* try next */ }
  }
  return null;
}

function clip(str, max) {
  const s = String(str == null ? "" : str).replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.·—-]+$/, "") + "…";
}

async function fetchPost(slug) {
  const url = `${SUPABASE_URL}/rest/v1/blog_posts?slug=eq.${encodeURIComponent(slug)}&status=eq.published&select=title,category,image&limit=1`;
  const r = await fetch(url, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` } });
  if (!r.ok) return null;
  const rows = await r.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

function h(type, style, ...children) {
  const kids = children.flat().filter((k) => k !== null && k !== undefined && k !== false);
  return { type, props: { style: { display: "flex", ...style }, children: kids.length === 1 ? kids[0] : kids } };
}

function logoTile(extra) {
  return h(
    "div",
    { position: "absolute", right: 48, bottom: 44, alignItems: "center", gap: 12, backgroundColor: "#FFFFFF", borderRadius: 14, padding: "10px 20px 10px 12px", ...(extra || {}) },
    {
      type: "svg",
      props: {
        width: 40, height: 40, viewBox: "0 0 32 32",
        children: [
          { type: "rect", props: { width: 32, height: 32, rx: 6, fill: "#FFFFFF" } },
          { type: "path", props: { d: "M3,16 L12.6,6.6 L12.6,11 L19.4,11 L19.4,6.6 L29,16 L19.4,25.4 L19.4,21 L12.6,21 L12.6,25.4 Z", fill: NAVY } },
        ],
      },
    },
    h("div", { fontFamily: "DM Sans", fontSize: 26, fontWeight: 700, color: NAVY }, "CastSlate")
  );
}

// Post sketch (owner 2026-12-13): white panel with the ink drawing shown whole, not cropped.
function sketchPanel(src) {
  return h(
    "div",
    { width: 580, height: 630, position: "relative", backgroundColor: "#FFFFFF", alignItems: "center", justifyContent: "center", borderLeft: "1px solid #E6E1D6" },
    { type: "img", props: { src, width: 560, height: 373, style: { width: 560, height: 373, objectFit: "contain", marginBottom: 40 } } },
    logoTile({ border: "1px solid #E6E1D6" })
  );
}

function card({ label, title }, photo, sketch) {
  const size = title.length > 70 ? 46 : title.length > 48 ? 54 : 60;
  return h(
    "div",
    { width: 1200, height: 630, backgroundColor: CREAM },
    h(
      "div",
      { width: 620, height: 630, flexDirection: "column", justifyContent: "space-between", padding: "60px 52px 56px 64px" },
      h(
        "div",
        { flexDirection: "column" },
        h("div", { fontFamily: "DM Sans", fontSize: 20, fontWeight: 700, letterSpacing: 3, color: TEAL }, label.toUpperCase()),
        h("div", { fontFamily: "Fraunces", fontSize: size, fontWeight: 500, lineHeight: 1.08, letterSpacing: -1, color: NAVY, marginTop: 24 }, title)
      ),
      h("div", { fontFamily: "DM Sans", fontSize: 22, fontWeight: 500, color: BROWN, gap: 6 }, "By", h("div", { fontWeight: 700, color: NAVY }, "The Reader"))
    ),
    sketch ? sketchPanel(sketch) : h(
      "div",
      { width: 580, height: 630, position: "relative" },
      photo ? { type: "img", props: { src: photo, width: 580, height: 630, style: { width: 580, height: 630, objectFit: "cover" } } } : null,
      logoTile()
    )
  );
}

module.exports = async (req, res) => {
  const slug = String((req.query && req.query.slug) || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
  let post = null;
  try { if (slug) post = await fetchPost(slug); } catch (_) { post = null; }
  const data = post
    ? { label: "CastSlate Blog" + (post.category ? " · " + clip(post.category, 24) : ""), title: clip(post.title, 96) }
    : { label: "CastSlate Blog", title: "Casting news and advice for working actors" };

  const jpg = readFile("_og", "blog-photo.jpg");
  const photo = jpg ? "data:image/jpeg;base64," + jpg.toString("base64") : null;
  const fonts = [
    ["_fonts", "dmsans-500.woff", "DM Sans", 500],
    ["_fonts", "dmsans-700.woff", "DM Sans", 700],
    ["_og", "fraunces-500.ttf", "Fraunces", 500],
  ]
    .map(([dir, file, name, weight]) => ({ data: readFile(dir, file), name, weight, style: "normal" }))
    .filter((f) => f.data);

  const { ImageResponse } = await import("./_vendor/vercel-og/index.node.mjs");
  let sketch = null;
  if (post && post.image && /^\/blog-art\/[a-z0-9-]+\.jpg$/.test(post.image)) {
    try {
      const r = await fetch("https://www.castslate.com" + post.image);
      if (r.ok) sketch = "data:image/jpeg;base64," + Buffer.from(await r.arrayBuffer()).toString("base64");
    } catch (_) { sketch = null; }
  }
  const img = new ImageResponse(card(data, photo, sketch), { width: 1200, height: 630, fonts });
  const buf = Buffer.from(await img.arrayBuffer());
  res.statusCode = 200;
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400");
  res.end(buf);
};
