// send-notification-email — Supabase Edge Function
// Sends transactional notifications via email (Resend or Amazon SES) and Twilio (SMS).
//
// ⚠ BEFORE DEPLOYING: diff this file against the DEPLOYED function first. Edits have been
// made directly to the live function without coming back here, and a blind deploy from the
// repo has already been one keystroke away from removing the authorization gate below and
// reverting the standardized surrounds (warm cream CS_CREAM since 2026-09-10, with the
// universal footer A). Fetch the live source, diff, reconcile.
//
// AUTHORIZATION: this endpoint used to accept anonymous POSTs, so anyone who knew the URL
// could send mail to any user id. Callers must now present one of: the shared
// notify_fn_secret (the database functions, via public.notify_fn_secret()), the service
// role key (weekly-checkin-run), or a signed-in user's JWT (the app itself). verify_jwt
// stays false because the DB callers are not JWT-bearing — the check below is the gate.
//
// PREMIUM MEMBERS RECEIVE EMAIL NORMALLY — inbox messages, shortlists, holds, class and
// event invitations, booking updates, and the premium welcome all send exactly as they
// do for free accounts. Two types are withheld:
//   • 'weekly_checkin' — the Manager Mode MONTHLY note lives in the member's inbox on the
//     site (the key keeps its old name; only the cadence and the copy changed)
//     site and is read there. Emailing it was what turned a quiet week into a
//     cancellation, so the note is delivered in-app and never mailed.
//   • 'activity_digest' — the daily "you're getting noticed" recap is for NON-premium
//     accounts only (owner's rule, 2026-09-10). Also filtered in run_activity_digest().
// The daily CASTING digest is also premium-free, but that is enforced elsewhere — in the
// get_digest_emails() RPC, which omits active members — not here.

import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { claimSends, releaseSends } from "../_shared/send-guard.ts";
import { logEmails } from "../_shared/email-log.ts";

const RESEND_API_KEY       = Deno.env.get("RESEND_API_KEY");
const SUPABASE_URL         = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const FROM_EMAIL           = Deno.env.get("NOTIFY_FROM_EMAIL") ?? "CastSlate <notifications@castslate.com>";
const CONTACT_EMAIL        = Deno.env.get("CONTACT_EMAIL") ?? "team@castslate.com";
const APP_URL              = (Deno.env.get("APP_URL") ?? "https://www.castslate.com").replace(/\/$/, "");

// ── Universal email footer "A · Cream Colophon" (approved 2026-09-10) ─────────
// The SAME helpers live in every CastSlate email function: send-notification-
// email, day2-getnoticed, premium-upsell, process-digest-queue, weekly-upsell,
// winback-run and member-announce. Change one, change all seven. Each email
// passes its own "why you got this" sentence, accent colour and unsubscribe URL.
const CS_CREAM = "#F3EEE6";

// ── Fixed welcome heroes (owner-chosen 2026-09-20, NOT the rotation) ───────
// A welcome email fires once and is a first impression, so it gets one chosen
// frame with a recognisable face rather than whatever email_hero_images serves
// that day. Candidates were rejected for faces that could not be read at a
// glance (sunglasses and shadow, a flight helmet and oxygen mask), so if you
// swap either of these, look at the face first.
const WELCOME_STILL = {
  url: "https://image.tmdb.org/t/p/w1280/vtTl849UKBVQ0Lr796Krjr90y0J.jpg",
  film: "Dune: Part Two", year: 2024,
  line: "Zendaya came up on the Disney Channel. Chalamet was doing off-Broadway. Nobody starts where they end up.",
};
const PREMIUM_STILL = {
  url: "https://image.tmdb.org/t/p/w1280/oRiUKwDpcqDdoLwPoA4FIRh3hqY.jpg",
  film: "Once Upon a Time in Hollywood", year: 2019,
  line: "A fading star and his stunt double. The whole film is about the unglamorous part of the job — the auditions, the day rates, the work between the work.",
};
// Casting-director welcome (2026-09-26, owner's pick). The film that won the
// first-ever casting Oscar (Cassandra Kulukundis, March 2026). Chosen frame has
// no weapon in it; several of this film's backdrops do, so re-check if swapped.
const CD_WELCOME_STILL = {
  url: "https://image.tmdb.org/t/p/w1280/gre7gyocZSuwd7M51CGlqsJqBmB.jpg",
  film: "One Battle After Another", year: 2025,
  line: "In March 2026, Cassandra Kulukundis won the first Oscar ever given for casting, for this film. The job finally has its own statue.",
};
// One full-width still plus its line. A plain <img> at natural 16:9 on purpose:
// a shorter crop would need a CSS background-image, which Outlook on Windows
// drops entirely and some Gmail setups strip.
function heroStill(st: {url:string;film:string;year:number;line:string}, capCol: string, inkCol: string): string {
  return `<tr><td style="padding:0;line-height:0"><img src="${st.url}" width="600" alt="" style="display:block;width:100%;height:auto;border:0"/></td></tr>
      <tr><td style="padding:14px 36px 0;text-align:center">
        <div style="font-size:10px;letter-spacing:.4px;color:${capCol};margin-bottom:6px">Still: <em>${st.film}</em> (${st.year})</div>
        <div style="font-family:Georgia,'Times New Roman',serif;font-size:15.5px;line-height:1.45;font-weight:700;color:${inkCol}">${st.line}</div>
      </td></tr>`;
}
// The photo an actor submitted for ONE role. Premium members upload many
// photos and pick a different one per submission, so the shortlist email must
// show applications.selected_photo_url for THAT application — never the
// current profile headshot, which may be a different photo entirely, and never
// a photo from another of their submissions.
//
// Served through Cloudflare's image resizer on media.castslate.com (files moved from Supabase
// Storage to Cloudflare R2 in 2026-12; this was Supabase's image transform before). The stored
// original is ~400 KB, far too heavy for an inbox. The resizer returns a 232x292 crop (2x the
// 116x146 the email draws) at a few KB with a real cache header, and "fit=cover" means an odd
// aspect ratio cannot distort the layout. The DB trigger cs_warm_decision_photo pre-loads the
// same URL, so keep the two in step.
//
// Only our own file links are used (new media.castslate.com links, or old Supabase links, which
// point at the same path). Private folders and anything else return undefined, so the email falls
// back to the badge layout rather than embedding a broken or surprise remote image.
const MEDIA_ORIGIN = "https://media.castslate.com";
function submissionPhotoUrl(raw: string | null | undefined): string | undefined {
  const url = (raw ?? "").trim();
  if (!url) return undefined;
  const sbPrefix = `${SUPABASE_URL.replace(/\/$/, "")}/storage/v1/object/public/`;
  let rest = "";
  if (url.startsWith(MEDIA_ORIGIN + "/")) rest = url.slice(MEDIA_ORIGIN.length + 1);
  else if (url.startsWith(sbPrefix)) rest = url.slice(sbPrefix.length);
  else return undefined;
  rest = rest.split(/[?#]/)[0];
  if (!rest || rest.startsWith("booking-uploads/") || rest.startsWith("casting-verification/")) return undefined;
  return `${MEDIA_ORIGIN}/cdn-cgi/image/width=232,height=292,fit=cover,quality=75/${rest}`;
}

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

const TWILIO_SID           = Deno.env.get("TWILIO_ACCOUNT_SID");
const TWILIO_TOKEN         = Deno.env.get("TWILIO_AUTH_TOKEN");
const TWILIO_FROM          = Deno.env.get("TWILIO_PHONE_NUMBER");

// Email provider abstraction. Defaults to Resend; set EMAIL_PROVIDER="ses" to
// route every send through Amazon SES (v2 API, SigV4-signed). Resend stays as fallback.
const EMAIL_PROVIDER        = (Deno.env.get("EMAIL_PROVIDER") ?? "resend").toLowerCase();
const AWS_ACCESS_KEY_ID     = Deno.env.get("AWS_ACCESS_KEY_ID");
const AWS_SECRET_ACCESS_KEY = Deno.env.get("AWS_SECRET_ACCESS_KEY");
const AWS_SES_REGION        = Deno.env.get("AWS_SES_REGION") ?? Deno.env.get("AWS_REGION") ?? "us-east-1";

// The only notification types withheld from a paying member. Everything not listed here
// reaches them exactly as it reaches a free account.
const PREMIUM_EMAIL_BLOCKED = new Set(["weekly_checkin", "activity_digest"]);

function emailConfigured(): boolean {
  return EMAIL_PROVIDER === "ses"
    ? !!(AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY)
    : !!RESEND_API_KEY;
}

interface SendEmailArgs { from:string; to:string[]; subject:string; html:string; text?:string; replyTo?:string; headers?:Record<string,string>; kind?:string; }
interface SendEmailResult { ok:boolean; id:string|null; err:string|null; status:number; }

async function sendEmail(a: SendEmailArgs): Promise<SendEmailResult> {
  if (EMAIL_PROVIDER === "ses") {
    if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY)
      return { ok:false, id:null, err:"AWS SES credentials not set", status:500 };
    try {
      const { AwsClient } = await import("https://esm.sh/aws4fetch@1.0.20");
      const aws = new AwsClient({ accessKeyId:AWS_ACCESS_KEY_ID, secretAccessKey:AWS_SECRET_ACCESS_KEY, region:AWS_SES_REGION, service:"ses" });
      // deno-lint-ignore no-explicit-any
      const content:any = { Simple:{ Subject:{ Data:a.subject, Charset:"UTF-8" }, Body:{ Html:{ Data:a.html, Charset:"UTF-8" } } } };
      if (a.text) content.Simple.Body.Text = { Data:a.text, Charset:"UTF-8" };
      if (a.headers) content.Simple.Headers = Object.entries(a.headers).map(([Name,Value])=>({ Name, Value }));
      // deno-lint-ignore no-explicit-any
      const payload:any = { FromEmailAddress:a.from, Destination:{ ToAddresses:a.to }, Content:content };
      if (a.replyTo) payload.ReplyToAddresses = [a.replyTo];
      const r = await aws.fetch(`https://email.${AWS_SES_REGION}.amazonaws.com/v2/email/outbound-emails`, {
        method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload),
      });
      const row = { to:a.to[0] ?? "", from:a.from, subject:a.subject, html:a.html, text:a.text, kind:a.kind ?? null };
      if (r.ok) {
        const d = await r.json().catch(()=>({}));
        await logEmails([{ ...row, message_id:d.MessageId ?? null, error:d.MessageId ? null : "no MessageId" }], "send-notification-email");
        return { ok:true, id:d.MessageId ?? null, err:null, status:r.status };
      }
      const err = await r.text();
      await logEmails([{ ...row, message_id:null, error:`Amazon SES ${r.status}: ${err}` }], "send-notification-email");
      return { ok:false, id:null, err, status:r.status };
    } catch (e) { return { ok:false, id:null, err:String(e), status:500 }; }
  }
  if (!RESEND_API_KEY) return { ok:false, id:null, err:"RESEND_API_KEY not set", status:500 };
  // deno-lint-ignore no-explicit-any
  const body:any = { from:a.from, to:a.to, subject:a.subject, html:a.html };
  if (a.text) body.text = a.text;
  if (a.replyTo) body.reply_to = a.replyTo;
  if (a.headers) body.headers = a.headers;
  const r = await fetch("https://api.resend.com/emails", {
    method:"POST", headers:{ Authorization:`Bearer ${RESEND_API_KEY}`, "Content-Type":"application/json" }, body:JSON.stringify(body),
  });
  if (r.ok) { const d = await r.json().catch(()=>({})); return { ok:true, id:d.id ?? null, err:null, status:r.status }; }
  return { ok:false, id:null, err:await r.text(), status:r.status };
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface NotifyRequest {
  to_user_id: string;
  type: "inbox_message" | "class_invitation" | "booking_approved" | "booking_declined" | "premium_welcome" | "new_actor_welcome" | "cd_welcome" | "casting_live" | "posting_approved" | "weekly_checkin" | "application_selected" | "application_hold" | "activity_digest";
  from_id?: string;
  from_name?: string;
  application_id?: string;
  casting_id?: string;
  class_title?: string;
  instructor_name?: string;
  // booking_* extras
  slot_label?: string;
  admin_note?: string;
  class_price?: string;
  class_id?: string;
  // weekly_checkin extra — this month's task (the email hook)
  task?: string;
  // application_selected extras (the "you've been shortlisted" email)
  project_name?: string;
  role_name?: string;
  cd_name?: string;
  // activity_digest extras (the daily "you're getting noticed" recap)
  profile_views?: number;
  shortlists?: number;
}

// Greeting name (2026-09-27): the first word of display_name, or "" when it is
// not a usable name — a handle (digits, _, @, .) or bare initials ("K", "D.A.",
// "MHG"). A trailing underscore is dropped ("Renee_" → "Renee"). Callers drop the
// name when it is empty ("Welcome to CastSlate", "Hi there,") — never "…, there".
// Names are already capitalized at the source (profiles_nice_display_name).
// Company-sounding names ("Office Casting", "Ethans Tv", "MHG LLC") also return "".
// Text in (brackets) or "quotes" is ignored first, so "Alex Lighting (Lighting Co.)"
// still greets Alex. Same rule as public.greeting_name() in the database.
const COMPANY_WORD = /(^|[^\p{L}])(llc|inc|ltd|corp|co|company|productions?|studios?|films|pictures|media|entertainment|casting|agency|management|models|records|tv|official)([^\p{L}]|$)/iu;
function greetName(displayName: unknown): string {
  const core = String(displayName ?? "").replace(/\([^)]*\)|“[^”]*”|"[^"]*"/g, " ");
  if (COMPANY_WORD.test(core)) return "";
  const w = (core.trim().split(/\s+/)[0] ?? "").replace(/_+$/, "");
  if (!w || /[0-9_@.]/.test(w) || !/[aeiouy]/i.test(w) || w.replace(/[^\p{L}]/gu, "").length < 2) return "";
  return w.charAt(0).toUpperCase() + w.slice(1);
}
const hiLine = (n: string) => n ? `Hi ${esc(n)},` : "Hi there,";
const withName = (n: string) => n ? `, ${esc(n)}` : "";

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ── Warm tonal email system ─────────────────────────────────────────────
// Cream "stationery" shell whose header/CTA/accent share one tone keyed to
// the emotion of the message: teal = trust, amber = chosen/reward, emerald =
// greenlit, stone = a soft no. A gold "foil" CTA is reserved for the two
// feel-special moments (a shortlist win and the Premium monthly note). This
// mirrors the approved "Warm Tonal" design demo 1:1.
type ToneName = "teal" | "amber" | "green" | "stone";
interface Tone { grad: string; solid: string; soft: string; rule: string; }
const TONES: Record<ToneName, Tone> = {
  teal:  { grad: "linear-gradient(150deg,#2f5b5c 0%,#4F8A8B 65%,#3a6c6d 100%)", solid: "#37696A", soft: "#EAF2F2", rule: "rgba(233,244,238,.5)" },
  amber: { grad: "linear-gradient(150deg,#A85F13 0%,#E0871F 70%,#b96c16 100%)", solid: "#B4711A", soft: "#FCF2E3", rule: "rgba(255,236,206,.55)" },
  green: { grad: "linear-gradient(150deg,#12502f 0%,#1B7A3B 68%,#155f31 100%)", solid: "#1B7A3B", soft: "#E7F4EC", rule: "linear-gradient(90deg,#E8B96A,rgba(232,185,106,0))" },
  stone: { grad: "linear-gradient(150deg,#544c42 0%,#6E655A 70%,#5a5249 100%)", solid: "#6E655A", soft: "#F1EEE7", rule: "rgba(240,236,228,.5)" },
};

