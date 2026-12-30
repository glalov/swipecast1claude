// member-announce — Supabase Edge Function
// One-off product announcements to REGISTERED members (not CSV promo lists).
//
// POST { action:"count",  audience }                  → dry run: who would get it, no send.
// POST { action:"test",   to_email, variant }         → single preview send, never logged.
// POST { action:"run",    audience, confirm:true }    → the real send.
// POST { action:"send_one", user_id, force? }         → this announcement, to one
//     named member, immediately. Driven by the button on a talent's card in the
//     admin Headshot Catalog. Same suppression checks and same log row as a bulk
//     send; force:true is the only way to re-send to somebody already logged.
//
// audience: "premium" | "free" | "both"
// variant:  "premium" | "free"   (test only; run picks per-recipient automatically)
//
// Why this is safe to run more than once:
//   • Every successful send is logged to member_announce_logs with a UNIQUE
//     (user_id, announce_key). A second run skips anyone already sent — so a
//     double-click, a retry after a timeout, or a re-run to catch new signups
//     can never mail the same person twice.
//   • Recipients resolve AT SEND TIME from profiles.membership_status, so the
//     premium/free split is always current. A member who upgrades between the
//     count and the run gets the premium copy, not the upsell.
//   • Hard bounces + complaints (email_unsubscribes, fed by resend-webhook) are
//     suppressed. So is anyone who globally unsubscribed (email_preferences
//     .unsubscribed_at) or opted out of announcements (announce_optout) — the
//     same dedicated-column convention premium-upsell and winback-run use.
//
//   • "run" requires confirm:true. Without it the function refuses and returns
//     the count instead — no accidental blast from a stray request.
//
// GET ?action=unsubscribe&uid=<id> → opt out of announcements only (keeps the
//     casting digest and every other email intact).
//
// Auth: service-role key OR the shared admin campaign secret (mirrors send-campaign).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL         = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const APP_URL              = (Deno.env.get("APP_URL") ?? "https://www.castslate.com").replace(/\/$/,"");

// ── Universal email footer "A · Cream Colophon" (approved 2026-09-10) ─────────
// The SAME helpers live in every CastSlate email function: send-notification-
// email, day2-getnoticed, premium-upsell, process-digest-queue, weekly-upsell,
// winback-run and member-announce. Change one, change all seven. Each email
// passes its own "why you got this" sentence, accent colour and unsubscribe URL.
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

const FROM_EMAIL           = Deno.env.get("NOTIFY_FROM_EMAIL") ?? "CastSlate <notifications@castslate.com>";
const RESEND_API_KEY       = Deno.env.get("RESEND_API_KEY");
const ADMIN_SECRET         = Deno.env.get("ADMIN_CAMPAIGN_SECRET") ?? "";

// Bump this to send a NEW announcement to everyone again.
// Deliberately still v1 after the 2026-08-28 rewrite: the copy, the studio strip,
// the business cards and the per-member personalisation are all new, but bumping
// the key would re-mail the ~515 members who already received the first version.
// Anyone who should get the new one individually is sent from the Headshot Catalog
// with force:true instead.
const ANNOUNCE_KEY = "agency_directory_v1";
const UNSUB_BASE   = `${SUPABASE_URL}/functions/v1/member-announce`;

const cors = {
  "Access-Control-Allow-Origin":"*",
  "Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods":"POST, OPTIONS",
};
const res = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status:s, headers:{ ...cors, "Content-Type":"application/json" } });

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;" }[c] as string));

