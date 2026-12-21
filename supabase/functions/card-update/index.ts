// card-update — Supabase Edge Function (2026-12-12)
// "Please update your card" emails for Premium members whose renewal failed.
//
// Stripe's own failed-payment emails are OFF (owner, 2026-12-07), so this is the
// only notice a member gets. One past-due period ("streak", keyed by
// profiles.past_due_since) gets AT MOST three emails:
//   stage 1 — as soon as the member is past due
//   stage 2 — 7 days after stage 1, if still unpaid
//   stage 3 — 21 days after stage 1, if still unpaid ("last reminder")
// The sequence stops by itself once the member pays: the webhook clears
// past_due_since and Stripe no longer reports the subscription as past due.
//
// Variants picked per member:
//   link   — the last failed charge went through Link AND Stripe blocked it
//            (network "highest risk"), so the email adds a "type your card in
//            directly" tip. Link payments that failed for low funds get no tip.
//   paused — the member is already downgraded (7-day grace is over), so the
//            copy says Premium is paused and comes back once a card works.
//
// The button links to ?action=go&t=<token>, which redirects to the Stripe
// hosted page for the member's open invoice (fresh on every click, never
// expires while the invoice is open). After a member pays, the next run makes
// the card that paid the subscription's default, so next month's renewal
// does not fail on the old card again.
//
// POST { action:"preview", secret }          → who would get which email now (no send)
// POST { action:"run", secret }              → send everything due, then the recovery step
// POST { action:"test", secret, to_email }   → send the sample emails to one address
// GET  ?action=go&t=<token>                  → redirect to the member's Stripe payment page
// GET/POST ?action=unsubscribe&uid=<id>      → stop THESE emails for that member
//
// Members who CANCELLED while a payment was unpaid (owner, 2026-12-21, Terms 10.3)
// get none of these emails. Instead every run settles what they owe:
//   monthly          — only the current month stays collectible; automatic
//                      collection is switched off on any older open invoice.
//                      (Stripe itself stops collecting when the subscription ends.)
//   6-month / yearly — the unpaid renewal is dropped: the subscription is
//                      cancelled now, then its open invoices are voided. Cancel
//                      FIRST: voiding first would make Stripe call the
//                      subscription "active" for the whole unpaid term.
//
// Gated by site_settings.card_update_enabled (cron job calls run_card_update()).

import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { claimSends, releaseSends } from "../_shared/send-guard.ts";

const SUPABASE_URL         = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const APP_URL              = (Deno.env.get("APP_URL") ?? "https://www.castslate.com").replace(/\/$/, "");
const FROM_EMAIL           = Deno.env.get("NOTIFY_FROM_EMAIL") ?? "CastSlate <notifications@castslate.com>";
const CONTACT_EMAIL        = Deno.env.get("CONTACT_EMAIL") ?? "team@castslate.com";
const ADMIN_SECRET         = Deno.env.get("ADMIN_CAMPAIGN_SECRET") ?? "";
const RESEND_API_KEY       = Deno.env.get("RESEND_API_KEY");
const STRIPE_KEY           = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
const FN_BASE              = `${SUPABASE_URL}/functions/v1/card-update`;

const DAY = 86400000;
const STAGE2_AFTER = 7 * DAY;
const STAGE3_AFTER = 21 * DAY;
const GRACE = 7 * DAY; // enforce_past_due_downgrades() — 7 days since 2026-12-17 (was 30)

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