// White rounded tile holding the CastSlate arrow mark — reads as the brand
// "cube" on any colored header, and survives clients that strip inline SVG.
function csLogo(): string {
  return `<span style="display:inline-block;background:#FBF8F1;border-radius:8px;padding:8px;line-height:0;vertical-align:middle;box-shadow:0 3px 10px rgba(0,0,0,0.18)"><img src="${APP_URL}/logo-email.png" alt="CastSlate" width="22" height="22" style="display:block"/></span>`;
}

// Tone-keyed detail card (session, shortlisted role, this week's task…).
function csBlock(tone: ToneName, kicker: string, title: string, sub?: string): string {
  const t = TONES[tone];
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 26px"><tr>
      <td style="background:${t.soft};border:1px solid ${t.solid}2b;border-left:3px solid ${t.solid};border-radius:10px;padding:18px 20px">
        <div style="font-size:10.5px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:${t.solid};margin:0 0 8px">${kicker}</div>
        <div style="font-family:Georgia,serif;font-size:20px;font-weight:700;color:#1A1A2E;line-height:1.25">${title}</div>
        ${sub ? `<div style="font-size:14px;color:#5A5A72;margin-top:5px">${sub}</div>` : ""}
      </td></tr></table>`;
}

interface ShellArgs {
  tone: ToneName; tag: string; foil?: boolean; heading: string;
  greeting?: string; body: string; mid?: string; cta: string; href: string; foot: string;
}
function emailShell(a: ShellArgs): string {
  const t = TONES[a.tone];
  const rule = t.rule.startsWith("linear") ? t.rule : `linear-gradient(90deg,${t.rule},rgba(255,255,255,0))`;
  const pill = a.foil
    ? `<span style="display:inline-block;background:linear-gradient(90deg,#F1D08A,#E8B96A);color:#231604;font-size:10px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;padding:6px 13px;border-radius:999px">${a.tag}</span>`
    : `<span style="display:inline-block;background:rgba(255,255,255,0.16);border:1px solid rgba(255,255,255,0.34);color:#FBF8F1;font-size:10px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;padding:5px 12px;border-radius:999px">${a.tag}</span>`;
  const cta = a.foil
    ? `<table cellpadding="0" cellspacing="0"><tr><td style="background:linear-gradient(90deg,#E8B96A,#C8761B);border-radius:10px;box-shadow:0 8px 20px -8px rgba(200,118,27,.7)"><a href="${APP_URL}${a.href}" style="display:inline-block;padding:15px 38px;font-size:14px;font-weight:800;letter-spacing:.2px;color:#231604;text-decoration:none">${a.cta} &rarr;</a></td></tr></table>`
    : `<table cellpadding="0" cellspacing="0"><tr><td style="background:${t.solid};border-radius:10px"><a href="${APP_URL}${a.href}" style="display:inline-block;padding:15px 36px;font-size:14px;font-weight:800;letter-spacing:.2px;color:#FBF8F1;text-decoration:none">${a.cta} &rarr;</a></td></tr></table>`;
  const greet = a.greeting ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.7;color:#5A5A72">${a.greeting}</p>` : "";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head>
<body style="margin:0;padding:0;background:${CS_CREAM};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:${CS_CREAM};padding:36px 22px"><tr><td align="center">
    <table width="560" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;background:#FBF8F1;border-radius:16px;overflow:hidden;box-shadow:0 1px 0 #EAE2D1">
      <tr><td style="background:${t.solid};background:${t.grad};padding:24px 36px 22px">
        <table cellpadding="0" cellspacing="0"><tr>
          <td style="vertical-align:middle;white-space:nowrap">${csLogo()}<span style="display:inline-block;vertical-align:middle;margin-left:12px;font-size:20px;font-weight:800;letter-spacing:-0.3px;color:#FBF8F1">CastSlate</span></td>
        </tr></table>
        <div style="margin-top:16px">${pill}</div>
        <div style="height:2px;background:${rule};margin-top:18px"></div>
      </td></tr>
      <tr><td style="padding:34px 36px 10px">
        <h1 style="margin:0 0 16px;font-family:Georgia,'Times New Roman',serif;font-size:30px;font-weight:700;color:#1A1A2E;letter-spacing:-0.4px;line-height:1.18">${a.heading}</h1>
        ${greet}
        <p style="margin:0 0 22px;font-size:15px;line-height:1.75;color:#5A5A72">${a.body}</p>
        ${a.mid ?? ""}
        ${cta}
      </td></tr>
      ${csFooterStripe(t.solid)}
    </table>
    ${csFooterA(a.foot, t.solid, `${APP_URL}/account-settings`)}
  </td></tr></table>
</body></html>`;
}

function inboxMessageHtml(firstName: string, fromName?: string, projectName?: string): string {
  const about = projectName ? ` about <strong>${esc(projectName)}</strong>` : "";
  const body = fromName
    ? `<strong>${esc(fromName)}</strong> sent you a message${about}. Open your inbox to read it and reply.`
    : `You received a new message${about}. Open your inbox to read it and reply.`;
  return emailShell({
    tone: "teal", tag: "New message", heading: "You have a new message",
    greeting: hiLine(firstName), body,
    cta: "Open inbox", href: "/inbox",
    foot: "You're receiving this because you have an account on CastSlate.",
  });
}

function classInvitationHtml(firstName: string, classTitle: string, instructorName?: string): string {
  const sub = instructorName ? `with ${esc(instructorName)}` : undefined;
  return emailShell({
    tone: "amber", tag: "Private invitation", heading: "You've been personally selected",
    body: `${firstName ? `Hi ${esc(firstName)}` : "Hi there"} &mdash; our team reviewed your profile and selected you for a private, one-on-one training session with a top industry professional. Spots are limited and offered by invitation only.`,
    mid: csBlock("amber", "Private invitation", esc(classTitle), sub),
    cta: "View my invitation", href: "/talent-dashboard",
    foot: "You're receiving this because a private invitation was sent to your CastSlate account.",
  });
}

function bookingApprovedHtml(firstName: string, classTitle: string, slotLabel?: string, classPrice?: string, classId?: string): string {
  const parts: string[] = [];
  if (slotLabel) parts.push(esc(slotLabel));
  if (classPrice) parts.push(esc(classPrice));
  const href = classId ? `/classes?class=${encodeURIComponent(classId)}` : "/classes";
  return emailShell({
    tone: "green", tag: "Approved", heading: "You're approved — reserve your seat",
    greeting: firstName ? `Good news, ${esc(firstName)} —` : "Good news —",
    body: "Your booking request for the session below was approved. Your spot is held for <strong>48 hours</strong> — complete payment to lock it in.",
    mid: csBlock("green", "Session", esc(classTitle), parts.join(" &middot; ") || undefined),
    cta: "Complete payment", href,
    foot: "You're receiving this because you requested a class booking on CastSlate.",
  });
}

function bookingDeclinedHtml(firstName: string, classTitle: string, adminNote?: string): string {
  const note = adminNote ? `<br/><br/>${esc(adminNote)}` : "";
  return emailShell({
    tone: "stone", tag: "Update", heading: "An update on your booking request",
    greeting: hiLine(firstName),
    body: `Thanks for your interest in <strong>${esc(classTitle)}</strong>. Unfortunately we couldn't approve your request this time — this session filled up quickly. New dates are opening soon.${note}`,
    cta: "Browse classes", href: "/classes",
    foot: "You're receiving this because you requested a class booking on CastSlate.",
  });
}

function monthlyCheckinHtml(firstName: string, task?: string): string {
  return emailShell({
    tone: "amber", foil: true, tag: "Manager Mode &middot; Monthly check-in",
    heading: "Your monthly career note is ready",
    body: `${firstName ? `Hi ${esc(firstName)}` : "Hi there"} &mdash; your personalized Manager Mode check-in is waiting in your inbox — one focused step for the month ahead.`,
    mid: task ? csBlock("amber", "This month's task", esc(task)) : undefined,
    cta: "Open my note", href: "/inbox",
    foot: "You're receiving this because Manager Mode is on for your account.",
  });
}

