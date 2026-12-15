// POST /api/storage on Cloudflare: the same door to the file store as api/storage.js, with the same
// rules (copied below; keep both in step), but no R2 secret keys anywhere.
//
// On Vercel, the function signs an R2 upload link with the R2 API keys and the browser uploads straight
// to R2. Here the Worker has the bucket bound directly (env.MEDIA), so it hands out a link to ITSELF:
//   PUT  /api/r2-put?t=<token>   streams the file into R2 (the Worker never holds it in memory)
//   GET  /api/r2-get?t=<token>   reads a private file (booking uploads, verification documents)
// The token is signed with STORAGE_SIGNING_KEY (a Worker secret) and names exactly one file, its type,
// size and cache header, and an expiry. The app (swipecast-full.jsx csStorage) needs no change: it PUTs
// to whatever URL it is given, with the headers it is given.
const SUPABASE_URL = "https://mvqhqbjjvgkftninjcby.supabase.co";
const ANON = "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";
const MEDIA_ORIGIN = "https://media.castslate.com";

const MB = 1024 * 1024;
const PROJECT_MAX = 100 * MB;
const RULES = {
  "headshots":            { write: "owner", del: "owner_or_admin", max: PROJECT_MAX },
  "reels":                { write: "owner", del: "owner_or_admin", max: PROJECT_MAX },
  "talent-media":         { write: "owner", del: "keep", max: 100 * MB,
    types: ["image/jpeg", "image/png", "image/webp", "video/mp4", "video/quicktime", "video/webm"] },
  "casting-media":        { write: "owner", del: "keep", max: PROJECT_MAX },
  "class-media":          { write: "admin", del: "keep", max: 10 * MB,
    types: ["image/jpeg", "image/jpg", "image/png", "image/webp"] },
  "news-media":           { write: "admin", del: "keep", max: 5 * MB, types: ["image/jpeg", "image/png", "image/webp"] },
  "booking-uploads":      { write: "owner", del: "keep", max: 10 * MB, read: "owner_or_admin" },
  "casting-verification": { write: "owner", del: "owner", max: 50 * MB, read: "owner_or_admin" },
};

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});

function cleanPath(p) {
  const s = String(p == null ? "" : p);
  if (!s || s.length > 900) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(s)) return null;
  if (s.startsWith("/") || s.endsWith("/")) return null;
  const parts = s.split("/");
  if (parts.some((x) => x === "" || x === "." || x === "..")) return null;
  return s;
}
const publicUrl = (folder, path) => encodeURI(`${MEDIA_ORIGIN}/${folder}/${path}`);

