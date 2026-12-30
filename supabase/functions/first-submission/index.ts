// first-submission — Supabase Edge Function (2026-12-22, owner-approved design)
// "Your first submission is on us": for FREE actors who joined 3+ days ago and have
// never submitted. Welcome-email layout, A Star Is Born still, golden-hour backdrop.
//
// POST { action:"dry_run" }                                 -> who would be mailed now (no send)
// POST { action:"test", to_email, first_name?, has_photo?, reminder? } -> one preview, never logged
// POST { action:"run", cap?, force_hour? }                  -> one small wave (default 60)
// GET  ?action=unsubscribe&uid=<id>                         -> announce_optout
//
// WHO: public.first_submission_eligible() is the single source of truth (free, confirmed,
// 3+ days old, zero applications, ACTIVE in the last 30 days, not opted out, never logged).
// WHEN: cron 'first-submission-noon', every 5 min from 12 to 2 PM New York, 60 per wave,
// so a big day never floods the database. premium-upsell skips these people that day
// through public.first_submission_hold().
// ONCE-ONLY: email_send_ledger claim before sending + member_announce_logs after.
// DAY 10: public.first_submission_reminder_eligible() = got the first email 7+ days ago and
// still has no submission. Sent in the same noon wave, after the day-3 people, once only
// (key first_submission_d10). Design in reminder.ts, castings from _shared/casting-pick.ts.
//
// Auth: service-role key or ADMIN_CAMPAIGN_SECRET as Bearer (verify_jwt is FALSE because
// the unsubscribe link is a plain browser GET).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { claimSends, releaseSends } from "../_shared/send-guard.ts";
import { loadOpenCastings, pickCastings, rateText, typeSlug } from "../_shared/casting-pick.ts";
import { reminderHtml, type ReminderRow } from "./reminder.ts";

const SUPABASE_URL         = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const APP_URL              = (Deno.env.get("APP_URL") ?? "https://www.castslate.com").replace(/\/$/,"");
const FROM_EMAIL     = Deno.env.get("NOTIFY_FROM_EMAIL") ?? "CastSlate <notifications@castslate.com>";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const ADMIN_SECRET   = Deno.env.get("ADMIN_CAMPAIGN_SECRET") ?? "";

const CONTACT_EMAIL = Deno.env.get("CONTACT_EMAIL") ?? "team@castslate.com"; // reminder says "reply to this email"
const DAY3 = "first_submission_d3", DAY10 = "first_submission_d10";
const VARIANT      = "free";            // member_announce_logs has a CHECK on variant
const WINDOW_START_NY = 12, WINDOW_END_NY = 14;
const UNSUB_BASE   = `${SUPABASE_URL}/functions/v1/first-submission`;

const subjectFor = (first: string, hasPhoto: boolean) => hasPhoto
  ? (first ? `${first}, your first submission is on us` : "Your first submission is on us")
  : (first ? `${first}, you're one photo away` : "You're one photo away");
const preheader = (hasPhoto: boolean) => hasPhoto
  ? "Pick one role that fits. It takes about two minutes."
  : "Add a photo and your first submission is free.";

const cors = {
  "Access-Control-Allow-Origin":"*",
  "Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods":"POST, GET, OPTIONS",
};
const res = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status:s, headers:{ ...cors, "Content-Type":"application/json" } });
const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;" }[c] as string));

