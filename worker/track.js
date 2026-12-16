// /api/tv — the site's visit ping (owner 2026-12-16). The app posts the same small JSON it used to send
// straight to Supabase's track-view; here we add the visit's approximate place from Cloudflare
// (request.cf: country, state, city) and pass it on. The IP address is never sent or stored.
// Answers at once; the hand-off to Supabase finishes in the background.
const TRACK_URL = "https://mvqhqbjjvgkftninjcby.supabase.co/functions/v1/track-view";

export async function trackView(request, ctx) {
  const ok = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return ok();
  try {
    const text = await request.text();
    if (!text || text.length > 4000) return ok();
    const body = JSON.parse(text);
    if (!body || typeof body !== "object") return ok();
    const cf = request.cf || {};
    body.geo = {
      country: cf.country || null,
      region: cf.region || null,
      region_code: cf.regionCode || null,
      city: cf.city || null,
      asn: typeof cf.asn === "number" ? cf.asn : null,          // network, to spot data-center bots
      as_org: cf.asOrganization || null,
    };
    ctx.waitUntil(fetch(TRACK_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8", "User-Agent": request.headers.get("user-agent") || "" },
      body: JSON.stringify(body),
    }).catch(() => {}));
  } catch (_) { /* never block the visitor */ }
  return ok();
}