function premiumWelcomeHtml(firstName: string): string {
  // Scheme "B" (Foil Edition), approved 2026-09-20. The six features used to be
  // boxed lavender cards; they are now open rows with hairline rules, exactly
  // like the three steps in newActorWelcomeHtml — one family, and the paid mail
  // is the dressed-up sibling rather than a different email. Premium reads as
  // premium through materials, not layout: champagne icon tiles with a gold
  // foil ring, serif feature titles, a gold section rule and 01–06 numerals.
  // Backdrop (2026-09-22): "Projector beam" — a dark screening room with a gold
  // beam spilling round the card, email/backgrounds/welcome-premium-projector.jpg
  // on the outer table. It fades to CS_CREAM just above the card bottom so the
  // footer stays on cream; fallback is plain cream. Made by
  // tools/make-welcome-backgrounds.py — re-measure the fade there if this email
  // gets longer or shorter.
  // Icons are PNGs (email/step-icons/pw-*-foil.png) for the same reason the
  // free welcome's are: emoji are a font and render differently, or as a tofu
  // box, across clients. Regenerate with tools/make-step-icons.py, never edit
  // the PNGs by hand.
  const row = (icon: string, n: number, title: string, body: string) => `
    <tr><td class="pw-row" height="104" style="height:104px;${n === 1 ? "" : "border-top:1px solid #EADFC8;"}padding:0">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td class="pw-ico" width="86" valign="middle" style="width:86px">
          <img src="${APP_URL}/email/step-icons/${icon}-foil.png" width="66" height="66" alt="" style="display:block;width:66px;height:66px;border:0"/>
        </td>
        <td valign="middle" style="padding-left:6px">
          <div class="pw-t" style="font-family:Georgia,'Times New Roman',serif;font-size:18px;font-weight:700;color:#1A1A2E;margin:0 0 4px;letter-spacing:-0.2px">${title}</div>
          <div class="pw-b" style="font-size:13.5px;line-height:1.55;color:#555">${body}</div>
        </td>
        <td class="pw-n" width="42" valign="middle" align="right" style="width:42px">
          <div style="font-family:Georgia,'Times New Roman',serif;font-size:19px;font-weight:700;color:#D6AA60;letter-spacing:0.5px">${String(n).padStart(2, "0")}</div>
        </td>
      </tr></table>
    </td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
@media only screen and (max-width:480px){
  /* 12px gutter (was 4px) so a frame of the projector backdrop shows round
     the card on a phone; costs ~16px of text width, approved 2026-09-22. */
  .pw-outer{padding:16px 12px!important}
  .mast-pad{padding:24px 18px!important}
  .mast-pill{display:none!important}
  .mast-word{font-size:19px!important}
  .mast-sub{font-size:10px!important;letter-spacing:1.4px!important}
  .pw-pad{padding-left:20px!important;padding-right:20px!important}
  .pw-note{padding-left:16px!important;padding-right:16px!important}
  /* A narrower column wraps more, so the desktop row height stops fitting the
     body copy. A taller floor keeps all six rows level. The 01–06 numerals are
     decoration and there is no width for them, so they go. */
  .pw-row{height:132px!important}
  .pw-ico{width:66px!important}
  .pw-n{display:none!important}
  .pw-t{font-size:16.5px!important}
  .pw-b{font-size:13px!important}
}
</style></head><body style="margin:0;padding:0;background:${CS_CREAM};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" background="${APP_URL}/email/backgrounds/welcome-premium-projector.jpg" bgcolor="${CS_CREAM}" style="background-color:${CS_CREAM};background-image:url(${APP_URL}/email/backgrounds/welcome-premium-projector.jpg);background-position:center top;background-repeat:no-repeat"><tr><td class="pw-outer" align="center" style="padding:40px 20px">
    <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;max-width:600px;width:100%">
      <tr><td class="mast-pad" style="background:#2E3050;background:radial-gradient(ellipse 72% 125% at 50% 102%,rgba(242,179,96,.36) 0%,rgba(240,176,96,.11) 46%,rgba(240,176,96,0) 72%),linear-gradient(118deg,#26273F 0%,#33355A 52%,#3E4168 100%);border-top:3px solid #C9A227;padding:34px 36px 32px">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td valign="middle" style="width:52px">
            <span style="display:inline-block;background:#ffffff;border-radius:12px;padding:9px;line-height:0;box-shadow:0 4px 14px rgba(0,0,0,0.20)">
              <img src="${APP_URL}/logo-email.png" alt="CastSlate" width="30" height="30" style="display:block"/>
            </span>
          </td>
          <td valign="middle" style="padding-left:14px">
            <div class="mast-word" style="font-size:22px;font-weight:800;color:#ffffff;letter-spacing:-0.5px;line-height:1.1">CastSlate</div>
            <div class="mast-sub" style="margin-top:4px;font-size:11px;font-weight:600;color:#CFCFE4;letter-spacing:2px;text-transform:uppercase">Premium membership</div>
          </td>
          <td class="mast-pill" valign="middle" align="right" style="padding-left:12px">
            <span style="display:inline-block;background:#D9B65C;background:linear-gradient(135deg,#F0D79B,#C9A227);border:1px solid #E6C77E;color:#3A2A08;font-size:11px;font-weight:800;letter-spacing:1px;padding:6px 14px;border-radius:20px;text-transform:uppercase;white-space:nowrap">Premium member</span>
          </td>
        </tr></table>
      </td></tr>
      ${heroStill(PREMIUM_STILL, "#A8472A", "#1A1A2E")}
      <tr><td class="pw-pad" style="padding:36px 36px 8px">
        <h1 style="margin:0 0 14px;font-size:25px;font-weight:800;color:#1A1A2E;letter-spacing:-0.5px">Welcome to CastSlate Premium${withName(firstName)} 🎬</h1>
        <p style="margin:0 0 10px;font-size:16px;line-height:1.65;color:#555">You're all set. Premium unlocks everything you need to get seen — and the more complete your profile, the more castable you become.</p>
        <p style="margin:0 0 24px;font-size:15px;line-height:1.65;color:#555">Here's how to get the most out of it:</p>
      </td></tr>
      <tr><td class="pw-pad" style="padding:4px 36px 8px">
        <table width="100%" cellpadding="0" cellspacing="0">
          <tr><td style="padding:0 0 14px">
            <table width="100%" cellpadding="0" cellspacing="0"><tr>
              <td width="30" style="width:30px"><div style="height:1px;line-height:1px;font-size:0;background:#D6AA60">&nbsp;</div></td>
              <td style="padding:0 10px;white-space:nowrap;font-size:10.5px;font-weight:800;letter-spacing:2px;text-transform:uppercase;color:#9A7B2E">Your membership includes</td>
              <td><div style="height:1px;line-height:1px;font-size:0;background:#EADFC8">&nbsp;</div></td>
            </tr></table>
          </td></tr>
          ${row("pw-calendar", 1, "Manager Mode &mdash; your monthly check-in", "One focused task each month, waiting in your CastSlate inbox.")}
          ${row("pw-upload", 2, "Upload everything you can", "Photos, all your stats, <strong>'Cast Me As'</strong> videos and your <strong>7-second Actor's Slate</strong>.")}
          ${row("pw-reel", 3, "Unlimited storage", "Demo reels, video clips and photos with no limits. Show your full range.")}
          ${row("pw-message", 4, "Message casting directors", "Send video messages directly to CDs, right from the platform.")}
          ${row("pw-directory", 5, "Agency, Casting &amp; School Directories", "<strong>650+</strong> agencies and managers and <strong>222</strong> active casting offices, with how each one takes submissions, plus all <strong>351</strong> acting schools &amp; film programs, in LA &amp; NY.")}
          ${row("pw-bizcard", 6, "Actor Business Card + QR code", "One scan opens your full profile, reels, slate and stats for any industry pro.")}
          ${row("pw-ticket", 7, "Monthly industry events", "Every vetted, in-person event in New York and LA this month, waiting at <a href=\"${APP_URL}/events\" style=\"color:#9A4127;font-weight:700;text-decoration:none\">castslate.com/events</a>.")}
        </table>
      </td></tr>
      <!-- "How to waste your membership" note -->
      <tr><td class="pw-pad" style="padding:18px 36px 6px">
        <table width="100%" cellpadding="0" cellspacing="0" style="background:#FBEEE7;border:1px solid #F1D6C8;border-radius:16px">
          <tr><td class="pw-note" style="padding:26px 26px 8px">
            <div style="font-size:10.5px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:#A8472A;margin:0 0 8px">If you're just starting out</div>
            <div style="font-family:Georgia,'Times New Roman',serif;font-size:25px;font-weight:700;color:#1A1A2E;letter-spacing:-0.3px;line-height:1.2;margin:0 0 10px">How to waste your membership</div>
            <div style="font-size:15px;line-height:1.7;color:#5a4a44">We've seen a lot of Premium profiles, and there are three tried-and-true ways to get absolutely nothing out of yours. Please don't try any of them.</div>
          </td></tr>

          <!-- Waste #1 -->
          <tr><td class="pw-note" style="padding:18px 26px 4px">
            <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 10px"><tr>
              <td width="40" valign="middle" style="width:40px"><span style="display:inline-block;width:30px;height:30px;line-height:30px;text-align:center;border-radius:15px;background:#9A4127;color:#ffffff;font-size:14px;font-weight:800">1</span></td>
              <td valign="middle" style="font-size:16px;font-weight:800;color:#1A1A2E;line-height:1.35">Upload one or two photos… and call it a day</td>
            </tr></table>
            <div style="font-size:14.5px;line-height:1.7;color:#555;margin:0 0 10px">It's the classic move: one lonely headshot, maybe a second, and not a single video. Your storage is <strong>unlimited</strong>, so you can upload literally <strong>hundreds</strong> of photos and videos. Fill it up and your profile becomes your own personal website.</div>
            <div style="font-size:14.5px;line-height:1.7;color:#555">Casting directors, agents and managers today want to see you <strong>on video</strong>. No professional footage? No problem. Grab your phone and record a monologue, or shoot a scene with a friend. Nobody in the industry cares whether it was shot on an ARRI Alexa or an iPhone. They care about <strong>the acting</strong>.</div>
          </td></tr>

          <!-- Waste #2 -->
          <tr><td class="pw-note" style="padding:20px 26px 4px">
            <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 10px"><tr>
              <td width="40" valign="middle" style="width:40px"><span style="display:inline-block;width:30px;height:30px;line-height:30px;text-align:center;border-radius:15px;background:#9A4127;color:#ffffff;font-size:14px;font-weight:800">2</span></td>
              <td valign="middle" style="font-size:16px;font-weight:800;color:#1A1A2E;line-height:1.35">Never print a single business card</td>
            </tr></table>
            <div style="font-size:14.5px;line-height:1.7;color:#555;margin:0 0 10px">The runner-up: ignore the built-in <strong>Business Card builder</strong> and its <strong>three printable mailing cards</strong>, and never open the <strong>Talent Agency &amp; Manager Directory</strong> or the <strong>Casting Companies Directory</strong>.</div>
            <div style="font-size:14.5px;line-height:1.7;color:#555">Do the opposite. Print your cards and start mailing agents, managers and casting offices now. In this industry you never know whose desk your card will land on, and you might be exactly the face and energy they're looking for. Nobody is going to knock on your door. You have to go out there and let them know you exist.</div>
          </td></tr>

          <!-- Waste #3: events (owner, 2026-12-07) -->
          <tr><td class="pw-note" style="padding:20px 26px 4px">
            <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 10px"><tr>
              <td width="40" valign="middle" style="width:40px"><span style="display:inline-block;width:30px;height:30px;line-height:30px;text-align:center;border-radius:15px;background:#9A4127;color:#ffffff;font-size:14px;font-weight:800">3</span></td>
              <td valign="middle" style="font-size:16px;font-weight:800;color:#1A1A2E;line-height:1.35">Never leave your laptop</td>
            </tr></table>
            <div style="font-size:14.5px;line-height:1.7;color:#555;margin:0 0 10px">Submitting online matters, but a lot of parts go to someone the director has already met. Filmmakers are out every week at screenings, festivals, panels and mixers, and that's where you need to be. Every month CastSlate lists <strong>dozens of in-person industry events</strong> in New York and Los Angeles, <strong>12 months a year</strong>. Whether you live in New York, live in LA, or are flying from one to the other, open the <a href="${APP_URL}/events" style="color:#9A4127;font-weight:700;text-decoration:none">Events section</a> first and plan your nights around it.</div>
            <div style="font-size:14.5px;line-height:1.7;color:#555">And always bring your <strong>CastSlate Actor Card</strong>. Hand it to a filmmaker, they scan the QR code, and your full profile, reels and slate open on their phone <strong>in seconds</strong>. The conversation ends when you walk away. Your card stays in their pocket. That's how "nice to meet you" turns into "come read for this."</div>
          </td></tr>

          <!-- What they actually care about -->
          <tr><td class="pw-note" style="padding:22px 26px 4px">
            <div style="border-top:1px dashed #F1D6C8;padding-top:20px">
              <div style="font-size:16px;font-weight:800;color:#1A1A2E;margin:0 0 6px">What they actually care about</div>
              <div style="font-size:14.5px;line-height:1.7;color:#555">Fill out your whole profile: write your bio and add your measurements and credits. No credits yet? That's completely fine. Filmmakers aren't reading long résumés. They care about two things: <strong>do you have basic acting ability</strong>, and <strong>are you the right person for the part?</strong> If you are, they'll cast you and coach you through the rest. They know the tricks.</div>
            </div>
          </td></tr>

          <!-- Johnny Depp story -->
          <tr><td class="pw-note" style="padding:18px 26px 6px">
            <table width="100%" cellpadding="0" cellspacing="0"><tr>
              <td style="background:#ffffff;border:1px solid #F1D6C8;border-left:3px solid #C4623F;border-radius:10px;padding:16px 18px">
                <div style="font-size:10.5px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:#A8472A;margin:0 0 7px">Case in point</div>
                <div style="font-family:Georgia,'Times New Roman',serif;font-size:15.5px;line-height:1.65;color:#1A1A2E">Johnny Depp never planned to be an actor. He came to Los Angeles chasing a music career, and when the band wasn't paying the rent, a friend introduced him to an agent. He walked into his first audition with no acting experience at all, and his look caught the director's eye on the spot. That role was <em>A Nightmare on Elm Street</em>, and the rest is history.</div>
              </td>
            </tr></table>
          </td></tr>

          <tr><td class="pw-note" style="padding:16px 26px 24px">
            <div style="font-size:15px;line-height:1.7;color:#5a4a44"><strong style="color:#1A1A2E">So don't waste it.</strong> Fill your profile with video, mail your cards, and get out to the events. Nobody can cast you if they don't know you exist. We're rooting for you.</div>
          </td></tr>
        </table>
      </td></tr>
      <tr><td class="pw-pad" style="padding:22px 36px 36px" align="center">
        <a href="${APP_URL}/talent-dashboard" style="display:inline-block;background:#9A4127;background:linear-gradient(90deg,#C4623F,#9A4127);color:#fff;text-decoration:none;padding:15px 40px;border-radius:10px;font-weight:800;font-size:15px;letter-spacing:0.1px;border:1px solid #E0BE7A">Complete Your Profile →</a>
      </td></tr>
      ${csFooterStripe("#9A4127")}
    </table>
    ${csFooterA("You're receiving this because you upgraded to CastSlate Premium.", "#9A4127", `${APP_URL}/account-settings`)}
  </td></tr></table>
</body></html>`;
}

