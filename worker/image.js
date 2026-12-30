// GET /_vercel/image?url=...&w=...&q=... on Cloudflare: the small photo resizer the app uses on the
// live site (swipecast-full.jsx csVercelImg). Same address as on Vercel, so the app needs no change.
//
// Asks Cloudflare's image resizing for the given width (WebP when the browser takes it). If resizing
// is not switched on for the zone, or fails, the original photo is passed through instead: the page
// still shows the photo, only bigger. Only the hosts Vercel allowed (vercel.json images.remotePatterns)
// are fetched, so this can't be used to proxy arbitrary sites.
import { rest } from "./public-info.js";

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
const EVENT_WIDTHS = [960, 1280];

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
  return resized(request, target, width, quality);
}

// GET /api/event-photo?id=<film event>&w=960|1280 (2026-12-21): a film event's photo at the size the page
// shows. Organisers' photos come from any website, so the address is looked up from the event itself,
// never taken from the request: this can't be used to fetch anything else. "v" only changes when the
// photo does (the app adds it), so a new photo gets a new address.
export async function eventPhoto(request) {
  const u = new URL(request.url);
  const bad = (status, msg) => new Response(msg, { status, headers: { "Cache-Control": "no-store" } });
  const id = u.searchParams.get("id") || "";
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return bad(400, "Bad event");
  let target;
  try {
    target = new URL(JSON.parse(await rest("film_events?select=image_url&status=eq.published&id=eq." + id, true)).image_url);
  } catch (_) { return bad(404, "No photo"); }
  if (target.protocol !== "https:") return bad(404, "No photo");
  const w = Number(u.searchParams.get("w"));
  return resized(request, target, EVENT_WIDTHS.includes(w) ? w : 960, 85);
}

async function resized(request, target, width, quality) {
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
  if (!r || !r.ok || !(r.headers.get("content-type") || "").startsWith("image/")) return new Response("Image unavailable", { status: 502, headers: { "Cache-Control": "no-store" } });

  const h = new Headers();
  h.set("Content-Type", r.headers.get("content-type") || "image/jpeg");
  if (r.headers.get("content-length")) h.set("Content-Length", r.headers.get("content-length"));
  h.set("Cache-Control", "public, max-age=2592000, s-maxage=2592000, immutable");
  h.set("Vary", "Accept");
  return new Response(r.body, { status: 200, headers: h });
}