// A display_name is not guaranteed to be a name, but it usually is — and the
// previous guard threw away far more real names than handles. It rejected any
// first name that the email address started with, which on the current audience
// meant 125 of 258 people (Jadiza/jadizaperezbringas, Kevin/kevinsiplin,
// Jacob/jacob.pohorelsky …) would have been greeted "Hi there".
//
// The signal is not the email address, it is the shape of the word. A first name
// is letters — accents included, so Álex survives — optionally with an apostrophe
// or hyphen. Digits, dots and underscores mean handle. On top of that a small
// stoplist catches the account names that ARE letters but are not people, which
// is where "Hi officece" came from: display_name "Office Casting".
const NOT_A_NAME = new Set([
  "office","admin","info","test","user","casting","contact","mail","email",
  "hello","team","support","the","my","none","na","account","agency","studio",
]);
function firstName(displayName: string | null): string {
  const first = String(displayName ?? "").trim().split(/\s+/)[0] ?? "";
  if (!/^\p{L}[\p{L}'’-]+$/u.test(first)) return "there";
  if (NOT_A_NAME.has(first.toLowerCase())) return "there";
  // "john" and "JOHN" both become "John"; McDonald and O'Brien are left alone.
  return (first === first.toLowerCase() || first === first.toUpperCase())
    ? first.charAt(0).toUpperCase() + first.slice(1).toLowerCase()
    : first;
}

// ── Warm Tonal shell (amber), identical in structure to send-notification-email ──
const T = { solid:"#B4711A", soft:"#FCF2E3", gold:"#F0B860", ink:"#1A1A2E", body:"#5A5A72", cream:"#FBF8F1" };

// Two panel treatments. The free version is the one still going out, and it uses
// the lighter of the two: white panels on the cream shell, and no dark block. The
// premium version keeps the warm amber panels it already had — it is not being
// re-sent, so there is nothing to gain by changing how it looks.
interface Skin {
  panel:string; rule:string; cardBorder:string; strip:string;
  nav:string; navK:string; navH:string; navB:string; navRule:string; navStrong:string;
}
const SKIN_WARM: Skin = {
  panel:`background:${T.soft};border:1px solid rgba(180,113,26,.28);border-left:3px solid ${T.solid};border-radius:10px`,
  rule:"rgba(180,113,26,.22)", cardBorder:"#E7E7EF",
  strip:`background:${T.cream};border:1px solid #EFE7D6;border-radius:10px`,
  nav:`background:${T.ink};border-radius:12px`,
  navK:T.gold, navH:T.cream, navB:"rgba(251,248,241,.78)", navRule:"rgba(240,184,96,.28)", navStrong:T.cream,
};
const SKIN_LIGHT: Skin = {
  panel:"background:#FFFFFF;border:1px solid #EAE4D8;border-radius:12px",
  rule:"#EFE9DC", cardBorder:"#EAE4D8",
  strip:"background:#FFFFFF;border:1px solid #EAE4D8;border-radius:12px",
  nav:`background:#FFFFFF;border:1px solid #EAE4D8;border-top:3px solid ${T.solid};border-radius:12px`,
  navK:T.solid, navH:T.ink, navB:T.body, navRule:"rgba(180,113,26,.20)", navStrong:T.ink,
};

// Real counts, straight off TALENT_AGENCIES in the app: 663 companies =
// 354 talent agencies + 309 management companies. 528 keep a Los Angeles-area
// office (125 of those in Beverly Hills), 197 keep a New York office, 62 both.
// If that array grows, these move with it — the email must not claim a number
// the directory cannot show.
const DIR = { total:663, agencies:354, mgmt:309, la:528, bh:125, ny:197, both:62 };

// The city line. It has to stand on its own: it is the first number a free member
// meets, so "197 of them" with no antecedent reads as 197 of what. Every branch
// names the list first, then the local count. profiles.location is free text from
// the shared signup/profile list, so match on substrings — and the fallback also
// fires for a blank or unrecognised location, so it must never assert where the
// reader does or does not live.
const LIST_LEAD = `The list runs to <strong style="color:${T.ink}">${DIR.total} agencies and management companies</strong>`;
function cityFacts(loc: string | null): string {
  const l = String(loc ?? "").toLowerCase();
  if (/beverly hills/.test(l))
    return `${LIST_LEAD} &mdash; ${DIR.bh} of them are in Beverly Hills alone, and ${DIR.la} across greater Los Angeles. You could walk to a good number of them.`;
  if (/los angeles|\bla\b|burbank|hollywood|studio city|pasadena|santa monica|glendale|long beach|california|, ca/.test(l))
    return `${LIST_LEAD} &mdash; ${DIR.la} of them keep a Los Angeles-area office, ${DIR.bh} of those in Beverly Hills alone.`;
  if (/new york|nyc|brooklyn|queens|bronx|manhattan|newark|jersey|, ny/.test(l))
    return `${LIST_LEAD} &mdash; ${DIR.ny} of them keep a New York office, and ${DIR.both} work both coasts.`;
  return `${LIST_LEAD}, and <strong style="color:${T.ink}">you do not have to live in LA or New York</strong> to write to any of them. They read mail from all fifty states &mdash; that is ordinary, not an exception.`;
}

// Masthead. Two fixes live here. The wordmark used to sit in a two-column table
// beside the tag, so on a phone the tag wrapped against a cramped tile — it is one
// centred column now, and set as "CastSlate", never CASTSLATE. And the tile is the
// white one: the navy tile was a dark square on a black bar, so it disappeared.
function masthead(tag: string): string {
  return `<tr><td class="cs-mast" style="background:#000000;padding:26px 24px 20px;text-align:center">
    <img src="${APP_URL}/logo-email-mark-cream.png" alt="" width="46" height="46" style="display:inline-block;width:46px;height:46px;border:0"/>
    <div style="margin:11px 0 0"><img src="${APP_URL}/logo-email-word-white.png" alt="CastSlate" width="123" height="32" style="display:inline-block;border:0;color:#ffffff;font-size:22px;font-weight:800;line-height:32px"/></div>
    <div style="margin:13px 0 0"><span style="display:inline-block;border:1px solid rgba(240,184,96,.5);border-radius:999px;padding:5px 13px;font-size:9.5px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:${T.gold}">${tag}</span></div>
  </td></tr>`;
}

function kickerBar(kicker: string): string {
  return `<tr><td style="background:#000000;padding:16px 22px 20px;text-align:center">
    <div style="height:1px;background:linear-gradient(90deg,rgba(240,184,96,0),#F0B860,rgba(240,184,96,0));margin:0 0 14px;font-size:0;line-height:0">&nbsp;</div>
    <div style="font-size:10px;font-weight:800;letter-spacing:2.6px;text-transform:uppercase;color:${T.gold};line-height:1.7">${kicker}</div>
  </td></tr>`;
}

function block(k: Skin, kicker: string, title: string, sub: string, stats?: [string,string][]): string {
  const statRow = stats
    ? `<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:15px;border-top:1px solid ${k.rule}"><tr>${
        stats.map(([n,l]) => `<td style="padding-top:13px" align="center" width="33%"><div style="font-size:21px;font-weight:800;color:${T.ink};line-height:1;font-family:Georgia,serif">${n}</div><div style="font-size:9px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#8a8271;margin-top:5px;line-height:1.4">${l}</div></td>`).join("")
      }</tr></table>`
    : "";
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 20px"><tr>
      <td style="${k.panel};padding:18px 20px">
        <div style="font-size:10.5px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:${T.solid};margin:0 0 8px">${kicker}</div>
        <div style="font-family:Georgia,serif;font-size:20px;font-weight:700;color:${T.ink};line-height:1.25">${title}</div>
        <div style="font-size:14px;color:${T.body};margin-top:6px;line-height:1.65">${sub}</div>
        ${statRow}
      </td></tr></table>`;
}

// Why this is theirs. Their city, their submission count, nothing else.
function youCard(k: Skin, first: string, facts: string, subs: number, hasReel: boolean): string {
  const effort = subs >= 8
    ? `You have put yourself forward <strong style="color:${T.ink}">${subs} times</strong>. That is not testing the water. This is the lever you have not pulled yet.`
    : subs >= 1
      ? `You have submitted <strong style="color:${T.ink}">${subs} time${subs === 1 ? "" : "s"}</strong>. Submitting is half the job. The other half is somebody with a phone full of casting directors knowing your name.`
      : `Your profile is up &mdash; more than most manage. The step after the profile is representation.`;
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 20px"><tr>
    <td style="${k.panel};padding:18px 20px">
      <div style="font-size:10.5px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:${T.solid};margin:0 0 9px">Why this one is for you, ${esc(first)}</div>
      <div style="font-size:14.5px;line-height:1.7;color:${T.body};margin:0 0 9px">${effort}</div>
      <div style="font-size:14.5px;line-height:1.7;color:${T.body}">${facts}</div>
      ${hasReel ? `<div style="font-size:13px;line-height:1.65;color:${T.body};margin-top:9px;padding-top:9px;border-top:1px solid ${k.rule}">You already have video up. That is what an agent wants to see &mdash; and the QR code below is how they see it.</div>` : ""}
    </td></tr></table>`;
}

// The 50-states block. Everybody sees it, not only out-of-state members: an actor
// in LA writing to a New York desk is the same question. It mirrors the .agd-coasts
// copy on the Agency Directory page — video meeting first, and they pay for the trip.
function nationwide(k: Skin): string {
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px"><tr>
    <td style="${k.nav};padding:19px 21px">
      <div style="font-size:10px;font-weight:800;letter-spacing:1.3px;text-transform:uppercase;color:${k.navK};margin:0 0 9px">Wherever you live</div>
      <div style="font-family:Georgia,serif;font-size:20px;font-weight:700;color:${k.navH};line-height:1.3;margin:0 0 9px">You can write to every one of them from any of the 50 states.</div>
      <div style="font-size:14px;line-height:1.7;color:${k.navB}">You do not need a Los Angeles or New York address. Agencies take mail from all over the country every week &mdash; that is normal business, not a long shot.</div>
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:13px;border-top:1px solid ${k.navRule}"><tr><td style="padding-top:13px">
        <div style="font-size:14px;line-height:1.75;color:${k.navB}">
          <strong style="color:${k.navStrong}">If they are interested, they come to you first.</strong> A video audition over Zoom is the normal first step &mdash; from your own room, in your own state. If they want you in the office after that, they arrange the trip and they pay for the flight. Actors get signed this way from Ohio, Texas, Georgia and Illinois every year.
        </div>
      </td></tr></table>
    </td></tr></table>`;
}

// The line the email hangs on.
const KNOWLEDGE = `<p style="margin:0 0 20px;font-size:15.5px;line-height:1.75;color:${T.body}">What separates a working actor from a talented one is usually not talent &mdash; it is knowing which door opens. Which read mail from a stranger, and which hand it back unopened. Which are agents, which are managers, and why that changes what you write. <strong style="color:${T.ink}">That normally takes years to learn, one closed door at a time.</strong></p>
<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px"><tr><td style="border-left:3px solid ${T.gold};padding:2px 0 2px 16px">
  <div style="font-family:Georgia,'Times New Roman',serif;font-style:italic;font-size:19px;line-height:1.45;color:${T.ink}">A little knowledge takes you a lot further than a lot of hope.</div>
</td></tr></table>`;

const GATE = `<p style="margin:0 0 20px;font-size:15px;line-height:1.7;color:${T.body}">The Marvel films, the DC films, the hundred-million-dollar features &mdash; <strong style="color:${T.ink}">those roles are never posted publicly, anywhere.</strong> Agents and managers submit them. That is the door this list is about.</p>`;

// The six studio marks exactly as AGD_STUDIOS shows them on the Agency Directory
// page, baked to one raster because no mail client renders SVG. Regenerate the PNG
// from the same /logos/*.svg files if a mark is ever replaced.
function studioStrip(k: Skin): string {
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px"><tr><td style="${k.strip};padding:18px 12px 14px;text-align:center">
      <div style="font-size:9.5px;font-weight:800;letter-spacing:1.1px;text-transform:uppercase;color:#9a9382;margin:0 0 14px">The films their clients get cast in</div>
      <img src="${APP_URL}/email-agd-studios.png" width="400" alt="Warner Bros. Pictures, Universal Pictures, Walt Disney Studios, Sony Pictures, Paramount Pictures, Marvel Studios" style="display:block;width:100%;max-width:400px;height:auto;margin:0 auto;border:0"/>
    </td></tr></table>`;
}

// The card, and the four moves it removes. Naming the four is the whole argument —
// "four actions" on its own asked the reader to take our word for it.
function cardStrip(k: Skin, locked: boolean): string {
  const step = (n: number, txt: string) =>
    `<tr><td width="26" valign="top" style="padding:3px 0"><span style="display:inline-block;width:18px;height:18px;border-radius:9px;background:rgba(180,113,26,.13);color:${T.solid};font-size:10px;font-weight:800;text-align:center;line-height:18px">${n}</span></td><td style="padding:3px 0;font-size:13.5px;line-height:1.55;color:${T.body}">${txt}</td></tr>`;
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px"><tr><td style="background:#ffffff;border:1px solid ${k.cardBorder};border-radius:12px;padding:0;overflow:hidden">
      <img src="${APP_URL}/email-actor-cards.jpg" width="488" alt="Two Actor Business Cards, each with a headshot and a QR code" style="display:block;width:100%;max-width:488px;height:auto;border:0"/>
      <div style="padding:16px 18px 18px">
        <div style="font-size:10.5px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:${T.solid};margin:0 0 7px">${locked ? "Also included with Premium" : "Already in your dashboard"}</div>
        <div style="font-family:Georgia,serif;font-size:19px;font-weight:700;color:${T.ink};line-height:1.3;margin:0 0 10px">Your whole reel in an agent&rsquo;s hand, on one card.</div>
        <div style="font-size:14px;color:${T.body};line-height:1.65;margin:0 0 10px">An envelope costs them four moves before they ever see you move:</div>
        <table width="100%" cellpadding="0" cellspacing="0">
          ${step(1,"Slit the envelope open.")}
          ${step(2,"Pull the headshot and r&eacute;sum&eacute; out and unfold them.")}
          ${step(3,"Read down far enough to find your name.")}
          ${step(4,"Type that name into a search bar to hunt for your reel &mdash; if they still care by then.")}
        </table>
        <div style="font-size:14px;color:${T.body};line-height:1.65;margin-top:11px"><strong style="color:${T.ink}">Most stop at two.</strong> Your card costs one move: they scan the code, and your headshots, self-tapes, credits and contact open on their phone. Update your profile tomorrow and the same card shows the new version.</div>
      </div>
    </td></tr></table>`;
}

// What Premium includes. Deliberately no prices anywhere in this email — the
// button goes to /membership, which is where the plans live and stay correct.
const PERKS = [
  `The Talent Agency &amp; Manager Directory &mdash; all ${DIR.total} across Los Angeles and New York`,
  "The Casting Companies Directory &mdash; 222 active casting offices in LA, New York and across the US, and the 93 that accept headshots",
  "The full Acting &amp; Film School Directory &mdash; 351 acting schools and film programs in Los Angeles and New York",
  "Unlimited submissions (free accounts get one submission, total)",
  "Actor Business Card with QR code",
  "Mailing postcard &amp; agent promo card",
  "Actor Slate Video &mdash; your 7-second intro",
  "Manager Mode &mdash; a monthly career check-in written for you",
  "Unlimited photos, videos and Cast Me As clips",
];
function perkList(): string {
  return `<table width="100%" cellpadding="0" cellspacing="0">${
    PERKS.map((p) => `<tr><td width="22" valign="top" style="padding:4px 0;color:${T.solid};font-size:14px;font-weight:800">&#10003;</td><td style="padding:4px 0;font-size:14px;line-height:1.5;color:${T.body}">${p}</td></tr>`).join("")
  }</table>`;
}
function perksBlock(k: Skin, locked: boolean): string {
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px"><tr>
    <td style="${k.panel};padding:18px 20px">
      <div style="font-size:10.5px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:${T.solid};margin:0 0 8px">${locked ? "What Premium adds" : "Already yours"}</div>
      <div style="font-family:Georgia,serif;font-size:20px;font-weight:700;color:${T.ink};line-height:1.25;margin:0 0 12px">${locked ? "The directory is one of nine things that unlock." : "Everything your membership includes, in one place."}</div>
      ${perkList()}
      <div style="font-size:12px;color:#8a8271;margin-top:12px;line-height:1.6">${locked ? "Cancel any time. Your free account stays free either way &mdash; no card needed to keep it." : "Cancel any time, from Account Settings."}</div>
    </td></tr></table>`;
}

interface ShellArgs { tag:string; kicker:string; heading:string; greeting:string; mid:string; cta:string; href:string; foot:string; preheader:string; unsub?:string; }
function shell(a: ShellArgs): string {
  const cta = `<table cellpadding="0" cellspacing="0" align="center" style="margin:4px auto 0"><tr><td style="background:${T.solid};border-radius:10px" align="center">
      <a href="${APP_URL}${a.href}" style="display:block;padding:16px 34px;font-size:15px;font-weight:800;letter-spacing:.2px;color:${T.cream};text-decoration:none">${a.cta} &rarr;</a></td></tr></table>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
  /* Phones. The inline styles hold on their own at 320px; this only buys back the
     side padding an iPhone was otherwise spending on nothing. */
  @media only screen and (max-width:600px){
    .cs-outer{padding:14px 10px !important}
    .cs-pad{padding-left:20px !important;padding-right:20px !important}
    .cs-h1{font-size:25px !important;line-height:1.2 !important}
    .cs-mast{padding:22px 16px 17px !important}
  }
</style></head>
<body style="margin:0;padding:0;background:${CS_CREAM};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0">${a.preheader}</div>
  <table width="100%" cellpadding="0" cellspacing="0" class="cs-outer" style="background:${CS_CREAM};padding:36px 22px"><tr><td align="center">
    <table width="560" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;background:${T.cream};border-radius:16px;overflow:hidden;border:1px solid #E1E8E8;box-shadow:0 4px 30px rgba(47,95,96,0.13)">
      ${masthead(a.tag)}
      <tr><td style="background:#000000;line-height:0;font-size:0">
        <img src="${APP_URL}/email/hero-hollywood-dusk.jpg" width="560" alt="" style="display:block;width:100%;max-width:560px;height:auto;border:0"/>
      </td></tr>
      ${kickerBar(a.kicker)}
      <tr><td class="cs-pad" style="padding:34px 36px 8px">
        <h1 class="cs-h1" style="margin:0 0 16px;font-family:Georgia,'Times New Roman',serif;font-size:30px;font-weight:700;color:${T.ink};letter-spacing:-0.4px;line-height:1.18">${a.heading}</h1>
        <p style="margin:0 0 18px;font-size:15.5px;line-height:1.65;color:${T.body}">${a.greeting}</p>
        ${a.mid}
        ${cta}
      </td></tr>
      ${csFooterStripe(T.solid)}
    </table>
    ${csFooterA(a.foot, T.solid, (a.unsub ?? `${APP_URL}/account-settings`))}
  </td></tr></table>
</body></html>`;
}

const STATS: [string,string][] = [[String(DIR.total),"Companies"],[String(DIR.la),"Los Angeles offices"],[String(DIR.ny),"New York offices"]];
const PREHEADER = `${DIR.total} agencies and managers, mailable from any state — and how each one wants to be approached.`;
const para = (html: string) =>
  `<p style="margin:0 0 20px;font-size:15.5px;line-height:1.75;color:${T.body}">${html}</p>`;
const BRIDGE_LIST = para(`Which leaves one question worth answering properly: <strong style="color:${T.ink}">who do you write to, and how does each one want to be approached?</strong>`);
const BRIDGE_CARD = para(`Having the address is half of it. What actually lands on the desk is the other half &mdash; and an envelope is a worse way to arrive than most actors realise.`);
const BRIDGE_PERKS = para(`The directory is not the only thing behind that door.`);

const DIRECTORY_SUB = "Every talent agency and management company we could verify across <strong style=\"color:#1A1A2E\">Los Angeles, Beverly Hills and New York</strong> &mdash; sorted small, mid-size, major and management, so you can see who is open to new clients, who wants credits first, and who signs only through referral. Office address, website, SAG-AFTRA status and the submission route on every one, and 62 of them keep offices on both coasts.";

// Everything the two variants need to know about one recipient.
interface Person { first:string; location:string|null; subs:number; hasReel:boolean; unsub?:string }

function premiumHtml(p: Person): string {
  const facts = cityFacts(p.location);
  return shell({
    unsub:p.unsub,
    preheader:PREHEADER,
    tag:"Selected for you",
    kicker:"The gatekeepers, in one list",
    heading:`${DIR.total} doors &mdash; and which of them actually opens.`,
    greeting:`Hi ${esc(p.first)} &mdash; short version: every talent agency and management company we could verify is now in your dashboard, with the address, the website and how each one takes submissions.`,
    // Premium keeps the warm panels and the order it already had.
    mid: youCard(SKIN_WARM, p.first, facts, p.subs, p.hasReel)
      + nationwide(SKIN_WARM)
      + KNOWLEDGE
      + block(SKIN_WARM, "Now in your dashboard","Talent Agency &amp; Management Directory", DIRECTORY_SUB, STATS)
      + studioStrip(SKIN_WARM)
      + GATE
      + cardStrip(SKIN_WARM, false)
      + perksBlock(SKIN_WARM, false),
    cta:"Open my directory", href:"/talent-dashboard",
    foot:"You&rsquo;re receiving this because you&rsquo;re a CastSlate Premium member.",
  });
}

function freeHtml(p: Person): string {
  const facts = cityFacts(p.location);
  return shell({
    unsub:p.unsub,
    preheader:PREHEADER,
    tag:"Selected for you",
    kicker:"The gatekeepers, in one list",
    heading:"The roles you cannot find online are behind these doors.",
    greeting:`Hi ${esc(p.first)} &mdash; short version: we put every talent agency and management company we could verify into one list, with the address, the website and how each one takes submissions. It unlocks with Premium.`,
    // Light panels, and a panel is never allowed to sit on another panel: every
    // one is separated from the next by a line of prose.
    mid: youCard(SKIN_LIGHT, p.first, facts, p.subs, p.hasReel)
      + KNOWLEDGE
      + nationwide(SKIN_LIGHT)
      + BRIDGE_LIST
      + block(SKIN_LIGHT, "New &mdash; included with Premium","Talent Agency &amp; Management Directory", DIRECTORY_SUB, STATS)
      + GATE
      + studioStrip(SKIN_LIGHT)
      + BRIDGE_CARD
      + cardStrip(SKIN_LIGHT, true)
      + BRIDGE_PERKS
      + perksBlock(SKIN_LIGHT, true),
    cta:"See what&rsquo;s inside", href:"/membership",
    foot:"You&rsquo;re receiving this because you have a CastSlate account.",
  });
}

const SUBJECT = {
  premium: `${DIR.total} doors — and which of them actually opens`,
  free:    "The roles you cannot find online are behind these doors",
};

interface Outbox { userId:string; email:string; variant:"premium"|"free"; subject:string; html:string; }

// How many times this person has actually submitted. Cosmetic only — the copy has
// a sensible branch for 0 — so a failure here logs and returns nothing rather than
// blocking a send.
async function submissionCounts(
  // deno-lint-ignore no-explicit-any
  sb: any, uids: string[]): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (let i = 0; i < uids.length; i += 100) {
    const chunk = uids.slice(i, i + 100);
    let from = 0;
    while (true) {
      const { data, error } = await sb.from("applications").select("talent_id").in("talent_id", chunk).range(from, from + 999);
      if (error) { console.error("[member-announce] submissionCounts", error); break; }
      if (!data?.length) break;
      data.forEach((r: { talent_id?: string }) => { if (r.talent_id) counts[r.talent_id] = (counts[r.talent_id] ?? 0) + 1; });
      if (data.length < 1000) break;
      from += 1000;
    }
  }
  return counts;
}

async function sendBatch(items: Outbox[]): Promise<{ ok:boolean; ids:(string|null)[]; err:string|null }> {
  if (!RESEND_API_KEY) return { ok:false, ids:[], err:"RESEND_API_KEY not set" };
  const payload = items.map((i) => ({ from:FROM_EMAIL, to:[i.email], subject:i.subject, html:i.html }));
  const r = await fetch("https://api.resend.com/emails/batch", {
    method:"POST",
    headers:{ Authorization:`Bearer ${RESEND_API_KEY}`, "Content-Type":"application/json" },
    body: JSON.stringify(payload),
  });
  const txt = await r.text();
  if (!r.ok) return { ok:false, ids:[], err:`Resend ${r.status}: ${txt.slice(0,300)}` };
  let ids:(string|null)[] = [];
  try { ids = (JSON.parse(txt)?.data ?? []).map((d:{id?:string}) => d?.id ?? null); } catch { /* ignore */ }
  return { ok:true, ids, err:null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  // ── GET unsubscribe: public, no auth (the link lives in the email footer) ──
  const url = new URL(req.url);
  if (req.method === "GET" && url.searchParams.get("action") === "unsubscribe") {
    const uid = (url.searchParams.get("uid") ?? "").trim();
    const page = (msg: string) =>
      new Response(`<!DOCTYPE html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>CastSlate</title></head><body style="margin:0;background:#f0f4f4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif"><table width="100%" style="padding:60px 22px"><tr><td align="center"><table width="460" style="max-width:460px;background:#FBF8F1;border-radius:16px;border:1px solid #E1E8E8"><tr><td style="padding:34px 32px"><h1 style="margin:0 0 12px;font-family:Georgia,serif;font-size:24px;color:#1A1A2E">${msg}</h1><p style="margin:0;font-size:14px;line-height:1.7;color:#5A5A72">You will still receive your casting digest and account emails. Change anything in <a href="${APP_URL}/account-settings" style="color:#B4711A">Account Settings</a>.</p></td></tr></table></td></tr></table></body></html>`,
        { status:200, headers:{ ...cors, "Content-Type":"text/html; charset=utf-8" } });
    if (!uid) return page("That link was incomplete.");
    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    await admin.from("email_preferences").upsert(
      { user_id:uid, announce_optout:true, updated_at:new Date().toISOString() },
      { onConflict:"user_id" });
    return page("You're unsubscribed from announcements.");
  }

  // ── auth ──
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  let authorized = token && (token === SUPABASE_SERVICE_KEY || (!!ADMIN_SECRET && token === ADMIN_SECRET));
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  if (!authorized && token) {
    const { data:{ user } } = await sb.auth.getUser(token);
    if (user) {
      const { data:prof } = await sb.from("profiles").select("user_type").eq("id", user.id).maybeSingle();
      if (prof && ["admin","super_admin"].includes(prof.user_type)) authorized = true;
    }
  }
  if (!authorized) return res({ error:"Unauthorized" }, 401);

  let body:Record<string,unknown> = {};
  try { body = await req.json(); } catch { /* empty */ }
  const action   = String(body.action ?? "count");
  const audience = String(body.audience ?? "both");
  if (!["premium","free","both"].includes(audience)) return res({ error:"bad audience" }, 400);

  // ── TEST: one address, never logged ──
  // The personal card needs a person, so a test with no profile behind it gets a
  // representative one rather than an empty shell — otherwise the preview cannot
  // show the part of the email you are actually reviewing.
  if (action === "test") {
    const to = String(body.to_email ?? "").trim();
    if (!to) return res({ error:"to_email required" }, 400);
    const variant = body.variant === "free" ? "free" : "premium";
    const person: Person = {
      first: firstName(String(body.first_name ?? "")),
      location: body.location == null ? "Los Angeles, CA" : String(body.location),
      subs: Number.isFinite(Number(body.subs)) ? Number(body.subs) : 12,
      hasReel: body.has_reel !== false,
      unsub: `${UNSUB_BASE}?action=unsubscribe&uid=preview`,
    };
    const html = variant === "premium" ? premiumHtml(person) : freeHtml(person);
    const r = await sendBatch([{ userId:"test", email:to, variant, subject:`[TEST] ${SUBJECT[variant]}`, html }]);
    return res({ ok:r.ok, error:r.err, variant, to });
  }

  // ── SEND_ONE: this announcement, to one named member, right now ──
  // Driven by the button on a talent's card in the admin Headshot Catalog. It runs
  // the same suppression checks as a bulk send and writes the same log row, so a
  // member mailed here is skipped by the next bulk run. The one difference is that
  // an admin who has picked a specific person can override "already sent" with
  // force:true — the bulk path can never do that.
  if (action === "send_one") {
    const uid = String(body.user_id ?? "").trim();
    if (!uid) return res({ error:"user_id required" }, 400);
    const force = body.force === true;

    const { data:prof, error:profErr } = await sb.from("profiles")
      .select("id,display_name,membership_status,location,video_links,account_status")
      .eq("id", uid).maybeSingle();
    if (profErr) return res({ error:`Could not load that member: ${profErr.message}` }, 500);
    if (!prof)   return res({ error:"No profile with that id" }, 404);

    const { data:emailRows, error:emailErr } = await sb.rpc("get_member_emails", { uids:[uid] });
    if (emailErr) return res({ error:`Could not read that member's email: ${emailErr.message}` }, 500);
    const email = String((emailRows ?? [])[0]?.email ?? "").trim();
    if (!email) return res({ error:"That member has no email address on file" }, 400);

    // Suppression and opt-out are never overridable — force only covers "already sent".
    const { data:sup } = await sb.from("email_unsubscribes").select("email").eq("email", email.toLowerCase()).maybeSingle();
    if (sup) return res({ error:"That address is suppressed (hard bounce or spam complaint). Not sending." }, 409);
    const { data:pref } = await sb.from("email_preferences").select("announce_optout,unsubscribed_at").eq("user_id", uid).maybeSingle();
    if (pref?.announce_optout === true || pref?.unsubscribed_at) return res({ error:"That member has opted out of announcement email. Not sending." }, 409);

    const { data:prev } = await sb.from("member_announce_logs")
      .select("sent_at,variant").eq("announce_key", ANNOUNCE_KEY).eq("user_id", uid).maybeSingle();
    if (prev && !force) {
      return res({ ok:true, sent:false, already_sent:true, sent_at:prev.sent_at ?? null, variant:prev.variant ?? null, email });
    }

    const counts = await submissionCounts(sb, [uid]);
    const variant:"premium"|"free" = prof.membership_status === "active" ? "premium" : "free";
    const person: Person = {
      first: firstName(prof.display_name),
      location: prof.location ?? null,
      subs: counts[uid] ?? 0,
      hasReel: Array.isArray(prof.video_links) && prof.video_links.length > 0,
      unsub: `${UNSUB_BASE}?action=unsubscribe&uid=${uid}`,
    };
    const html = variant === "premium" ? premiumHtml(person) : freeHtml(person);
    const r = await sendBatch([{ userId:uid, email, variant, subject:SUBJECT[variant], html }]);
    if (!r.ok) return res({ ok:false, sent:false, error:r.err ?? "send failed" }, 502);

    // Logged only after the send succeeded, same rule as the bulk path.
    const { error:logErr } = await sb.from("member_announce_logs").upsert(
      [{ announce_key:ANNOUNCE_KEY, user_id:uid, email, variant, provider_id:r.ids[0] ?? null }],
      { onConflict:"announce_key,user_id", ignoreDuplicates:false });
    if (logErr) console.error("[member-announce] send_one log error", logErr);

    return res({ ok:true, sent:true, resent:!!prev, variant, email, first:person.first,
                 personalised:{ location:person.location, submissions:person.subs, has_video:person.hasReel } });
  }

  // ── resolve recipients ──
  const profiles:{ id:string; display_name:string|null; membership_status:string|null; location:string|null; video_links:unknown }[] = [];
  {
    const PAGE = 1000; let from = 0;
    while (true) {
      let q = sb.from("profiles")
        .select("id,display_name,membership_status,location,video_links")
        .in("user_type", ["talent","actor"])
        .eq("account_status","active")
        .order("created_at", { ascending:true })
        .range(from, from + PAGE - 1);
      if (audience === "premium") q = q.eq("membership_status","active");
      if (audience === "free")    q = q.or("membership_status.is.null,membership_status.neq.active");
      const { data, error } = await q;
      if (error) { console.error("[member-announce] profiles", error); break; }
      if (!data?.length) break;
      profiles.push(...data);
      if (data.length < PAGE) break;
      from += PAGE;
    }
  }
  if (!profiles.length) return res({ ok:true, audience, eligible:0, sent:0, skipped:0, message:"No eligible members" });

  const uids = profiles.map((p) => p.id);

  // emails (authoritative, from auth.users)
  // NOTE: get_member_emails, NOT get_digest_emails. The digest RPC deliberately
  // excludes membership_status='active' because Premium do not get the casting
  // digest — reusing it here silently dropped every Premium member.
  const emailMap:Record<string,string> = {};
  let emailsOk = true;
  for (let i = 0; i < uids.length; i += 500) {
    const { data, error } = await sb.rpc("get_member_emails", { uids: uids.slice(i, i + 500) });
    if (error) { console.error("[member-announce] get_member_emails", error); emailsOk = false; break; }
    (data ?? []).forEach((r:{id?:string; email?:string}) => { if (r?.id && r?.email) emailMap[r.id] = r.email; });
  }

  // opt-outs: announcement-specific, plus anyone globally unsubscribed
  const optedOut = new Set<string>();
  let optedOutOk = true;
  for (let i = 0; i < uids.length; i += 100) {
    const { data, error } = await sb.from("email_preferences").select("user_id,announce_optout,unsubscribed_at").in("user_id", uids.slice(i, i + 100));
    if (error) { console.error("[member-announce] optedOut chunk failed", error); optedOutOk = false; break; }
    (data ?? []).forEach((p:{user_id:string; announce_optout?:boolean; unsubscribed_at?:string|null}) => {
      if (p.announce_optout === true || p.unsubscribed_at) optedOut.add(p.user_id);
    });
  }

  // hard bounces + complaints
  const suppressed = new Set<string>();
  {
    const PAGE = 1000; let from = 0;
    while (true) {
      const { data, error } = await sb.from("email_unsubscribes").select("email").range(from, from + PAGE - 1);
      if (error) break;
      if (!data?.length) break;
      data.forEach((r:{email?:string}) => { if (r.email) suppressed.add(String(r.email).trim().toLowerCase()); });
      if (data.length < PAGE) break;
      from += PAGE;
    }
  }

  // already sent this announcement
  // Chunks must stay small: .in() becomes a GET query string, and 500 UUIDs is a
  // ~19KB URL that fails on length. That failure previously went unnoticed because
  // the error was discarded, so the run thought nobody had been sent and offered to
  // re-mail 442 people who already had it. Fail CLOSED instead: if this lookup is
  // incomplete we refuse to send, because the alternative is mass duplicate email.
  const alreadySent = new Set<string>();
  let alreadySentOk = true;
  for (let i = 0; i < uids.length; i += 100) {
    const { data, error } = await sb.from("member_announce_logs")
      .select("user_id").eq("announce_key", ANNOUNCE_KEY).in("user_id", uids.slice(i, i + 100));
    if (error) { console.error("[member-announce] alreadySent chunk failed", error); alreadySentOk = false; break; }
    (data ?? []).forEach((r:{user_id:string}) => alreadySent.add(r.user_id));
  }

  // Per-person submission counts, for the "why this is for you" card.
  const subCounts = await submissionCounts(sb, uids);

  const outbox:Outbox[] = [];
  const skip = { no_email:0, suppressed:0, opted_out:0, already_sent:0 };
  for (const p of profiles) {
    if (alreadySent.has(p.id)) { skip.already_sent++; continue; }
    const email = (emailMap[p.id] ?? "").trim();
    if (!email) { skip.no_email++; continue; }
    if (suppressed.has(email.toLowerCase())) { skip.suppressed++; continue; }
    if (optedOut.has(p.id)) { skip.opted_out++; continue; }
    const variant:"premium"|"free" = p.membership_status === "active" ? "premium" : "free";
    const person: Person = {
      first: firstName(p.display_name),
      location: p.location ?? null,
      subs: subCounts[p.id] ?? 0,
      hasReel: Array.isArray(p.video_links) && p.video_links.length > 0,
      unsub: `${UNSUB_BASE}?action=unsubscribe&uid=${p.id}`,
    };
    outbox.push({ userId:p.id, email, variant, subject:SUBJECT[variant], html: variant === "premium" ? premiumHtml(person) : freeHtml(person) });
  }

  const counts = {
    audience,
    eligible: profiles.length,
    to_send: outbox.length,
    premium: outbox.filter((o) => o.variant === "premium").length,
    free: outbox.filter((o) => o.variant === "free").length,
    skipped: skip,
  };

  // count-only, or a run without explicit confirmation → report, never send
  // Any incomplete lookup means the skip lists are untrustworthy — refuse to send.
  if (!alreadySentOk || !optedOutOk || !emailsOk) {
    return res({ ok:false, error:"Recipient checks did not complete — refusing to send so nobody is emailed twice. Try again.",
                 detail:{ already_sent_ok:alreadySentOk, opted_out_ok:optedOutOk, emails_ok:emailsOk } }, 503);
  }

  if (action !== "run" || body.confirm !== true) {
    return res({ ok:true, dry_run:true, ...counts, note: action === "run" ? "confirm:true required to send" : undefined });
  }

  // ── send ──
  // PACED (2026-12-21): 20 emails every 20s (~60/min) and stop after ~90s.
  // Sending 500+ in one minute floods the database with delivery/open webhook
  // writes and took the whole site down on 2026-12-21. Whatever is left is
  // returned as `remaining`; the admin panel calls again until it is 0, and
  // the log table makes sure nobody is emailed twice.
  let sent = 0; const errors:string[] = [];
  const CHUNK = 20, PAUSE_MS = 20_000, BUDGET_MS = 90_000, started = Date.now();
  let i = 0;
  for (; i < outbox.length; i += CHUNK) {
    if (i > 0) { if (Date.now() - started + PAUSE_MS > BUDGET_MS) break; await new Promise((r) => setTimeout(r, PAUSE_MS)); }
    const chunk = outbox.slice(i, i + CHUNK);
    const r = await sendBatch(chunk);
    if (!r.ok) { errors.push(r.err ?? "send failed"); continue; }
    const rows = chunk.map((c, n) => ({
      announce_key: ANNOUNCE_KEY, user_id: c.userId, email: c.email,
      variant: c.variant, provider_id: r.ids[n] ?? null,
    }));
    // log AFTER a successful send, so a failure never marks someone as done
    const { error } = await sb.from("member_announce_logs").upsert(rows, { onConflict:"announce_key,user_id", ignoreDuplicates:true });
    if (error) console.error("[member-announce] log error", error);
    sent += chunk.length;
  }

  return res({ ok: errors.length === 0, ...counts, sent, remaining: Math.max(0, outbox.length - i), errors: errors.slice(0, 5) });
});
