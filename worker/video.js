// The site's own videos (/assets/video, /assets/banner, /video-formats) on Cloudflare.
//
// Why this exists: Cloudflare's static file hosting answers a "Range" request (send me bytes X to Y)
// with the whole file. Safari, and so every iPhone, needs real partial answers (206) to play video.
// So these paths run through the Worker: the whole file is put in Cloudflare's edge cache once per
// data centre and deploy, and the cache itself answers each Range request with exactly the bytes asked
// for. The Worker's own CPU work is tiny: it only looks things up.
//
// If the edge cache can't be used (it does nothing on *.workers.dev test addresses), the bytes are cut
// by hand instead, which is slower but correct.
//
// Cache-Control is the same as vercel.json gave each folder.
function cacheControlFor(path) {
  if (path.startsWith("/assets/banner/")) return "public, max-age=86400, stale-while-revalidate=604800";
  return "public, max-age=2592000, immutable";
}

function parseRange(h, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(h || "").trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start, end;
  if (!m[1]) { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }
  else { start = parseInt(m[1], 10); end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1; }
  return start <= end && start < size ? { start, end } : "bad";
}

export async function serveVideo(request, env, ctx, ns) {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  // One cache entry per file and deploy; the page's own ?v= stamps don't change the file.
  const keyUrl = url.origin + url.pathname + "?__cfv=" + encodeURIComponent(ns);
  const range = request.headers.get("range");
  const cache = caches.default;
  const lookup = () => cache.match(new Request(keyUrl, { headers: range ? { range } : {} }));
  const asHead = (r) => (request.method === "HEAD" ? new Response(null, r) : r);
  // A cache hit gets this file's own Cache-Control back: the zone's "Browser Cache TTL" setting may
  // rewrite it on the way out of the cache (see worker/cache.js).
  const fromCache = (r) => {
    const out = new Response(request.method === "HEAD" ? null : r.body, r);
    out.headers.set("Cache-Control", cacheControlFor(url.pathname));
    return out;
  };

  let hit = await lookup();
  if (hit) return fromCache(hit);

  const full = await env.ASSETS.fetch(new Request(url.origin + url.pathname, { method: "GET" }));
  // A missing file comes back as the app's index.html (single-page-app fallback): answer 404 instead.
  if (full.status !== 200 || !/^video\//.test(full.headers.get("content-type") || "")) {
    if (full.body) await full.body.cancel();
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const headers = new Headers(full.headers);
  headers.set("Cache-Control", cacheControlFor(url.pathname));
  headers.set("Accept-Ranges", "bytes");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.delete("Content-Encoding");
  const whole = new Response(full.body, { status: 200, headers });

  if (!range) {
    ctx.waitUntil(cache.put(keyUrl, whole.clone()).catch(() => {}));
    return asHead(whole);
  }

  // First request for a file in this data centre since a deploy (owner 2026-12-17: the sign-up clip sat
  // still a second or two before playing). Browsers open a video with "bytes=0-" (Chrome) or "bytes=0-1"
  // (Safari). Those are answered at once from a second read of the static file, while the whole file
  // goes into the edge cache alongside; before, the visitor waited for the whole file to be cached first.
  const size = Number(full.headers.get("content-length"));
  const r0 = size > 0 ? parseRange(range, size) : null;
  if (r0 && r0 !== "bad" && r0.start === 0 && (r0.end === size - 1 || r0.end < FIRST_PART_MAX)) {
    ctx.waitUntil(cache.put(keyUrl, whole).catch(() => {}));
    const again = await env.ASSETS.fetch(new Request(url.origin + url.pathname, { method: "GET" }));
    if (again.status === 200 && again.body) {
      const part = new Headers(headers);
      part.set("Content-Range", `bytes 0-${r0.end}/${size}`);
      part.set("Content-Length", String(r0.end + 1));
      if (request.method === "HEAD") {
        await again.body.cancel();
        return new Response(null, { status: 206, headers: part });
      }
      if (r0.end === size - 1) return new Response(again.body, { status: 206, headers: part });
      const bytes = await readFirst(again.body, r0.end + 1);
      part.set("Content-Range", `bytes 0-${bytes.byteLength - 1}/${size}`);
      part.set("Content-Length", String(bytes.byteLength));
      return new Response(bytes, { status: 206, headers: part });
    }
    if (again.body) await again.body.cancel();
    // Second read failed: cut the bytes by hand from a fresh read (rare).
    return manualCut(await env.ASSETS.fetch(new Request(url.origin + url.pathname, { method: "GET" })), range, headers, asHead);
  }

  // Any other range: store the whole file first, then let the cache cut the asked-for bytes.
  const copy = whole.clone();
  try { await cache.put(keyUrl, whole); } catch (_) { /* fall through to the manual cut */ }
  hit = await lookup();
  if (hit) { if (copy.body) await copy.body.cancel(); return fromCache(hit); }
  return manualCut(copy, range, headers, asHead);
}

// The first range answered straight from the file is capped, so a large "bytes=0-N" still uses the cache.
const FIRST_PART_MAX = 2 * 1024 * 1024;

async function readFirst(stream, n) {
  const reader = stream.getReader();
  const out = new Uint8Array(n);
  let got = 0;
  while (got < n) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = Math.min(value.byteLength, n - got);
    out.set(value.subarray(0, take), got);
    got += take;
  }
  reader.cancel().catch(() => {});
  return got === n ? out : out.subarray(0, got);
}

async function manualCut(resp, range, headers, asHead) {
  const buf = await resp.arrayBuffer();
  const r = parseRange(range, buf.byteLength);
  if (r === "bad") return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${buf.byteLength}` } });
  if (!r) return asHead(new Response(buf, { status: 200, headers }));
  const part = new Headers(headers);
  part.set("Content-Range", `bytes ${r.start}-${r.end}/${buf.byteLength}`);
  part.set("Content-Length", String(r.end - r.start + 1));
  return asHead(new Response(buf.slice(r.start, r.end + 1), { status: 206, headers: part }));
}
