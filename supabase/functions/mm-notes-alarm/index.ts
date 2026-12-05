// mm-notes-alarm — emails the owner when a Manager Mode note is due and still unwritten.
//
// Why (2026-12-05): the scheduled Claude task that writes the notes stopped starting
// (desktop app "start_failed") and nobody noticed for 10 days; 15 Premium members missed
// their note day. Notes go out only once written, so an unwritten note = a silent miss.
//
// pg_cron:  12:55 UTC  weekly-checkin-run {action:"prepare"}  (fills the queue even if
//                       the writer task never runs, so this alarm can see the gap)
//           13:00 UTC  this function  (8am ET, ~4h before the 17:00 UTC send window)
// It emails only if some draft with status 'to_write' has send_on <= tomorrow (UTC).
// At most one alarm per day (send guard, ref = today's date).
//
// POST { secret }  — verify_jwt=false, gated by app_secrets.checkin_cron_secret.
// Secrets: RESEND_API_KEY, NOTIFY_FROM_EMAIL; owner = REPORT_TO_EMAIL / CONTACT_TO_EMAIL.
import { createClient } from "npm:@supabase/supabase-js@2";
import { claimSends, releaseSends } from "../_shared/send-guard.ts";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const FROM_EMAIL = Deno.env.get("NOTIFY_FROM_EMAIL") ?? "CastSlate <notifications@castslate.com>";
const TO_EMAIL = Deno.env.get("REPORT_TO_EMAIL") ?? Deno.env.get("CONTACT_TO_EMAIL") ?? "team@castslate.com";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let body: any = {};
  try { body = await req.json(); } catch (_) { return json({ error: "Bad request" }, 400); }

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: sec } = await admin.from("app_secrets").select("value").eq("key", "checkin_cron_secret").maybeSingle();
  if (!sec?.value || body?.secret !== sec.value) return json({ error: "Unauthorized" }, 401);

  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const { data: rows, error } = await admin.from("manager_note_drafts")
    .select("id,talent_id,send_on").eq("status", "to_write").lte("send_on", tomorrow).order("send_on");
  if (error) return json({ error: error.message }, 500);
  if (!rows?.length) return json({ ok: true, unwritten: 0 });

  const ids = [...new Set(rows.map((r) => r.talent_id))];
  const { data: people } = await admin.from("profiles").select("id,display_name").in("id", ids);
  const name = new Map((people ?? []).map((p: any) => [p.id, p.display_name || "(no name)"]));
  const late = rows.filter((r) => r.send_on <= today);
  const soon = rows.filter((r) => r.send_on > today);

  if (body?.dry_run === true) return json({ ok: true, dry_run: true, late: late.length, tomorrow: soon.length });

  const claimed = await claimSends(admin, "mm_notes_alarm", [TO_EMAIL], "20 hours", today);
  if (claimed === null) return json({ error: "send guard unavailable" }, 503);
  if (!claimed.has(TO_EMAIL.toLowerCase())) return json({ ok: true, skipped: "already_alerted_today" });
  if (!RESEND_API_KEY) { await releaseSends(admin, "mm_notes_alarm", [TO_EMAIL], today); return json({ error: "Email not configured" }, 503); }

  const li = (r: any) => `<li style="margin:0 0 4px">${esc(name.get(r.talent_id))} &middot; due ${esc(r.send_on)}</li>`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;background:#F7F5F0;padding:28px 16px">
  <div style="max-width:560px;margin:0 auto;background:#FFFDF8;border:1px solid #E4DCCB;border-radius:12px;padding:26px 28px;color:#241F19">
    <div style="font-size:12px;letter-spacing:.18em;text-transform:uppercase;color:#9A3B2C;font-weight:700;margin-bottom:8px">Manager Mode alarm</div>
    <h1 style="margin:0 0 14px;font-size:20px">${rows.length} Manager Mode note${rows.length === 1 ? " is" : "s are"} not written yet</h1>
    <p style="font-size:14px;line-height:1.6;margin:0 0 14px">A note only goes out once it's written. These members will get nothing on their day unless the notes are written before 17:00 UTC (noon ET). The scheduled writer task ("CastSlate Manager Mode notes") probably didn't run: open the Claude app and press Run now, or ask Claude to write them.</p>
    ${late.length ? `<div style="font-weight:700;font-size:14px;margin:14px 0 6px">Due today or overdue (${late.length})</div><ul style="padding-left:18px;margin:0;font-size:14px">${late.map(li).join("")}</ul>` : ""}
    ${soon.length ? `<div style="font-weight:700;font-size:14px;margin:14px 0 6px">Due tomorrow (${soon.length})</div><ul style="padding-left:18px;margin:0;font-size:14px">${soon.map(li).join("")}</ul>` : ""}
  </div></div>`;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: FROM_EMAIL, to: [TO_EMAIL], subject: `Manager Mode: ${rows.length} note${rows.length === 1 ? "" : "s"} not written (${late.length} due now)`, html }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out?.id) {
    await releaseSends(admin, "mm_notes_alarm", [TO_EMAIL], today);
    console.error("[mm-notes-alarm] send failed:", res.status, JSON.stringify(out));
    return json({ error: "send failed", status: res.status }, 502);
  }
  return json({ ok: true, id: out.id, late: late.length, tomorrow: soon.length });
});
