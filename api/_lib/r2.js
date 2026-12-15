// CastSlate file storage on Cloudflare R2 (moved from Supabase Storage, 2026-12).
//
// One R2 bucket (R2_BUCKET, "castslate-media") holds every file. Each old Supabase bucket is a
// top-level folder, and the old object path is kept exactly:
//   Supabase  headshots/<uid>/123.jpg   ->   R2 key  headshots/<uid>/123.jpg
// Public files are served from https://media.castslate.com/<bucket>/<path>.
// The private folders (booking-uploads, casting-verification) are blocked on that domain by a
// Cloudflare rule and are only readable through short-lived signed links from api/storage.js.
//
// The secret key lives only in Vercel's environment (R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY).
// Browsers never see it: they get a presigned PUT URL that allows one upload of one file.
const {
  S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectsCommand, getSignedUrl,
} = require("../_vendor/aws-s3.cjs");

const ACCOUNT_ID = process.env.R2_ACCOUNT_ID || "97d0d3766d32ac099d7f5c45d7c4fc6f";
const BUCKET = process.env.R2_BUCKET || "castslate-media";
const MEDIA_ORIGIN = (process.env.R2_PUBLIC_URL || "https://media.castslate.com").replace(/\/+$/, "");

// The old Supabase buckets, now folders. Anything else is refused.
const FOLDERS = ["headshots", "reels", "talent-media", "casting-media", "class-media", "news-media",
  "booking-uploads", "casting-verification"];
const PRIVATE = new Set(["booking-uploads", "casting-verification"]);

let _client = null;
function client() {
  if (_client) return _client;
  if (!process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY) {
    throw new Error("R2 keys are not set (R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)");
  }
  _client = new S3Client({
    region: "auto",
    endpoint: `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    // AWS SDK 3.729+ adds CRC32 checksums by default. R2 rejects them on presigned uploads
    // (the checksum would be of an empty body), so only send them when an API requires it.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY },
  });
  return _client;
}

// A path inside a folder, as the app has always written it: "<uid>/123.jpg". No leading slash,
// no "..", no empty segments, no control characters.
function cleanPath(p) {
  const s = String(p == null ? "" : p);
  if (!s || s.length > 900) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(s)) return null;
  if (s.startsWith("/") || s.endsWith("/")) return null;
  const parts = s.split("/");
  if (parts.some((x) => x === "" || x === "." || x === "..")) return null;
  return s;
}

const key = (folder, path) => `${folder}/${path}`;

// Same encoding Supabase used for getPublicUrl (encodeURI), so stored links keep their exact form.
const publicUrl = (folder, path) => encodeURI(`${MEDIA_ORIGIN}/${folder}/${path}`);

// Turns any of our file links (new media.castslate.com, or an old Supabase public link) back into
// { folder, path }. Returns null for anything else.
const SUPABASE_PUBLIC = "https://mvqhqbjjvgkftninjcby.supabase.co/storage/v1/object/public/";
function parseUrl(url) {
  const u = String(url || "").trim().split("?")[0].split("#")[0];
  let rest = null;
  if (u.startsWith(MEDIA_ORIGIN + "/")) rest = u.slice(MEDIA_ORIGIN.length + 1);
  else if (u.startsWith(SUPABASE_PUBLIC)) rest = u.slice(SUPABASE_PUBLIC.length);
  if (!rest) return null;
  let decoded;
  try { decoded = decodeURI(rest); } catch (_) { return null; }
  const i = decoded.indexOf("/");
  if (i < 1) return null;
  const folder = decoded.slice(0, i);
  const path = cleanPath(decoded.slice(i + 1));
  return FOLDERS.includes(folder) && path ? { folder, path } : null;
}

// One-time upload link. Content-Type, Content-Length and Cache-Control are part of the signature,
// so the browser must send exactly the type and size it declared.
async function presignPut(folder, path, { contentType, size, cacheControl, expiresIn = 900 }) {
  const cmd = new PutObjectCommand({
    Bucket: BUCKET, Key: key(folder, path), ContentType: contentType, ContentLength: size, CacheControl: cacheControl,
  });
  const url = await getSignedUrl(client(), cmd, {
    expiresIn, signableHeaders: new Set(["content-type", "content-length", "cache-control"]),
  });
  return { url, headers: { "Content-Type": contentType, "Cache-Control": cacheControl } };
}

// Short-lived read link (private folders). Goes to the R2 API host, not media.castslate.com,
// so the Cloudflare rule that blocks private folders on the public domain does not apply.
async function presignGet(folder, path, expiresIn = 3600) {
  const cmd = new GetObjectCommand({ Bucket: BUCKET, Key: key(folder, path) });
  return getSignedUrl(client(), cmd, { expiresIn: Math.max(60, Math.min(Number(expiresIn) || 3600, 7 * 24 * 3600)) });
}

async function exists(folder, path) {
  try {
    await client().send(new HeadObjectCommand({ Bucket: BUCKET, Key: key(folder, path) }));
    return true;
  } catch (e) {
    const code = e && (e.$metadata && e.$metadata.httpStatusCode);
    if (code === 404 || (e && (e.name === "NotFound" || e.name === "NoSuchKey"))) return false;
    throw e;
  }
}

async function remove(folder, paths) {
  if (!paths.length) return 0;
  const out = await client().send(new DeleteObjectsCommand({
    Bucket: BUCKET, Delete: { Objects: paths.map((p) => ({ Key: key(folder, p) })), Quiet: true },
  }));
  if (out.Errors && out.Errors.length) throw new Error("R2 delete failed: " + out.Errors[0].Message);
  return paths.length;
}

module.exports = {
  BUCKET, MEDIA_ORIGIN, FOLDERS, PRIVATE, client, cleanPath, key, publicUrl, parseUrl,
  presignPut, presignGet, exists, remove,
};