// Universal footer: the SAME helpers live in every CastSlate email function.
const CS_CREAM = "#F3EEE6";
function csFooterStripe(accent: string): string {
  return `<tr><td style="height:6px;line-height:6px;font-size:0;background:${accent};background:linear-gradient(90deg,${accent},${accent} 55%,${accent}55)">&nbsp;</td></tr>`;
}
function csFooterA(reason: string, accent: string, unsubUrl: string): string {
  const sans = "-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif";
  const serif = "Georgia,'Times New Roman',serif";
  const fb = "https://www.facebook.com/people/CastSlate/61590920810941/";
  return `<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;max-width:560px;margin:0 auto">
  <tr><td align="center" style="padding:30px 22px 40px">
    <table cellpadding="0" cellspacing="0" role="presentation" align="center" style="max-width:500px;width:100%">
      <tr><td align="center" style="padding-bottom:10px"><table cellpadding="0" cellspacing="0" role="presentation"><tr>
        <td style="padding-right:10px;vertical-align:middle"><img src="${APP_URL}/logo-email-tile.png" width="34" height="34" alt="CastSlate" style="display:block;border-radius:8px"/></td>
        <td style="vertical-align:middle;font-family:${sans};font-size:17px;font-weight:800;letter-spacing:2.4px;color:#1A1A2E">CASTSLATE</td>
      </tr></table></td></tr>
      <tr><td align="center" style="font-family:${serif};font-style:italic;font-size:14px;color:#8A7A66;padding-bottom:20px">Get seen. Get cast.</td></tr>
      <tr><td align="center" style="font-family:${sans};font-size:12.5px;line-height:1.7;color:#7A7064;padding-bottom:18px">${reason}</td></tr>
      <tr><td align="center" style="font-family:${sans};font-size:13px;font-weight:700;color:#2B2622;padding-bottom:3px">Getting too many emails, or not enough?</td></tr>
      <tr><td align="center" style="padding-bottom:12px"><a href="${APP_URL}/account-settings" style="font-family:${sans};font-size:13px;font-weight:700;color:${accent};text-decoration:none">Choose what you receive &rarr;</a></td></tr>
      <tr><td align="center" style="font-family:${sans};font-size:12.5px;color:#7A7064;padding-bottom:22px">Or to stop completely, <a href="${unsubUrl}" style="color:${accent};text-decoration:underline">unsubscribe</a>.</td></tr>
      <tr><td align="center" style="padding-bottom:20px"><a href="${fb}" style="text-decoration:none"><table cellpadding="0" cellspacing="0" role="presentation" align="center"><tr><td width="30" height="30" align="center" style="width:30px;height:30px;background:${accent};border-radius:15px;font-family:Arial,sans-serif;font-size:16px;font-weight:700;line-height:30px;color:#FFFFFF;text-align:center">f</td></tr></table></a></td></tr>
      <tr><td align="center" style="border-top:1px solid #E2D9CB;padding-top:16px;font-family:${sans};font-size:11.5px;color:#A39684">&copy; ${new Date().getFullYear()} CastSlate &middot; <a href="mailto:team@castslate.com" style="color:#8A7A66;text-decoration:none">team@castslate.com</a></td></tr>
    </table>
  </td></tr>
</table>`;
}