function newActorWelcomeHtml(firstName: string): string {
  // Scheme "F", approved 2026-09-20. Terracotta is not an arbitrary warm colour:
  // it is the exact SHORTLIST_TONE band, the colour this platform already uses
  // for the best news an actor gets, so meeting it on day one is consistent
  // rather than decorative. The navy masthead carries the same honey glow as
  // the morning upsell. Step icons are PNGs (email/step-icons/*-clay.png)
  // because emoji are a font and render differently, or as a tofu box, across
  // clients; regenerate with tools/make-step-icons.py, never edit the PNGs.
  // Logo (2026-12-22, owner): the website's real arrow on the cream tile and the DM Sans
  // name, as PNGs. logo-email.png is an older, fatter black arrow; don't use it here.
  // Backdrop (2026-09-22): daytime "Stage gels" — terracotta, honey, teal and
  // plum washes, email/backgrounds/welcome-free-gels.jpg on the outer table,
  // fading to CS_CREAM above the card bottom (footer stays on cream). Made by
  // tools/make-welcome-backgrounds.py; re-measure the fade if the email changes.
  const step = (icon: string, n: number, title: string, body: string) => `
    <tr><td class="stp" height="112" style="height:112px;${n === 1 ? "" : "border-top:1px solid #F1D6C8;"}padding:0">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td class="stp-i" width="86" valign="middle" style="width:86px">
          <img src="${APP_URL}/email/step-icons/${icon}.png" width="66" height="66" alt="" style="display:block;width:66px;height:66px;border:0"/>
        </td>
        <td valign="middle" style="padding-left:6px">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:#A8472A;margin:0 0 4px">Step ${n}</div>
          <div class="stp-t" style="font-size:16px;font-weight:800;color:#1A1A2E;margin:0 0 3px">${title}</div>
          <div class="stp-b" style="font-size:13.5px;line-height:1.55;color:#555">${body}</div>
        </td>
      </tr></table>
    </td></tr>`;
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
  .stp{height:150px!important}
  .stp-i{width:66px!important}
  .stp-t{font-size:15px!important}
  .stp-b{font-size:13px!important}
  .row-pad{padding-left:20px!important;padding-right:20px!important}
}
</style></head>
<body style="margin:0;padding:0;background:${CS_CREAM};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" background="${APP_URL}/email/backgrounds/welcome-free-gels.jpg" bgcolor="${CS_CREAM}" style="background-color:${CS_CREAM};background-image:url(${APP_URL}/email/backgrounds/welcome-free-gels.jpg);background-position:center top;background-repeat:no-repeat;padding:40px 20px"><tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;max-width:600px;width:100%">

      <tr><td class="mast-pad" style="background:#2E3050;background:radial-gradient(ellipse 72% 125% at 50% 102%,rgba(242,179,96,.36) 0%,rgba(240,176,96,.11) 46%,rgba(240,176,96,0) 72%),linear-gradient(118deg,#26273F 0%,#33355A 52%,#3E4168 100%);border-top:3px solid #4A4C74;padding:34px 36px 32px">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td valign="middle" style="width:52px">
            <img src="${APP_URL}/logo-email-mark-cream.png" alt="" width="48" height="48" style="display:block;border:0"/>
          </td>
          <td valign="middle" style="padding-left:14px">
            <img src="${APP_URL}/logo-email-word-white.png" alt="CastSlate" width="115" height="30" style="display:block;border:0;color:#ffffff;font-size:22px;font-weight:800;line-height:30px"/>
            <div class="mast-sub" style="margin-top:4px;font-size:11px;font-weight:600;color:#CFCFE4;letter-spacing:2px;text-transform:uppercase">Get seen. Get cast.</div>
          </td>
          <td class="mast-pill" valign="middle" align="right" style="padding-left:12px">
            <span style="display:inline-block;background:rgba(255,255,255,0.18);border:1px solid rgba(255,255,255,0.28);color:#f2fbfb;font-size:11px;font-weight:700;letter-spacing:0.5px;padding:5px 13px;border-radius:20px;text-transform:uppercase;white-space:nowrap">Get started</span>
          </td>
        </tr></table>
      </td></tr>

      ${heroStill(WELCOME_STILL, "#A8472A", "#1A1A2E")}

      <tr><td class="row-pad" style="padding:36px 36px 8px">
        <h1 style="margin:0 0 14px;font-size:25px;font-weight:800;color:#1A1A2E;letter-spacing:-0.5px">Welcome to CastSlate${withName(firstName)} 🎬</h1>
        <p style="margin:0 0 10px;font-size:16px;line-height:1.65;color:#555">Your account is live. You&rsquo;re about <strong>two minutes</strong> from being ready to apply to real castings — here&rsquo;s all it takes.</p>
        <p style="margin:0 0 24px;font-size:15px;line-height:1.65;color:#555">Follow these three steps in order:</p>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 8px">
        <table width="100%" cellpadding="0" cellspacing="0">
          ${step("step-headshot-clay", 1, "Add your headshot", "Required before you can submit. A clean, well-lit phone photo works — add more later.")}
          ${step("step-basics-clay", 2, "Fill in your basics", "Your stats and a short bio, so a casting director knows who they&rsquo;re looking at.")}
          ${step("step-submission-clay", 3, "Send your first submission", "Your first one is free. Find a role that fits — every submission is reviewed individually.")}
        </table>
      </td></tr>

      <tr><td class="row-pad" style="padding:22px 36px 26px" align="center">
        <a href="${APP_URL}/my-profile" style="display:inline-block;background:#9A4127;background:linear-gradient(90deg,#C4623F,#9A4127);color:#fff;text-decoration:none;padding:15px 40px;border-radius:10px;font-weight:800;font-size:15px;letter-spacing:0.1px">Add my headshot &rarr;</a>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 30px">
        <div style="background:#FBEEE7;border:1px dashed #F1D6C8;border-radius:12px;padding:16px 18px">
          <div style="font-size:13px;font-weight:800;color:#1A1A2E;margin:0 0 4px">Want to move faster?</div>
          <div style="font-size:13.5px;line-height:1.6;color:#555">Premium is <strong>$129 a year ($10.75/month)</strong>, or $17.99/month — it unlocks <strong>unlimited submissions</strong>, unlimited photos &amp; videos, your Actor&rsquo;s Slate, an Actor Business Card with a QR code, the <strong>Talent Agency &amp; Manager Directory</strong> — 650+ agencies and management companies across LA and New York — the <strong>Casting Companies Directory</strong> — 222 active casting offices, 93 of them accepting headshots — and the full <strong>Acting &amp; Film School Directory</strong> — 351 schools and film programs. Start free — upgrade whenever you&rsquo;re ready.</div>
        </div>
      </td></tr>

      ${csFooterStripe("#9A4127")}

    </table>
    ${csFooterA("You're receiving this because you created a CastSlate account.", "#9A4127", `${APP_URL}/account-settings`)}
  </td></tr></table>
</body></html>`;
}

// Casting-director welcome — "Midnight & Gold Foil", approved 2026-09-26.
// The industry sibling of newActorWelcomeHtml: identical structure (masthead,
// hero still + line, three open steps, one CTA, tip box, footer A) so the two
// read as one family, but a near-black masthead with a gold glow, gold step
// icons (email/step-icons/step-cd-*-gold.png, tools/make-step-icons.py), a gold
// CTA with navy text, and its own backdrop (email/backgrounds/welcome-cd-
// midnight.jpg, tools/make-welcome-backgrounds.py) that fades to CS_CREAM
// above the card bottom. Only industry accounts get this; see
// send_new_actor_welcome_email() / process_due_welcomes() for the routing.
function cdWelcomeHtml(firstName: string): string {
  const step = (icon: string, n: number, title: string, body: string) => `
    <tr><td class="stp" height="112" style="height:112px;${n === 1 ? "" : "border-top:1px solid #EFE4C9;"}padding:0">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td class="stp-i" width="86" valign="middle" style="width:86px">
          <img src="${APP_URL}/email/step-icons/${icon}.png" width="66" height="66" alt="" style="display:block;width:66px;height:66px;border:0"/>
        </td>
        <td valign="middle" style="padding-left:6px">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:#9C7A2E;margin:0 0 4px">Step ${n}</div>
          <div class="stp-t" style="font-size:16px;font-weight:800;color:#1A1A2E;margin:0 0 3px">${title}</div>
          <div class="stp-b" style="font-size:13.5px;line-height:1.55;color:#555">${body}</div>
        </td>
      </tr></table>
    </td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
@media only screen and (max-width:480px){
  .mast-pill{display:none!important}
  .mast-pad{padding:24px 18px!important}
  .mast-word{font-size:19px!important}
  .mast-sub{font-size:10px!important;letter-spacing:1.4px!important}
  .stp{height:150px!important}
  .stp-i{width:66px!important}
  .stp-t{font-size:15px!important}
  .stp-b{font-size:13px!important}
  .row-pad{padding-left:20px!important;padding-right:20px!important}
}
</style></head>
<body style="margin:0;padding:0;background:${CS_CREAM};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" background="${APP_URL}/email/backgrounds/welcome-cd-midnight.jpg" bgcolor="${CS_CREAM}" style="background-color:${CS_CREAM};background-image:url(${APP_URL}/email/backgrounds/welcome-cd-midnight.jpg);background-position:center top;background-repeat:no-repeat;padding:40px 20px"><tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;max-width:600px;width:100%">

      <tr><td class="mast-pad" style="background:#1C1F33;background:radial-gradient(ellipse 72% 125% at 50% 102%,rgba(222,182,96,.42) 0%,rgba(222,182,96,.13) 46%,rgba(222,182,96,0) 72%),linear-gradient(118deg,#0F111D 0%,#1A1D31 52%,#252943 100%);border-top:3px solid #B8923F;padding:34px 36px 32px">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td valign="middle" style="width:52px">
            <span style="display:inline-block;background:#ffffff;border-radius:12px;padding:9px;line-height:0;box-shadow:0 4px 14px rgba(0,0,0,0.20)">
              <img src="${APP_URL}/logo-email.png" alt="CastSlate" width="30" height="30" style="display:block"/>
            </span>
          </td>
          <td valign="middle" style="padding-left:14px">
            <div class="mast-word" style="font-size:22px;font-weight:800;color:#ffffff;letter-spacing:-0.5px;line-height:1.1">CastSlate</div>
            <div class="mast-sub" style="margin-top:4px;font-size:11px;font-weight:600;color:#D9CFB4;letter-spacing:2px;text-transform:uppercase">For casting professionals</div>
          </td>
          <td class="mast-pill" valign="middle" align="right" style="padding-left:12px">
            <span style="display:inline-block;background:rgba(255,255,255,0.16);border:1px solid rgba(255,255,255,0.28);color:#ffffff;font-size:11px;font-weight:700;letter-spacing:0.5px;padding:5px 13px;border-radius:20px;text-transform:uppercase;white-space:nowrap">Welcome</span>
          </td>
        </tr></table>
      </td></tr>

      ${heroStill(CD_WELCOME_STILL, "#9C7A2E", "#1A1A2E")}

      <tr><td class="row-pad" style="padding:36px 36px 8px">
        <h1 style="margin:0 0 14px;font-size:25px;font-weight:800;color:#1A1A2E;letter-spacing:-0.5px">Welcome to CastSlate${withName(firstName)} 🎬</h1>
        <p style="margin:0 0 10px;font-size:16px;line-height:1.65;color:#555">Your casting account is ready. You&rsquo;re a few minutes from putting your first role in front of actors — here&rsquo;s the whole process.</p>
        <p style="margin:0 0 24px;font-size:15px;line-height:1.65;color:#555">Three steps, in this order:</p>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 8px">
        <table width="100%" cellpadding="0" cellspacing="0">
          ${step("step-cd-verify-gold", 1, "Verify your identity", "A quick ID check so actors know your casting is real. Our team then switches on posting for your account.")}
          ${step("step-cd-post-gold", 2, "Post your first casting", "Add each role with its age range, gender and a clear description. Your casting goes live after a quick review.")}
          ${step("step-cd-review-gold", 3, "Review submissions", "Swipe or grid view. Shortlist, hold, or message actors directly — they get an email the moment you do.")}
        </table>
      </td></tr>

      <tr><td class="row-pad" style="padding:22px 36px 26px" align="center">
        <a href="${APP_URL}/dashboard" style="display:inline-block;background:#B08634;background:linear-gradient(90deg,#DDB864,#A8812F);color:#1A1A2E;text-decoration:none;padding:15px 40px;border-radius:10px;font-weight:800;font-size:15px;letter-spacing:0.1px">Go to my dashboard &rarr;</a>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 30px">
        <div style="background:#FBF5E6;border:1px dashed #EFE2BF;border-radius:12px;padding:16px 18px">
          <div style="font-size:13px;font-weight:800;color:#1A1A2E;margin:0 0 4px">Good to know</div>
          <div style="font-size:13.5px;line-height:1.6;color:#555">Posting a casting is <strong>free right now</strong>. Creating your account is always free. Questions about your first posting? Just reply to this email and a real person on our team will answer.</div>
        </div>
      </td></tr>

      ${csFooterStripe("#A8812F")}

    </table>
    ${csFooterA("You're receiving this because you created a CastSlate casting account.", "#8C6A22", `${APP_URL}/account-settings`)}
  </td></tr></table>
</body></html>`;
}

// "Your casting is live" — to the casting director, the moment an admin approves
// their post and it is visible on Browse Castings (castings_live_email trigger /
// process_casting_live_emails). Design "B · Greenlit emerald", approved
// 2026-09-26: the emerald of the decision emails with a gold top rule, no images.
// The copy about HOW submissions arrive is deliberately true to the product:
// self-submissions appear one by one as actors apply; CastSlate Submit delivers a
// matched batch at once. It does not promise any automatic holding/release.
interface LiveCasting { title: string; type: string | null; location: string | null; deadline: string | null; roles: number; slug: string | null; }
function castingLiveHtml(firstName: string, c: LiveCasting): string {
  const acc = "#1B7A3B", accDark = "#17693A", line = "#D8EDDF", card = "#E7F4EC", cardBd = "#C9E6D3";
  let closes = "";
  if (c.deadline) {
    const d = new Date(String(c.deadline).slice(0, 10) + "T12:00:00Z");
    if (!isNaN(d.getTime())) closes = "Submissions close " + d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  }
  const meta = [c.type, c.roles ? `${c.roles} role${c.roles === 1 ? "" : "s"}` : "", c.location, closes]
    .filter((x) => x && String(x).trim()).map((x) => esc(String(x))).join(" &middot; ");
  const castingHref = c.slug ? `${APP_URL}/casting/${encodeURIComponent(c.slug)}` : `${APP_URL}/dashboard`;
  const step = (n: number, title: string, body: string, last = false) => `
      <tr><td style="padding:${n === 1 ? "0" : "16px"} 0 ${last ? "0" : "16px"};${n === 1 ? "" : `border-top:1px solid ${line};`}">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td width="44" valign="top" style="width:44px;padding-top:1px"><table cellpadding="0" cellspacing="0"><tr><td width="30" height="30" align="center" style="width:30px;height:30px;background:${card};border:1px solid ${cardBd};border-radius:15px;font-size:13px;font-weight:800;line-height:30px;color:${accDark};text-align:center">${n}</td></tr></table></td>
          <td valign="top"><div style="font-size:15.5px;font-weight:800;color:#1A1A2E;margin:0 0 3px">${title}</div><div style="font-size:14px;line-height:1.6;color:#555">${body}</div></td>
        </tr></table>
      </td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