function esc(s: unknown): string { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

// ── Universal email footer "A · Cream Colophon" (same as the other email fns) ──
const CS_CREAM = "#F3EEE6";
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
      <tr><td align="center" style="font-family:${sans};font-size:12.5px;color:#7A7064;padding-bottom:22px">Don’t want these payment reminders? <a href="${unsubUrl}" style="color:${accent};text-decoration:underline">Turn them off</a>.</td></tr>
      <tr><td align="center" style="padding-bottom:20px"><a href="${fb}" style="text-decoration:none"><table cellpadding="0" cellspacing="0" role="presentation" align="center"><tr><td width="30" height="30" align="center" style="width:30px;height:30px;background:${accent};border-radius:15px;font-family:Arial,sans-serif;font-size:16px;font-weight:700;line-height:30px;color:#FFFFFF;text-align:center">f</td></tr></table></a></td></tr>
      <tr><td align="center" style="border-top:1px solid #E2D9CB;padding-top:16px;font-family:${sans};font-size:11.5px;color:#A39684">&copy; ${new Date().getFullYear()} CastSlate &middot; <a href="mailto:${CONTACT_EMAIL}" style="color:#8A7A66;text-decoration:none">${CONTACT_EMAIL}</a></td></tr>
    </table>
  </td></tr>
</table>`;
}

// ── Email design (owner-approved demo, 2026-12-12) ─────────────────────────────
const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif";
const SERIF = "Georgia,'Times New Roman',serif";
const TEAL = "#33826A";

export interface EmailOpts {
  firstName: string;
  stage: 1 | 2 | 3;
  plan: string;          // "$14.95 a month"
  link: boolean;         // Link-payment tip
  paused: boolean;       // already downgraded
  pausesOn: string;      // "Jan 3" (only used when !paused)
  goUrl: string;
  unsubUrl: string;
}

function fmtDay(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });
}

export function subjectFor(o: EmailOpts): string {
  if (o.paused) return o.stage === 1 ? "Your CastSlate Premium is paused" : o.stage === 2 ? "Reminder: your CastSlate Premium is still paused" : "Last reminder: bring back your CastSlate Premium";
  if (o.stage === 1) return "Your CastSlate payment didn’t go through";
  if (o.stage === 2) return "Reminder: your CastSlate card needs updating";
  return `Your CastSlate Premium pauses on ${o.pausesOn}`;
}

export function buildEmail(o: EmailOpts): string {
  const hi = o.firstName ? `Hi ${esc(o.firstName)}, ` : "";
  const cap = (s: string) => o.firstName ? s : s.charAt(0).toUpperCase() + s.slice(1);
  const planB = `<b style="color:#1A1A2E;white-space:nowrap">${esc(o.plan)}</b>`;
  const P = (t: string) => `<p style="margin:0 0 16px;font-family:${SANS};font-size:16px;line-height:1.6;color:#3A322A">${t}</p>`;

  let headline = "", body = "";
  if (o.paused) {
    headline = o.stage === 1 ? `${hi}${cap("your Premium is paused")}` : o.stage === 2 ? `${hi}${cap("your Premium is still paused")}` : `${hi}${cap("this is our last reminder")}`;
    body = (o.stage === 1
      ? P("Your last payment didn’t go through, so Premium is paused for now. Nothing is lost.")
      : o.stage === 2
        ? P("We still couldn’t charge the card on your membership, so Premium is still paused. Everything you had is waiting for you.")
        : P("We’ve tried your card a few times without luck, and we don’t want you to miss out. After this, we won’t email you about it again."))
      + P(`Add a card that works and Premium comes back right away. It takes about 30 seconds, and you’ll only be charged your usual ${planB}.`);
  } else {
    headline = o.stage === 1 ? `${hi}${cap("your last payment didn’t go through")}` : o.stage === 2 ? `${hi}${cap("your card still needs a quick update")}` : `${hi}${cap(`your Premium pauses on ${esc(o.pausesOn)}`)}`;
    body = (o.stage === 1
      ? P("This happens all the time: a card expires, a bank flags a small charge, or a balance runs low on renewal day. Nothing is wrong with your account.")
      : o.stage === 2
        ? P(`We still couldn’t charge the card on your Premium membership. Your Premium stays on until <b style="color:#1A1A2E;white-space:nowrap">${esc(o.pausesOn)}</b>, so there’s still time.`)
        : P("We’ve tried your card a few times without luck. If a card goes through before then, nothing changes. This is our last reminder."))
      + P(`To keep Premium, just add a card that works. It takes about 30 seconds, and you’ll only be charged your usual ${planB}.`);
  }

  const tip = o.link ? `<tr><td style="padding:0 40px 22px" class="pad"><table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#FBF6EC;border-left:3px solid #D9A441;border-radius:0 8px 8px 0"><tr><td style="padding:14px 16px;font-family:${SANS};font-size:14.5px;line-height:1.55;color:#3A322A"><b style="color:#1A1A2E">One tip:</b> please type your card number in directly rather than paying through Link. Our payment processor’s security check keeps stopping payments made through Link, but a card entered directly goes through normally.</td></tr></table></td></tr>` : "";

  const items = ["Unlimited submissions to every open&nbsp;role", "Your Premium profile, cards and page&nbsp;look", "The Agency, Casting and School&nbsp;directories"];
  const list = items.map((t) => `<table cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 9px"><tr><td style="vertical-align:top;padding:2px 10px 0 0;color:${TEAL};font-family:${SANS};font-size:14px;font-weight:700">&#10003;</td><td style="font-family:${SANS};font-size:15px;line-height:1.5;color:#3A322A">${t}</td></tr></table>`).join("");

  const reason = o.paused ? "You’re getting this because your CastSlate Premium payment didn’t go through." : "You’re getting this because your CastSlate Premium renewal didn’t go through.";

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subjectFor(o))}</title>
<style>@media(max-width:600px){.pad{padding-left:24px!important;padding-right:24px!important}.h1{font-size:27px!important}}</style></head>
<body style="margin:0;padding:0;background:${CS_CREAM}">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:${CS_CREAM}"><tr><td align="center" style="padding:24px 12px 0">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="max-width:560px;background:#FFFFFF;border-radius:14px;overflow:hidden;border:1px solid #E6DED1">
 <tr><td style="background:#1A1A2E;padding:20px 32px" class="pad"><table cellpadding="0" cellspacing="0" role="presentation"><tr>
  <td style="padding-right:10px;vertical-align:middle"><img src="${APP_URL}/email/castslate-logo.png" width="32" height="32" alt="CastSlate" style="display:block;width:32px;height:32px;border-radius:8px;border:0"></td>
  <td style="vertical-align:middle;font-family:${SANS};font-size:15px;font-weight:800;letter-spacing:2.2px;color:#FFFFFF">CASTSLATE</td></tr></table></td></tr>
 <tr><td style="padding:36px 40px 8px" class="pad">
  <p style="margin:0 0 10px;font-family:${SANS};font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:${TEAL}">Your Premium membership</p>
  <h1 class="h1" style="margin:0 0 18px;font-family:${SERIF};font-weight:500;font-size:30px;line-height:1.2;color:#1A1A2E">${headline}</h1>
  ${body}
  <div style="height:8px;line-height:8px;font-size:0">&nbsp;</div>
 </td></tr>
 ${tip}
 <tr><td style="padding:0 40px 30px" class="pad">
  <table cellpadding="0" cellspacing="0" role="presentation"><tr><td style="background:${TEAL};border-radius:10px"><a ses:no-track href="${esc(o.goUrl)}" style="display:inline-block;padding:14px 26px;font-family:${SANS};font-size:16px;font-weight:700;color:#FFFFFF;text-decoration:none">Update my card &#9656;</a></td></tr></table>
 </td></tr>
 <tr><td style="padding:0 40px" class="pad"><div style="border-top:1px solid #EEE7DC;font-size:0;line-height:0">&nbsp;</div></td></tr>
 <tr><td style="padding:24px 40px 10px" class="pad">
  <p style="margin:0 0 12px;font-family:${SANS};font-size:14px;font-weight:700;color:#1A1A2E">${o.paused ? "What comes back" : "What stays on your account"}</p>
  ${list}
 </td></tr>
 <tr><td style="padding:14px 40px 34px" class="pad"><p style="margin:0;font-family:${SANS};font-size:14.5px;line-height:1.6;color:#5A5249">Questions, or want to switch plans? Just reply to this email and a real person on our team will help.<br><br>— The CastSlate team</p></td></tr>
 <tr><td style="height:6px;background:${TEAL};font-size:0;line-height:0">&nbsp;</td></tr>
