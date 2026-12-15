// GET /_vercel/image?url=...&w=...&q=... on Cloudflare: the small photo resizer the app uses on the
// live site (swipecast-full.jsx csVercelImg). Same address as on Vercel, so the app needs no change.
//
// Asks Cloudflare's image resizing for the given width (WebP when the browser takes it). If resizing
// is not switched on for the zone, or fails, the original photo is passed through instead: the page
// still shows the photo, only bigger. Only the hosts Vercel allowed (vercel.json images.remotePatterns)
// are fetched, so this can't be used to proxy arbitrary sites.
const ALLOWED = new Set([
  "media.castslate.com", "actors.cityheadshots.com", "assets.playbill.com", "cdn.goodgallery.com",
  "douglasgorenstein.live.photofolio.com", "duvallcreations.com", "faheyfoto.com", "format.creatorcdn.com",
  "headshotsbyscott.com", "headshotsla.com", "i0.wp.com", "image4.photobiz.com", "images-pw.pixieset.com",
  "images.squarespace-cdn.com", "jeffreymosierphotography.com", "lewinephoto.com", "mackephotography.com",
  "michaelroud.com", "motive.blob.core.windows.net", "poyeyphotos.com", "sovanephotography.com",
  "static.showit.co", "static.wixstatic.com", "static1.squarespace.com", "storage.googleapis.com", "tedely.com",
  "thelightcommittee.com", "theoandjuliet.com", "www.argentoheadshots.com", "www.colemanphotographix.com",
  "www.davidbeyda.com", "www.davidlaportestudio.com", "www.davidnoles.com", "www.gornphotoheadshots.com",
  "www.kenweingart.com", "www.xantheelbrickphotography.com",
]);
const WIDTHS = [320, 480, 640, 960];

export async function resizeImage(request) {
  const u = new URL(request.url);
  let target;
  try { target = new URL(u.searchParams.get("url") || ""); } catch (_) { target = null; }
  if (!target || target.protocol !== "https:" || !ALLOWED.has(target.hostname)) {
    return new Response("Image address not allowed", { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const w = Number(u.searchParams.get("w"));
  const width = WIDTHS.includes(w) ? w : 640;
  const quality = Math.max(30, Math.min(Number(u.searchParams.get("q")) || 75, 95));
  const webp = /image\/webp/.test(request.headers.get("accept") || "");

  let r = null;
  try {
    r = await fetch(target.toString(), {
      cf: { image: { width, quality, fit: "scale-down", ...(webp ? { format: "webp" } : {}) }, cacheEverything: true, cacheTtl: 2592000 },
    });
    if (!r.ok || !(r.headers.get("content-type") || "").startsWith("image/")) r = null;
  } catch (_) { r = null; }
  if (!r) {
    try { r = await fetch(target.toString(), { cf: { cacheEverything: true, cacheTtl: 86400 } }); } catch (_) { r = null; }
  }
  if (!r || !r.ok) return new Response("Image unavailable", { status: 502, headers: { "Cache-Control": "no-store" } });

  const h = new Headers();
  h.set("Content-Type", r.headers.get("content-type") || "image/jpeg");
  if (r.headers.get("content-length")) h.set("Content-Length", r.headers.get("content-length"));
  h.set("Cache-Control", "public, max-age=2592000, s-maxage=2592000, immutable");
  h.set("Vary", "Accept");
  return new Response(r.body, { status: 200, headers: h });
}