export function firstSubmissionHtml(first: string, hasPhoto: boolean, unsubUrl: string): string {
  const link = `${APP_URL}/${hasPhoto ? "browse-castings" : "my-profile"}?utm_source=email&utm_medium=email&utm_campaign=first_submission_d3`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
@media only screen and (max-width:480px){
  /* The "Get started" pill shared a row with the mark and the wordmark. Under
     about 430px there was no width left for it, so it broke onto two lines and
     collided with the tagline. It is decoration, so it goes on small screens. */
  .mast-pill{display:none!important}
  .mast-pad{padding:24px 18px!important}
  .mast-word{font-size:19px!important}
  .mast-sub{font-size:10px!important;letter-spacing:1.4px!important}
  /* A narrower column wraps more, so the desktop row height stops fitting all
     three steps. A taller floor on mobile keeps them level. */
  .stp{height:116px!important}
  .stp-i{width:76px!important}
  .stp-t{font-size:16.5px!important}
  .stp-b{font-size:14.5px!important}
  .row-pad{padding-left:20px!important;padding-right:20px!important}
}
</style></head>
<body style="margin:0;padding:0;background:#F3EEE6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <div style="display:none;max-height:0;max-width:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#F3EEE6;opacity:0">${preheader(hasPhoto)}${"&#8199;&#65279;&#847; ".repeat(60)}</div>
  <table width="100%" cellpadding="0" cellspacing="0" background="${APP_URL}/email/backgrounds/first-submission-golden.jpg" bgcolor="#F3EEE6" style="background-color:#F3EEE6;background-image:url(${APP_URL}/email/backgrounds/first-submission-golden.jpg);background-position:center top;background-repeat:no-repeat;padding:40px 20px"><tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;max-width:600px;width:100%">

      <tr><td class="mast-pad" style="background:#2E3050;background:radial-gradient(ellipse 72% 125% at 50% 102%,rgba(242,179,96,.36) 0%,rgba(240,176,96,.11) 46%,rgba(240,176,96,0) 72%),linear-gradient(118deg,#26273F 0%,#33355A 52%,#3E4168 100%);border-top:3px solid #4A4C74;padding:34px 36px 32px">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td valign="middle"><img src="${APP_URL}/logo-email-lockup.png" alt="CastSlate" width="177" height="48" style="display:block;border:0;color:#ffffff;font-size:22px;font-weight:800"/></td><td class="mast-pill" valign="middle" align="right" style="padding-left:12px">
${hasPhoto ? `            <span style="display:inline-block;background:rgba(255,255,255,0.18);border:1px solid rgba(255,255,255,0.28);color:#f2fbfb;font-size:11px;font-weight:700;letter-spacing:0.5px;padding:5px 13px;border-radius:20px;text-transform:uppercase;white-space:nowrap">Your first role</span>` : `            <span style="display:inline-block;background:rgba(255,255,255,0.18);border:1px solid rgba(255,255,255,0.28);color:#f2fbfb;font-size:11px;font-weight:700;letter-spacing:0.5px;padding:5px 13px;border-radius:20px;text-transform:uppercase;white-space:nowrap">One photo away</span>`}
          </td>
        </tr></table>
      </td></tr>

      <tr><td style="padding:0;line-height:0"><a href="${link}" style="text-decoration:none"><img src="https://image.tmdb.org/t/p/w1280/wqtaHWOEZ3rXDJ8c6ZZShulbo18.jpg" width="600" alt="A Star Is Born" style="display:block;width:100%;height:auto;border:0"/></a></td></tr>
      <tr><td style="padding:14px 36px 0;text-align:center">
        <div style="font-size:10px;letter-spacing:.4px;color:#A8472A;margin-bottom:6px">Still: <em>A Star Is Born</em> (2018)</div>
        <div style="font-family:Georgia,'Times New Roman',serif;font-size:15.5px;line-height:1.45;font-weight:700;color:#1A1A2E">Lady Gaga&rsquo;s first lead role in a film. She sang it live.</div>
      </td></tr>

      <tr><td class="row-pad" style="padding:36px 36px 8px">
${hasPhoto ? `        <h1 style="margin:0 0 14px;font-size:25px;font-weight:800;color:#1A1A2E;letter-spacing:-0.5px"><a href="${link}" style="color:#1A1A2E;text-decoration:none">${first ? `${esc(first)}, your first submission is on us` : "Your first submission is on us"}</a></h1>` : `        <h1 style="margin:0 0 14px;font-size:25px;font-weight:800;color:#1A1A2E;letter-spacing:-0.5px"><a href="${link}" style="color:#1A1A2E;text-decoration:none">${first ? `${esc(first)}, you&rsquo;re one photo away` : "You&rsquo;re one photo away"}</a></h1>`}
${hasPhoto ? `        <p style="margin:0 0 10px;font-size:16px;line-height:1.65;color:#555">Your photo is up, and you haven&rsquo;t sent your first submission yet. <strong>It&rsquo;s free</strong>, and it takes about two minutes.</p>` : `        <p style="margin:0 0 10px;font-size:16px;line-height:1.65;color:#555">Add one clear photo and you can send your first submission. <strong>It&rsquo;s free</strong>, and it takes about two minutes.</p>`}
<p style="margin:0 0 10px;font-size:16px;line-height:1.65;color:#555">You don&rsquo;t need a long list of credits, just one role that fits:</p>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 8px">
        <table width="100%" cellpadding="0" cellspacing="0">
          
    <tr><td class="stp" height="112" style="height:112px;padding:0">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td class="stp-i" width="86" valign="middle" style="width:86px">
${hasPhoto ? `          <img src="${APP_URL}/email/step-icons/step-role-clay.png" width="66" height="66" alt="" style="display:block;width:66px;height:66px;border:0"/>` : `          <img src="${APP_URL}/email/step-icons/step-headshot-clay.png" width="66" height="66" alt="" style="display:block;width:66px;height:66px;border:0"/>`}
        </td>
        <td valign="middle" style="padding-left:6px">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:#A8472A;margin:0 0 4px">Step 1</div>
${hasPhoto ? `          <div class="stp-t" style="font-size:17px;font-weight:800;color:#1A1A2E;margin:0 0 3px">Pick one role</div>` : `          <div class="stp-t" style="font-size:17px;font-weight:800;color:#1A1A2E;margin:0 0 3px">Add one photo</div>`}
${hasPhoto ? `          <div class="stp-b" style="font-size:15px;line-height:1.5;color:#555">Film, TV, commercials, theater. Pick what fits you.</div>` : `          <div class="stp-b" style="font-size:15px;line-height:1.5;color:#555">A clear phone photo is fine. You can change it later.</div>`}
        </td>
      </tr></table>
    </td></tr>
          
    <tr><td class="stp" height="112" style="height:112px;border-top:1px solid #F1D6C8;padding:0">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td class="stp-i" width="86" valign="middle" style="width:86px">
${hasPhoto ? `          <img src="${APP_URL}/email/step-icons/step-headshot-clay.png" width="66" height="66" alt="" style="display:block;width:66px;height:66px;border:0"/>` : `          <img src="${APP_URL}/email/step-icons/step-role-clay.png" width="66" height="66" alt="" style="display:block;width:66px;height:66px;border:0"/>`}
        </td>
        <td valign="middle" style="padding-left:6px">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:#A8472A;margin:0 0 4px">Step 2</div>
${hasPhoto ? `          <div class="stp-t" style="font-size:17px;font-weight:800;color:#1A1A2E;margin:0 0 3px">Choose your photo</div>` : `          <div class="stp-t" style="font-size:17px;font-weight:800;color:#1A1A2E;margin:0 0 3px">Pick one role</div>`}
${hasPhoto ? `          <div class="stp-b" style="font-size:15px;line-height:1.5;color:#555">Use the one on your profile, or add another that suits the part.</div>` : `          <div class="stp-b" style="font-size:15px;line-height:1.5;color:#555">Film, TV, commercials, theater. Pick what fits you.</div>`}
        </td>
      </tr></table>
    </td></tr>
          
    <tr><td class="stp" height="112" style="height:112px;border-top:1px solid #F1D6C8;padding:0">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td class="stp-i" width="86" valign="middle" style="width:86px">
          <img src="${APP_URL}/email/step-icons/step-submission-clay.png" width="66" height="66" alt="" style="display:block;width:66px;height:66px;border:0"/>
        </td>
        <td valign="middle" style="padding-left:6px">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:#A8472A;margin:0 0 4px">Step 3</div>
          <div class="stp-t" style="font-size:17px;font-weight:800;color:#1A1A2E;margin:0 0 3px">Send it</div>
          <div class="stp-b" style="font-size:15px;line-height:1.5;color:#555">That&rsquo;s all. A short note is optional.</div>
        </td>
      </tr></table>
    </td></tr>
        </table>
      </td></tr>

      <tr><td class="row-pad" style="padding:22px 36px 26px" align="center">
${hasPhoto ? `        <a href="${link}" style="display:inline-block;background:#9A4127;background:linear-gradient(90deg,#C4623F,#9A4127);color:#fff;text-decoration:none;padding:15px 40px;border-radius:10px;font-weight:800;font-size:15px;letter-spacing:0.1px">Find my first role &rarr;</a>` : `        <a href="${link}" style="display:inline-block;background:#9A4127;background:linear-gradient(90deg,#C4623F,#9A4127);color:#fff;text-decoration:none;padding:15px 40px;border-radius:10px;font-weight:800;font-size:15px;letter-spacing:0.1px">Add my photo &rarr;</a>`}
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 30px">
        <div style="background:#FBEEE7;border:1px dashed #F1D6C8;border-radius:12px;padding:16px 18px">
          <div style="font-size:15px;font-weight:800;color:#1A1A2E;margin:0 0 4px">Not sure which role to choose?</div>
          <div style="font-size:15px;line-height:1.55;color:#555">Start with the age range and the location. If both fit and the story interests you, that&rsquo;s a good first one.</div>
        </div>
      </td></tr>

      <tr><td style="height:6px;line-height:6px;font-size:0;background:#9A4127;background:linear-gradient(90deg,#9A4127,#9A4127 55%,#9A412755)">&nbsp;</td></tr>

    </table>
    ${csFooterA("You&rsquo;re receiving this because you created a CastSlate account and haven&rsquo;t sent your first submission yet.", "#9A4127", unsubUrl)}
  </td></tr></table>
</body></html>`;
}

// deno-lint-ignore no-explicit-any
function reminderMail(first: string, hasPhoto: boolean, castings: any[], unsub: string): { subject: string; html: string } {
  const utm = "utm_source=email&utm_medium=email&utm_campaign=first_submission_d10";
  const rows: ReminderRow[] = castings.map((c) => ({
    icon: typeSlug(c.type), kind: esc(c.type || "Casting"),
    title: esc(String(c.title ?? "").trim().slice(0, 70)) || "Open casting",
    detail: [String(c.location ?? "").split(",")[0].trim(), rateText(c)].filter(Boolean).map(esc).join(" &middot; "),
    href: `${APP_URL}/casting/${encodeURIComponent(String(c.slug))}?${utm}`,
  }));
  return {
    subject: first ? `Still looking for the right role, ${first}?` : "Still looking for the right role?",
    html: reminderHtml({ first: esc(first), hasPhoto, rows, appUrl: APP_URL,
      link: `${APP_URL}/${hasPhoto ? "browse-castings" : "my-profile"}?${utm}`,
      footer: csFooterA("You&rsquo;re receiving this because you created a CastSlate account and haven&rsquo;t sent your first submission yet.", "#9A4127", unsub) }),
  };
}

interface Mail { email: string; subject: string; html: string; unsub: string }
async function sendBatch(items: Mail[], campaign: string): Promise<{ ok: boolean; ids: (string | null)[]; err: string | null }> {
  if (!RESEND_API_KEY) return { ok:false, ids:[], err:"RESEND_API_KEY not set" };
  const r = await fetch("https://api.resend.com/emails/batch", {
    method:"POST",
    headers:{ Authorization:`Bearer ${RESEND_API_KEY}`, "Content-Type":"application/json" },
    body: JSON.stringify(items.map((i) => ({
      from:FROM_EMAIL, to:[i.email], reply_to:CONTACT_EMAIL, subject:i.subject, html:i.html,
      headers:{ "List-Unsubscribe":`<${i.unsub}>` },
      tags:[{ name:"campaign", value:campaign }],
    }))),
  });
  const txt = await r.text();
  if (!r.ok) return { ok:false, ids:[], err:`${r.status}: ${txt.slice(0,300)}` };
  let ids: (string | null)[] = [];
  try { ids = (JSON.parse(txt)?.data ?? []).map((d: { id?: string }) => d?.id ?? null); } catch { /* ignore */ }
  return { ok:true, ids, err:null };
}

// 0-23 hour in New York right now. Intl handles daylight saving, so the cron can run
// on a plain hourly schedule and the 2 PM rule stays correct all year.
function hourInNewYork(): number {
  const h = new Intl.DateTimeFormat("en-US", { timeZone:"America/New_York", hour:"numeric", hourCycle:"h23" })
    .formatToParts(new Date()).find((p) => p.type === "hour")?.value ?? "0";
  return Number(h) % 24;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  // ── GET unsubscribe: public, no auth (the link lives in the email footer) ──
  const url = new URL(req.url);
  if (req.method === "GET" && url.searchParams.get("action") === "unsubscribe") {
    const uid = (url.searchParams.get("uid") ?? "").trim();
    const page = (msg: string) =>
      new Response(`<!DOCTYPE html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>CastSlate</title></head><body style="margin:0;background:#F3EEE6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif"><div style="max-width:420px;margin:90px auto;padding:34px 28px;background:#fff;border-radius:16px;text-align:center"><div style="font-size:18px;font-weight:800;letter-spacing:2px;color:#1A1A2E">CASTSLATE</div><p style="margin:18px 0 0;font-size:16px;line-height:1.6;color:#3A322A">${msg}</p></div></body></html>`,
        { status:200, headers:{ ...cors, "Content-Type":"text/html; charset=utf-8" } });
    if (!/^[0-9a-f-]{36}$/i.test(uid)) return page("That link was incomplete.");
    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    await admin.from("email_preferences").upsert(
      { user_id:uid, announce_optout:true, updated_at:new Date().toISOString() },
      { onConflict:"user_id" });
    return page("You're unsubscribed from announcements.");
  }

  // ── auth ──
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  const authorized = !!token && (token === SUPABASE_SERVICE_KEY || (!!ADMIN_SECRET && token === ADMIN_SECRET));
  if (!authorized) return res({ error:"Unauthorized" }, 401);

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* empty */ }
  const action = String(body.action ?? "dry_run");
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  if (action === "test") {
    const to = String(body.to_email ?? "").trim();
    if (!to) return res({ error:"to_email required" }, 400);
    const first = String(body.first_name ?? "").trim(), photo = body.has_photo !== false;
    const unsub = `${UNSUB_BASE}?action=unsubscribe&uid=preview`;
    let m = { subject: subjectFor(first, photo), html: firstSubmissionHtml(first, photo, unsub) };
    if (body.reminder === true) {
      const open = await loadOpenCastings(sb);
      if (!open) return res({ error:"castings unavailable" }, 500);
      m = reminderMail(first, photo, pickCastings(open, { gender:"Male", age:30 }, {}), unsub);
    }
    const r = await sendBatch([{ email:to, subject:`[TEST] ${m.subject}`, html:m.html, unsub }], body.reminder === true ? DAY10 : DAY3);
    return res({ ok:r.ok, error:r.err });
  }
  if (!["dry_run","run"].includes(action)) return res({ error:"Unknown action" }, 400);

  const cap = Math.min(100, Math.max(1, Math.floor(Number(body.cap) || 60)));
  const hour = hourInNewYork();
  const inWindow = (hour >= WINDOW_START_NY && hour < WINDOW_END_NY) || body.force_hour === true;
  // deno-lint-ignore no-explicit-any
  type Person = { id: string; first_name: string | null; email: string; has_headshot: boolean; [k: string]: any };
  const load = async (key: string, limit: number): Promise<Person[]> => {
    const { data, error } = await sb.rpc(key === DAY3 ? "first_submission_eligible" : "first_submission_reminder_eligible", { p_limit: limit });
    if (error) throw new Error(`eligibility ${key}: ${error.message}`);
    return (data ?? []) as Person[];
  };

  // One group: claim, send, log. Returns how many were mailed.
  const wave = async (key: string, limit: number) => {
    const people = await load(key, limit);
    if (!people.length) return { sent:0, blocked:0, error:null as string | null };
    let open: unknown[] = [], prefs: Record<string, unknown> = {};
    if (key === DAY10) {
      const o = await loadOpenCastings(sb);
      if (!o) return { sent:0, blocked:0, error:"castings unavailable; no reminders sent" };
      open = o;
      const { data: pf, error: pe } = await sb.from("email_preferences").select("user_id,preferred_cities,preferred_project_types,union_preference,paid_only").in("user_id", people.map((p) => p.id));
      if (pe) return { sent:0, blocked:0, error:`preferences: ${pe.message}` };
      prefs = Object.fromEntries((pf ?? []).map((x: { user_id: string }) => [x.user_id, x]));
    }
    const claimed = await claimSends(sb, key, people.map((p) => p.email), "3650 days");
    if (!claimed) return { sent:0, blocked:0, error:"send-guard claim failed; nothing sent" };
    const go = people.filter((p) => claimed.has(p.email.toLowerCase()));
    const blocked = people.length - go.length;
    if (!go.length) return { sent:0, blocked, error:null };
    const mails = go.map((p): Mail => {
      const first = p.first_name && p.first_name !== "there" ? p.first_name : "";
      const unsub = `${UNSUB_BASE}?action=unsubscribe&uid=${p.id}`;
      const m = key === DAY10
        ? reminderMail(first, p.has_headshot, pickCastings(open, p, prefs[p.id]), unsub)
        : { subject:subjectFor(first, p.has_headshot), html:firstSubmissionHtml(first, p.has_headshot, unsub) };
      return { email:p.email, ...m, unsub };
    });
    const r = await sendBatch(mails, key);
    if (!r.ok) {
      console.error(`${key} batch failed:`, r.err);
      await releaseSends(sb, key, go.map((p) => p.email));
      return { sent:0, blocked, error:r.err };
    }
    const { error: logErr } = await sb.from("member_announce_logs").upsert(
      go.map((p, k) => ({ announce_key:key, user_id:p.id, email:p.email, variant:VARIANT, provider_id:r.ids[k] ?? null })),
      { onConflict:"announce_key,user_id", ignoreDuplicates:true });
    if (logErr) console.error(`${key} log failed (people WERE mailed):`, logErr.message);
    return { sent:go.length, blocked, error:logErr ? `log: ${logErr.message}` : null };
  };

  try {
    if (action === "dry_run") {
      const [a, b] = await Promise.all([load(DAY3, 1000), load(DAY10, 1000)]);
      return res({ ok:true, dry_run:true, day3:a.length, day10:b.length });
    }
    if (!inWindow) return res({ ok:true, sent:0, note:"outside the noon window", ny_hour:hour });
    const day3 = await wave(DAY3, cap);
    const room = cap - day3.sent;
    const day10 = room > 0 && !day3.error ? await wave(DAY10, room) : { sent:0, blocked:0, error:null };
    return res({ ok:!day3.error && !day10.error, day3, day10 });
  } catch (e) {
    return res({ error:(e as Error).message }, 500);
  }
});
