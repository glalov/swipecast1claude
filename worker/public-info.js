// GET /api/public-info?part=core|events on Cloudflare (2026-12-21): one saved copy of the public things
// every visitor's page needs, so 1,000 visits cost Supabase a handful of requests, not thousands.
//   core    the public on/off settings, active classes + their time slots, newest news, newest blog posts
//   events  published film events from this month on (bigger, so only pages that show events ask for it)
//
// Why: these were about 40% of all database requests (the homepage alone asked for the same settings
// row 4-5 times), on Supabase's small free server.
//
// Read with the public anon key: only what any visitor could read directly. Cloudflare's edge keeps an
// answer 60 s (cache.js). A copy also goes to R2 every 10 minutes at most; if Supabase is slow or down,
// that last good copy is served instead. The app asks Supabase itself if this fails (csPublic).
//
// The parts are joined as text, not parsed: the Workers Free plan gives a request 10 ms of CPU.
const SUPABASE_URL = "https://mvqhqbjjvgkftninjcby.supabase.co";
const ANON = "sb_publishable_J8nl68IlCex_G9sjNQX1kQ_vsb7AzNc";
const COPY_EVERY_MS = 10 * 60 * 1000;

const monthStart = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }).slice(0, 7) + "-01";

const PARTS = {
  core: () => ({
    settings: ["site_settings?id=eq.1&select=news_section_enabled,tagline_under_marquee,classes_section_enabled,castoria_enabled,dashboard_cards_v2_enabled,events_card_art", true],
    classes: ["classes?select=*&active=eq.true&is_visible=neq.false"],
    slots: ["class_time_slots?select=*&active=eq.true&order=day_of_week"],
    news: ["news_articles?select=slug,headline,excerpt,category,image_url,source_name,source_url,original_headline,original_image_url,written_at&published=eq.true&status=eq.published&order=written_at.desc&limit=40"],
    blog: ["blog_posts?select=slug,title,category,published_at,image&status=eq.published&order=sort_at.desc&limit=2"],
  }),
  events: () => ({
    events: ["film_events?select=id,title,kicker,why,starts_on,ends_on,when_lines,url,image_url,art_style,marquee_word,palette,city,category,art,featured_rank&status=eq.published&ends_on=gte." + monthStart() + "&order=starts_on.asc&limit=300"],
  }),
};

export async function rest(path, single) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    headers: { apikey: ANON, Authorization: "Bearer " + ANON, ...(single ? { Accept: "application/vnd.pgrst.object+json" } : {}) },
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error("Supabase " + r.status + ": " + (await r.text()).slice(0, 200));
  const t = (await r.text()).trim();
  const ok = single ? t.startsWith("{") && t.endsWith("}") : t.startsWith("[") && t.endsWith("]");
  if (!ok) throw new Error("unexpected answer for " + path.split("?")[0]);
  return t;
}

const answer = (body, source, seconds) => new Response(body, {
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=0, must-revalidate, s-maxage=" + seconds,
    "X-Info-Source": source,
  },
});

export async function publicInfo(request, env, ctx) {
  const part = new URL(request.url).searchParams.get("part") || "core";
  if (!Object.hasOwn(PARTS, part)) {
    return new Response('{"error":"unknown part"}', {
      status: 400, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  const key = "feeds/public-" + part + ".json";
  try {
    const q = Object.entries(PARTS[part]());
    const texts = await Promise.all(q.map(([, [path, single]]) => rest(path, single)));
    const body = "{" + q.map(([name], i) => JSON.stringify(name) + ":" + texts[i]).join(",") + "}";
    ctx.waitUntil((async () => {
      const old = await env.MEDIA.head(key);
      if (old && Date.now() - old.uploaded.getTime() < COPY_EVERY_MS) return;
      await env.MEDIA.put(key, body, { httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" } });
    })().catch((e) => console.error("[public-info] saving the copy failed:", e.message)));
    return answer(body, "supabase", 60);
  } catch (e) {
    console.error("[public-info]", part, e.message);
    const obj = await env.MEDIA.get(key).catch(() => null);
    if (obj) return answer(obj.body, "saved-copy", 20);
    return new Response('{"error":"unavailable"}', {
      status: 502, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
}