// ---- signed tokens -------------------------------------------------------------------------------
const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
let _key = null;
async function hmacKey(env) {
  if (!env.STORAGE_SIGNING_KEY) throw new Error("STORAGE_SIGNING_KEY is not set");
  if (!_key) _key = await crypto.subtle.importKey("raw", enc.encode(env.STORAGE_SIGNING_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return _key;
}
async function makeToken(env, payload) {
  const p = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(p));
  return p + "." + b64url(sig);
}
async function readToken(env, t) {
  const [p, s] = String(t || "").split(".");
  if (!p || !s) return null;
  let ok = false;
  try { ok = await crypto.subtle.verify("HMAC", await hmacKey(env), fromB64url(s), enc.encode(p)); } catch (_) { return null; }
  if (!ok) return null;
  let data;
  try { data = JSON.parse(new TextDecoder().decode(fromB64url(p))); } catch (_) { return null; }
  return data && data.exp > Date.now() / 1000 ? data : null;
}

// ---- login and folder rules (same as api/storage.js) ---------------------------------------------
async function getUser(request) {
  const auth = String(request.headers.get("authorization") || "");
  if (!/^Bearer\s+\S+/.test(auth)) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: ANON, Authorization: auth } });
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  return u && u.id ? { id: u.id, auth } : null;
}
async function isAdmin(user) {
  if (user._admin !== undefined) return user._admin;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/is_admin`, {
    method: "POST", headers: { apikey: ANON, Authorization: user.auth, "Content-Type": "application/json" }, body: "{}",
  });
  user._admin = r.ok ? (await r.json().catch(() => false)) === true : false;
  return user._admin;
}
const ownerOf = (path) => { const i = path.indexOf("/"); return i > 0 ? path.slice(0, i) : null; };
async function allowed(kind, user, path) {
  const own = ownerOf(path) === user.id;
  if (kind === "owner") return own;
  if (kind === "admin") return isAdmin(user);
  if (kind === "owner_or_admin") return own || isAdmin(user);
  return false;
}

// POST /api/storage
export async function storageApi(request, env) {
  if (request.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { Allow: "POST", "Content-Type": "application/json", "Cache-Control": "no-store" } });
  let body = null;
  try { body = await request.json(); } catch (_) { body = null; }
  if (!body || typeof body !== "object") return json(400, { error: "Bad request" });
  const { action, bucket } = body;
  const rule = RULES[bucket];
  if (!rule) return json(400, { error: "Unknown bucket" });

  let user;
  try { user = await getUser(request); } catch (_) { return json(503, { error: "Could not check your login. Please try again." }); }
  if (!user) return json(401, { error: "Your session expired. Please log in again." });
  const origin = new URL(request.url).origin;

  try {
    if (action === "upload") {
      const path = cleanPath(body.path);
      if (!path) return json(400, { error: "Bad file path" });
      if (!(await allowed(rule.write, user, path))) return json(403, { error: "You can't upload to this location." });
      const size = Number(body.size);
      if (!Number.isFinite(size) || size < 0) return json(400, { error: "Missing file size" });
      if (size > rule.max) return json(413, { error: `File is too large (limit ${Math.round(rule.max / MB)} MB).` });
      const contentType = String(body.contentType || "application/octet-stream").slice(0, 200);
      if (!/^[\w.+-]+\/[\w.+-]+(\s*;.*)?$/.test(contentType)) return json(400, { error: "Bad file type" });
      if (rule.types && !rule.types.includes(contentType.split(";")[0].trim().toLowerCase())) {
        return json(415, { error: "This file type isn't allowed here." });
      }
      if (!body.upsert && (await env.MEDIA.head(`${bucket}/${path}`))) return json(409, { error: "The resource already exists" });
      const secs = parseInt(body.cacheControl, 10);
      const cacheControl = `max-age=${Number.isFinite(secs) && secs >= 0 ? Math.min(secs, 31536000) : 3600}`;
      const t = await makeToken(env, { op: "put", k: `${bucket}/${path}`, ct: contentType, len: size, cc: cacheControl, exp: Math.floor(Date.now() / 1000) + 900 });
      return json(200, {
        url: `${origin}/api/r2-put?t=${t}`,
        headers: { "Content-Type": contentType, "Cache-Control": cacheControl },
        path, publicUrl: publicUrl(bucket, path),
      });
    }

    if (action === "sign") {
      const path = cleanPath(body.path);
      if (!path) return json(400, { error: "Bad file path" });
      if (!rule.read) return json(200, { signedUrl: publicUrl(bucket, path) });
      if (!(await allowed(rule.read, user, path))) return json(403, { error: "Not allowed" });
      const secs = Math.max(60, Math.min(Number(body.expiresIn) || 3600, 7 * 24 * 3600));
      const t = await makeToken(env, { op: "get", k: `${bucket}/${path}`, exp: Math.floor(Date.now() / 1000) + secs });
      return json(200, { signedUrl: `${origin}/api/r2-get?t=${t}` });
    }

    if (action === "remove") {
      const list = Array.isArray(body.paths) ? body.paths.slice(0, 100).map(cleanPath) : [];
      if (!list.length || list.some((p) => !p)) return json(400, { error: "Bad file path" });
      if (rule.del === "keep") return json(200, { removed: 0 });
      for (const p of list) if (!(await allowed(rule.del, user, p))) return json(403, { error: "Not allowed" });
      await env.MEDIA.delete(list.map((p) => `${bucket}/${p}`));
      return json(200, { removed: list.length });
    }

    return json(400, { error: "Unknown action" });
  } catch (e) {
    console.error("[storage]", action, bucket, e && e.message);
    return json(500, { error: "Storage is unavailable right now. Please try again." });
  }
}

// PUT /api/r2-put?t=...  (the upload link handed out above)
export async function r2Put(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (request.method !== "PUT") return new Response("Method not allowed", { status: 405, headers: { Allow: "PUT" } });
  const tok = await readToken(env, new URL(request.url).searchParams.get("t"));
  if (!tok || tok.op !== "put") return new Response("This upload link has expired. Please try again.", { status: 403 });
  const len = request.headers.get("content-length");
  if (len == null || Number(len) !== Number(tok.len)) return new Response("File size does not match.", { status: 400 });
  const ct = String(request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (ct !== String(tok.ct).split(";")[0].trim().toLowerCase()) return new Response("File type does not match.", { status: 400 });
  try {
    const obj = await env.MEDIA.put(tok.k, request.body, { httpMetadata: { contentType: tok.ct, cacheControl: tok.cc } });
    return new Response(null, { status: 200, headers: { ETag: obj ? obj.httpEtag : "", "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[r2-put]", e && e.message);
    return new Response("Upload failed.", { status: 500 });
  }
}

// GET /api/r2-get?t=...  (private files; supports byte ranges for videos and PDFs)
export async function r2Get(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const tok = await readToken(env, new URL(request.url).searchParams.get("t"));
  if (!tok || tok.op !== "get") return new Response("This link has expired.", { status: 403 });
  const obj = await env.MEDIA.get(tok.k, { range: request.headers, onlyIf: request.headers });
  if (obj === null) return new Response("Not found", { status: 404 });
  const h = new Headers();
  obj.writeHttpMetadata(h);
  h.set("ETag", obj.httpEtag);
  h.set("Accept-Ranges", "bytes");
  h.set("Cache-Control", "private, max-age=300");
  if (!("body" in obj)) return new Response(null, { status: 304, headers: h });
  let status = 200;
  if (obj.range && request.headers.has("range")) {
    const r = obj.range;
    const off = r.suffix != null ? Math.max(0, obj.size - r.suffix) : (r.offset || 0);
    const length = r.suffix != null ? obj.size - off : (r.length != null ? r.length : obj.size - off);
    h.set("Content-Range", `bytes ${off}-${off + length - 1}/${obj.size}`);
    status = 206;
  }
  return new Response(request.method === "HEAD" ? null : obj.body, { status, headers: h });
}
