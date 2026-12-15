// POST /api/storage: the only door to CastSlate's file storage on Cloudflare R2 (see api/_lib/r2.js).
//
// The browser sends its Supabase login token. This function checks it with Supabase, applies the same
// rules the old Supabase Storage policies had, and answers with a short-lived signed link. File bytes
// never pass through here: the browser PUTs them straight to R2.
//
//   { action: "upload", bucket, path, contentType, size, upsert?, cacheControl? }
//        -> { url, headers, publicUrl }     PUT the file to url with exactly these headers
//   { action: "sign", bucket, path, expiresIn? }   (private folders: owner or admin)
//        -> { signedUrl }
//   { action: "remove", bucket, paths: [...] }
//        -> { removed }
//
// Rules copied from the Supabase policies as they stood on 2026-12-15:
//   upload  headshots, reels, talent-media, casting-media, booking-uploads, casting-verification:
//           only into your own folder (<your user id>/...). class-media, news-media: admins only.
//   delete  headshots, reels: owner or admin. casting-verification: owner.
//           Everywhere else Supabase's delete silently did nothing (no read policy), and that is kept
//           on purpose: those calls still succeed but nothing is removed.
//   read    booking-uploads, casting-verification: owner or admin, via a signed link.
const r2 = require("./_lib/r2.js");

const SUPABASE_URL = process.env.SUPABASE_URL || "https://mvqhqbjjvgkftninjcby.supabase.co";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";

const MB = 1024 * 1024;
const PROJECT_MAX = 100 * MB; // Supabase's project-wide limit, kept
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

const send = (res, status, body) => {
  res.setHeader("Cache-Control", "no-store");
  res.status(status).json(body);
};

async function getUser(req) {
  const auth = String(req.headers.authorization || "");
  if (!/^Bearer\s+\S+/.test(auth)) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: auth } });
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  return u && u.id ? { id: u.id, auth } : null;
}

async function isAdmin(user) {
  if (user._admin !== undefined) return user._admin;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/is_admin`, {
    method: "POST", headers: { apikey: SUPABASE_ANON_KEY, Authorization: user.auth, "Content-Type": "application/json" }, body: "{}",
  });
  user._admin = r.ok ? (await r.json().catch(() => false)) === true : false;
  return user._admin;
}

// Supabase's storage.foldername(name)[1]: the first folder of the path.
const ownerOf = (path) => { const i = path.indexOf("/"); return i > 0 ? path.slice(0, i) : null; };

async function allowed(kind, user, path) {
  const own = ownerOf(path) === user.id;
  if (kind === "owner") return own;
  if (kind === "admin") return isAdmin(user);
  if (kind === "owner_or_admin") return own || isAdmin(user);
  return false;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { error: "Method not allowed" }); }
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (_) { body = null; } }
  if (!body || typeof body !== "object") return send(res, 400, { error: "Bad request" });

  const { action, bucket } = body;
  const rule = RULES[bucket];
  if (!rule) return send(res, 400, { error: "Unknown bucket" });

  let user;
  try { user = await getUser(req); } catch (_) { return send(res, 503, { error: "Could not check your login. Please try again." }); }
  if (!user) return send(res, 401, { error: "Your session expired. Please log in again." });

  try {
    if (action === "upload") {
      const path = r2.cleanPath(body.path);
      if (!path) return send(res, 400, { error: "Bad file path" });
      if (!(await allowed(rule.write, user, path))) return send(res, 403, { error: "You can't upload to this location." });
      const size = Number(body.size);
      if (!Number.isFinite(size) || size < 0) return send(res, 400, { error: "Missing file size" });
      if (size > rule.max) return send(res, 413, { error: `File is too large (limit ${Math.round(rule.max / MB)} MB).` });
      const contentType = String(body.contentType || "application/octet-stream").slice(0, 200);
      if (!/^[\w.+-]+\/[\w.+-]+(\s*;.*)?$/.test(contentType)) return send(res, 400, { error: "Bad file type" });
      if (rule.types && !rule.types.includes(contentType.split(";")[0].trim().toLowerCase())) {
        return send(res, 415, { error: "This file type isn't allowed here." });
      }
      // Supabase refused to overwrite unless upsert was asked for. Keep that.
      if (!body.upsert && (await r2.exists(bucket, path))) return send(res, 409, { error: "The resource already exists" });
      const secs = parseInt(body.cacheControl, 10);
      const cacheControl = `max-age=${Number.isFinite(secs) && secs >= 0 ? Math.min(secs, 31536000) : 3600}`;
      const signed = await r2.presignPut(bucket, path, { contentType, size, cacheControl });
      return send(res, 200, { ...signed, path, publicUrl: r2.publicUrl(bucket, path) });
    }

    if (action === "sign") {
      const path = r2.cleanPath(body.path);
      if (!path) return send(res, 400, { error: "Bad file path" });
      if (!rule.read) return send(res, 200, { signedUrl: r2.publicUrl(bucket, path) }); // public folder
      if (!(await allowed(rule.read, user, path))) return send(res, 403, { error: "Not allowed" });
      return send(res, 200, { signedUrl: await r2.presignGet(bucket, path, body.expiresIn) });
    }

    if (action === "remove") {
      const list = Array.isArray(body.paths) ? body.paths.slice(0, 100).map(r2.cleanPath) : [];
      if (!list.length || list.some((p) => !p)) return send(res, 400, { error: "Bad file path" });
      if (rule.del === "keep") return send(res, 200, { removed: 0 });
      for (const p of list) if (!(await allowed(rule.del, user, p))) return send(res, 403, { error: "Not allowed" });
      return send(res, 200, { removed: await r2.remove(bucket, list) });
    }

    return send(res, 400, { error: "Unknown action" });
  } catch (e) {
    console.error("[storage]", action, bucket, e && e.message);
    return send(res, 500, { error: "Storage is unavailable right now. Please try again." });
  }
};
