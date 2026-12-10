// media-health-alert — emails the owner when real visitors got frozen videos or missing photos.
//
// Why (2026-12-10): the frozen cosmonaut banner and blank headshots were only found because the
// owner tested in an Apple Store. Real visitors now send one anonymous report per homepage landing
// (media-health). Once a day this looks at the last 24 hours and emails if visitors had problems:
// at least MIN_VISITS reports, at least MIN_PROBLEMS problem visits, and at least MIN_SHARE (~2%) of them.
// A "problem visit" = the cosmonaut never moved (page visible 8 s+, not blocked by the phone), its
// picture froze, a looping clip sat on screen 8 s without moving, or a photo failed to load. On a slow line the
// clips and banner keep their still on purpose until they can play smoothly, so those waits are listed, not counted.
// Also deletes reports older than 90 days.
//
// pg_cron 13:05 UTC (8:05am ET): POST { secret }  — verify_jwt=false, gated by app_secrets.checkin_cron_secret.
// { secret, dry_run: true } returns the numbers without emailing.
// Secrets: RESEND_API_KEY, NOTIFY_FROM_EMAIL; owner = REPORT_TO_EMAIL / CONTACT_TO_EMAIL.
import { createClient } from "npm:@supabase/supabase-js@2";
import { claimSends, releaseSends } from "../_shared/send-guard.ts";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const FROM_EMAIL = Deno.env.get("NOTIFY_FROM_EMAIL") ?? "CastSlate <notifications@castslate.com>";
const TO_EMAIL = Deno.env.get("REPORT_TO_EMAIL") ?? Deno.env.get("CONTACT_TO_EMAIL") ?? "team@castslate.com";
const SITE = "https://www.castslate.com";
const MIN_VISITS = 20;
const MIN_PROBLEMS = 3;
const MIN_SHARE = 0.02;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const NAMES: Record<string, string> = { safari: "Safari", chrome: "Chrome", firefox: "Firefox", edge: "Edge", samsung: "Samsung Internet", opera: "Opera", other: "Other browser" };

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let body: any = {};
  try { body = await req.json(); } catch (_) { return json({ error: "Bad request" }, 400); }

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: sec } = await admin.from("app_secrets").select("value").eq("key", "checkin_cron_secret").maybeSingle();
  if (!sec?.value || body?.secret !== sec.value) return json({ error: "Unauthorized" }, 401);

  // Housekeeping: keep 90 days.
  await admin.from("media_health").delete().lt("created_at", new Date(Date.now() - 90 * 86400000).toISOString());

  const since = new Date(Date.now() - 86400000).toISOString();
  const { data: s, error } = await admin.rpc("media_health_summary", { p_since: since });
  if (error) return json({ error: error.message }, 500);
  const visits = Number(s?.visits || 0), problems = Number(s?.problem_visits || 0);
  const alarm = visits >= MIN_VISITS && problems >= MIN_PROBLEMS && problems / visits >= MIN_SHARE;
  if (body?.dry_run === true) return json({ ok: true, dry_run: true, visits, problems, alarm, summary: s });
  if (!alarm) return json({ ok: true, visits, problems, alarm: false });

  const today = new Date().toISOString().slice(0, 10);
  const claimed = await claimSends(admin, "media_health_alert", [TO_EMAIL], "20 hours", today);
  if (claimed === null) return json({ error: "send guard unavailable" }, 503);
  if (!claimed.has(TO_EMAIL.toLowerCase())) return json({ ok: true, skipped: "already_alerted_today" });
  if (!RESEND_API_KEY) { await releaseSends(admin, "media_health_alert", [TO_EMAIL], today); return json({ error: "Email not configured" }, 503); }

  const line = (k: string, n: number) => (n ? `<li style="margin:0 0 4px">${k}: <b>${n}</b> visit${n === 1 ? "" : "s"}</li>` : "");
  const OS: Record<string, string> = { mac: "Mac", ios: "iPhone/iPad", android: "Android", windows: "Windows", linux: "Linux", chromeos: "Chromebook", other: "other" };
  const groups = (s.groups || []).filter((g: any) => g.problem_visits > 0)
    .map((g: any) => `<tr><td style="padding:6px 10px 6px 0">${esc(NAMES[g.browser] || g.browser)} on ${esc(OS[g.os] || g.os)} &middot; ${esc(g.device)}</td><td style="padding:6px 0;text-align:right"><b>${g.problem_visits}</b> of ${g.visits}</td></tr>`).join("");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;background:#F7F5F0;padding:28px 16px">
  <div style="max-width:560px;margin:0 auto;background:#FFFDF8;border:1px solid #E4DCCB;border-radius:12px;padding:26px 28px;color:#241F19">
    <div style="font-size:12px;letter-spacing:.18em;text-transform:uppercase;color:#9A3B2C;font-weight:700;margin-bottom:8px">Media health alarm</div>
    <h1 style="margin:0 0 14px;font-size:20px">${problems} of ${visits} homepage visits (${pct(problems, visits)}%) had a frozen video or missing photo in the last 24 hours</h1>
    <ul style="padding-left:18px;margin:0 0 16px;font-size:14px;line-height:1.5">
      ${line("Cosmonaut banner never started", s.banner_never)}
      ${line("Cosmonaut picture froze", s.banner_frozen)}
      ${line("A looping clip sat still for 8 s+", s.clips_late)}
      ${line("A photo failed to load", s.photos_failed)}
    </ul>
    ${groups ? `<div style="font-weight:700;font-size:14px;margin:0 0 6px">Where</div><table style="border-collapse:collapse;font-size:14px;margin:0 0 18px">${groups}</table>` : ""}
    <p style="font-size:13px;line-height:1.6;color:#6B5F51;margin:0 0 18px">Not counted as problems: phones that refused to start any video (Low Power Mode): ${Number(s.banner_blocked || 0)}; slow-connection visits where a clip kept its still: ${Number(s.slow_wait || 0)}; slow photos (over 5 s): ${Number(s.photos_slow || 0)}.</p>
    <a href="${SITE}/admin" style="display:inline-block;background:#33826A;color:#fff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 20px;border-radius:9px">Open Admin &rarr; Media health</a>
  </div></div>`;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: FROM_EMAIL, to: [TO_EMAIL], subject: `Media health: ${problems} visit${problems === 1 ? "" : "s"} with frozen video or missing photo (${pct(problems, visits)}%)`, html }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out?.id) {
    await releaseSends(admin, "media_health_alert", [TO_EMAIL], today);
    console.error("[media-health-alert] send failed:", res.status, JSON.stringify(out));
    return json({ error: "send failed", status: res.status }, 502);
  }
  return json({ ok: true, id: out.id, visits, problems });
});
