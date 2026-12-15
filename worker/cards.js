// GET /api/casting-card and /api/blog-card on Cloudflare: the 1200x630 share pictures.
//
// Drawing a picture takes far more than the 10 ms of CPU a Worker gets on the Free plan, so the
// drawing moved to a Supabase function (supabase/functions/og-card, same layout as api/casting-card.js
// and api/blog-card.js). The Worker keeps each finished picture on R2 (og-cards/<kind>/<slug>.png) and
// serves that copy; a picture older than a day is drawn again, so an edited casting gets a new card
// by the next day (the same as Vercel's one-day cache). If drawing fails, the last copy is served, and
// with no copy at all the site-wide image, never an error: a crawler that gets an error remembers
// "no image" for that link.
const SUPABASE_URL = "https://mvqhqbjjvgkftninjcby.supabase.co";
const ANON = "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";
const DAY = 24 * 3600 * 1000;

function png(body) {
  return new Response(body, {
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=3600, s-maxage=86400",
    },
  });
}

export async function shareCard(kind, request, env, ctx) {
  const url = new URL(request.url);
  const raw = url.searchParams.get("slug") || "";
  const slug = kind === "blog" ? raw.toLowerCase().replace(/[^a-z0-9-]/g, "") : raw.trim().replace(/[^a-zA-Z0-9_-]/g, "");
  const key = `og-cards/${kind}/${slug || "_default"}.png`;

  const stored = await env.MEDIA.get(key);
  if (stored && Date.now() - stored.uploaded.getTime() < DAY) return png(stored.body);

  let drawn = null;
  try {
    const r = await fetch(`${SUPABASE_URL}/functions/v1/og-card?kind=${kind}&slug=${encodeURIComponent(slug)}`, {
      headers: { apikey: ANON, Authorization: "Bearer " + ANON },
    });
    if (r.ok && (r.headers.get("content-type") || "").startsWith("image/png")) drawn = await r.arrayBuffer();
  } catch (_) { drawn = null; }

  if (drawn && drawn.byteLength > 1000) {
    if (stored) await stored.body.cancel();
    ctx.waitUntil(env.MEDIA.put(key, drawn, { httpMetadata: { contentType: "image/png" } }).catch(() => {}));
    return png(drawn);
  }
  if (stored) return png(stored.body);
  return Response.redirect(new URL(kind === "blog" ? "/og-image.png" : "/og-card.png", url).toString(), 302);
}
