// media-health — Supabase Edge Function (2026-12-10)
// Public beacon, like track-view. Each real visitor who lands on the homepage sends ONE anonymous
// report ~20 s in (or when they leave): did the cosmonaut banner start, did it freeze, did the looping
// clips start, how long the photos took. Stored in public.media_health; read in Admin > Media health
// and by the daily media-health-alert email. No names or emails; fields are clamped; bots skipped.
// verify_jwt=false (navigator.sendBeacon cannot send auth headers).
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const BOT = /(bot|crawl|spider|slurp|headless|phantom|python|curl|wget|axios|go-http|java\/|libwww|monitor|pingdom|uptime|lighthouse|gtmetrix|facebookexternalhit|embedly|scrape|semrush|ahrefs|dataprovider|vercel)/i;

const int = (v: unknown, max = 600000) =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(Math.round(v), max)) : null;
const bool = (v: unknown) => (v === true ? true : v === false ? false : null);
const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : null);
const one = (v: unknown, list: string[]) => (typeof v === "string" && list.includes(v) ? v : "other");

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return new Response("ok", { headers: cors });
  try {
    const ua = req.headers.get("user-agent") ?? "";
    if (!ua || BOT.test(ua)) return new Response("ok", { headers: cors });
    const text = await req.text();
    if (text.length > 4000) return new Response("ok", { headers: cors });
    const b = JSON.parse(text || "{}");
    const banner = str(b.banner_file, 80);
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    await sb.from("media_health").insert({
      session_id: str(b.session_id, 60),
      build: str(b.build, 30),
      browser: one(b.browser, ["safari", "chrome", "firefox", "edge", "samsung", "opera"]),
      os: one(b.os, ["mac", "ios", "android", "windows", "linux", "chromeos"]),
      device: one(b.device, ["phone", "tablet", "desktop"]),
      vw: int(b.vw, 10000), vh: int(b.vh, 10000),
      dpr: typeof b.dpr === "number" && Number.isFinite(b.dpr) ? Math.max(0, Math.min(b.dpr, 8)) : null,
      conn: str(b.conn, 12),
      save_data: bool(b.save_data),
      reduced_motion: bool(b.reduced_motion),
      first_visit: bool(b.first_visit),
      sw: bool(b.sw),
      banner_file: banner && /^[\w.-]+\.mp4$/.test(banner) ? banner : null,
      banner_start_ms: int(b.banner_start_ms),
      banner_stalls: int(b.banner_stalls, 1000),
      banner_frozen: bool(b.banner_frozen),
      banner_blocked: bool(b.banner_blocked),
      banner_lite: bool(b.banner_lite),
      clips_seen: int(b.clips_seen, 500), clips_started: int(b.clips_started, 500), clips_late: int(b.clips_late, 500),
      photos_seen: int(b.photos_seen, 2000), photos_slow: int(b.photos_slow, 2000), photos_failed: int(b.photos_failed, 2000),
      photo_max_ms: int(b.photo_max_ms),
      visible_ms: int(b.visible_ms),
      slow_line: bool(b.slow_line),
      light: bool(b.light),
      banner_seen_ms: int(b.banner_seen_ms),
      banner_freezes: int(b.banner_freezes, 1000),
      // 2026-12-24: ms the visitor looked at a still cosmonaut after they could first see it (0 = already moving).
      banner_wait_ms: int(b.banner_wait_ms),
      user_agent: ua.slice(0, 300),
    });
  } catch (_) { /* never block the visitor */ }
  return new Response("ok", { headers: cors });
});
