// GET /api/castings-feed on Cloudflare: same answer as api/castings-feed.js (see the reasons there),
// but it reads and writes the cached list through the Worker's own R2 binding (env.MEDIA) instead of
// the S3 API with keys. The stored object is shared with the Vercel version: same key, and the same
// "version" metadata (S3 x-amz-meta-version == R2 customMetadata.version).
//
// No JSON.parse of the ~1 MB list: on the Workers Free plan a request gets 10 ms of CPU, and parsing
// the list alone can use most of it. The text is checked to look like a JSON array instead.
const SUPABASE_URL = "https://mvqhqbjjvgkftninjcby.supabase.co";
const ANON = "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";
const KEY = "feeds/castings.json";

// Keep in step with SELECT in api/castings-feed.js.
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
    headers: { apikey: ANON, Authorization: "Bearer " + ANON, ...(init.headers || {}) },
  });
  if (!r.ok) throw new Error("Supabase " + r.status + ": " + (await r.text()).slice(0, 200));
  return r;
}

export async function castingsFeed(request, env, ctx) {
  try {
    const version = await (await supabase("/rest/v1/rpc/castings_feed_version", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    })).json();
    if (!/^[a-f0-9]{32}$/.test(String(version))) throw new Error("bad version " + String(version).slice(0, 40));

    let body = null;
    let source = "r2";
    const obj = await env.MEDIA.get(KEY);
    if (obj && obj.customMetadata && obj.customMetadata.version === version) body = obj.body;
    else if (obj) await obj.body.cancel();

    if (body == null) {
      source = "supabase";
      const now = new Date().toISOString();
      const q = "/rest/v1/castings?select=" + encodeURIComponent(SELECT) +
        "&status=in.(open,archived)&published=eq.true" +
        "&or=" + encodeURIComponent("(go_live_at.is.null,go_live_at.lte." + now + ")") +
        "&order=featured.desc,created_at.desc";
      const text = await (await supabase(q)).text();
      if (!(text.startsWith("[") && text.trimEnd().endsWith("]"))) throw new Error("castings answer is not a list");
      ctx.waitUntil(env.MEDIA.put(KEY, text, {
        httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" },
        customMetadata: { version },
      }).catch((e) => console.error("[castings-feed] storing on R2 failed:", e.message)));
      body = text;
    }

    return new Response(body, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        // Browsers always ask again; Cloudflare's edge keeps it 60 s (worker/cache.js).
        "Cache-Control": "public, max-age=0, must-revalidate, s-maxage=60",
        "X-Feed-Source": source,
        "X-Feed-Version": version,
      },
    });
  } catch (e) {
    console.error("[castings-feed]", e.message);
    return new Response(JSON.stringify({ error: "feed unavailable" }), {
      status: 502, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
}