@media only screen and (max-width:480px){
  .mast-pad{padding:24px 18px!important}
  .mast-pill{display:none!important}
  .mast-word{font-size:19px!important}
  .mast-sub{font-size:10px!important;letter-spacing:1.4px!important}
  .row-pad{padding-left:20px!important;padding-right:20px!important}
  .h1{font-size:23px!important}
}
</style></head>
<body style="margin:0;padding:0;background:${CS_CREAM};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:${CS_CREAM};padding:40px 20px"><tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;max-width:600px;width:100%">
      <tr><td class="mast-pad" style="background:#1B7A3B;background:radial-gradient(ellipse 72% 125% at 50% 102%,rgba(232,185,106,.30) 0%,rgba(232,185,106,.09) 46%,rgba(232,185,106,0) 72%),linear-gradient(118deg,#0F4A2B 0%,#17693A 52%,#1E8046 100%);border-top:3px solid #E8B96A;padding:30px 36px 28px">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td valign="middle" style="width:52px"><span style="display:inline-block;background:#ffffff;border-radius:12px;padding:9px;line-height:0;box-shadow:0 4px 14px rgba(0,0,0,0.20)"><img src="${APP_URL}/logo-email.png" alt="CastSlate" width="30" height="30" style="display:block"/></span></td>
          <td valign="middle" style="padding-left:14px">
            <div class="mast-word" style="font-size:22px;font-weight:800;color:#ffffff;letter-spacing:-0.5px;line-height:1.1">CastSlate</div>
            <div class="mast-sub" style="margin-top:4px;font-size:11px;font-weight:600;color:#CDEBD8;letter-spacing:2px;text-transform:uppercase">For casting professionals</div>
          </td>
          <td class="mast-pill" valign="middle" align="right" style="padding-left:12px"><span style="display:inline-block;background:rgba(255,255,255,0.16);border:1px solid rgba(255,255,255,0.28);color:#ffffff;font-size:11px;font-weight:700;letter-spacing:0.5px;padding:5px 13px;border-radius:20px;text-transform:uppercase;white-space:nowrap">&#9679; Live</span></td>
        </tr></table>
      </td></tr>

      <tr><td class="row-pad" style="padding:34px 36px 6px">
        <div style="font-size:10.5px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:${acc};margin:0 0 8px">Approved</div>
        <h1 class="h1" style="margin:0 0 12px;font-size:26px;font-weight:800;color:#1A1A2E;letter-spacing:-0.5px">Your casting is live${withName(firstName)}</h1>
        <p style="margin:0 0 22px;font-size:16px;line-height:1.65;color:#555">Our team reviewed your post and approved it. Actors on CastSlate can now find it and submit to your roles.</p>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 8px">
        <table width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:${card};border:1px solid ${cardBd};border-left:3px solid ${acc};border-radius:12px;padding:18px 20px">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:${acc};margin:0 0 8px">Now live</div>
          <div style="font-family:Georgia,'Times New Roman',serif;font-size:21px;font-weight:700;color:#1A1A2E;line-height:1.25">${esc(c.title)}</div>
          ${meta ? `<div style="font-size:13.5px;color:#5A5A72;margin-top:6px">${meta}</div>` : ""}
        </td></tr></table>
      </td></tr>

      <tr><td class="row-pad" style="padding:26px 36px 4px">
        <div style="font-size:10.5px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:${acc};margin:0 0 14px">How submissions reach you</div>
        <table width="100%" cellpadding="0" cellspacing="0">
          ${step(1, "Give it a little time", "CastSlate doesn&rsquo;t work like a traditional casting board where submissions pile up the minute a post goes live. It can take a while before the first ones reach you.")}
          ${step(2, "One by one, or all at once", "Some submissions arrive individually as actors apply. Others arrive together in a larger batch when CastSlate matches talent to your roles. Depending on the volume, you may see a few at a time or a big group at once &mdash; both are normal.")}
          ${step(3, "Review them in your dashboard", "Every submission lands in your dashboard with the actor&rsquo;s photo, profile and any video. Shortlist, hold or message them from there &mdash; actors are emailed the moment you do.", true)}
        </table>
      </td></tr>

      <tr><td class="row-pad" style="padding:26px 36px 22px" align="center">
        <a href="${castingHref}" style="display:inline-block;background:#1B7A3B;background:linear-gradient(90deg,#279152,#17693A);color:#ffffff;text-decoration:none;padding:15px 40px;border-radius:10px;font-weight:800;font-size:15px;letter-spacing:0.1px">View my casting &rarr;</a>
        <div style="margin-top:12px;font-size:13px"><a href="${APP_URL}/dashboard" style="color:${accDark};font-weight:700;text-decoration:none">Go to my dashboard</a></div>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 30px">
        <div style="background:${card};border:1px dashed ${cardBd};border-radius:12px;padding:16px 18px">
          <div style="font-size:13px;font-weight:800;color:#1A1A2E;margin:0 0 4px">Good to know</div>
          <div style="font-size:13.5px;line-height:1.6;color:#555">Clear role descriptions &mdash; age range, look, and anything the part needs &mdash; bring better-matched submissions. You can edit your casting anytime from your dashboard. Questions? Just reply to this email.</div>
        </div>
      </td></tr>

      ${csFooterStripe(acc)}
    </table>
    ${csFooterA("You're receiving this because a casting you posted on CastSlate was approved.", accDark, `${APP_URL}/account-settings`)}
  </td></tr></table>
</body></html>`;
}

// "You're approved to post" — to a casting director, once, the moment an admin
// turns on posting for their account (profiles.can_post_castings false -> true;
// profiles_posting_approved_email trigger, guard posting_approved_email_sent_at).
// Same layout as the casting-live email, "A · Royal indigo" colouring (approved
// 2026-09-26) so it never reads as the emerald live email or terracotta shortlist.
function postingApprovedHtml(firstName: string, company: string | null): string {
  const acc = "#3D43B0", accDark = "#2F3494", line = "#E2E3F5", card = "#EDEEFA", cardBd = "#D3D5F2";
  const step = (n: number, title: string, body: string, last = false) => `
      <tr><td style="padding:${n === 1 ? "0" : "16px"} 0 ${last ? "0" : "16px"};${n === 1 ? "" : `border-top:1px solid ${line};`}">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td width="44" valign="top" style="width:44px;padding-top:1px"><table cellpadding="0" cellspacing="0"><tr><td width="30" height="30" align="center" style="width:30px;height:30px;background:${card};border:1px solid ${cardBd};border-radius:15px;font-size:13px;font-weight:800;line-height:30px;color:${accDark};text-align:center">${n}</td></tr></table></td>
          <td valign="top"><div style="font-size:15.5px;font-weight:800;color:#1A1A2E;margin:0 0 3px">${title}</div><div style="font-size:14px;line-height:1.6;color:#555">${body}</div></td>
        </tr></table>
      </td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
@media only screen and (max-width:480px){
  .mast-pad{padding:24px 18px!important}
  .mast-pill{display:none!important}
  .mast-word{font-size:19px!important}
  .mast-sub{font-size:10px!important;letter-spacing:1.4px!important}
  .row-pad{padding-left:20px!important;padding-right:20px!important}
  .h1{font-size:23px!important}
}
</style></head>
<body style="margin:0;padding:0;background:${CS_CREAM};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:${CS_CREAM};padding:40px 20px"><tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;max-width:600px;width:100%">
      <tr><td class="mast-pad" style="background:#34399A;background:radial-gradient(ellipse 72% 125% at 50% 102%,rgba(232,185,106,.30) 0%,rgba(232,185,106,.09) 46%,rgba(232,185,106,0) 72%),linear-gradient(118deg,#23276B 0%,#34399A 52%,#4349B8 100%);border-top:3px solid #E8B96A;padding:30px 36px 28px">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td valign="middle" style="width:52px"><span style="display:inline-block;background:#ffffff;border-radius:12px;padding:9px;line-height:0;box-shadow:0 4px 14px rgba(0,0,0,0.20)"><img src="${APP_URL}/logo-email.png" alt="CastSlate" width="30" height="30" style="display:block"/></span></td>
          <td valign="middle" style="padding-left:14px">
            <div class="mast-word" style="font-size:22px;font-weight:800;color:#ffffff;letter-spacing:-0.5px;line-height:1.1">CastSlate</div>
            <div class="mast-sub" style="margin-top:4px;font-size:11px;font-weight:600;color:#D5D8FF;letter-spacing:2px;text-transform:uppercase">For casting professionals</div>
          </td>
          <td class="mast-pill" valign="middle" align="right" style="padding-left:12px"><span style="display:inline-block;background:rgba(255,255,255,0.16);border:1px solid rgba(255,255,255,0.28);color:#ffffff;font-size:11px;font-weight:700;letter-spacing:0.5px;padding:5px 13px;border-radius:20px;text-transform:uppercase;white-space:nowrap">&#10003; Approved</span></td>
        </tr></table>
      </td></tr>

      <tr><td class="row-pad" style="padding:34px 36px 6px">
        <div style="font-size:10.5px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:${acc};margin:0 0 8px">Posting access</div>
        <h1 class="h1" style="margin:0 0 12px;font-size:26px;font-weight:800;color:#1A1A2E;letter-spacing:-0.5px">You&rsquo;re approved to post${withName(firstName)}</h1>
        <p style="margin:0 0 22px;font-size:16px;line-height:1.65;color:#555">Our team reviewed your casting account and turned on posting. You can now publish castings for actors on CastSlate.</p>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 8px">
        <table width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:${card};border:1px solid ${cardBd};border-left:3px solid ${acc};border-radius:12px;padding:18px 20px">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:${acc};margin:0 0 8px">Posting enabled</div>
          <div style="font-family:Georgia,'Times New Roman',serif;font-size:21px;font-weight:700;color:#1A1A2E;line-height:1.25">${esc((company || "").trim() || "Your casting account")}</div>
          <div style="font-size:13.5px;color:#5A5A72;margin-top:6px">Posting is free right now</div>
        </td></tr></table>
      </td></tr>

      <tr><td class="row-pad" style="padding:26px 36px 4px">
        <div style="font-size:10.5px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:${acc};margin:0 0 14px">How posting works</div>
        <table width="100%" cellpadding="0" cellspacing="0">
          ${step(1, "Post your first casting", "Add the project, your roles, dates and location from your dashboard. It only takes a few minutes.")}
          ${step(2, "We give it a quick review", "Every casting is checked by our team before it appears on Browse Castings. We&rsquo;ll email you the moment yours is live.")}
          ${step(3, "Submissions come to you", "Actors&rsquo; submissions land in your dashboard with their photo, profile and any video. Shortlist, hold or message them from there.", true)}
        </table>
      </td></tr>

      <tr><td class="row-pad" style="padding:26px 36px 22px" align="center">
        <a href="${APP_URL}/dashboard" style="display:inline-block;background:#34399A;background:linear-gradient(90deg,#4B52C4,#2F3494);color:#ffffff;text-decoration:none;padding:15px 40px;border-radius:10px;font-weight:800;font-size:15px;letter-spacing:0.1px">Post a casting &rarr;</a>
        <div style="margin-top:12px;font-size:13px"><a href="${APP_URL}/browse-castings" style="color:${accDark};font-weight:700;text-decoration:none">See what&rsquo;s live on CastSlate</a></div>
      </td></tr>

      <tr><td class="row-pad" style="padding:0 36px 30px">
        <div style="background:${card};border:1px dashed ${cardBd};border-radius:12px;padding:16px 18px">
          <div style="font-size:13px;font-weight:800;color:#1A1A2E;margin:0 0 4px">Good to know</div>
          <div style="font-size:13.5px;line-height:1.6;color:#555">Clear role descriptions &mdash; age range, look, and anything the part needs &mdash; bring better-matched submissions. Questions about your first posting? Just reply to this email and a real person on our team will answer.</div>
        </div>
      </td></tr>

      ${csFooterStripe(acc)}
    </table>
    ${csFooterA("You're receiving this because posting was turned on for your CastSlate casting account.", accDark, `${APP_URL}/account-settings`)}
  </td></tr></table>