</table>
${csFooterA(reason, TEAL, o.unsubUrl)}
</td></tr></table></body></html>`;
}

// ── Stripe helpers (read + one write: the recovered card becomes the default) ──
async function stripe(path: string, init?: { method?: string; form?: Record<string, string> }): Promise<any> {
  const r = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: init?.method ?? "GET",
    headers: { Authorization: `Bearer ${STRIPE_KEY}`, ...(init?.form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: init?.form ? new URLSearchParams(init.form).toString() : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`stripe ${path}: ${j?.error?.message ?? r.status}`);
  return j;
}

export async function settleCancelled(subId: string, dry: boolean, api = stripe): Promise<string> {
  const sub = await api(`subscriptions/${subId}?expand[]=latest_invoice`);
  if (!["past_due", "unpaid"].includes(sub.status) || !(sub.cancel_at_period_end || sub.cancel_at)) return `nothing to do (${sub.status})`;
  const latest = sub.latest_invoice;
  if (latest?.status !== "open") return `nothing to do (invoice ${latest?.status ?? "none"})`;
  const rec = sub.items?.data?.[0]?.price?.recurring;
  if (!rec?.interval) return "skipped: unknown billing interval";
  const open = (await api(`invoices?subscription=${encodeURIComponent(subId)}&status=open&limit=100`)).data || [];
  if (rec.interval === "month" && (rec.interval_count ?? 1) === 1) {
    const older = open.filter((i: any) => i.id !== latest.id && i.auto_advance);
    if (!dry) for (const i of older) await api(`invoices/${i.id}`, { method: "POST", form: { auto_advance: "false" } });
    return `monthly: current month still owed, ${older.length} older invoice(s) stopped`;
  }
  if (!dry) {
    await api(`subscriptions/${subId}`, { method: "DELETE", form: { invoice_now: "false", prorate: "false" } });
    for (const i of open) await api(`invoices/${i.id}/void`, { method: "POST" });
  }
  return `long plan: renewal dropped, ${open.length} invoice(s) voided`;
}

function planLabel(sub: any): string {
  const price = sub?.items?.data?.[0]?.price;
  if (!price?.unit_amount) return "membership price";
  const amt = `$${(price.unit_amount / 100).toFixed(2).replace(/\.00$/, "")}`;
  const iv = price.recurring?.interval, n = price.recurring?.interval_count ?? 1;
  if (iv === "year") return `${amt} a year`;
  if (iv === "month" && n === 6) return `${amt} every 6 months`;
  if (iv === "month" && n === 1) return `${amt} a month`;
  return `${amt} every ${n} ${iv}s`;
}

async function lastFailWasLink(customer: string): Promise<boolean> {
  try {
    const ch = await stripe(`charges?customer=${encodeURIComponent(customer)}&limit=5`);
    const f = (ch.data || []).find((c: any) => c.status === "failed");
    return !!f && f.payment_method_details?.type === "link" && f.outcome?.type === "blocked";
  } catch { return false; }
}

async function sendOne(to: string, subject: string, html: string, unsubUrl: string): Promise<{ ok: boolean; id: string | null; err: string | null }> {
  if (!RESEND_API_KEY) return { ok: false, id: null, err: "RESEND_API_KEY not set" };
  try {
    const r = await fetch("https://api.resend.com/emails/batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify([{ from: FROM_EMAIL, to: [to], subject, html, reply_to: CONTACT_EMAIL,
        headers: { "List-Unsubscribe": `<${unsubUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } }]),
    });
    if (!r.ok) return { ok: false, id: null, err: await r.text() };
    const d = await r.json().catch(() => ({} as any));
    const id = Array.isArray(d?.data) ? d.data[0]?.id ?? null : null;
    return id ? { ok: true, id, err: null } : { ok: false, id: null, err: "no id returned" };
  } catch (e) { return { ok: false, id: null, err: String(e) }; }
}

