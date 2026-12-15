#!/usr/bin/env node
// Copies every file from Supabase Storage to Cloudflare R2, then checks the result bucket by bucket.
//
//   node tools/r2/copy.mjs                 copy what's missing, then verify (safe to re-run any time)
//   node tools/r2/copy.mjs --verify-only   only compare Supabase and R2
//   node tools/r2/copy.mjs --dry-run       list what would be copied, copy nothing
//   node tools/r2/copy.mjs --bucket=reels  one bucket only
//
// Layout: Supabase <bucket>/<path>  ->  R2 castslate-media/<bucket>/<path>  (path unchanged).
// Each file keeps its content type and cache-control. A file already on R2 with the same size is
// skipped, so a second run copies only what is new (for example uploads made during the switch-over).
// Nothing is ever deleted, on either side.
//
// Reads keys from swipecast claude/.env.local (git-ignored, never deployed):
//   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, SUPABASE_SERVICE_ROLE_KEY  (R2_ACCOUNT_ID / R2_BUCKET optional)
// The service-role key is needed to list buckets and to read the private booking-uploads files.
// Writes a report to tools/r2/reports/ (git-ignored). Exit code 1 if anything does not match.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const require = createRequire(import.meta.url);
const { S3Client, PutObjectCommand, HeadObjectCommand, ListObjectsV2Command } = require(path.join(ROOT, "api/_vendor/aws-s3.cjs"));

// ── settings ──
const env = {};
try {
  for (const line of fs.readFileSync(path.join(ROOT, ".env.local"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch (_) { /* fall back to the shell environment */ }
const get = (k) => process.env[k] || env[k] || "";
const SUPABASE_URL = "https://mvqhqbjjvgkftninjcby.supabase.co";
const SERVICE_KEY = get("SUPABASE_SERVICE_ROLE_KEY");
const ACCOUNT_ID = get("R2_ACCOUNT_ID") || "97d0d3766d32ac099d7f5c45d7c4fc6f";
const R2_BUCKET = get("R2_BUCKET") || "castslate-media";
const missing = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "SUPABASE_SERVICE_ROLE_KEY"].filter((k) => !get(k));
if (missing.length) {
  console.error(`Missing in .env.local: ${missing.join(", ")}\nFill them in with a text editor (never paste keys into chat), then run again.`);
  process.exit(2);
}

const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const VERIFY_ONLY = args.includes("--verify-only");
const ONLY = (args.find((a) => a.startsWith("--bucket=")) || "").split("=")[1];
const BUCKETS = ["headshots", "reels", "talent-media", "casting-media", "class-media", "news-media",
  "booking-uploads", "casting-verification"].filter((b) => !ONLY || b === ONLY);
const CONCURRENCY = 6;

const r2 = new S3Client({
  region: "auto", endpoint: `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`, forcePathStyle: true,
  requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  credentials: { accessKeyId: get("R2_ACCESS_KEY_ID"), secretAccessKey: get("R2_SECRET_ACCESS_KEY") },
});
const sbHeaders = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };

// ── helpers ──
const fmt = (n) => n.toLocaleString("en-US");
const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function retry(fn, label, tries = 4) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= tries) throw new Error(`${label}: ${e.message || e}`);
      await sleep(1000 * i * i);
    }
  }
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const it = items[i++]; await fn(it); }
  }));
}

// Every file in one Supabase bucket: [{ path, size, type, cache }]. Folders are walked recursively.
async function listSupabase(bucket) {
  const out = [];
  async function walk(prefix) {
    for (let offset = 0; ; offset += 1000) {
      const items = await retry(async () => {
        const r = await fetch(`${SUPABASE_URL}/storage/v1/object/list/${bucket}`, {
          method: "POST", headers: { ...sbHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: "name", order: "asc" } }),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
        return r.json();
      }, `list ${bucket}/${prefix}`);
      for (const it of items) {
        const full = prefix ? `${prefix}/${it.name}` : it.name;
        if (it.id === null) await walk(full); // a folder
        else out.push({
          path: full, size: Number(it.metadata?.size ?? 0),
          type: it.metadata?.mimetype || "application/octet-stream", cache: it.metadata?.cacheControl || "max-age=3600",
        });
      }
      if (items.length < 1000) break;
    }
  }
  await walk("");
  return out;
}