</body></html>`;
}

// ── Casting-decision emails (shortlist + hold) ─────────────────────────────
// These two deliberately do NOT use emailShell: the approved design is a solid
// colour stripe, a two-line serif headline with a badge beside it and a dark
// footer band, which the shared cream shell cannot express without changing the
// other six emails. Everything else still matches the family — cream paper,
// Georgia headline, a tinted detail card.
//
// The two must stay visually distinct: shortlisted (the win) is terracotta with a
// star, hold (still deciding) is emerald with a check. Same colour for both would
// make the best news and the "no decision yet" news look identical in the inbox.
//
// Stripe colours are always LIGHTER and more saturated than the navy cube in the
// masthead — on a midnight-navy stripe the mark stops separating from it.
//
// Mobile: the only two rows that can run out of room are the two-column ones
// (mark | "Casting update", headline | badge). Both collapse under 480px via the
// <style> block, and nothing anywhere is a fixed pixel width, so a client that
// strips <style> merely wraps instead of overflowing. Outlook gets a conditional
// 560px wrapper (it ignores max-width) and the solid colour behind every gradient.
interface DecisionTone {
  band: string; band2: string; foot: string;
  onDark: string;   // accent that sits ON the stripe / footer band
  onCream: string;  // darker sibling for the headline word (contrast on cream)
  rule: string; rule0: string;   // rule mid-tone, and the same hue at zero alpha to fade into
  kicker: string; card: string; cardBd: string; cta: string;
  badge: string;    // filename of the hexagon badge PNG
  bell: string;     // filename of the footer bell PNG, tinted to match
  por?: string;     // portrait shadow tint; unset = the terracotta the shortlist shipped with
  // polished (owner 2026-12-01, shortlist only): flat header, no glow stripe, no "Casting update" label,
  // white submission card with a thin band-colour edge, no star badge. logo = header tile image file.
  polished?: boolean; logo?: string;
}
// Terracotta (2026-09-12, replaced sapphire, which read cold for the best news
// an actor gets). Warm and celebratory, matches the noon upsell's sunset tones,
// and still clearly apart from the emerald hold.
// Shortlist = WARM BLACK & GOLD since 2026-12-01 (owner: terracotta "felt wrong"; black & gold reads as
// prestige / "you made the cut" and is the colour of the site's intro and footer). Was terracotta #9A4127.
const SHORTLIST_TONE: DecisionTone = {
  band: "#14110F", band2: "#24201C", foot: "#0E0C0B",
  onDark: "#E8C877", onCream: "#A87B22", rule: "#C9A24A", rule0: "rgba(20,17,15,0)",
  kicker: "#A87B22", card: "#F6EFDF", cardBd: "#E8DCC0", cta: "#14110F",
  badge: "email-shortlist-badge-terracotta.png", bell: "email-bell-sapphire.png", por: "rgba(14,12,11,0.25)",
  polished: true, logo: "logo-email-tile-white-v2.png",
};
const HOLD_TONE: DecisionTone = {
  band: "#0F5A3C", band2: "#17805A", foot: "#0B4A31",
  onDark: "#7FE3B0", onCream: "#17805A", rule: "#2E9B6C", rule0: "rgba(15,90,60,0)",
  kicker: "#1E7A54", card: "#EAF7F0", cardBd: "#CFEADD", cta: "#116549",
  badge: "email-hold-badge.png", bell: "email-bell.png", por: "rgba(15,90,60,0.22)",
};

// Rose Ember — the daily "you're getting noticed" recap. Deliberately clear of
// both the terracotta shortlist and the emerald hold: this is interest, not a
// decision, so the tone is warm and personal rather than a win or a verdict.
const NOTICED_TONE: DecisionTone = {
  band: "#7C2438", band2: "#B5455F", foot: "#4A121F",
  onDark: "#F7B9C6", onCream: "#A93A55", rule: "#D2607A", rule0: "rgba(124,36,56,0)",
  kicker: "#8E2A42", card: "#FCEFF2", cardBd: "#F2D3DB", cta: "#8E2A42",
  badge: "email-noticed-badge.png", bell: "email-bell-rose.png",
};

interface DecisionArgs {
  tone: DecisionTone; headTop: string; headAccent: string; body: string; title: string;
  // Optional overrides so the same shell can carry a non-decision email (the
  // daily recap). Left unset, every one of these keeps the shortlist/hold
  // wording byte-for-byte identical to what shipped.
  kicker?: string; mid?: string; cta?: string; href?: string; foot?: string;
  // preheader = the grey preview line an inbox shows under the subject. Without
  // it Gmail fills that line with the header labels ("CASTSLATE Casting update").
  // after = an extra block between the submission card and the button.
  preheader?: string; after?: string;
  // portrait = the actor's own submitted photo, shown beside the headline
  // (shortlist only). When set, the star badge steps out: the two together
  // crowd the row. Absent, the headline row is exactly what it always was.
  portrait?: string;
  // ctaCenter = centre the closing button (free-account decision emails, where the
  // block just above it is a centred line). Unset, the button stays left-aligned.
  ctaCenter?: boolean;
}
function decisionEmail(a: DecisionArgs): string {
  const t = a.tone;
  const card = a.title ? `
        <tr><td class="cs-pad" style="padding:24px 30px 0">
          <table width="100%" cellpadding="0" cellspacing="0"><tr>
            <td style="${t.polished ? `background:#FFFFFF;border:1px solid #EAE2D1;border-left:3px solid ${t.band};border-radius:10px` : `background:${t.card};border:1px solid ${t.cardBd};border-radius:12px`};padding:18px 20px">
              <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:${t.polished ? "#8A7F72" : t.kicker};margin:0 0 8px">Your submission</div>
              <div style="font-family:Georgia,'Times New Roman',serif;font-size:20px;font-weight:700;color:#1A1A2E;line-height:1.3">${a.title}</div>
            </td></tr></table>
        </td></tr>` : "";

  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="color-scheme" content="light"/>
<meta name="supported-color-schemes" content="light"/>
<style>
:root{color-scheme:light;supported-color-schemes:light}
@media only screen and (max-width:480px){
  .cs-pad{padding-left:20px!important;padding-right:20px!important}
  .cs-word{font-size:20px!important;letter-spacing:1.2px!important}
  .cs-mark{width:38px!important;height:38px!important}
  .cs-kicker{display:none!important}
  .cs-h1{font-size:25px!important}
  .cs-badge-cell{width:80px!important}
  .cs-badge{width:78px!important;height:60px!important}
  .cs-por-cell{width:106px!important}
  .cs-por{width:92px!important;height:116px!important}
  .cs-cta a{padding:15px 24px!important}
}
</style></head>
<body style="margin:0;padding:0;background:${CS_CREAM};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  ${a.preheader ? `<div style="display:none;max-height:0;max-width:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${CS_CREAM};opacity:0">${a.preheader}${"&#8199;&#65279;&#847; ".repeat(60)}</div>` : ""}
  <table width="100%" cellpadding="0" cellspacing="0" style="background:${CS_CREAM}"><tr><td align="center" style="padding:32px 14px">
  <!--[if mso]><table width="560" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
    <table width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;background:#FCFAF7;border-radius:16px;overflow:hidden;box-shadow:0 1px 0 #EAE2D1">

      <tr><td class="cs-pad" style="background:${t.band};${t.polished ? "" : `background:linear-gradient(115deg,${t.band2} 0%,${t.band} 62%,${t.band2} 100%);`}padding:22px 30px">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td style="vertical-align:middle"><table cellpadding="0" cellspacing="0"><tr>
            <td style="vertical-align:middle;padding-right:14px"><img class="cs-mark" src="${APP_URL}/${t.logo ?? "logo-email-tile.png"}" width="46" height="46" alt="CastSlate" style="display:block;border-radius:11px"/></td>
            <td style="vertical-align:middle"><span class="cs-word" style="font-size:24px;font-weight:800;letter-spacing:1.7px;color:#FFFFFF;white-space:nowrap">CASTSLATE</span></td>
          </tr></table></td>
          ${t.polished ? "" : `<td class="cs-kicker" align="right" style="vertical-align:middle;padding-left:18px"><span style="font-size:10px;font-weight:800;letter-spacing:1.7px;text-transform:uppercase;color:${t.onDark}">${a.kicker ?? "Casting update"}</span></td>`}
        </tr></table>
      </td></tr>

      ${t.polished ? "" : `<tr><td style="height:4px;line-height:4px;font-size:0;background:${t.rule};background:linear-gradient(90deg,${t.onDark},${t.rule} 52%,${t.rule0})">&nbsp;</td></tr>`}

      ${a.portrait ? `<tr><td class="cs-pad" style="padding:30px 30px 0">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td class="cs-por-cell" width="132" valign="top" style="width:132px">
            <img class="cs-por" src="${a.portrait}" width="116" height="146" alt="Your submitted photo" style="display:block;width:116px;height:146px;border-radius:10px;border:3px solid #ffffff;box-shadow:0 6px 18px ${t.por ?? "rgba(154,65,39,0.22)"}"/>
          </td>
          <td valign="middle" style="padding-left:18px">
            <h1 class="cs-h1" style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:31px;font-weight:700;color:#1A1A2E;letter-spacing:-0.5px;line-height:1.22">${a.headTop}<br/><span style="color:${t.onCream}">${a.headAccent}</span></h1>
          </td>
        </tr></table>
      </td></tr>` : `<tr><td class="cs-pad" style="padding:34px 30px 0">
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td style="vertical-align:top">
            <h1 class="cs-h1" style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:31px;font-weight:700;color:#1A1A2E;letter-spacing:-0.5px;line-height:1.22">${a.headTop}<br/><span style="color:${t.onCream}">${a.headAccent}</span></h1>
          </td>
          ${t.polished ? "" : `<td class="cs-badge-cell" align="right" style="vertical-align:top;width:112px">
            <img class="cs-badge" src="${APP_URL}/${t.badge}" width="104" height="80" alt="" style="display:block;border:0"/>
          </td>`}
        </tr></table>
      </td></tr>`}

      <tr><td class="cs-pad" style="padding:20px 30px 0"><p style="margin:0;font-size:15px;line-height:1.78;color:#5A5A72">${a.body}</p></td></tr>
${a.mid ?? card}
${a.after ?? ""}
      ${a.ctaCenter ? `<tr><td class="cs-pad cs-cta" align="center" style="padding:18px 30px 34px;text-align:center">
        <table cellpadding="0" cellspacing="0" align="center" style="margin:0 auto">` : `<tr><td class="cs-pad cs-cta" style="padding:26px 30px 34px">
        <table cellpadding="0" cellspacing="0">`}<tr><td style="background:${t.cta};border-radius:11px">
          <a href="${APP_URL}${a.href ?? "/talent-dashboard"}" style="display:inline-block;padding:16px 34px;font-size:14.5px;font-weight:800;letter-spacing:0.2px;color:#FFFFFF;text-decoration:none">${a.cta ?? "View my applications"} &nbsp;&rarr;</a>
        </td></tr></table>
      </td></tr>

      ${csFooterStripe(t.cta)}

    </table>
    ${csFooterA(a.foot ?? "You're receiving this because a casting director took action on one of your submissions.", t.cta, `${APP_URL}/account-settings`)}
  <!--[if mso]></td></tr></table><![endif]-->
  </td></tr></table>
</body></html>`;
}

// Subject lines lead with the role and project: a phone shows ~35 characters of
// subject, and "Marian, you've been shortlisted on CastSlate" spent all of them
// on words that never change. Missing role/project falls back to that original
// wording, so a subject can never read "for undefined".
function clampText(v: string, n: number): string {
  const t = v.trim();
  return t.length > n ? `${t.slice(0, n).trim()}…` : t;
}
function shortlistSubject(firstName: string, projectName?: string, roleName?: string): string {
  return projectName && roleName
    ? `You’re shortlisted for ${clampText(roleName, 24)} in ‘${clampText(projectName, 40)}’`
    : (firstName ? `${firstName}, you've been shortlisted on CastSlate` : "You've been shortlisted on CastSlate");
}
function holdSubject(firstName: string, projectName?: string): string {
  return projectName
    ? `Still in the running for ‘${clampText(projectName, 40)}’`
    : (firstName ? `${firstName}, your profile was reviewed on CastSlate` : "Your profile was reviewed on CastSlate");
}

// Free accounts only (owner, 2026-10-21): a centred closing line and one
// "Browse castings" button in place of "View my applications" — a free actor has
// one submission, so "applications" read wrong. Deliberately no mention of
// Premium, prices or limits: it reads as advice, not a pitch. The Apply button
// on the site is where the free limit is explained. Premium emails are unchanged.
function freeBrowseBlock(t: DecisionTone, lead: string, rest: string): string {
  return `
        <tr><td class="cs-pad" style="padding:26px 30px 0">
          <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="border-top:1px solid ${t.cardBd};padding-top:22px;font-size:15px;line-height:1.7;color:#5A5A72;text-align:center">
            <strong style="color:#1A1A2E">${lead}</strong> &mdash; ${rest}
          </td></tr></table>
        </td></tr>`;
}

function applicationSelectedHtml(firstName: string, projectName?: string, roleName?: string, cdName?: string, portrait?: string, isFree = false): string {
  const forRole  = roleName ? ` for <strong>${esc(roleName)}</strong>` : "";
  const reviewer = cdName ? `<strong>${esc(cdName)}</strong>` : "A casting director";
  const title    = projectName ? `${esc(projectName)}${roleName ? ` &middot; ${esc(roleName)}` : ""}` : "";
  const who      = cdName ? esc(cdName) : "The casting director";
  const t        = SHORTLIST_TONE;
  // Every line here states only what CastSlate actually does: inbox messages
  // are emailed (inbox_message), audition requests are in-app notifications
  // only — there is no audition email, so the copy must not promise one.
  // Spacing (2026-09-22, option "G"). The numbered circles are what the eye
  // tracks down the left edge, so they must be equidistant. Step 1 wraps to
  // three lines (72px) and steps 2-3 to two (48px), so equal 12px gaps put the
  // circles 84px then 60px apart. Centring each number in its own row and
  // widening only the second gap to 24px makes it 72px and 72px exactly, with
  // no fixed row heights to go wrong in a client we cannot test. Measured, not
  // eyeballed: re-measure if this copy changes length.
  const step = (n: number, html: string, last = false) => `
          <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 ${last ? 0 : (n === 2 ? 24 : 12)}px"><tr>
            <td width="38" style="width:38px;vertical-align:middle">
              <table cellpadding="0" cellspacing="0"><tr><td width="26" height="26" align="center" style="width:26px;height:26px;background:${t.card};border:1px solid ${t.cardBd};border-radius:13px;font-size:13px;font-weight:800;line-height:26px;color:${t.cta};text-align:center">${n}</td></tr></table>
            </td>
            <td style="vertical-align:top;font-size:15px;line-height:1.6;color:#5A5A72">${html}</td>
          </tr></table>`;
  const nextSteps = `
        <tr><td class="cs-pad" style="padding:24px 30px 0">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:${t.kicker};margin:0 0 12px">What happens next</div>
          ${step(1, `${who} may <strong style="color:#1A1A2E">message you</strong> or <strong style="color:#1A1A2E">request an audition</strong>. Messages are emailed to you straight away; audition requests appear in your CastSlate notifications.`)}
          ${step(2, `This is when they look closest. Make sure your headshots, reel and Actor&rsquo;s Slate are current.`)}
          ${step(3, `Being shortlisted isn&rsquo;t a booking yet &mdash; but it means you&rsquo;re one of the few still in the room.`, true)}
        </td></tr>`;
  return decisionEmail({
    tone: SHORTLIST_TONE,
    headTop: firstName ? `${esc(firstName)}, you&rsquo;ve been` : "You&rsquo;ve been", headAccent: "shortlisted",
    body: `${reviewer} shortlisted you${forRole}. Your submission stood out &mdash; you're on the short list to move forward.`,
    title,
    preheader: `${cdName ? esc(cdName) : "A casting director"} picked you out of the submissions. Here&rsquo;s what happens next.`,
    after: isFree ? nextSteps + freeBrowseBlock(t, "While you wait to hear back", "new roles go up every day. The actors who book keep submitting.") : nextSteps,
    portrait,
    ...(isFree ? { cta: "Browse castings", href: "/browse-castings", ctaCenter: true } : {}),
  });
}

// Free accounts also get their submitted photo beside the headline, like the
// shortlist email (owner, 2026-10-21). "profile&nbsp;was" keeps the narrower
// headline from leaving "was" alone on its own line.
function applicationHoldHtml(firstName: string, projectName?: string, roleName?: string, cdName?: string, isFree = false, portrait?: string): string {
  const forRole  = roleName ? ` for <strong>${esc(roleName)}</strong>` : "";
  const reviewer = cdName ? `<strong>${esc(cdName)}</strong>` : "A casting director";
  const title    = projectName ? `${esc(projectName)}${roleName ? ` &middot; ${esc(roleName)}` : ""}` : "";
  return decisionEmail({
    tone: HOLD_TONE,
    headTop: (firstName ? `${esc(firstName)}, your profile` : "Your profile") + (isFree && portrait ? "&nbsp;was" : " was"), headAccent: "reviewed",
    body: `${reviewer} opened your submission${forRole} and moved you to under consideration ` +
          `&mdash; you're still in for the role while they finalize casting. Nothing is needed from you right now.`,
    title,
    preheader: `${cdName ? esc(cdName) : "A casting director"} reviewed your profile${roleName ? ` for ${esc(roleName)}` : ""} and kept you under consideration. Nothing needed yet.`,
    ...(isFree ? {
      after: freeBrowseBlock(HOLD_TONE, "Keep your options open", "casting directors post new roles every day."),
      cta: "Browse castings", href: "/browse-castings", ctaCenter: true,
      ...(portrait ? { portrait } : {}),
    } : {}),
  });
}

