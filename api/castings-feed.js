// GET /api/castings-feed: the public castings list for Browse and the landing slider (2026-12-15).
//
// Why: Supabase's Free plan allows 5 GB of egress a month. Every visitor pulling the full list
// (~0.7 MB) straight from Supabase was about three quarters of CastSlate's egress.
//
// How: ask Supabase for castings_feed_version() (34 bytes; it changes when a casting or role
// changes, a casting goes live, and every hour). The last built list is kept on R2 at
// feeds/castings.json, tagged with its version. Same version: serve it from R2 (no Supabase cost).
// New version: pull the list from Supabase once, store it, serve it. Vercel's CDN keeps each answer
// for 60 s, so Supabase sees one tiny version call a minute plus one full pull per version.
//
// Read with the public anon key, so the list is exactly what any visitor could read directly.
// The app falls back to querying Supabase itself if this fails (swipecast-full.jsx csCastingsFeed).
const { PutObjectCommand, GetObjectCommand } = require("./_vendor/aws-s3.cjs");
const r2 = require("./_lib/r2.js");

const SUPABASE_URL = process.env.SUPABASE_URL || "https://mvqhqbjjvgkftninjcby.supabase.co";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";
const KEY = "feeds/castings.json";

// Columns used by Browse (SearchPage) and the landing slider (FeaturedCastingsSlider), together.
const SELECT = [
  "id,slug,cd_id,title,type,prod,tagline,synopsis,location,pay,deadline,status,created_at,expires_at,go_live_at",
  "union_status,featured,casting_image_url,casting_image_path,casting_images,casting_website_url,is_admin_created",
  "admin_verified,shoot_start,shoot_end,shoot_location,schedule_note,crew_credits,talent_scope,creator_path,audition_mode",
  "roles(id,name,description,gender,age_range,ethnicity,pay,role_type,rate_amount,rate_unit,est_days,required_media,prescreen)",
  "profiles:cd_id(display_name,company_name,headshot_url,verified,identity_verified,background_check_status,can_post_castings,verification_status)",
].join(",");

async function supabase(path, init = {}) {
  const r = await fetch(SUPABASE_URL + path, {
    ...init,
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: "Bearer " + SUPABASE_ANON_KEY, ...(init.headers || {}) },
  });
  if (!r.ok) throw new Error("Supabase " + r.status + ": " + (await r.text()).slice(0, 200));
  return r;
}

module.exports = async (req, res) => {
  try {
    const version = await (await supabase("/rest/v1/rpc/castings_feed_version", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    })).json();
    if (!/^[a-f0-9]{32}$/.test(String(version))) throw new Error("bad version " + String(version).slice(0, 40));

    let body = null;
    let source = "r2";
    try {
      const got = await r2.client().send(new GetObjectCommand({ Bucket: r2.BUCKET, Key: KEY }));
      if (got.Metadata && got.Metadata.version === version) body = await got.Body.transformToString();
    } catch (_) { /* not stored yet, or R2 unreachable: pull from Supabase below */ }

    if (body == null) {
      source = "supabase";
      const now = new Date().toISOString();
      const q = "/rest/v1/castings?select=" + encodeURIComponent(SELECT) +
        "&status=in.(open,archived)&published=eq.true" +
        "&or=" + encodeURIComponent("(go_live_at.is.null,go_live_at.lte." + now + ")") +
        "&order=featured.desc,created_at.desc";
      body = await (await supabase(q)).text();
      if (!Array.isArray(JSON.parse(body))) throw new Error("castings answer is not a list");
      try {
        await r2.client().send(new PutObjectCommand({
          Bucket: r2.BUCKET, Key: KEY, Body: body, ContentType: "application/json; charset=utf-8",
          CacheControl: "no-store", Metadata: { version },
        }));
      } catch (e) { console.error("[castings-feed] storing on R2 failed:", e.message); }
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    res.setHeader("Vercel-CDN-Cache-Control", "max-age=60, stale-while-revalidate=300");
    res.setHeader("X-Feed-Source", source);
    res.setHeader("X-Feed-Version", version);
    res.end(body);
  } catch (e) {
    console.error("[castings-feed]", e.message);
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify({ error: "feed unavailable" }));
  }
};
