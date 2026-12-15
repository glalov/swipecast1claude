// og-card: draws the 1200x630 share pictures (2026-12-15), for the Cloudflare version of the site.
//
//   GET /functions/v1/og-card?kind=casting&slug=<slug>   card for one open casting
//   GET /functions/v1/og-card?kind=casting               site-wide default card
//   GET /functions/v1/og-card?kind=blog&slug=<slug>      card for one blog post
//   GET /functions/v1/og-card?kind=blog                  generic blog card
//
// Same layouts as api/casting-card.js and api/blog-card.js on Vercel (keep them in step). Drawing a
// picture needs far more CPU than a Cloudflare Worker gets on the Free plan, so it happens here; the
// Worker (worker/cards.js) keeps each finished picture on R2 for a day, so this runs about once per
// shared casting per day.
//
// Fonts and the blog photo are read from https://media.castslate.com/og-assets/ (copies of
// api/_fonts and api/_og). If they can't be read, this answers 503 and the Worker serves its last
// copy or the site-wide image: never a card drawn in the wrong font.
//
// Deployed with verify_jwt = false: it only draws public information, like /api/casting-card does.
import { ImageResponse } from "npm:@vercel/og@0.8.5";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://mvqhqbjjvgkftninjcby.supabase.co";
const ANON = "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";
const ASSETS = "https://media.castslate.com/og-assets/";
const SITE = "https://www.castslate.com";

// ---- shared helpers -------------------------------------------------------------------------------
type Node = { type: string; props: Record<string, unknown> };
function h(type: string, style: Record<string, unknown>, ...children: unknown[]): Node {
  const kids = children.flat().filter((k) => k !== null && k !== undefined && k !== false);
  return { type, props: { style: { display: "flex", ...style }, children: kids.length === 1 ? kids[0] : kids } };
}
function clip(str: unknown, max: number): string {
  const s = String(str == null ? "" : str).replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.·—-]+$/, "") + "…";
}
async function rest(path: string): Promise<any[] | null> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: { apikey: ANON, Authorization: `Bearer ${ANON}` } });
  if (!r.ok) return null;
  const rows = await r.json();
  return Array.isArray(rows) ? rows : null;
}

// Fonts and photo: fetched once per warm instance.
let assetsP: Promise<Record<string, ArrayBuffer>> | null = null;
function loadAssets() {
  if (!assetsP) {
    assetsP = (async () => {
      const files = ["dmsans-500.woff", "dmsans-700.woff", "dmsans-800.woff", "fraunces-500.ttf", "blog-photo.jpg"];
      const out: Record<string, ArrayBuffer> = {};
      await Promise.all(files.map(async (f) => {
        const r = await fetch(ASSETS + f);
        if (!r.ok) throw new Error(`asset ${f}: ${r.status}`);
        out[f] = await r.arrayBuffer();
      }));
      return out;
    })();
    assetsP.catch(() => { assetsP = null; });
  }
  return assetsP;
}

// ---- casting card (api/casting-card.js) -----------------------------------------------------------
const C_NAVY = "#1A1A2E";
const C_GOLD = "#EAC080";
const C_CREAM = "#FAF6EE";
const C_TEAL = "#2A8472";