// Same five-item checklist (and so the same %) the Day-2 email and
// day2_eligible_actors() use: headshot, height+weight, skills, bio, credits.
// deno-lint-ignore no-explicit-any
function profileCompletionPct(p: any): number {
  const has = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== "";
  const done = [
    has(p.headshot_url),
    has(p.height) && has(p.weight),
    Array.isArray(p.skills) && p.skills.filter(Boolean).length > 0,
    has(p.bio),
    has(p.credits),
  ].filter(Boolean).length;
  return Math.round(done / 5 * 100);
}

// "Profile strength" replaced "Reel plays" (2026-09-10): free accounts can't
// upload a reel, so that line was inaccurate. The % is the member's real
// completion, read at send time, and the card is always present.
function activityDigestHtml(firstName: string, profileViews: number, profilePct: number, shortlists: number): string {
  const t = NOTICED_TONE;
  const row = (glyph: string, label: string, text: string) => `
        <tr><td style="background:${t.card};border:1px solid ${t.cardBd};border-radius:12px;padding:16px 18px">
          <table width="100%" cellpadding="0" cellspacing="0"><tr>
            <td style="width:44px;vertical-align:middle;padding-right:14px">
              <table cellpadding="0" cellspacing="0"><tr><td width="40" height="40" align="center" style="width:40px;height:40px;background:${t.band2};border-radius:20px;text-align:center;vertical-align:middle;font-size:19px;line-height:40px;color:#FFFFFF;font-weight:700">${glyph}</td></tr></table>
            </td>
            <td style="vertical-align:middle">
              <div style="font-size:10.5px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:${t.kicker};margin:0 0 4px">${label}</div>
              <div style="font-family:Georgia,'Times New Roman',serif;font-size:19px;font-weight:700;color:#1A1A2E;line-height:1.3">${text}</div>
            </td>
          </tr></table>
        </td></tr>
        <tr><td style="height:12px;line-height:12px;font-size:0">&nbsp;</td></tr>`;

  const rows = [
    shortlists   > 0 ? row("&#9733;", "Shortlisted",   `${shortlists} casting ${shortlists === 1 ? "director" : "directors"} shortlisted you`) : "",
    profileViews > 0 ? row("&#9673;", "Profile views", `${profileViews} casting ${profileViews === 1 ? "director" : "directors"} viewed your profile`) : "",
    row("%", "Profile strength", `Your profile is ${profilePct}% complete`),
  ].join("");
  const mid = `
        <tr><td class="cs-pad" style="padding:22px 30px 0">
          <table width="100%" cellpadding="0" cellspacing="0">${rows}</table>
        </td></tr>`;

  return decisionEmail({
    tone: t,
    kicker: "Daily recap",
    headTop: "You&rsquo;re getting", headAccent: `noticed${withName(firstName)}`,
    body: "Here's the attention your work drew on CastSlate in the last day.",
    title: "", mid,
    cta: "View my dashboard", href: "/talent-dashboard",
    foot: "You're receiving this because casting directors engaged with your submissions.",
  });
}