const unsubUrl = (uid: string) => `${FN_BASE}?action=unsubscribe&uid=${encodeURIComponent(uid)}`;
const goUrl = (token: string) => `${FN_BASE}?action=go&t=${encodeURIComponent(token)}`;

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const url = new URL(req.url);
  const qa = url.searchParams.get("action");

  // ── Button click: redirect to the member's Stripe payment page ──
  if (req.method === "GET" && qa === "go") {
    const fallback = `${APP_URL}/account-settings`;
    try {
      const t = url.searchParams.get("t") || "";
      if (!/^[0-9a-f-]{36}$/i.test(t)) return Response.redirect(fallback, 302);
      const { data: row } = await sb.from("card_update_emails").select("id,user_id,clicked_at").eq("token", t).maybeSingle();
      if (!row) return Response.redirect(fallback, 302);
      if (!row.clicked_at) await sb.from("card_update_emails").update({ clicked_at: new Date().toISOString() }).eq("id", row.id);
      const { data: p } = await sb.from("profiles").select("stripe_subscription_id").eq("id", row.user_id).maybeSingle();
      if (!p?.stripe_subscription_id) return Response.redirect(fallback, 302);
      const sub = await stripe(`subscriptions/${p.stripe_subscription_id}?expand[]=latest_invoice`);
      const inv = sub.latest_invoice;
      if (inv?.status === "open" && inv.hosted_invoice_url) return Response.redirect(inv.hosted_invoice_url, 302);
      return Response.redirect(fallback, 302);
    } catch (e) {
      console.error("[card-update] go failed:", e);
      return Response.redirect(fallback, 302);
    }
  }

  // ── Opt out of these emails (GET link + RFC 8058 one-click POST) ──
  if ((req.method === "GET" || req.method === "POST") && qa === "unsubscribe" && url.searchParams.get("uid")) {
    const uid = url.searchParams.get("uid")!;
    if (/^[0-9a-f-]{36}$/i.test(uid)) await sb.from("email_preferences").upsert({ user_id: uid, card_update_optout: true, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    return req.method === "GET"
      ? new Response(null, { status: 302, headers: { ...cors, Location: `${APP_URL}/unsubscribed` } })
      : new Response(JSON.stringify({ ok: true }), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
  }
  if (req.method === "GET") return new Response("Not found", { status: 404 });

  const res = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

  try {
    const body = await req.json().catch(() => ({}));
    const { action, secret, to_email } = body;
    let authorized = !!secret && (secret === SUPABASE_SERVICE_KEY || (!!ADMIN_SECRET && secret === ADMIN_SECRET));
    if (!authorized) {
      const authz = req.headers.get("Authorization") || "";
      if (authz.startsWith("Bearer ")) {
        try {
          const { data: { user } } = await sb.auth.getUser(authz.slice(7));
          if (user) { const { data: prof } = await sb.from("profiles").select("user_type").eq("id", user.id).maybeSingle(); if (prof && ["admin", "super_admin"].includes(prof.user_type)) authorized = true; }
        } catch (_) { /* not an admin */ }
      }
    }
    if (!authorized) return res({ error: "Unauthorized" }, 401);
    if (!STRIPE_KEY) return res({ error: "STRIPE_SECRET_KEY not set" }, 500);

    // ── TEST: every version to one address ──
    if (action === "test") {
      if (!to_email) return res({ error: "to_email required" }, 400);
      const base = { firstName: "Sam", plan: "$14.95 a month", pausesOn: fmtDay(new Date(Date.now() + 18 * DAY)), goUrl: `${APP_URL}/account-settings`, unsubUrl: `${APP_URL}/account-settings` };
      const versions: EmailOpts[] = [
        { ...base, stage: 1, link: false, paused: false },
        { ...base, stage: 1, link: true, paused: false, firstName: "Noah" },
        { ...base, stage: 2, link: false, paused: false },
        { ...base, stage: 3, link: false, paused: false, pausesOn: fmtDay(new Date(Date.now() + 9 * DAY)) },
        { ...base, stage: 1, link: false, paused: true },
      ];
      const out = [];
      for (const v of versions) { const r = await sendOne(to_email, `[TEST] ${subjectFor(v)}`, buildEmail(v), base.unsubUrl); out.push({ subject: subjectFor(v), ...r }); }
      return res({ ok: true, test: true, sent: out });
    }

    if (action !== "run" && action !== "preview") return res({ error: "Unknown action" }, 400);
    const dry = action === "preview";
    const now = Date.now();
    const report: any = { due: [], skipped: [], settled: [], sent: 0, failed: 0, recovered: 0 };

    // ── 0. Cancelled while unpaid: settle what they still owe ──
    const { data: gone, error: gErr } = await sb.from("profiles").select("id,stripe_subscription_id")
      .in("subscription_status", ["past_due", "unpaid"]).eq("cancel_at_period_end", true).not("stripe_subscription_id", "is", null);
    if (gErr) console.error("[card-update] cancelled lookup failed:", gErr.message);
    for (const g of gone || []) {
      try { report.settled.push({ id: g.id, what: await settleCancelled(g.stripe_subscription_id, dry) }); }
      catch (e) { console.error(`[card-update] settling ${g.id} failed:`, e); report.settled.push({ id: g.id, what: `error: ${String(e).slice(0, 160)}` }); }
    }

    // ── 1. Members who are past due right now (per our DB) ──
    const { data: members, error: mErr } = await sb.from("profiles")
      .select("id,email,display_name,membership_status,subscription_status,past_due_since,stripe_customer_id,stripe_subscription_id,cancel_at_period_end")
      .in("subscription_status", ["past_due", "unpaid"]).not("past_due_since", "is", null).not("stripe_subscription_id", "is", null);
    if (mErr) return res({ error: mErr.message }, 500);

    const ids = (members || []).map((m: any) => m.id);
    const optedOut = new Set<string>();
    if (ids.length) {
      const { data: prefs } = await sb.from("email_preferences").select("user_id,card_update_optout").in("user_id", ids);
      (prefs || []).forEach((p: any) => { if (p.card_update_optout) optedOut.add(p.user_id); });
    }
    const suppressed = new Set<string>();
    { const PAGE = 1000; let from = 0; while (true) { const { data } = await sb.from("email_unsubscribes").select("email").range(from, from + PAGE - 1); if (!data?.length) break; data.forEach((r: any) => { if (r.email) suppressed.add(String(r.email).trim().toLowerCase()); }); if (data.length < PAGE) break; from += PAGE; } }

    for (const m of members || []) {
      const email = String(m.email || "").trim().toLowerCase();
      const who = { name: (m.display_name || "").split(" ")[0], email };
      if (!email || !email.includes("@")) { report.skipped.push({ ...who, why: "no email" }); continue; }
      if (m.cancel_at_period_end) { report.skipped.push({ ...who, why: "cancelled" }); continue; }
      if (optedOut.has(m.id)) { report.skipped.push({ ...who, why: "turned these emails off" }); continue; }
      if (suppressed.has(email)) { report.skipped.push({ ...who, why: "unsubscribed from all email" }); continue; }

      const streak = m.past_due_since as string;
      const { data: prior } = await sb.from("card_update_emails").select("stage,sent_at,status").eq("user_id", m.id).eq("streak_started", streak).order("stage");
      const sent = (prior || []).filter((r: any) => r.status === "sent");
      const s1 = sent.find((r: any) => r.stage === 1);
      let stage: 1 | 2 | 3 | null = null;
      if (!s1) stage = 1;
      else if (!sent.find((r: any) => r.stage === 2) && now - Date.parse(s1.sent_at) >= STAGE2_AFTER) stage = 2;
      else if (!sent.find((r: any) => r.stage === 3) && now - Date.parse(s1.sent_at) >= STAGE3_AFTER) stage = 3;
      if (!stage) continue; // nothing due yet

      // Trust Stripe, not just our DB: only email if the subscription really is unpaid.
      let sub: any;
      try { sub = await stripe(`subscriptions/${m.stripe_subscription_id}?expand[]=latest_invoice`); }
      catch (e) { report.skipped.push({ ...who, why: `stripe error: ${String(e).slice(0, 120)}` }); continue; }
      if (sub.cancel_at_period_end || !["past_due", "unpaid"].includes(sub.status) || sub.latest_invoice?.status !== "open") { report.skipped.push({ ...who, why: `stripe says ${sub.status}, invoice ${sub.latest_invoice?.status ?? "none"}` }); continue; }

      const paused = m.membership_status !== "active";
      const link = m.stripe_customer_id ? await lastFailWasLink(m.stripe_customer_id) : false;
      const opts: Omit<EmailOpts, "goUrl"> = {
        firstName: who.name, stage, plan: planLabel(sub), link, paused,
        pausesOn: fmtDay(new Date(Date.parse(streak) + GRACE)), unsubUrl: unsubUrl(m.id),
      };
      const entry = { ...who, stage, paused, link, plan: opts.plan, subject: subjectFor({ ...opts, goUrl: "" }) };
      report.due.push(entry);
      if (dry) continue;

      // Claim the slot (unique per member+streak+stage) before sending.
      const { data: row, error: insErr } = await sb.from("card_update_emails")
        .insert({ user_id: m.id, email, streak_started: streak, stage, link_variant: link, paused_variant: paused, status: "sending" })
        .select("id,token").single();
      if (insErr || !row) { report.skipped.push({ ...who, why: `already claimed: ${insErr?.message ?? ""}` }); continue; }
      const ref = `${m.id}:${streak}:${stage}`;
      const ok = await claimSends(sb, "card_update", [email], "40 days", ref);
      if (!ok || !ok.has(email)) { await sb.from("card_update_emails").delete().eq("id", row.id); report.skipped.push({ ...who, why: "send guard refused" }); continue; }

      const full: EmailOpts = { ...opts, goUrl: goUrl(row.token) };
      const r = await sendOne(email, subjectFor(full), buildEmail(full), full.unsubUrl);
      if (r.ok) { await sb.from("card_update_emails").update({ status: "sent", provider_message_id: r.id, sent_at: new Date().toISOString() }).eq("id", row.id); report.sent++; }
      else { await sb.from("card_update_emails").delete().eq("id", row.id); await releaseSends(sb, "card_update", [email], ref); report.failed++; console.error(`[card-update] send to ${email} failed:`, r.err); }
    }

    // ── 2. Recovery: members we emailed who have since paid ──
    // Make the card that paid the subscription's default, so next renewal uses it.
    const { data: open } = await sb.from("card_update_emails").select("id,user_id,streak_started").eq("status", "sent").is("recovered_at", null);
    const byUser = new Map<string, { ids: number[]; streak: string }>();
    (open || []).forEach((r: any) => { const k = `${r.user_id}|${r.streak_started}`; const e = byUser.get(k) || { ids: [], streak: r.streak_started }; e.ids.push(r.id); byUser.set(k, e); });
    for (const [k, e] of byUser) {
      const uid = k.split("|")[0];
      const { data: p } = await sb.from("profiles").select("past_due_since,subscription_status,stripe_subscription_id").eq("id", uid).maybeSingle();
      if (!p || (p.past_due_since && Date.parse(p.past_due_since) === Date.parse(e.streak))) continue; // still the same unpaid streak
      if (dry) { report.recovered++; continue; }
      try {
        if (p.stripe_subscription_id && p.subscription_status === "active") {
          const sub = await stripe(`subscriptions/${p.stripe_subscription_id}?expand[]=latest_invoice`);
          // The card that just paid = the newest successful charge since the streak began.
          let pmId: string | null = null;
          if (sub.latest_invoice?.status === "paid" && sub.customer) {
            const ch = await stripe(`charges?customer=${encodeURIComponent(sub.customer)}&limit=10`);
            const okCh = (ch.data || []).find((c: any) => c.status === "succeeded" && c.created * 1000 >= Date.parse(e.streak) && c.payment_method);
            pmId = okCh?.payment_method ?? null;
          }
          if (pmId && sub.default_payment_method !== pmId) {
            await stripe(`subscriptions/${sub.id}`, { method: "POST", form: { default_payment_method: pmId } });
            console.log(`[card-update] ${uid}: subscription default card set to the one that paid`);
          }
        }
      } catch (err) { console.error(`[card-update] recovery step for ${uid}:`, err); }
      await sb.from("card_update_emails").update({ recovered_at: new Date().toISOString() }).in("id", e.ids);
      report.recovered++;
    }

    return res({ ok: true, dry_run: dry, ...report });
  } catch (e) {
    console.error("[card-update] error:", e);
    return res({ error: String(e) }, 500);
  }
});