function castingLogo() {
  return h("div", { alignItems: "center", gap: 18 },
    { type: "svg", props: { width: 58, height: 58, viewBox: "0 0 32 32", children: [
      { type: "rect", props: { width: 32, height: 32, rx: 5, fill: "#FFFFFF" } },
      { type: "path", props: { d: "M3,16 L12.6,6.6 L12.6,11 L19.4,11 L19.4,6.6 L29,16 L19.4,25.4 L19.4,21 L12.6,21 L12.6,25.4 Z", fill: "#050510" } },
    ] } },
    h("div", { fontSize: 36, fontWeight: 700, color: "#FFFFFF", letterSpacing: -0.5 }, "CastSlate"));
}
function chip(text: string) {
  return h("div", { fontSize: 25, fontWeight: 500, color: C_CREAM, border: "2px solid rgba(250,246,238,0.28)", borderRadius: 999, padding: "8px 22px" }, text);
}
function castingLayout({ badge, title, chips, line, footLeft }: { badge: string; title: string; chips: string[]; line: string; footLeft: string }) {
  const titleSize = title.length > 52 ? 58 : title.length > 34 ? 66 : 76;
  return h("div", {
    width: 1200, height: 630, flexDirection: "column", justifyContent: "space-between", padding: "56px 72px 52px",
    fontFamily: "DM Sans", color: "#FFFFFF", backgroundColor: C_NAVY,
    backgroundImage: "radial-gradient(ellipse 60% 80% at 8% 0%, rgba(234,192,128,0.16), rgba(26,26,46,0) 70%), linear-gradient(160deg, #2A2C4A 0%, #1F2038 55%, #1A1A2E 100%)",
  },
    h("div", { alignItems: "center", justifyContent: "space-between" },
      castingLogo(),
      h("div", { fontSize: 22, fontWeight: 800, letterSpacing: 3, color: C_NAVY, backgroundColor: C_GOLD, borderRadius: 999, padding: "10px 22px" }, badge)),
    h("div", { flexDirection: "column", gap: 26 },
      h("div", { fontSize: titleSize, fontWeight: 800, lineHeight: 1.06, letterSpacing: -2, maxWidth: 1050 }, title),
      chips.length ? h("div", { gap: 14, flexWrap: "wrap" }, chips.map(chip)) : null,
      line ? h("div", { fontSize: 32, fontWeight: 700, color: C_GOLD }, line) : null),
    h("div", { alignItems: "center", justifyContent: "space-between", fontSize: 26, fontWeight: 500 },
      h("div", { alignItems: "center", gap: 14, color: C_CREAM },
        h("div", { width: 14, height: 14, borderRadius: 999, backgroundColor: C_TEAL }),
        footLeft),
      h("div", { color: "rgba(250,246,238,0.7)" }, "castslate.com")));
}
async function castingTree(slug: string) {
  let c: any = null;
  if (slug) {
    const rows = await rest(`castings?slug=eq.${encodeURIComponent(slug)}&status=eq.open&published=eq.true&select=title,type,location,union_status,pay,roles(count)&limit=1`).catch(() => null);
    c = rows && rows[0] ? rows[0] : null;
  }
  if (!c) {
    return castingLayout({
      badge: "FOR ACTORS", title: "Open casting calls for actors.", chips: ["Film", "TV", "Commercials", "Theater"],
      line: "Submit your headshot, reel & résumé to casting directors.", footLeft: "Browse open roles on CastSlate",
    });
  }
  const roles = Array.isArray(c.roles) && c.roles[0] ? Number(c.roles[0].count) || 0 : 0;
  return castingLayout({
    badge: "NOW CASTING",
    title: clip(c.title, 70),
    chips: [c.type, c.location, c.union_status].map((s) => clip(s, 28)).filter(Boolean),
    line: c.pay ? clip(c.pay, 52).replace(/\.$/, "") : "",
    footLeft: roles > 1 ? `${roles} roles open · Apply on CastSlate` : roles === 1 ? "1 role open · Apply on CastSlate" : "Apply on CastSlate",
  });
}

// ---- blog card (api/blog-card.js) -----------------------------------------------------------------
const B_NAVY = "#1A1A2E";
const B_CREAM = "#F7F5F0";
const B_TEAL = "#33826A";
const B_BROWN = "#433B32";