async function sendSms(toPhone: string, body: string): Promise<{ ok: boolean; error?: string }> {
  if (!TWILIO_SID || !TWILIO_TOKEN || !TWILIO_FROM) {
    return { ok: false, error: "SMS_NOT_CONFIGURED" };
  }
  const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${TWILIO_SID}:${TWILIO_TOKEN}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ From: TWILIO_FROM, To: toPhone, Body: body }).toString(),
  });
  if (!res.ok) {
    const detail = await res.text();
    console.error("[send-notification-email] Twilio error:", detail);
    return { ok: false, error: detail };
  }
  return { ok: true };
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  try {
    const { to_user_id, type, from_id, from_name: rawFromName, application_id, casting_id, class_title, instructor_name, slot_label, admin_note, class_price, class_id, task, project_name, role_name, cd_name, profile_views, shortlists } = (await req.json()) as NotifyRequest;

    if (!to_user_id || !type) {
      return json({ error: "Missing to_user_id or type" }, 400);
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

    // Gate: shared secret (database callers), service role (weekly-checkin-run), or a
    // signed-in user's JWT (the app). An anon key alone resolves to no user and fails.
    const bearer = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    let authorized = false;
    let automatedCaller = false; // database / cron / service callers (not a signed-in user)
    if (bearer) {
      if (SUPABASE_SERVICE_KEY && bearer === SUPABASE_SERVICE_KEY) { authorized = true; automatedCaller = true; }
      if (!authorized) {
        const { data: secretRow } = await supabase.from("app_secrets").select("value").eq("key", "notify_fn_secret").maybeSingle();
        if (secretRow?.value && bearer === secretRow.value) { authorized = true; automatedCaller = true; }
      }
      if (!authorized) {
        try {
          const { data: u } = await supabase.auth.getUser(bearer);
          if (u?.user?.id) authorized = true;
        } catch (_) { /* not a user token */ }
      }
    }
    if (!authorized) {
      console.warn("[send-notification-email] unauthorized call, type=", type);
      return json({ error: "Unauthorized" }, 401);
    }

    const { data: profile, error: profileErr } = await supabase
      .from("profiles")
      .select("display_name, company_name, can_post_castings, user_type, membership_status, notification_email, notification_messages, notification_applications, notification_marketing, notification_sms, phone")
      .eq("id", to_user_id)
      .maybeSingle();

    if (profileErr || !profile) {
      return json({ error: "User profile not found" }, 404);
    }

    // Premium members get their email as normal. The single exception is the Manager Mode
    // monthly note, which is delivered in-app and read on the site.
    if (profile.membership_status === "active" && PREMIUM_EMAIL_BLOCKED.has(type)) {
      return json({ ok: true, results: { email: "skipped:premium_in_app_only" } });
    }

    // ── Global do-not-email hub: if this user's address has bounced,
    //    complained, or unsubscribed (campaign tool or resend-webhook), skip
    //    every transactional send. Resolve the auth email once and check it. ──
    {
      const { data: authEarly } = await supabase.auth.admin.getUserById(to_user_id);
      const em = authEarly?.user?.email?.trim().toLowerCase();
      if (em) {
        const { data: sup } = await supabase
          .from("email_unsubscribes").select("email").ilike("email", em).maybeSingle();
        if (sup) {
          return json({ ok: true, results: { email: "skipped:suppressed" } });
        }
      }
    }

    // ── Universal repeat-send guard for the AUTOMATED one-off / periodic emails
    //    (welcomes, activity digest, monthly check-in, casting live, posting approved,
    //    premium welcome). Claims the address in email_send_ledger before sending and
    //    gives the claim back if the send fails, so a broken caller-side guard can never
    //    mail the same person twice. Calls from a signed-in user (admin test copies, the
    //    app itself) are not guarded. Event emails (shortlist, hold, booking, inbox)
    //    are one-per-event and do not go through here. ──
    const guardedSend = async (
      kind: string, window: string, ref: string, payload: SendEmailArgs,
    ): Promise<{ ok: boolean; err?: string | null; blocked?: boolean }> => {
      const to = String(payload.to[0] || "");
      if (automatedCaller) {
        const claimed = await claimSends(supabase, kind, [to], window, ref);
        if (!claimed) return { ok: false, err: "send_guard_claim_failed" };
        if (!claimed.has(to.toLowerCase())) return { ok: true, blocked: true };
      }
      const sent = await sendEmail({ ...payload, kind: payload.kind ?? type });
      if (!sent.ok && automatedCaller) await releaseSends(supabase, kind, [to], ref);
      return sent;
    };
    const guardBlocked = () => json({ ok: true, results: { email: "skipped:send_guard_repeat" } });

    // ── Booking lifecycle notifications (approved / declined) ──────────────
    // Transactional & payment-critical: respect only the master email toggle,
    // not the per-message preference. This is what tells talent to go pay.
    if (type === "booking_approved" || type === "booking_declined") {
      const firstName = greetName(profile.display_name);
      const emailMasterEnabled = profile.notification_email !== false;

      if (!emailMasterEnabled) {
        return json({ ok: true, results: { email: "skipped:notifications_disabled_by_user" } });
      }
      if (!emailConfigured()) {
        console.warn("[send-notification-email] email provider not configured — skipping booking email");
        return json({ ok: true, results: { email: "skipped:EMAIL_NOT_CONFIGURED" } });
      }

      const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(to_user_id);
      if (authErr || !authData?.user?.email) {
        return json({ ok: false, results: { email: "error:could_not_retrieve_user_email" } });
      }
      const toEmail = authData.user.email;
      const ct = class_title?.trim() || "your class";
      const subject = type === "booking_approved"
        ? "You're approved — complete your CastSlate booking"
        : "Update on your CastSlate class booking";
      const html = type === "booking_approved"
        ? bookingApprovedHtml(firstName, ct, slot_label?.trim() || undefined, class_price?.trim() || undefined, class_id?.trim() || undefined)
        : bookingDeclinedHtml(firstName, ct, admin_note?.trim() || undefined);

      const sent = await sendEmail({ kind: type, from: FROM_EMAIL, to: [toEmail], replyTo: CONTACT_EMAIL, subject, html });
      if (!sent.ok) {
        console.error("[send-notification-email] booking send error:", sent.err);
        return json({ ok: false, results: { email: `error:${sent.err}` } });
      }
      return json({ ok: true, results: { email: "sent" } });
    }

    // ── Application shortlisted (fired when a CD selects/shortlists talent) ──
    // The one "loud" positive signal in the review flow. Respects the master
    // email toggle AND the per-type application preference. Passes (holds) and
    // rejections never reach this function — they stay silent by design.
    if (type === "application_selected") {
      const firstName = greetName(profile.display_name);
      const emailEnabled = profile.notification_email !== false && profile.notification_applications !== false;
      if (!emailEnabled) {
        return json({ ok: true, results: { email: "skipped:notifications_disabled_by_user" } });
      }
      if (!emailConfigured()) {
        console.warn("[send-notification-email] email provider not configured — skipping shortlist email");
        return json({ ok: true, results: { email: "skipped:EMAIL_NOT_CONFIGURED" } });
      }
      const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(to_user_id);
      if (authErr || !authData?.user?.email) {
        return json({ ok: false, results: { email: "error:could_not_retrieve_user_email" } });
      }
      // The photo THIS submission was made with. Matched on talent_id too, so a
      // wrong or stale application_id can never put someone else's face in the
      // email. No application_id, no stored photo, or a photo from outside our
      // storage — the email falls back to the star-badge layout rather than
      // showing a photo we cannot prove they submitted for this role.
      let portrait: string | undefined;
      if (application_id) {
        const { data: appRow } = await supabase
          .from("applications")
          .select("selected_photo_url")
          .eq("id", application_id)
          .eq("talent_id", to_user_id)
          .maybeSingle();
        portrait = submissionPhotoUrl(appRow?.selected_photo_url);
      }
      const sent = await sendEmail({
        kind: type, from: FROM_EMAIL, to: [authData.user.email], replyTo: CONTACT_EMAIL,
        subject: shortlistSubject(firstName, project_name?.trim() || undefined, role_name?.trim() || undefined),
        html: applicationSelectedHtml(firstName, project_name?.trim() || undefined, role_name?.trim() || undefined, cd_name?.trim() || undefined, portrait, profile.membership_status !== "active"),
      });
      if (!sent.ok) {
        console.error("[send-notification-email] shortlist send error:", sent.err);
        return json({ ok: false, results: { email: `error:${sent.err}` } });
      }
      return json({ ok: true, results: { email: "sent" } });
    }

    // ── Application on hold ("your profile was reviewed") ──
    // Softer sibling of the shortlist email, fired when a CD moves an actor to
    // Hold. Same opt-out gating as the shortlist email.
    if (type === "application_hold") {
      const firstName = greetName(profile.display_name);
      const emailEnabled = profile.notification_email !== false && profile.notification_applications !== false;
      if (!emailEnabled) {
        return json({ ok: true, results: { email: "skipped:notifications_disabled_by_user" } });
      }
      if (!emailConfigured()) {
        console.warn("[send-notification-email] email provider not configured — skipping hold email");
        return json({ ok: true, results: { email: "skipped:EMAIL_NOT_CONFIGURED" } });
      }
      const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(to_user_id);
      if (authErr || !authData?.user?.email) {
        return json({ ok: false, results: { email: "error:could_not_retrieve_user_email" } });
      }
      // Free accounts: the photo they submitted. decide_application does not send
      // application_id for holds, but a free actor has one submission, so the
      // casting finds it. Matched on talent_id, so it is always their own photo.
      const isFree = profile.membership_status !== "active";
      let holdPortrait: string | undefined;
      if (isFree && (application_id || casting_id)) {
        let q = supabase.from("applications").select("selected_photo_url").eq("talent_id", to_user_id);
        q = application_id ? q.eq("id", application_id) : q.eq("casting_id", casting_id);
        const { data: appRow } = await q.order("created_at", { ascending: false }).limit(1).maybeSingle();
        holdPortrait = submissionPhotoUrl(appRow?.selected_photo_url);
      }
      const sent = await sendEmail({
        kind: type, from: FROM_EMAIL, to: [authData.user.email], replyTo: CONTACT_EMAIL,
        subject: holdSubject(firstName, project_name?.trim() || undefined),
        html: applicationHoldHtml(firstName, project_name?.trim() || undefined, role_name?.trim() || undefined, cd_name?.trim() || undefined, isFree, holdPortrait),
      });
      if (!sent.ok) {
        console.error("[send-notification-email] hold send error:", sent.err);
        return json({ ok: false, results: { email: `error:${sent.err}` } });
      }
      return json({ ok: true, results: { email: "sent" } });
    }

    // ── Daily activity digest ("you're getting noticed") — one batched email
    //    per day recapping profile views / shortlists, plus the member's real
    //    profile-completion %. Non-premium only (PREMIUM_EMAIL_BLOCKED above).
    //    Gated on the applications preference, same opt-out as shortlists. ──
    if (type === "activity_digest") {
      const firstName = greetName(profile.display_name);
      const emailEnabled = profile.notification_email !== false && profile.notification_applications !== false;
      if (!emailEnabled) {
        return json({ ok: true, results: { email: "skipped:notifications_disabled_by_user" } });
      }
      const pv = Math.max(0, Math.round(Number(profile_views) || 0));
      const sl = Math.max(0, Math.round(Number(shortlists) || 0));
      if (pv + sl === 0) {
        return json({ ok: true, results: { email: "skipped:no_activity" } });
      }
      if (!emailConfigured()) {
        console.warn("[send-notification-email] email provider not configured — skipping activity digest");
        return json({ ok: true, results: { email: "skipped:EMAIL_NOT_CONFIGURED" } });
      }
      const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(to_user_id);
      if (authErr || !authData?.user?.email) {
        return json({ ok: false, results: { email: "error:could_not_retrieve_user_email" } });
      }
      const { data: checklist } = await supabase
        .from("profiles")
        .select("headshot_url, height, weight, skills, bio, credits")
        .eq("id", to_user_id)
        .maybeSingle();
      const sent = await guardedSend("activity_digest", "20 hours", "", {
        from: FROM_EMAIL, to: [authData.user.email], replyTo: CONTACT_EMAIL,
        subject: "You're getting noticed on CastSlate",
        html: activityDigestHtml(firstName, pv, profileCompletionPct(checklist ?? {}), sl),
      });
      if (sent.blocked) return guardBlocked();
      if (!sent.ok) {
        console.error("[send-notification-email] activity digest send error:", sent.err);
        return json({ ok: false, results: { email: `error:${sent.err}` } });
      }
      return json({ ok: true, results: { email: "sent" } });
    }

    // ── Premium welcome (fired once when a user pays for Premium) ──────────
    if (type === "premium_welcome") {
      const firstName = greetName(profile.display_name);
      const emailMasterEnabled = profile.notification_email !== false;
      if (!emailMasterEnabled) {
        return json({ ok: true, results: { email: "skipped:notifications_disabled_by_user" } });
      }
      if (!emailConfigured()) {
        console.warn("[send-notification-email] email provider not configured — skipping premium welcome");
        return json({ ok: true, results: { email: "skipped:EMAIL_NOT_CONFIGURED" } });
      }
      const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(to_user_id);
      if (authErr || !authData?.user?.email) {
        return json({ ok: false, results: { email: "error:could_not_retrieve_user_email" } });
      }
      const sent = await guardedSend("premium_welcome", "365 days", "", {
        from: FROM_EMAIL, to: [authData.user.email], replyTo: CONTACT_EMAIL,
        subject: "Welcome to CastSlate Premium — here's how to get seen",
        html: premiumWelcomeHtml(firstName),
      });
      if (sent.blocked) return guardBlocked();
      if (!sent.ok) {
        console.error("[send-notification-email] premium welcome send error:", sent.err);
        return json({ ok: false, results: { email: `error:${sent.err}` } });
      }
      return json({ ok: true, results: { email: "sent" } });
    }

    // ── "You're approved to post" (to a CD, once, fired by the profiles trigger
    //    when an admin turns on can_post_castings). Re-checks the flag so a
    //    stale/queued call after a revoke sends nothing.
    if (type === "posting_approved") {
      if (profile.can_post_castings !== true || !["cd", "producer", "studio", "creator"].includes(String(profile.user_type))) {
        return json({ ok: false, results: { email: "skipped:not_approved_industry_account" } });
      }
      const firstName = greetName(profile.display_name);
      if (profile.notification_email === false) {
        return json({ ok: true, results: { email: "skipped:notifications_disabled_by_user" } });
      }
      if (!emailConfigured()) {
        return json({ ok: true, results: { email: "skipped:EMAIL_NOT_CONFIGURED" } });
      }
      const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(to_user_id);
      if (authErr || !authData?.user?.email) {
        return json({ ok: false, results: { email: "error:could_not_retrieve_user_email" } });
      }
      const sent = await guardedSend("posting_approved", "30 days", "", {
        from: FROM_EMAIL, to: [authData.user.email], replyTo: CONTACT_EMAIL,
        subject: "You're approved to post castings on CastSlate",
        html: postingApprovedHtml(firstName, profile.company_name ?? null),
      });
      if (sent.blocked) return guardBlocked();
      if (!sent.ok) {
        console.error("[send-notification-email] posting approved send error:", sent.err);
        return json({ ok: false, results: { email: `error:${sent.err}` } });
      }
      return json({ ok: true, results: { email: "sent" } });
    }

    // ── "Your casting is live" (to the CD, once per casting, fired by the
    //    castings trigger / process_casting_live_emails when an approved casting
    //    becomes visible on Browse). The casting must belong to to_user_id.
    //    Transactional: respects only the master email toggle. ──
    if (type === "casting_live") {
      if (!casting_id) return json({ error: "Missing casting_id" }, 400);
      const { data: c } = await supabase.from("castings")
        .select("title, type, location, deadline, slug, cd_id, roles(id)")
        .eq("id", casting_id).maybeSingle();
      if (!c || c.cd_id !== to_user_id) {
        return json({ ok: false, results: { email: "skipped:casting_not_owned_by_recipient" } });
      }
      const firstName = greetName(profile.display_name);
      if (profile.notification_email === false) {
        return json({ ok: true, results: { email: "skipped:notifications_disabled_by_user" } });
      }
      if (!emailConfigured()) {
        return json({ ok: true, results: { email: "skipped:EMAIL_NOT_CONFIGURED" } });
      }
      const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(to_user_id);
      if (authErr || !authData?.user?.email) {
        return json({ ok: false, results: { email: "error:could_not_retrieve_user_email" } });
      }
      const title = (c.title || "").trim() || "Your casting";
      const sent = await guardedSend("casting_live", "365 days", String(casting_id), {
        from: FROM_EMAIL, to: [authData.user.email], replyTo: CONTACT_EMAIL,
        subject: `Your casting is live: ${clampText(title, 60)}`,
        html: castingLiveHtml(firstName, {
          title, type: c.type, location: c.location, deadline: c.deadline, slug: c.slug,
          // deno-lint-ignore no-explicit-any
          roles: Array.isArray((c as any).roles) ? (c as any).roles.length : 0,
        }),
      });
      if (sent.blocked) return guardBlocked();
      if (!sent.ok) {
        console.error("[send-notification-email] casting live send error:", sent.err);
        return json({ ok: false, results: { email: `error:${sent.err}` } });
      }
      return json({ ok: true, results: { email: "sent" } });
    }

    // ── Welcome emails (fired once per account, see send_new_actor_welcome_email
    //    and process_due_welcomes). An industry account (cd/producer/studio/
    //    creator) ALWAYS gets the casting welcome, even if a caller asked for the
    //    actor one — that is the belt-and-braces for the Google-signup race where
    //    the profile is still 'talent' for a few seconds. 'cd_welcome' asked for
    //    explicitly also gets the casting version (the DB only asks for it for
    //    industry accounts; it also lets an admin send a test copy). ──
    const INDUSTRY_TYPES = ["cd", "producer", "studio", "creator"];
    if (type === "new_actor_welcome" || type === "cd_welcome") {
      const isIndustry = type === "cd_welcome" ||
        INDUSTRY_TYPES.includes(String((profile as { user_type?: string }).user_type || "").toLowerCase());
      const firstName = greetName(profile.display_name);
      const emailMasterEnabled = profile.notification_email !== false;
      if (!emailMasterEnabled) {
        return json({ ok: true, results: { email: "skipped:notifications_disabled_by_user" } });
      }
      if (!emailConfigured()) {
        console.warn("[send-notification-email] email provider not configured — skipping welcome");
        return json({ ok: true, results: { email: "skipped:EMAIL_NOT_CONFIGURED" } });
      }
      const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(to_user_id);
      if (authErr || !authData?.user?.email) {
        return json({ ok: false, results: { email: "error:could_not_retrieve_user_email" } });
      }
      const sent = await guardedSend("welcome", "365 days", "", {
        from: FROM_EMAIL, to: [authData.user.email], replyTo: CONTACT_EMAIL,
        subject: isIndustry ? "Welcome to CastSlate — your casting account is ready" : "Welcome to CastSlate — let's get you cast 🎬",
        html: isIndustry ? cdWelcomeHtml(firstName) : newActorWelcomeHtml(firstName),
      });
      if (sent.blocked) return guardBlocked();
      if (!sent.ok) {
        console.error("[send-notification-email] welcome send error:", sent.err);
        return json({ ok: false, results: { email: `error:${sent.err}` } });
      }
      return json({ ok: true, results: { email: "sent", template: isIndustry ? "cd_welcome" : "new_actor_welcome" } });
    }

    // ── Monthly Manager Mode check-in nudge (premium-only; fired alongside the
    //    in-app note). Short email that drives the member back into the app. ──
    if (type === "weekly_checkin") {
      const firstName = greetName(profile.display_name);
      const emailMasterEnabled = profile.notification_email !== false;
      if (!emailMasterEnabled) {
        return json({ ok: true, results: { email: "skipped:notifications_disabled_by_user" } });
      }
      if (!emailConfigured()) {
        console.warn("[send-notification-email] email provider not configured — skipping monthly check-in");
        return json({ ok: true, results: { email: "skipped:EMAIL_NOT_CONFIGURED" } });
      }
      const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(to_user_id);
      if (authErr || !authData?.user?.email) {
        return json({ ok: false, results: { email: "error:could_not_retrieve_user_email" } });
      }
      const sent = await guardedSend("monthly_checkin", "20 days", "", {
        from: FROM_EMAIL, to: [authData.user.email], replyTo: CONTACT_EMAIL,
        subject: "Your monthly CastSlate career note is ready",
        html: monthlyCheckinHtml(firstName, task?.trim() || undefined),
      });
      if (sent.blocked) return guardBlocked();
      if (!sent.ok) {
        console.error("[send-notification-email] monthly check-in send error:", sent.err);
        return json({ ok: false, results: { email: `error:${sent.err}` } });
      }
      return json({ ok: true, results: { email: "sent" } });
    }

    let casting:
      | { title: string | null; prod: string | null; is_admin_created: boolean | null; cd_id: string | null }
      | null = null;
    if (type === "inbox_message") {
      if (application_id) {
        const { data } = await supabase
          .from("applications")
          .select("castings(title, prod, is_admin_created, cd_id)")
          .eq("id", application_id)
          .maybeSingle();
        // deno-lint-ignore no-explicit-any
        casting = ((data as any)?.castings) ?? null;
      }
      if (!casting && casting_id) {
        const { data } = await supabase
          .from("castings")
          .select("title, prod, is_admin_created, cd_id")
          .eq("id", casting_id)
          .maybeSingle();
        casting = data ?? null;
      }
    }
    const projectName = casting?.title?.trim() || undefined;

    let resolvedFromName = rawFromName?.trim() || undefined;
    if (!resolvedFromName && from_id) {
      const { data: senderProfile } = await supabase
        .from("profiles")
        .select("display_name, company_name, user_type")
        .eq("id", from_id)
        .maybeSingle();
      const senderType = (senderProfile?.user_type || "").toLowerCase();
      if (casting?.is_admin_created && (senderType === "admin" || senderType === "super_admin")) {
        const prod = (casting.prod || "").trim();
        resolvedFromName = prod && !/castslate/i.test(prod) ? prod : "Casting Director";
      } else if (senderProfile) {
        resolvedFromName = (senderProfile.display_name || senderProfile.company_name || "").trim() || undefined;
      }
    }

    const firstName = greetName(profile.display_name);
    const results: Record<string, unknown> = {};

    const emailMasterEnabled = profile.notification_email !== false;
    const messageEmailEnabled = type === "inbox_message"
      ? emailMasterEnabled && profile.notification_messages !== false
      : emailMasterEnabled;

    if (messageEmailEnabled) {
      if (!emailConfigured()) {
        console.warn("[send-notification-email] email provider not configured — skipping email");
        results.email = "skipped:EMAIL_NOT_CONFIGURED";
      } else {
        const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(to_user_id);
        if (authErr || !authData?.user?.email) {
          results.email = "error:could_not_retrieve_user_email";
        } else {
          const toEmail = authData.user.email;
          const subject = type === "inbox_message"
            ? "New message on CastSlate"
            : (firstName ? `${firstName}, you've been personally invited — CastSlate` : "You've been personally invited — CastSlate");
          const html = type === "inbox_message"
            ? inboxMessageHtml(firstName, resolvedFromName, projectName)
            : classInvitationHtml(firstName, class_title?.trim() || "a class", instructor_name?.trim() || undefined);

          const sent = await sendEmail({ kind: type, from: FROM_EMAIL, to: [toEmail], replyTo: CONTACT_EMAIL, subject, html });

          if (!sent.ok) {
            console.error("[send-notification-email] send error:", sent.err);
            results.email = `error:${sent.err}`;
          } else {
            results.email = "sent";
          }
        }
      }
    } else {
      results.email = "skipped:notifications_disabled_by_user";
    }

    const smsEnabled = profile.notification_sms === true;
    const rawPhone = (profile.phone ?? "").trim();
    const validPhone = /^\+?[1-9]\d{7,14}$/.test(rawPhone.replace(/[\s\-().]/g, ""));

    if (smsEnabled && validPhone && type === "inbox_message") {
      const normalizedPhone = rawPhone.startsWith("+") ? rawPhone : `+1${rawPhone.replace(/\D/g, "")}`;
      const smsBody = `CastSlate: You received a new message${resolvedFromName ? ` from ${resolvedFromName}` : ""}${projectName ? ` about ${projectName}` : ""}. Open your inbox: ${APP_URL}/inbox`;
      const smsResult = await sendSms(normalizedPhone, smsBody);
      results.sms = smsResult.ok ? "sent" : `error:${smsResult.error}`;
    } else if (smsEnabled && !validPhone && type === "inbox_message") {
      results.sms = "skipped:invalid_or_missing_phone";
    } else {
      results.sms = "skipped:sms_not_enabled";
    }

    return json({ ok: true, results });
  } catch (err) {
    console.error("[send-notification-email] Unexpected error:", err);
    return json({ error: String(err) }, 500);
  }
});
