// Links to the live castings in the homepage and Browse HTML (2026-12-18).
//
// Why: Search Console (Dec 13) showed 24 of the 54 live castings as "Discovered - currently not
// indexed". Google only learned of them from the sitemap: the homepage and /browse-castings HTML
// had no link to any /casting/ page (the app draws the cards in the browser). A casting is open for a
// few weeks at most, so it can close before Google gets round to it. Links from the two strongest
// pages raise its crawl priority.
//
// What: the static page as before, with a list of the live castings added inside its existing
// #cs-seo block (the same screen-reader-only block the casting and /casting-calls pages use for
// their text; api/landing.js lists castings the same way). Nothing visible changes.
//
// Live = the same rule as Browse, the sitemap and api/landing.js: published, open, gone live, not
// past expires_at or the deadline day. A casting that closes drops off by itself; the page is kept
// at the edge for 10 minutes (s-maxage), so it drops off within that.
//
// Fails safe: any error, slow database or unexpected page shape returns the static page untouched.
//
// 2026-12-25 (owner: "keep the look untouched ... hidden links"): the same block also lists the
// search landing pages (/casting-calls/<key>, api/landing.js) that have at least 3 live castings,
// the same rule the sitemap uses, so Google reaches them from the two strongest pages. A page that
// drops under 3 drops off by itself. Still nothing visible.
import landing from "../api/landing.js";

const SUPABASE_URL = "https://mvqhqbjjvgkftninjcby.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";
const ORIGIN = "https://www.castslate.com";
const MAX_LINKS = 100;

const esc = (s) => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export async function fetchLiveCastings() {
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const url = `${SUPABASE_URL}/rest/v1/castings?select=title,type,location,union_status,slug` +
    `&published=eq.true&status=eq.open&slug=not.is.null` +
    `&or=(go_live_at.is.null,go_live_at.lte.${now})` +
    `&and=(or(expires_at.is.null,expires_at.gt.${now}),or(deadline.is.null,deadline.gte.${today}))` +
    `&order=created_at.desc&limit=${MAX_LINKS}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const r = await fetch(url, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      signal: controller.signal,
    });
    if (!r.ok) return null;
    const rows = await r.json();
    return Array.isArray(rows) ? rows.filter((c) => /^[a-zA-Z0-9_-]+$/.test(String(c.slug || ""))) : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Adds the list just before the closing tag of the page's own #cs-seo block. Returns null when the
// block isn't there in its usual one-line form, so the caller serves the page untouched.
export function addLiveLinks(html, castings) {
  const m = /<div id="cs-seo"[^>]*>[^\n]*?<\/div>/.exec(html);
  if (!m || !castings || !castings.length) return null;
  const items = castings.map((c) => {
    const bits = [c.type, c.location].filter(Boolean).join(" · ");
    return `<li><a href="${ORIGIN}/casting/${encodeURIComponent(c.slug)}">${esc(c.title)}</a>${bits ? ` — ${esc(bits)}` : ""}</li>`;
  }).join("");
  let pages = "";
  try {
    const P = (landing && landing.PAGES) || {};
    pages = Object.keys(P)
      .filter((k) => castings.filter((c) => landing.matches(c, k)).length >= 3)
      .map((k) => `<li><a href="${ORIGIN}/casting-calls/${k}">${esc(P[k].label)}</a></li>`).join("");
  } catch (_) { pages = ""; }
  const list = `<h2>Open casting calls</h2><ul>${items}</ul>` +
    (pages ? `<h2>Casting calls by type</h2><ul>${pages}</ul>` : "") +
    `<p><a href="${ORIGIN}/browse-castings">Browse all casting calls</a></p>`;
  const block = m[0].slice(0, -"</div>".length) + list + "</div>";
  return html.slice(0, m.index) + block + html.slice(m.index + m[0].length);
}

// The static page (env.ASSETS) with the live castings added. Only plain 200 HTML answers change.
export async function pageWithLiveLinks(request, env) {
  // Without the browser's If-None-Match / If-Modified-Since, so the answer is the full page (a 304
  // would keep the browser on its copy of the static page).
  const plain = new Request(request.url, { method: request.method, headers: { Accept: request.headers.get("Accept") || "text/html" } });
  const asset = await env.ASSETS.fetch(plain);
  if (request.method !== "GET" || asset.status !== 200 || !/text\/html/i.test(asset.headers.get("Content-Type") || "")) return asset;
  const html = await asset.clone().text();
  const castings = await fetchLiveCastings();
  const out = castings ? addLiveLinks(html, castings) : null;
  if (!out) return asset;
  const headers = new Headers(asset.headers);
  headers.delete("ETag");
  headers.delete("Content-Length");
  headers.set("Content-Type", "text/html; charset=utf-8");
  // Browsers ask again every time (like the static page); the edge keeps it 10 minutes.
  headers.set("Cache-Control", "public, max-age=0, must-revalidate, s-maxage=600");
  headers.set("X-Live-Castings", String(castings.length));
  return new Response(out, { status: 200, headers });
}