// Every object under <bucket>/ on R2: Map(path -> size).
async function listR2(bucket) {
  const out = new Map();
  let token;
  do {
    const r = await retry(() => r2.send(new ListObjectsV2Command({
      Bucket: R2_BUCKET, Prefix: `${bucket}/`, ContinuationToken: token, MaxKeys: 1000,
    })), `list R2 ${bucket}`);
    for (const o of r.Contents || []) out.set(o.Key.slice(bucket.length + 1), Number(o.Size));
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return out;
}

async function copyOne(bucket, f) {
  await retry(async () => {
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/authenticated/${bucket}/${encPath(f.path)}`, { headers: sbHeaders });
    if (!r.ok) throw new Error(`download HTTP ${r.status}`);
    const body = Buffer.from(await r.arrayBuffer());
    if (body.length !== f.size) throw new Error(`downloaded ${body.length} bytes, expected ${f.size}`);
    await r2.send(new PutObjectCommand({
      Bucket: R2_BUCKET, Key: `${bucket}/${f.path}`, Body: body, ContentLength: body.length,
      ContentType: f.type, CacheControl: f.cache,
    }));
  }, `copy ${bucket}/${f.path}`);
}

// ── run ──
const started = Date.now();
const report = [];
const log = (s = "") => { console.log(s); report.push(s); };
log(`R2 copy ${new Date().toISOString()}  ${DRY ? "(dry run)" : VERIFY_ONLY ? "(verify only)" : ""}`);
log(`Supabase project mvqhqbjjvgkftninjcby  ->  R2 bucket ${R2_BUCKET}`);
log("");

let allOk = true;
const rows = [];
for (const bucket of BUCKETS) {
  const src = await listSupabase(bucket);
  const srcBytes = src.reduce((a, f) => a + f.size, 0);
  let dst = await listR2(bucket);
  const todo = src.filter((f) => dst.get(f.path) !== f.size);
  log(`${bucket}: ${fmt(src.length)} files, ${fmt(srcBytes)} bytes on Supabase; ${fmt(todo.length)} to copy`);

  if (!VERIFY_ONLY && !DRY && todo.length) {
    let done = 0, failed = 0, bytes = 0;
    const errs = [];
    await pool(todo, CONCURRENCY, async (f) => {
      try { await copyOne(bucket, f); bytes += f.size; } catch (e) { failed++; errs.push(e.message); }
      done++;
      if (done % 25 === 0 || done === todo.length) {
        process.stdout.write(`\r  ${bucket}: ${done}/${todo.length} copied (${(bytes / 1048576).toFixed(0)} MB)${failed ? `, ${failed} failed` : ""}   `);
      }
    });
    process.stdout.write("\n");
    for (const e of errs.slice(0, 20)) log(`  FAILED ${e}`);
    dst = await listR2(bucket);
  } else if (DRY && todo.length) {
    for (const f of todo.slice(0, 15)) log(`  would copy ${f.path} (${fmt(f.size)} bytes, ${f.type})`);
    if (todo.length > 15) log(`  ... and ${todo.length - 15} more`);
  }

  // Verify: every Supabase file is on R2 with the same size, and the content type matches.
  let present = 0, presentBytes = 0, wrongType = 0;
  const missingNow = [];
  for (const f of src) {
    if (dst.get(f.path) === f.size) { present++; presentBytes += f.size; } else missingNow.push(f.path);
  }
  if (!DRY) {
    await pool(src.filter((f) => dst.get(f.path) === f.size), 16, async (f) => {
      const h = await retry(() => r2.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: `${bucket}/${f.path}` })), `head ${f.path}`);
      if ((h.ContentType || "") !== f.type) { wrongType++; if (wrongType <= 5) log(`  content type differs: ${f.path} (${h.ContentType} vs ${f.type})`); }
    });
  }
  const srcSet = new Set(src.map((f) => f.path));
  const extra = [...dst.keys()].filter((p) => !srcSet.has(p)).length; // files only on R2 (uploads made after the switch)
  const ok = missingNow.length === 0 && wrongType === 0 && presentBytes === srcBytes;
  if (!DRY && !ok) allOk = false;
  for (const p of missingNow.slice(0, 10)) log(`  missing on R2: ${p}`);
  rows.push({ bucket, srcN: src.length, srcB: srcBytes, dstN: present, dstB: presentBytes, wrongType, extra, ok });
}

log("");
log("bucket                 supabase files   supabase bytes   on R2 files      on R2 bytes   type ok   R2-only   result");
for (const r of rows) {
  log(`${r.bucket.padEnd(22)} ${fmt(r.srcN).padStart(14)} ${fmt(r.srcB).padStart(16)} ${fmt(r.dstN).padStart(13)} ${fmt(r.dstB).padStart(16)}   ${String(r.wrongType === 0 ? "yes" : r.wrongType + " no").padStart(7)} ${String(r.extra).padStart(9)}   ${DRY ? "-" : r.ok ? "MATCH" : "DIFFERENT"}`);
}
const t = rows.reduce((a, r) => ({ n: a.n + r.srcN, b: a.b + r.srcB, dn: a.dn + r.dstN, db: a.db + r.dstB }), { n: 0, b: 0, dn: 0, db: 0 });
log(`${"TOTAL".padEnd(22)} ${fmt(t.n).padStart(14)} ${fmt(t.b).padStart(16)} ${fmt(t.dn).padStart(13)} ${fmt(t.db).padStart(16)}`);
log("");
log(DRY ? "Dry run: nothing copied." : allOk ? "ALL BUCKETS MATCH." : "SOMETHING DOES NOT MATCH: see above. Re-run to retry missing files.");
log(`Took ${Math.round((Date.now() - started) / 1000)}s.`);

const dir = path.join(HERE, "reports");
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `copy-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`);
fs.writeFileSync(file, report.join("\n") + "\n");
console.log(`Report: ${path.relative(ROOT, file)}`);
process.exit(DRY || allOk ? 0 : 1);