function logoTile(extra?: Record<string, unknown>) {
  return h("div", { position: "absolute", right: 48, bottom: 44, alignItems: "center", gap: 12, backgroundColor: "#FFFFFF", borderRadius: 14, padding: "10px 20px 10px 12px", ...(extra || {}) },
    { type: "svg", props: { width: 40, height: 40, viewBox: "0 0 32 32", children: [
      { type: "rect", props: { width: 32, height: 32, rx: 6, fill: "#FFFFFF" } },
      { type: "path", props: { d: "M3,16 L12.6,6.6 L12.6,11 L19.4,11 L19.4,6.6 L29,16 L19.4,25.4 L19.4,21 L12.6,21 L12.6,25.4 Z", fill: B_NAVY } },
    ] } },
    h("div", { fontFamily: "DM Sans", fontSize: 26, fontWeight: 700, color: B_NAVY }, "CastSlate"));
}
function sketchPanel(src: string) {
  return h("div", { width: 580, height: 630, position: "relative", backgroundColor: "#FFFFFF", alignItems: "center", justifyContent: "center", borderLeft: "1px solid #E6E1D6" },
    { type: "img", props: { src, width: 560, height: 373, style: { width: 560, height: 373, objectFit: "contain", marginBottom: 40 } } },
    logoTile({ border: "1px solid #E6E1D6" }));
}
function blogLayout({ label, title }: { label: string; title: string }, photo: string | null, sketch: string | null) {
  const size = title.length > 70 ? 46 : title.length > 48 ? 54 : 60;
  return h("div", { width: 1200, height: 630, backgroundColor: B_CREAM },
    h("div", { width: 620, height: 630, flexDirection: "column", justifyContent: "space-between", padding: "60px 52px 56px 64px" },
      h("div", { flexDirection: "column" },
        h("div", { fontFamily: "DM Sans", fontSize: 20, fontWeight: 700, letterSpacing: 3, color: B_TEAL }, label.toUpperCase()),
        h("div", { fontFamily: "Fraunces", fontSize: size, fontWeight: 500, lineHeight: 1.08, letterSpacing: -1, color: B_NAVY, marginTop: 24 }, title)),
      h("div", { fontFamily: "DM Sans", fontSize: 22, fontWeight: 500, color: B_BROWN, gap: 6 }, "By", h("div", { fontWeight: 700, color: B_NAVY }, "The Reader"))),
    sketch ? sketchPanel(sketch) : h("div", { width: 580, height: 630, position: "relative" },
      photo ? { type: "img", props: { src: photo, width: 580, height: 630, style: { width: 580, height: 630, objectFit: "cover" } } } : null,
      logoTile()));
}
async function blogTree(slug: string, photoJpg: ArrayBuffer) {
  let post: any = null;
  if (slug) {
    const rows = await rest(`blog_posts?slug=eq.${encodeURIComponent(slug)}&status=eq.published&select=title,category,image&limit=1`).catch(() => null);
    post = rows && rows[0] ? rows[0] : null;
  }
  const data = post
    ? { label: "CastSlate Blog" + (post.category ? " · " + clip(post.category, 24) : ""), title: clip(post.title, 96) }
    : { label: "CastSlate Blog", title: "Casting news and advice for working actors" };
  let sketch: string | null = null;
  if (post && post.image && /^\/blog-art\/[a-z0-9-]+\.jpg$/.test(post.image)) {
    try {
      const r = await fetch(SITE + post.image);
      if (r.ok && (r.headers.get("content-type") || "").startsWith("image/")) sketch = "data:image/jpeg;base64," + encodeBase64(new Uint8Array(await r.arrayBuffer()));
    } catch (_) { sketch = null; }
  }
  return blogLayout(data, "data:image/jpeg;base64," + encodeBase64(new Uint8Array(photoJpg)), sketch);
}

// ---- handler --------------------------------------------------------------------------------------
Deno.serve(async (req) => {
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind") === "blog" ? "blog" : "casting";
  const raw = url.searchParams.get("slug") || "";
  const slug = kind === "blog" ? raw.toLowerCase().replace(/[^a-z0-9-]/g, "") : raw.trim().replace(/[^a-zA-Z0-9_-]/g, "");
  try {
    const a = await loadAssets();
    const fonts = kind === "blog"
      ? [
        { name: "DM Sans", data: a["dmsans-500.woff"], weight: 500 as const, style: "normal" as const },
        { name: "DM Sans", data: a["dmsans-700.woff"], weight: 700 as const, style: "normal" as const },
        { name: "Fraunces", data: a["fraunces-500.ttf"], weight: 500 as const, style: "normal" as const },
      ]
      : [
        { name: "DM Sans", data: a["dmsans-500.woff"], weight: 500 as const, style: "normal" as const },
        { name: "DM Sans", data: a["dmsans-700.woff"], weight: 700 as const, style: "normal" as const },
        { name: "DM Sans", data: a["dmsans-800.woff"], weight: 800 as const, style: "normal" as const },
      ];
    const tree = kind === "blog" ? await blogTree(slug, a["blog-photo.jpg"]) : await castingTree(slug);
    // Draw the whole picture before answering, so a drawing error is a 503, never half a PNG.
    const png = await new ImageResponse(tree as any, { width: 1200, height: 630, fonts }).arrayBuffer();
    return new Response(png, {
      headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" },
    });
  } catch (e) {
    console.error("[og-card]", kind, slug, (e as Error).message);
    return new Response("card unavailable", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
});
