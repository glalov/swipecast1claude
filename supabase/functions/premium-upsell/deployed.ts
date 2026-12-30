// ════════════════════════════════════════════════════════════════════════════
// deployed.ts — THE LIVE premium-upsell (2026-09-27). Deployed via a one-line wrapper
// that imports this file at a pinned commit. It is commit 6dadfc67's index.ts (what
// live v44 ran, verified against 23 distinctive live lines) + the greeting fix below.
// index.ts in this folder holds the UNSHIPPED catch-up send (cc994067) — do not deploy
// it without asking (see castslate-upsell-catchup-dormant). Future edits to the live
// email go HERE; fold them into index.ts when the catch-up ships.
// ════════════════════════════════════════════════════════════════════════════
// premium-upsell — Supabase Edge Function
// A recurring "castings + go Premium" campaign for NON-PREMIUM talent only.
//
// POST { action:"run", slot:"noon"|"evening" }  → send to every eligible free user.
// POST { action:"test", to_email, slot? }        → preview send to one address.
// GET  ?action=unsubscribe&uid=<id>              → opt out of THIS campaign only.
//
// Design decisions (why this is safe to run twice a day):
//   • Recipients are resolved AT SEND TIME as talent/actor profiles whose
//     membership_status is NOT 'active'. The moment a user upgrades to Premium
//     their row flips to 'active' and they are excluded automatically — there is
//     no static list to maintain, so upgraders stop receiving it instantly.
//   • Premium users are NEVER emailed: the recipient query excludes them, and a
//     second in-loop guard drops anyone whose status is 'active' as a backstop.
//   • Unsubscribing here sets email_preferences.premium_upsell_optout = true — a
//     DEDICATED opt-out, so leaving this campaign does NOT stop their casting
//     digest (which uses casting_digest_enabled / unsubscribed_at).
//   • Hard-bounced / complained addresses (email_unsubscribes, populated by
//     resend-webhook) are always suppressed — never re-mailed.
//   • The on/off toggle lives in site_settings.premium_upsell_enabled (+ a
//     premium_upsell_paused emergency stop). When off, run() sends nothing.
//   • Every send is logged to premium_upsell_logs with the slot (noon|evening)
//     so the admin panel can show noon vs evening stats separately.
//   • Sends go out via Resend's batch endpoint (100/call) — same scaling approach
//     as the daily digest, keeping the run under the Edge Function wall clock.

import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { claimSends, releaseSends } from "../_shared/send-guard.ts";
import { genderFit, castingFitsGender, withLeadRole, roleSummary, rolesLinkToken, loadRolesLinkSecret } from "../_shared/role-gender.ts";

const SUPABASE_URL         = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const APP_URL              = (Deno.env.get("APP_URL") ?? "https://www.castslate.com").replace(/\/$/,"");

// ── Universal email footer "A · Cream Colophon" (approved 2026-09-10) ─────────
// The SAME helpers live in every CastSlate email function: send-notification-
// email, day2-getnoticed, premium-upsell, process-digest-queue, weekly-upsell,
// winback-run and member-announce. Change one, change all seven. Each email
// passes its own "why you got this" sentence, accent colour and unsubscribe URL.
// (The noon/evening upsell moved to its own full-width footer band on
// 2026-09-11; these helpers stay here so the family stays in step.)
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
const CONTACT_EMAIL        = Deno.env.get("CONTACT_EMAIL") ?? "team@castslate.com";
const UNSUB_BASE           = `${SUPABASE_URL}/functions/v1/premium-upsell`;

// Auth: service-role key or the shared admin campaign secret (mirrors send-campaign).
// NO hardcoded fallback. The old one was a literal in this file, and this repo is
// public — it authorised anyone to POST action:"run" and mail the whole free list.
// Rotated 2026-09-20; the value now lives only in the ADMIN_CAMPAIGN_SECRET
// project secret. If that secret is ever missing this FAILS CLOSED (nothing can
// authenticate by secret) rather than silently accepting a published key.
// See [castslate-supabase-security-hardening] in memory.
const ADMIN_SECRET         = Deno.env.get("ADMIN_CAMPAIGN_SECRET") ?? "";

// ── Email provider — Resend (pinned, like the digest). ──
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");

const cors = {
  "Access-Control-Allow-Origin":"*",
  "Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods":"POST, GET, OPTIONS",
};

function emailConfigured(): boolean { return !!RESEND_API_KEY; }

// Escape user/casting-supplied text before it goes into the HTML body.
// Greeting name (2026-09-27): first word of display_name, or "" for company-sounding
// names, handles (digits, _, @, .) and bare initials — the lede then drops the name
// instead of "…right now, there." Same rule as public.greeting_name().
const COMPANY_WORD = /(^|[^\p{L}])(llc|inc|ltd|corp|co|company|productions?|studios?|films|pictures|media|entertainment|casting|agency|management|models|records|tv|official)([^\p{L}]|$)/iu;
function greetName(displayName: unknown): string {
  const core = String(displayName ?? "").replace(/\([^)]*\)|“[^”]*”|"[^"]*"/g, " ");
  if (COMPANY_WORD.test(core)) return "";
  const w = (core.trim().split(/\s+/)[0] ?? "").replace(/_+$/, "");
  if (!w || /[0-9_@.]/.test(w) || !/[aeiouy]/i.test(w) || w.replace(/[^\p{L}]/gu, "").length < 2) return "";
  return w.charAt(0).toUpperCase() + w.slice(1);
}

function esc(s: unknown): string {
  return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

interface SendEmailArgs { from:string; to:string[]; subject:string; html:string; text?:string; replyTo?:string; headers?:Record<string,string>; tags?:{name:string;value:string}[]; }
interface SendEmailResult { ok:boolean; id:string|null; err:string|null; status:number; }

async function sendEmail(a: SendEmailArgs): Promise<SendEmailResult> {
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

// Batch send via Resend (up to 100 messages/call). Results come back in input order.
async function sendBatch(items: SendEmailArgs[]): Promise<SendEmailResult[]> {
  if (!RESEND_API_KEY) return items.map(()=>({ ok:false, id:null, err:"RESEND_API_KEY not set", status:500 }));
  // deno-lint-ignore no-explicit-any
  const payload = items.map((a) => {
    const o:any = { from:a.from, to:a.to, subject:a.subject, html:a.html };
    if (a.replyTo) o.reply_to = a.replyTo;
    if (a.headers) o.headers = a.headers;
    // Tags ride along to Resend and come back on every open/click webhook, which
    // is how an event is attributed to this campaign, this slot and this user.
    // Resend only accepts ASCII letters, digits, "_" and "-" in tag values.
    if (a.tags) o.tags = a.tags;
    return o;
  });
  try {
    const r = await fetch("https://api.resend.com/emails/batch", {
      method:"POST",
      headers:{ Authorization:`Bearer ${RESEND_API_KEY}`, "Content-Type":"application/json" },
      body:JSON.stringify(payload),
    });
    if (r.ok) {
      const d = await r.json().catch(()=>({}));
      // deno-lint-ignore no-explicit-any
      const arr:any[] = Array.isArray((d as any)?.data) ? (d as any).data : [];
      return items.map((_, i) => ({ ok:true, id: arr[i]?.id ?? null, err:null, status:r.status }));
    }
    const errText = await r.text();
    return items.map(() => ({ ok:false, id:null, err:errText, status:r.status }));
  } catch (e) {
    return items.map(() => ({ ok:false, id:null, err:String(e), status:500 }));
  }
}

// ── Casting helpers (mirrors process-digest-queue) ──
// (No "posted N days ago" stamp on the cards — removed by request. Recency is
// enforced by the RECENT_POOL window below rather than shown as a date.)

function matches(prefs: any, c: any): boolean {
  const loc=(c.location||"").toLowerCase();
  const open=!loc||loc.includes("nationwide")||loc.includes("remote")||loc.includes("worldwide")||loc.includes("any");
  const cities=((prefs.preferred_cities)||[]).filter(Boolean);
  if(!open&&cities.length>0){
    if(!cities.some((city:string)=>{ const cl=city.toLowerCase().trim(); return loc.includes(cl)||cl.includes(loc.split(",")[0].trim()); })) return false;
  }
  const up=((prefs.union_preference)||"any").toLowerCase();
  if(up!=="any"){
    const cu=(c.union_status||"").toLowerCase();
    const isU=cu.includes("sag")||cu.includes("aea")||cu.includes("union");
    const nonU=cu.includes("non-union")||cu.includes("non union");
    if(up==="union"&&!isU) return false;
    if(up==="non_union"&&isU&&!nonU) return false;
  }
  const types=((prefs.preferred_project_types)||[]).filter(Boolean);
  if(types.length>0){
    const ct=(c.type||"").toLowerCase();
    if(!types.some((t:string)=>{ const tl=t.toLowerCase(); return ct.includes(tl)||tl.includes(ct); })) return false;
  }
  if(prefs.paid_only&&!c.pay) return false;
  return true;
}

// Age safety-filter. A casting is age-appropriate when the actor's age is unknown,
// the casting has no roles, or at least one role's age range covers the actor.
// Roles with no / "Any" / unparseable range count as covering — we only EXCLUDE a
// casting when every role has a real numeric range and none of them fit. This stops
// e.g. a 24-year-old receiving a casting whose roles are all 50+.
function roleCoversAge(ageRange: any, age: number): boolean {
  if(!ageRange) return true;
  const s=String(ageRange).toLowerCase().replace(/[–—]/g,"-");
  const nums=(s.match(/\d+/g)||[]).map(Number);
  if(nums.length===0) return true;               // "Any", "All ages", etc.
  if(s.includes("+")) return age>=nums[0];        // "18+", "All ages 18+"
  if(nums.length>=2){ const lo=Math.min(nums[0],nums[1]), hi=Math.max(nums[0],nums[1]); return age>=lo&&age<=hi; }
  return true;                                    // single loose number → be lenient
}
function castingAgeOk(c: any, age: number|null|undefined): boolean {
  if(!age || age<=0) return true;                 // no age on file → don't filter
  const roles=c.roles||[];
  if(!roles.length) return true;
  return roles.some((r:any)=>roleCoversAge(r.age_range,age));
}

// ── Full-width "wide screen" layout (approved 2026-09-11) ───────────────────
// Edge-to-edge colour bands instead of one narrow card, modelled on how the
// big casting sites lay their promos out. Two palettes, keyed to the slot so
// noon and evening never look like duplicate mail in the same inbox:
//   noon    = Navy Dawn (soft-navy masthead with a warm glow rising from the
//             bottom centre, neutral off-white paper, Honey Sand accents).
//             Demo "B", approved 2026-09-19, replacing Golden Hour: the ivory
//             paper and sunset masthead read as too warm/cream next to the rest
//             of the site, and the navy is the same family as /actor-toolkit's
//             --atk-navy. Keep the warmth as LIGHT in the masthead, not as a
//             cream page tint.
//   evening = Sage & Clay, restyled to the same STRUCTURE as noon on 2026-09-20
//             (owner approved). The sage stays exactly as it was; the flat
//             120deg ramp gained the identical rising glow in clay instead of
//             honey.
//             Paper #FAF4EC → #F8F9F7 and the sand strip #F1EAE0 → #EFF1EE, so
//             the cream is gone here too. Clay CTAs and the 10px radius are
//             KEPT against noon's navy + pill — with the structure now shared,
//             those are what stop the two reading as duplicate mail.
// GLOW GEOMETRY — both slots share it exactly: ellipse 72% 125% at 50% 102%,
// core alpha .36, mid alpha .11 at 46%, transparent by 72%. Dialled in by the
// owner on 2026-09-20 with tools/castslate-upsell-gold-tuner.html and applied
// as measured. It sits at 50% 102% so the source is just BELOW the bottom edge,
// centred — light coming up into frame rather than a lamp inside the banner.
// The earlier lower-left placement (12% 100%) at .46/.54 read as too much gold.
// If you change one slot, change the other: they are meant to match.
// The studio marquee sits UP TOP, under the masthead and above the still, with
// the logos at 30px — it used to be a small strip at the bottom.
// The shell caps at 1400px so it fills a desktop Gmail reading pane edge to
// edge (1000px left cream gutters down both sides). The masthead is sized for
// desktop (54px mark, 40px wordmark) and scaled back down under 620px.
interface Palette {
  paper:string; ink:string; body:string; line:string; rule:string; kicker:string; alert:string;
  mastBg:string; mastInk:string; mastSub:string;
  cta:string; ctaInk:string; radius:string;
  permBg:string; permInk:string; permBody:string; permAccent:string; permCta:string; permCtaInk:string;
  stripBg:string; stripInk:string; stripLine:string; stripDot:string;
  foot:string; footInk:string; footSub:string; footLink:string;
  fallbackStill:string;
}
const PALETTES: Record<string, Palette> = {
  noon: {
    paper:"#FAF9F7", ink:"#221F2E", body:"#605C6B", line:"#E6E4E0", rule:"#EAC080", kicker:"#45476E", alert:"#C2432C",
    mastBg:"radial-gradient(ellipse 72% 125% at 50% 102%,rgba(242,179,96,.36) 0%,rgba(240,176,96,.11) 46%,rgba(240,176,96,0) 72%),linear-gradient(118deg,#26273F 0%,#33355A 52%,#3E4168 100%)",
    mastInk:"#FFF8EE", mastSub:"#EAC080",
    cta:"#3E4168", ctaInk:"#FFFFFF", radius:"999px",
    permBg:"radial-gradient(ellipse 540px 320px at 50% 0%,rgba(234,192,128,.26) 0%,rgba(34,31,46,0) 70%),#221F2E",
    permInk:"#F8F3EC", permBody:"#B0A9B8", permAccent:"#EAC080",
    permCta:"linear-gradient(90deg,#F4D9A6,#E0AE63)", permCtaInk:"#221F2E",
    stripBg:"#F2F1EE", stripInk:"#8B8794", stripLine:"#E2E0DB", stripDot:"#EAC080",
    foot:"#221F2E", footInk:"#F8F3EC", footSub:"#9C96A5", footLink:"#EAC080",
    fallbackStill:"https://image.tmdb.org/t/p/w1280/7HR38hMBl23lf38MAN63y4pKsHz.jpg",
  },
  evening: {
    paper:"#F8F9F7", ink:"#22322E", body:"#5F7069", line:"#E3E8E4", rule:"#C3653F", kicker:"#2F5B52", alert:"#C3653F",
    mastBg:"radial-gradient(ellipse 72% 125% at 50% 102%,rgba(238,152,96,.36) 0%,rgba(232,168,124,.11) 46%,rgba(232,168,124,0) 72%),linear-gradient(118deg,#24453E 0%,#2F5B52 52%,#3C7065 100%)",
    mastInk:"#F4FAF6", mastSub:"#E8A87C",
    cta:"#C3653F", ctaInk:"#FFFFFF", radius:"10px",
    permBg:"radial-gradient(ellipse 540px 320px at 50% 0%,rgba(232,168,124,.26) 0%,rgba(31,58,53,0) 70%),#1F3A35",
    permInk:"#F2F8F4", permBody:"#A9C2B8", permAccent:"#E8A87C",
    permCta:"#E08A57", permCtaInk:"#221208",
    stripBg:"#EFF1EE", stripInk:"#8A9791", stripLine:"#DFE4E0", stripDot:"#C3653F",
    foot:"#22322E", footInk:"#F4FAF6", footSub:"#9DB3A9", footLink:"#E8A87C",
    fallbackStill:"https://image.tmdb.org/t/p/w1280/bKCpRjjTKcr3KAITmwjVMobbBYg.jpg",
  },
};

// Premium block (2026-12-04, owner-approved demo): what you pay for first,
// then the directories as a smaller "Plus full access to" row of numbers.
const PERKS = [
  "Unlimited submissions",
  "Unlimited photos &amp; reels",
  "Slate &amp; &lsquo;Cast Me As&rsquo; videos",
  "Business Card + QR code",
  "Manager Mode check-ins",
  "NY &amp; LA events every month",
];
const DIR_STATS: [string, string][] = [
  ["650+", "Agencies &amp; managers"],
  ["222", "Casting offices"],
  ["351", "Acting &amp; film schools"],
];

// ── Project-type icon tiles (approved 2026-09-12, demo "A") ─────────────────
// The same tinted tile + glyph actors see on Browse Castings, pre-rendered to
// PNG at 3x (Gmail strips inline SVG) and served from /email/type-icons/.
// Type names, aliases and the keyword fallback are copied from
// PROJECT_TYPE_GLYPHS / PROJECT_TYPE_ALIASES / canonicalProjectType in
// swipecast-full.jsx — add a type there, re-render the PNGs, add it here.
const TYPE_ICON_SET = new Set<string>(["Feature Film", "Short Film", "Student Film", "Independent Film", "Documentary", "Experimental Film", "TV Series", "TV Pilot", "Web Series", "Streaming Series", "Limited Series", "Miniseries", "Vertical Series", "Pilot Presentation", "Commercial", "Social Media Ad", "Branded Content", "Spec Commercial", "Ad Campaign", "Promo Video", "Product Demo", "Corporate Video", "Industrial / Training Video", "Educational Video", "Public Service Announcement", "Music Video", "Voiceover", "Podcast / Audio Drama", "Animation", "Video Game", "Theater", "Off-Broadway Theater", "Off-Off-Broadway Theater", "Musical Theater", "Workshop / Staged Reading", "Table Read", "Dance Project", "Performance Art", "Live Event", "Hosting / Presenter", "Reality / Docu-Series", "Lifestyle / Unscripted", "Modeling", "Print Campaign", "Photo Shoot", "Influencer / UGC Content", "Proof of Concept", "Sizzle Reel", "Pitch Trailer", "Background / Extras", "Stand-In", "Body Double", "Stunts", "Motion Capture", "Other"]);
const TYPE_ALIASES: Record<string, string> = { "film": "Feature Film", "film & tv": "Feature Film", "low-budget indie film": "Independent Film", "indie film": "Independent Film", "tv": "TV Series", "pilot": "TV Pilot", "internet": "Web Series", "digital & new media": "Web Series", "commercials & branded content": "Branded Content", "brand ambassador": "Branded Content", "influencer campaign": "Influencer / UGC Content", "ugc ad": "Influencer / UGC Content", "creator collaboration pool": "Influencer / UGC Content", "industrial": "Industrial / Training Video", "industrial video": "Industrial / Training Video", "explainer video": "Educational Video", "hand model": "Modeling", "beauty shoot": "Photo Shoot", "e-commerce shoot": "Photo Shoot", "lifestyle print": "Print Campaign", "animation voiceover": "Voiceover", "voiceover roster": "Voiceover", "video game voiceover": "Video Game", "vr / ar project": "Video Game", "performance capture": "Motion Capture", "theater & musicals": "Theater", "broadway": "Musical Theater", "theater workshop submissions": "Workshop / Staged Reading", "trade show": "Live Event", "comedy sketch talent pool": "Web Series", "commercial talent pool": "Commercial", "horror short talent pool": "Short Film", "indie short film talent pool": "Short Film", "music video talent pool": "Music Video", "experimental film roster": "Experimental Film", "podcast guest / on-camera segment pool": "Podcast / Audio Drama", "open talent pool": "Other", "self-tape showcase": "Other", "actor profile review opportunity": "Other", "película": "Feature Film", "película independiente": "Independent Film", "cortometraje": "Short Film", "serie de tv": "TV Series", "comercial": "Commercial", "teatro": "Theater", "modelaje": "Modeling", "video musical": "Music Video", "locución": "Voiceover" };
function canonicalProjectType(raw: unknown): string {
  if(!raw) return "Other";
  const t=String(raw).trim();
  if(TYPE_ICON_SET.has(t)) return t;
  const k=t.toLowerCase();
  if(TYPE_ALIASES[k]) return TYPE_ALIASES[k];
  const has=(x: string)=>k.includes(x);
  if(has("talent pool")||has("roster")||has("showcase")||has("submissions")){
    if(has("voice")) return "Voiceover";
    if(has("commercial")) return "Commercial";
    if(has("music")) return "Music Video";
    if(has("theater")||has("theatre")) return "Workshop / Staged Reading";
    if(has("short")) return "Short Film";
    if(has("film")) return "Independent Film";
    return "Other";
  }
  if(has("voiceover")||has("voice over")) return "Voiceover";
  if(has("podcast")||has("audio")) return "Podcast / Audio Drama";
  if(has("music video")) return "Music Video";
  if(has("animation")) return "Animation";
  if(has("game")) return "Video Game";
  if(has("capture")||has("mocap")) return "Motion Capture";
  if(has("stunt")) return "Stunts";
  if(has("background")||has("extra")) return "Background / Extras";
  if(has("stand-in")||has("stand in")) return "Stand-In";
  if(has("double")) return "Body Double";
  if(has("model")||has("beauty")) return "Modeling";
  if(has("print")||has("editorial")) return "Print Campaign";
  if(has("photo")||has("shoot")) return "Photo Shoot";
  if(has("ugc")||has("influencer")||has("creator")) return "Influencer / UGC Content";
  if(has("musical")) return "Musical Theater";
  if(has("off-off")) return "Off-Off-Broadway Theater";
  if(has("off-broadway")) return "Off-Broadway Theater";
  if(has("staged reading")||has("workshop")) return "Workshop / Staged Reading";
  if(has("table read")) return "Table Read";
  if(has("dance")) return "Dance Project";
  if(has("theater")||has("theatre")||has("broadway")) return "Theater";
  if(has("live event")||has("trade show")) return "Live Event";
  if(has("host")||has("presenter")) return "Hosting / Presenter";
  if(has("reality")||has("docu-series")) return "Reality / Docu-Series";
  if(has("lifestyle")||has("unscripted")) return "Lifestyle / Unscripted";
  if(has("documentary")) return "Documentary";
  if(has("industrial")||has("training")) return "Industrial / Training Video";
  if(has("corporate")) return "Corporate Video";
  if(has("educational")||has("explainer")) return "Educational Video";
  if(has("announcement")||has("psa")) return "Public Service Announcement";
  if(has("branded")) return "Branded Content";
  if(has("social")) return "Social Media Ad";
  if(has("spec commercial")) return "Spec Commercial";
  if(has("campaign")) return "Ad Campaign";
  if(has("promo")) return "Promo Video";
  if(has("product")) return "Product Demo";
  if(has("commercial")||has("advert")) return "Commercial";
  if(has("sizzle")) return "Sizzle Reel";
  if(has("pitch")) return "Pitch Trailer";
  if(has("proof of concept")) return "Proof of Concept";
  if(has("vertical")) return "Vertical Series";
  if(has("miniseries")) return "Miniseries";
  if(has("limited")) return "Limited Series";
  if(has("streaming")) return "Streaming Series";
  if(has("web series")) return "Web Series";
  if(has("presentation")) return "Pilot Presentation";
  if(has("pilot")) return "TV Pilot";
  if(has("series")||has("tv")||has("television")) return "TV Series";
  if(has("student")) return "Student Film";
  if(has("experimental")) return "Experimental Film";
  if(has("short")) return "Short Film";
  if(has("independent")||has("indie")) return "Independent Film";
  if(has("feature")||has("film")) return "Feature Film";
  return "Other";
}
// "Posted: Today / Yesterday / 3 days ago" for cards with no deadline
// (owner-picked 2026-12-04). Calendar days in New York time.
const postedAgo = (iso: unknown): string => {
  const t = new Date(String(iso ?? ""));
  if (!iso || isNaN(t.getTime())) return "";
  const ny = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const days = Math.round((Date.parse(ny(new Date())) - Date.parse(ny(t))) / 86400000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 14) return `${days} days ago`;
  return t.toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
};

function typeIconUrl(raw: unknown): string {
  const slug = canonicalProjectType(raw).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  // Cinematic look (owner 2026-12-04): graphite glyph on a warm grey tile.
  // Colour originals stay in /email/type-icons/.
  // Since 2026-12-04 (owner): the glyph alone, no grey tile, shown at 36px.
  return `${APP_URL}/email/type-icons-plain/${slug}.png`;
}

// One casting = one wide row: category / pay / button on the left, the role
// details on the right. Stacks to a single column under 620px.
// Everything below is free text a casting director typed, so every field is
// escaped, trimmed, length-clamped and given a fallback — this email builds
// itself twice a day with no one watching.
function castingRow(c: any, p: Palette, i = 0): string {
  // Night card E5 "Gold line" (owner-picked 2026-12-07): dark card in the email's own
  // tone, thin gold outline, cream text, champagne button. White cards looked pasted
  // on the dark email. Falls back to the old white card if a palette has no card tone.
  const q: any = p as any;
  const lite = !!q.light;
  const night = !!q.card && !lite;
  const cBg = night ? q.card : "#FFFFFF", cLine = night ? q.cardLine : lite ? q.midCardLine : p.line;
  const tInk = night ? q.cream : lite ? q.midInk : p.ink, tKick = night ? q.accent : lite ? q.midAccent : p.kicker;
  const bBg = night ? q.btn : lite ? q.midInk : p.cta, bInk = night ? q.btnInk : lite ? "#FFFFFF" : p.ctaInk;
  const roles = c.roles || [];
  // Card details in charcoal, not mid-grey (owner-picked option C, 2026-12-04).
  const detail = night ? q.sub : lite ? q.midSub : mixHex(p.ink, p.body, 0.4);
  const r = roles[0];
  const extra = roles.length - 1;
  const roleLine = c._neutralLead
    ? esc(roleSummary(c))
    : r
    ? [r.name || "Role", r.age_range, (r.gender && String(r.gender).toLowerCase() !== "any") ? r.gender : null]
        .filter(Boolean).map((x) => esc(x)).join(" &middot; ")
      + (extra > 0 ? ` &middot; <span style="color:${detail};font-weight:600;white-space:nowrap">+${extra}&nbsp;more&nbsp;role${extra === 1 ? "" : "s"}</span>` : "")
    : "Open casting call";
  // Titles that already carry quotes ('One Way,' Indie Feature) were printed
  // inside a second pair of quotes. Strip them before we add our own.
  const title = esc(String(c.title ?? "").trim().replace(/^['‘’"“”]+|['‘’"“”]+(?=,|\s|$)/g, "").replace(/,'/g, ",")) || "Open casting";
  const href  = c.slug ? `${APP_URL}/casting/${encodeURIComponent(String(c.slug))}` : `${APP_URL}/browse-castings`;
  const rawPay = String(c.pay ?? "").trim();
  // Only prefix "Paid —" when the value is an actual amount. Otherwise we print
  // "Paid — Paid." or, worse, "Paid — Unpaid" to every recipient.
  const isAmount = /[\d$]/.test(rawPay) && !/^(paid|unpaid|deferred|no pay|tfp)/i.test(rawPay);
  // Role rates first (2026-12-04): many listings keep the money on the roles
  // and leave c.pay blank, which printed "Deferred" on a $200–$400/day job.
  // Same "$lo–$hi/day" line the promo cards use.
  const rated = roles.map((x: any) => ({ a: Number(x.rate_amount), u: String(x.rate_unit || "day") })).filter((x: any) => x.a > 0);
  let rateTxt = "";
  if (rated.length) {
    const lo = Math.min(...rated.map((x: any) => x.a)), hi = Math.max(...rated.map((x: any) => x.a));
    const u = rated[0].u, m = (n: number) => "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
    const sfx = u === "flat" ? " flat" : u === "week" ? "/week" : u === "hour" ? "/hour" : "/day";
    rateTxt = (lo === hi ? m(lo) : `${m(lo)}–${m(hi)}`) + sfx;
  }
  const payFull = rateTxt ? `Paid — ${rateTxt}`
    : !rawPay ? "Deferred / copy, credit & meals"
    : isAmount ? `Paid — ${rawPay}` : rawPay;
  // ONE LINE, always. Casting directors write anything from "Paid" to a
  // 180-character paragraph; letting it wrap made the left column taller on
  // some rows than others, so the three casting rows stopped lining up.
  const payLine = esc(payFull.length > 46 ? `${payFull.slice(0, 46).trim()}…` : payFull);
  let deadline: string | null = null;
  if (c.deadline) {
    const raw = String(c.deadline);
    const d = new Date(raw.length <= 10 ? `${raw}T12:00:00Z` : raw);
    if (!isNaN(d.getTime())) {
      deadline = d.toLocaleDateString("en-US", { timeZone:"America/New_York", month:"short", day:"numeric" });
    }
  }
  return `
      <tr><td class="card-out" style="${lite ? `background:${q.midBg};` : ""}padding:${i === 0 ? "18" : "0"}px 28px 16px;">
      <table width="100%" align="center" cellpadding="0" cellspacing="0" role="presentation" style="max-width:760px;margin:0 auto;background:${cBg};border:1px solid ${cLine};border-radius:14px;border-collapse:separate;"><tr><td class="card-in" style="padding:24px 26px;">
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation"><tr>
          <td class="col" width="40%" style="width:40%;vertical-align:top;padding-right:24px;">
            <table cellpadding="0" cellspacing="0" role="presentation"><tr>
              <td style="vertical-align:middle;padding-right:12px;"><img class="cico" src="${night ? typeIconUrl(c.type).replace("/type-icons-plain/", "/type-icons-cream/") : typeIconUrl(c.type)}" width="36" height="36" alt="" style="display:block;width:36px;height:36px;border:0;"/></td>
              <td class="ckind" style="vertical-align:middle;font-size:12px;font-weight:800;letter-spacing:2px;text-transform:uppercase;color:${tKick};">${esc(String(c.type || "Casting")).toUpperCase()}</td>
            </tr></table>
            <div class="dk"><div class="cpay" style="font-family:${SERIF};font-size:17px;font-weight:600;color:${tInk};margin:12px 0 16px;white-space:nowrap;overflow:hidden;">${payLine}</div>
            <a class="cbtn" href="${href}" style="display:inline-block;background:${bBg};color:${bInk};text-decoration:none;padding:13px 30px;border-radius:10px;font-size:14px;font-weight:800;letter-spacing:.3px;">View Casting</a></div>
          </td>
          <td class="col colR" width="60%" style="width:60%;vertical-align:top;border-left:1px solid ${night ? "rgba(255,255,255,.10)" : lite ? q.midDiv : "#E6E3DC"};padding-left:30px;">
            <div class="ctitle" style="font-family:${SERIF};font-size:23px;font-weight:600;color:${tInk};line-height:1.25;margin:0 0 10px;">&lsquo;${title}&rsquo;</div>
            <div class="cdet" style="font-size:15.5px;line-height:2;color:${detail};">
              <strong style="color:${tInk};">Location:</strong> ${esc(c.location || "Location TBD")}${c.union_status ? ` &middot; ${esc(c.union_status)}` : ""}<br/>
              <strong style="color:${tInk};">Role:</strong> ${roleLine}<br/>
              ${deadline ? `<strong style="color:${tInk};">Apply by:</strong> <span style="color:${night ? q.accent : p.alert};font-weight:700;">${deadline}</span>` : (postedAgo(c.posted_at || c.created_at) ? `<strong style="color:${tInk};">Posted:</strong> ${postedAgo(c.posted_at || c.created_at)}` : `<strong style="color:${tInk};">Status:</strong> Open now`)}
            </div>
            <div class="mb" style="display:none;max-height:0;overflow:hidden;mso-hide:all;"><div class="cpay" style="font-family:${SERIF};font-size:17px;font-weight:600;color:${tInk};margin:12px 0 16px;white-space:nowrap;overflow:hidden;">${payLine}</div>
            <a class="cbtn" href="${href}" style="display:inline-block;background:${bBg};color:${bInk};text-decoration:none;padding:13px 30px;border-radius:10px;font-size:14px;font-weight:800;letter-spacing:.3px;">View Casting</a></div>
          </td>
        </tr></table>
      </td></tr></table>
      </td></tr>`;
}

function marquee(p: Palette): string {
  // Desktop (approved 2026-09-12, demo "B"): three equal columns across a
  // 1000px band with hairline dividers, so each studio owns its own space —
  // the old single row read as one clump in a wide Gmail pane.
  // Height: this band supports the masthead, so it must never be taller than
  // it. At 1400px it measured 201px against a 159px masthead (owner report
  // 2026-09-19); the padding, margins and logo size below bring it to 122px.
  // Phones keep the original single row with dots: .mq-desk / .mq-mob swap in
  // the 620px media query. On a phone the three logos live in ONE table row so
  // they can never wrap, and each has a mobile width that keeps its aspect ratio.
  // 26px tall, widths scaled from the original 30px so every logo keeps its
  // aspect ratio — part of bringing the band under the masthead's height.
  const logo = (f: string, cls: string, w: number) => {
    const h = 26, ww = Math.round(w * h / 30);
    return `<img class="${cls}" src="${APP_URL}/logos/${f}" width="${ww}" height="${h}" style="width:${ww}px;height:${h}px;vertical-align:middle;border:0;" alt=""/>`;
  };
  const col = (f: string, w: number, last: boolean) =>
    `<td width="33%" style="width:33.33%;text-align:center;vertical-align:middle;padding:4px 0;${last ? "" : `border-right:1px solid ${p.stripLine};`}">${logo(f, "", w)}</td>`;
  const cell = (f: string, cls: string, w: number) =>
    `<td style="vertical-align:middle;">${logo(f, cls, w)}</td>`;
  const dot =
    `<td class="sep" style="vertical-align:middle;padding:0 26px;"><span style="display:inline-block;width:5px;height:5px;border-radius:5px;background:${p.stripDot};"></span></td>`;
  return `
    <tr><td class="strip-pad" style="background:${p.stripBg};padding:20px 40px 18px;text-align:center;border-bottom:1px solid ${p.stripLine};">
      <table class="mq-label" cellpadding="0" cellspacing="0" role="presentation" align="center" style="margin:0 auto 12px;"><tr>
        <td class="mq-rule" style="width:120px;height:1px;background:${p.stripLine};font-size:0;line-height:0;">&nbsp;</td>
        <td class="strip-label" style="padding:0 14px;font-size:10.5px;font-weight:800;letter-spacing:3.2px;text-transform:uppercase;color:${p.stripInk};white-space:nowrap;">Casting across every format</td>
        <td class="mq-rule" style="width:120px;height:1px;background:${p.stripLine};font-size:0;line-height:0;">&nbsp;</td>
      </tr></table>
      <table class="mq-desk" width="100%" cellpadding="0" cellspacing="0" role="presentation" align="center" style="width:100%;max-width:1000px;margin:0 auto;"><tr>
        ${col("a24-black.png", 72, false)}${col("neon-black.png", 106, false)}${col("netflix-red.png", 111, true)}
      </tr></table>
      <!--[if !mso]><!-->
      <table class="mq-mob" cellpadding="0" cellspacing="0" role="presentation" align="center" style="display:none;margin:0 auto;"><tr>
        ${cell("a24-black.png","l-a24",72)}${dot}${cell("neon-black.png","l-neon",106)}${dot}${cell("netflix-red.png","l-nflx",111)}
      </tr></table>
      <!--<![endif]-->
      <div class="mq-sub" style="margin-top:12px;font-size:11px;letter-spacing:.4px;color:${p.stripInk};">Indie features to streaming series &mdash; the same inbox.</div>
    </td></tr>`;
}

// Owner 2026-12-04: these emails feature PAID castings only. An unpaid listing is
// skipped even when it is the newest; an older paid one that is still live takes
// its place. "Paid" = at least one role with rate_amount > 0 (same rule as
// get_campaign_castings for the promo campaigns).
const isPaidCasting = (c: any) => (c.roles || []).some((r: any) => Number(r.rate_amount) > 0);

interface Hero { image_url: string; caption: string; subject_hook: string; style: string; accent: string; title: string; year: number | null; }

// Stamps every link back to the site with UTM parameters. Without this a click
// from the campaign lands as untagged direct traffic, which is why the admin
// traffic counter could show 74 visitors on a day that sent 1,387 emails and
// nobody could tell whether those were the same people. mailto:, the unsubscribe
// endpoint and anything already carrying a query string are left alone.
function addUtm(html: string, slot: string): string {
  const campaign = `premium_upsell_${slot === "evening" ? "evening" : "morning"}`;
  return html.replace(/href="([^"?#]+)"/g, (whole, url: string) => {
    if (!url.startsWith(APP_URL)) return whole;          // mailto:, unsub endpoint, absolute others
    return `href="${url}?utm_source=email&utm_medium=upsell&utm_campaign=${campaign}"`;
  });
}

// ── Cinematic look (owner-approved demo 2026-12-04) ─────────────────────────
// Morning = "Golden Hour", evening = "Teal & Orange". Dark title band with the
// studio line in white, letterboxed still + its caption, one white card per
// casting, dark Premium band. Fraunces is the site's headline font; Gmail can't
// load web fonts and falls back to Georgia (what everyone saw before).
const SERIF = "'Fraunces',Georgia,'Times New Roman',serif";
const CINE: Record<string, any> = {
  noon: {
    dark:"#12131D", darkGlow:"radial-gradient(ellipse 80% 120% at 50% 108%,rgba(245,158,11,.30) 0%,rgba(217,119,6,.10) 45%,rgba(18,19,29,0) 72%),linear-gradient(180deg,#0E0F17 0%,#171A2B 100%)",
    endGlow:"radial-gradient(ellipse 620px 340px at 50% 0%,rgba(245,158,11,.20) 0%,rgba(18,19,29,0) 70%),#12131D",
    cream:"#FFF6E6", sub:"#B9B2A6", accent:"#F2B45A", rule:"#D97706", credit:"#8E8778", hair:"rgba(255,246,230,.14)",
    paper:"#F7F5F0", ink:"#1B1A24", body:"#5E5A66", line:"#E7E3DA", kicker:"#3B3D5E", alert:"#B45309",
    cta:"#1B1E33", ctaInk:"#FFF6E6", radius:"999px",
    card:"#171824", cardLine:"rgba(226,196,142,.42)", btn:"#E2C48E", btnInk:"#17182A",
    // LIGHT MIDDLE (owner-picked demo 2026-12-12): noon keeps the dark masthead, still,
    // Premium band and footer, but the caption, headline and castings sit on site cream
    // with white cards + navy buttons, so noon reads as daytime and never as a copy of
    // the all-dark evening email. Evening has no "light" and stays fully dark.
    light:true, midBg:"#F7F5F0", midInk:"#1A1A2E", midSub:"#5A5249", midCredit:"#857A6B",
    midCap:"#4A4238", midAccent:"#B5661A", midHair:"#DDD3C3", midCardLine:"#E4DACB", midDiv:"#EAE3D7",
    endCta:"linear-gradient(90deg,#F8D08A,#E39A2D)", endCtaBg:"#ECA845", endCtaInk:"#1A1206", foot:"#0B0C12" },
  evening: {
    dark:"#0B1A21", darkGlow:"radial-gradient(ellipse 80% 120% at 50% 108%,rgba(232,131,58,.30) 0%,rgba(217,119,6,.10) 45%,rgba(11,26,33,0) 72%),linear-gradient(180deg,#081419 0%,#123241 100%)",
    endGlow:"radial-gradient(ellipse 620px 340px at 50% 0%,rgba(0,111,127,.35) 0%,rgba(11,26,33,0) 70%),#0B1A21",
    cream:"#F3F8F8", sub:"#A7BCC2", accent:"#F0954A", rule:"#E07A2E", credit:"#7F979E", hair:"rgba(243,248,248,.14)",
    paper:"#F4F6F6", ink:"#13232B", body:"#55666D", line:"#DEE5E6", kicker:"#1E3F53", alert:"#C2560F",
    cta:"#1E3F53", ctaInk:"#F3F8F8", radius:"999px",
    card:"#0E1F26", cardLine:"rgba(226,196,142,.42)", btn:"#E2C48E", btnInk:"#17182A",
    endCta:"#EAC080", endCtaBg:"#EAC080", endCtaInk:"#1A1A2E", foot:"#061015" },
};

// Halfway between two #RRGGBB colours (film-still caption: softer than cream,
// brighter than the body grey). Owner-picked 2026-12-04, option B.
const mixHex = (a: string, b: string, w = 0.5) => {
  const h = (x: string) => [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16));
  if (!/^#[0-9a-f]{6}$/i.test(a) || !/^#[0-9a-f]{6}$/i.test(b)) return a;
  const A = h(a), B = h(b);
  return "#" + A.map((v, i) => Math.round(v + (B[i] - v) * w).toString(16).padStart(2, "0")).join("").toUpperCase();
};

// Newest 3 PAID open castings with roles: used by the test send and by the
// footer-subscriber send (subscribers have no profile to match against).
async function latestPaidPreview(sb: any): Promise<any[]> {
  const today=new Date().toISOString().slice(0,10), now=new Date().toISOString();
  const{data:cs}=await sb.from("castings").select("id,title,type,location,union_status,pay,synopsis,slug,created_at,deadline").eq("status","open").eq("published",true).or(`deadline.is.null,deadline.gte.${today}`).or(`expires_at.is.null,expires_at.gte.${today}`).or(`go_live_at.is.null,go_live_at.lte.${now}`).order("created_at",{ascending:false}).limit(15);
  const rb:Record<string,any[]>={};
  if(cs?.length){
    const{data:rs}=await sb.from("roles").select("id,casting_id,name,age_range,gender,pay,rate_amount,rate_unit").in("casting_id",cs.map((c:any)=>c.id));
    (rs||[]).forEach((r:any)=>{(rb[r.casting_id]??=[]).push(r);});
  }
  return (cs||[]).map((c:any)=>({...c,posted_at:c.created_at,roles:rb[c.id]||[]})).filter(isPaidCasting).slice(0,3);
}
async function pickHero(sb: any, force = false): Promise<Hero | null> {
  try{
    const{data:hs}=await sb.from("site_settings").select("hero_rotation_enabled").eq("id",1).maybeSingle();
    if(hs?.hero_rotation_enabled || force){ const{data:h}=await sb.rpc("get_next_email_hero"); if(h) return (Array.isArray(h) ? h[0] : h) as Hero; }
  }catch(e){ console.error("[upsell] hero unavailable:", (e as Error).message); }
  return null;
}
const SUB_FN = `${SUPABASE_URL}/functions/v1/newsletter-subscribe`;
function subUtm(html: string): string {
  return addUtm(html,"noon").replace(/utm_medium=upsell/g,"utm_medium=subscriber").replace(/utm_campaign=premium_upsell_morning/g,"utm_campaign=subscriber_castings");
}
function subSubject(count: number, hero: Hero | null): string {
  return subjectFor("noon",count,hero);
}

function buildEmail(firstName: string, castings: any[], userId: string, slot: string, hero: Hero | null = null, askUrl: string | null = null, subUnsub: string | null = null): string {
  const p     = PALETTES[slot === "evening" ? "evening" : "noon"];
  const c     = CINE[slot === "evening" ? "evening" : "noon"];
  const count = castings.length;
  const unsub = `${UNSUB_BASE}?action=unsubscribe&uid=${userId}&slot=${slot}`;
  const still = hero?.image_url || p.fallbackStill;

  // subUnsub set = the footer-subscriber version (no account yet): "Create my free
  // account" instead of Premium, and the newsletter's own unsubscribe link.
  const slotLabel = subUnsub ? "Casting calls" : (slot === "evening" ? "Evening castings" : "Morning castings");
  const kicker    = slot === "evening" ? "Before the day's out" : "Fresh for you today";
  const headline  = slot === "evening" ? "Still open tonight" : (count ? "The work is looking for you" : "New castings are waiting");
  const lede = count
    ? (slot === "evening"
        ? `${count === 1 ? "A role is" : `${count} roles are`} taking submissions right now${firstName ? `, ${esc(firstName)}` : ""}. Ten minutes today beats a week of waiting.`
        : `${count === 1 ? "A role" : `${count} roles`} opened since yesterday${firstName ? `, ${esc(firstName)}` : ""}. Submit while they're still reading.`)
    : "New projects post every day. Take a look and submit to the ones that fit.";

  // Middle section tones: light cream band on noon, the dark band on evening.
  const m = c.light
    ? { bg:c.midBg, ink:c.midInk, sub:c.midSub, credit:c.midCredit, cap:c.midCap, accent:c.midAccent, hair:c.midHair, link:c.midAccent }
    : { bg:c.dark, ink:c.cream, sub:c.sub, credit:c.credit, cap:mixHex(c.cream, c.sub), accent:c.accent, hair:"rgba(255,246,230,.14)", link:(slot === "evening" ? c.endCtaBg : c.accent) };
  const rows  = castings.map((x, i) => castingRow(x, c as Palette, i)).join("");
  // Section heading over the cards (owner-picked option D, 2026-12-04) so a
  // first-time reader sees at a glance these are casting calls, not films.
  const castHead = count ? `
      <tr><td class="card-out" style="background:${m.bg};padding:34px 28px 0;"><table width="100%" align="center" cellpadding="0" cellspacing="0" role="presentation" style="max-width:760px;margin:0 auto;"><tr><td class="ch" style="padding:0 2px 12px;border-bottom:1px solid ${m.hair};font-size:12px;font-weight:700;letter-spacing:3px;text-transform:uppercase;color:${m.link};text-align:left;">Open casting calls <span style="color:${m.credit};font-weight:600;">&nbsp;&middot;&nbsp; ${count} paid project${count === 1 ? "" : "s"}</span></td></tr></table></td></tr>` : "";
  const gold = slot === "evening" ? c.endCtaBg : c.accent;
  const pk = (t: string) => `<td class="pk" width="50%" style="width:50%;padding:7px 10px 7px 32px;text-indent:-22px;vertical-align:top;font-size:15px;line-height:1.45;color:${c.cream};text-align:left;"><span style="color:${gold};font-weight:800;padding-right:8px;">&#10003;</span>${t}</td>`;
  const subPerks = [["A free profile with your headshot", "Castings matched to your type"], ["Apply in a couple of taps", "Get notified when you&rsquo;re shortlisted"]].map(([x, y]) => `<tr>${pk(x)}${pk(y)}</tr>`).join("");
  const perks = [0, 2, 4].map((i) => `<tr>${pk(PERKS[i])}${pk(PERKS[i + 1])}</tr>`).join("");
  const stats = DIR_STATS.map(([n, l]) => `<td class="stat" width="33%" style="width:33%;padding:6px 8px;text-align:center;vertical-align:top;"><div style="font-family:${SERIF};font-size:34px;font-weight:500;line-height:1;color:${gold};">${n}</div><div style="margin-top:8px;font-size:13px;line-height:1.4;color:${c.sub};">${l}</div></td>`).join("");
  const logo = (f: string, ratio: number, h: number, cls: string) => {
    const w = Math.round(ratio * h);
    return `<img class="${cls}" src="${APP_URL}/logos/${f}" width="${w}" height="${h}" alt="" style="width:${w}px;height:${h}px;vertical-align:middle;border:0;opacity:.88"/>`;
  };
  const sep = `<td class="sepm" style="padding:0 26px;vertical-align:middle;"><span style="display:inline-block;width:1px;height:18px;background:${c.hair};"></span></td>`;

  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="color-scheme" content="light only"/>
<title>${headline} &mdash; CastSlate</title>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,500;9..144,600&display=swap" rel="stylesheet"/>
<style>
@media only screen and (max-width:620px){
  .col{display:block!important;width:100%!important;padding-right:0!important;}
  .col+.col{padding-top:14px!important;}
  .card-out{padding-left:12px!important;padding-right:12px!important;}
  .card-in{padding:20px 18px!important;}
  .row-pad,.pad{padding-left:18px!important;padding-right:18px!important;}
  .hl{font-size:30px!important;} .hl2{font-size:26px!important;}
  .bar{height:10px!important;}
  .word{font-size:25px!important;letter-spacing:4px!important;margin-left:12px!important;}
  .mlogo{width:36px!important;height:36px!important;border-radius:9px!important;}
  .sepm{padding:0 12px!important;}
  .lg img.la{height:21px!important;width:auto!important;}
  .lg img.ln{height:17px!important;width:auto!important;}
  .lg img.lx{height:18px!important;width:auto!important;}
  .stat{display:block!important;width:100%!important;padding:12px 0!important;}
  .pk{display:block!important;width:auto!important;padding:6px 4px 6px 26px!important;}
  /* phones: title first, pay + View Now under the details (2026-12-04) */
  .colR{border-left:0!important;padding-left:0!important;padding-top:14px!important;}
  .ch{font-size:11px!important;letter-spacing:1.3px!important;white-space:nowrap!important;}
  .dk{display:none!important;} .mb{display:block!important;max-height:none!important;overflow:visible!important;}
  /* phones: casting cards sized for a phone, not a desktop (2026-12-04) */
  .card-in{padding:18px 16px!important;}
  .ctitle{font-size:20px!important;}
  .cdet{font-size:14px!important;line-height:1.7!important;}
  .cico{width:28px!important;height:28px!important;}
  .ckind{font-size:11px!important;letter-spacing:1.5px!important;}
  .cpay{font-size:16px!important;margin:10px 0 12px!important;}
  .cbtn{padding:11px 22px!important;font-size:13px!important;}
  .hl{font-size:27px!important;} .hl2{font-size:24px!important;}
  /* phones: film title on its own line under "Behind the scenes" (2026-12-07); long titles
     like "Anyone But You (2023)" split mid-title, with the year stranded on line two */
  .btsd{display:none!important;}
  .btst{display:block!important;margin-top:8px!important;font-size:11px!important;letter-spacing:2px!important;line-height:1.55!important;color:${c.light ? m.credit : mixHex(c.cream, c.sub)}!important;}
}
</style></head>
<body style="margin:0;padding:0;background:${c.dark};-webkit-text-size-adjust:100%;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:${c.dark};"><tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="max-width:1400px;width:100%;">

  <tr><td class="pad" style="background:${c.darkGlow};background-color:${c.dark};padding:34px 40px 26px;text-align:center;">
    <a href="${APP_URL}" style="text-decoration:none;">
      <img class="mlogo" src="${APP_URL}/email/castslate-logo.png" width="50" height="50" alt="CastSlate" style="width:50px;height:50px;border-radius:12px;vertical-align:middle;border:0;"/>
      <span class="word" style="vertical-align:middle;margin-left:16px;font-size:38px;font-weight:800;letter-spacing:7px;color:${c.cream};">CASTSLATE</span>
    </a>
    <div style="margin-top:12px;font-size:11.5px;font-weight:700;letter-spacing:5px;text-transform:uppercase;color:${c.accent};">${slotLabel}</div>
    <table class="lg" cellpadding="0" cellspacing="0" role="presentation" align="center" style="margin:26px auto 0;"><tr>
      <td style="vertical-align:middle">${logo("a24-white.png", 136/56, 30, "la")}</td>${sep}<td style="vertical-align:middle">${logo("neon-white.png", 199/56, 24, "ln")}</td>${sep}<td style="vertical-align:middle">${logo("netflix-white.png", 207/56, 26, "lx")}</td>
    </tr></table>
    <div style="margin-top:12px;font-size:10px;letter-spacing:3px;text-transform:uppercase;color:${c.credit};">Casting across every format</div>
  </td></tr>

  <tr><td style="padding:0;line-height:0;background:${m.bg};"><img src="${still}" width="1400" alt="" style="display:block;width:100%;height:auto;border:0;"/></td></tr>
  <tr><td class="bar" style="height:18px;line-height:0;font-size:0;background:${m.bg};">&nbsp;</td></tr>
${hero?.title ? `  <tr><td class="pad" style="background:${m.bg};padding:16px 40px 0;text-align:center;font-size:10px;letter-spacing:3.5px;text-transform:uppercase;color:${m.credit};">Behind the scenes<span class="btsd"> &nbsp;&middot;&nbsp; </span><span class="btst">${esc(hero.title)}${hero.year ? `&nbsp;(${hero.year})` : ""}</span></td></tr>` : ""}
${hero?.caption ? `  <tr><td class="pad" style="background:${m.bg};padding:10px 40px 0;text-align:center;"><div style="margin:0 auto;max-width:520px;font-family:${SERIF};font-style:italic;font-size:16.5px;line-height:1.5;font-weight:400;color:${m.cap};">${esc(hero.caption)}</div></td></tr>` : ""}

  <tr><td class="pad" style="background:${m.bg};padding:34px 40px 46px;text-align:center;">
    <div style="font-size:11px;font-weight:800;letter-spacing:4px;text-transform:uppercase;color:${m.accent};margin-bottom:16px;">${kicker}</div>
    <h1 class="hl" style="margin:0 0 16px;font-family:${SERIF};font-size:46px;font-weight:500;color:${m.ink};letter-spacing:-.5px;line-height:1.1;">${headline}</h1>
    <p style="margin:0 auto;max-width:560px;font-size:16px;line-height:1.75;color:${m.sub};">${lede}</p>
    <div style="margin:26px auto 0;width:64px;height:2px;background:${c.rule};font-size:0;line-height:0;">&nbsp;</div>
  </td></tr>

  ${castHead}${rows}
${askUrl ? `
  <tr><td class="row-pad" style="background:${m.bg};padding:${count ? "14" : "30"}px 40px 0;text-align:center;font-size:14.5px;line-height:1.6;color:${m.sub};">
    Not seeing the right roles?&nbsp; <a href="${askUrl}" style="color:${m.link};font-weight:800;text-decoration:underline;text-underline-offset:3px;">Tell us which roles to&nbsp;show&nbsp;you&nbsp;&rarr;</a>
  </td></tr>` : ""}

  <tr><td class="row-pad" style="background:${m.bg};padding:${count ? "16" : "30"}px 40px 46px;text-align:center;">
    <a href="${APP_URL}/browse-castings" style="display:inline-block;border:2px solid ${m.ink};color:${m.ink};text-decoration:none;padding:13px 36px;border-radius:${c.radius};font-size:14px;font-weight:800;">Browse all open castings</a>
  </td></tr>

${subUnsub ? `  <tr><td class="pad" style="background:${c.endGlow};background-color:${c.dark};padding:52px 40px 50px;text-align:center;">
    <div style="font-size:11px;font-weight:800;letter-spacing:4px;text-transform:uppercase;color:${c.accent};margin-bottom:14px;">Your next step</div>
    <h2 class="hl2" style="margin:0 0 12px;font-family:${SERIF};font-size:36px;font-weight:500;color:${c.cream};line-height:1.15;">Make your free profile,<br/>and start applying.</h2>
    <p style="margin:0 auto 26px;max-width:520px;font-size:15.5px;line-height:1.7;color:${c.sub};">Casting directors on CastSlate pick from actor profiles. Yours takes a few minutes, and it&rsquo;s free.</p>
    <div style="margin:0 auto 18px;width:40px;height:1px;background:${c.hair};font-size:0;line-height:0;">&nbsp;</div>
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="max-width:520px;margin:0 auto;">${subPerks}</table>
    <div style="margin:24px auto 30px;width:40px;height:1px;background:${c.hair};font-size:0;line-height:0;">&nbsp;</div>
    <a href="${APP_URL}/register-talent" style="display:inline-block;background:${c.endCtaBg};background:${c.endCta};color:${c.endCtaInk};text-decoration:none;padding:17px 50px;border-radius:${c.radius};font-size:16px;font-weight:800;letter-spacing:.3px;">Create my free account &rarr;</a>
    <div style="margin-top:18px;font-size:11px;font-weight:700;letter-spacing:4px;color:${c.credit};">FREE &nbsp;&middot;&nbsp; TAKES A FEW MINUTES</div>
  </td></tr>
` : `  <tr><td class="pad" style="background:${c.endGlow};background-color:${c.dark};padding:52px 40px 50px;text-align:center;">
    <div style="font-size:11px;font-weight:800;letter-spacing:4px;text-transform:uppercase;color:${c.accent};margin-bottom:14px;">More roles. Unlimited&nbsp;submissions.</div>
    <h2 class="hl2" style="margin:0 0 12px;font-family:${SERIF};font-size:36px;font-weight:500;color:${c.cream};line-height:1.15;">Go Premium, and stop<br/>counting submissions.</h2>
    <p style="margin:0 auto 26px;max-width:520px;font-size:15.5px;line-height:1.7;color:${c.sub};">Free accounts get one submission, total. Premium members applied to every casting above the day it posted.</p>
    <div style="margin:0 auto 18px;width:40px;height:1px;background:${c.hair};font-size:0;line-height:0;">&nbsp;</div>
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="max-width:520px;margin:0 auto;">${perks}</table>
    <div style="margin:26px auto 22px;width:40px;height:1px;background:${c.hair};font-size:0;line-height:0;">&nbsp;</div>
    <div style="margin:0 auto 14px;font-size:11px;font-weight:800;letter-spacing:3px;text-transform:uppercase;color:${gold};">Plus full access to</div>
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="max-width:520px;margin:4px auto 0;"><tr>${stats}</tr></table>
    <div style="margin:12px auto 0;font-size:13px;color:${c.sub};">Directories covering LA &amp; NY.</div>
    <div style="margin:24px auto 30px;width:40px;height:1px;background:${c.hair};font-size:0;line-height:0;">&nbsp;</div>
    <a href="${APP_URL}/membership" style="display:inline-block;background:${c.endCtaBg};background:${c.endCta};color:${c.endCtaInk};text-decoration:none;padding:17px 50px;border-radius:${c.radius};font-size:16px;font-weight:800;letter-spacing:.3px;">Unlock Premium &rarr;</a>
    <div style="margin-top:18px;font-size:11px;font-weight:700;letter-spacing:4px;color:${c.credit};">$129 A YEAR &nbsp;&middot;&nbsp; $17.99 A MONTH</div>
  </td></tr>
`}
  <tr><td class="pad" style="background:${c.foot};padding:34px 40px;text-align:center;">
    <img src="${APP_URL}/email/castslate-logo.png" width="38" height="38" alt="CastSlate" style="display:block;margin:0 auto 14px;width:38px;height:38px;border-radius:9px;border:0;"/>
    <div style="font-size:15px;font-weight:800;letter-spacing:5px;color:${c.cream};">CASTSLATE</div>
    <div style="font-family:Georgia,'Times New Roman',serif;font-style:italic;font-size:14px;color:${c.credit};margin-top:8px;">Get seen. Get cast.</div>
    <div style="margin-top:18px;font-size:12px;line-height:1.8;color:${c.credit};">${subUnsub ? `You're receiving this because you subscribed to casting calls at castslate.com.<br/>
      <a href="${subUnsub}" style="color:${c.accent};">Unsubscribe</a>` : `You're receiving this because you signed up for CastSlate casting recommendations.<br/>
      <a href="${APP_URL}/account-settings" style="color:${c.accent};">Choose what you receive</a> &nbsp;&middot;&nbsp; <a href="${unsub}" style="color:${c.accent};">Unsubscribe</a>`}</div>
    <div style="margin-top:14px;font-size:11.5px;color:${c.credit};">&copy; ${new Date().getFullYear()} CastSlate &middot; <a href="mailto:team@castslate.com" style="color:${c.credit};text-decoration:none;">team@castslate.com</a></div>
  </td></tr>

</table>
</td></tr></table>
</body></html>`;
}

function subjectFor(slot: string, count: number, hero: Hero | null = null): string {
  if (hero) return `${hero.subject_hook} — ${count} ${count===1?"role":"roles"} open today`;
  // Append the NY date so every send has a unique subject — this stops Gmail's
  // conversation view from collapsing separate daily emails into one thread.
  const day = new Date().toLocaleDateString("en-US",{timeZone:"America/New_York",month:"short",day:"numeric"});
  if (slot === "evening") {
    return count ? `Still open tonight: ${count} casting${count!==1?"s":""} for you — ${day}` : `Tonight's open castings on CastSlate — ${day}`;
  }
  return count ? `${count} new casting${count!==1?"s":""} for you — ${day}` : `New castings are waiting — ${day}`;
}

serve(async (req) => {
  if(req.method==="OPTIONS") return new Response("ok",{headers:cors});

  // Dedicated unsubscribe for THIS campaign only (keeps their digest intact).
  // Handles BOTH ways a person unsubscribes, so neither can silently fail:
  //   • GET  — the visible "Unsubscribe" link in the email body (a browser click).
  //   • POST — the native one-click button Gmail/Apple Mail render from the
  //            List-Unsubscribe header (RFC 8058; body is "List-Unsubscribe=One-Click",
  //            NOT JSON). Both carry ?action=unsubscribe&uid=... in the URL, so we
  //            match on that and MUST handle it before any req.json() parse below.
  {
    const url=new URL(req.url);
    if((req.method==="GET"||req.method==="POST")&&url.searchParams.get("action")==="unsubscribe"&&url.searchParams.get("uid")){
      const uid=url.searchParams.get("uid")!;
      const slot=(url.searchParams.get("slot")==="evening")?"evening":"noon";
      const sb=createClient(SUPABASE_URL,SUPABASE_SERVICE_KEY);
      // Only log the opt-out event once (skip if they were already opted out) so
      // the per-slot "Unsubscribed" stat counts people, not repeat link clicks.
      const{data:existing}=await sb.from("email_preferences").select("premium_upsell_optout").eq("user_id",uid).maybeSingle();
      await sb.from("email_preferences").upsert(
        {user_id:uid,premium_upsell_optout:true,updated_at:new Date().toISOString()},
        {onConflict:"user_id"}
      );
      if(!existing || existing.premium_upsell_optout!==true){
        try{ await sb.from("premium_upsell_logs").insert({user_id:uid,slot,status:"skipped",reason:"unsubscribe_click"}); }catch(_){ /* non-fatal */ }
      }
      // Visible link (GET) → friendly confirmation page. One-click (POST) → 200 OK.
      return req.method==="GET"
        ? new Response(null,{ status:302, headers:{...cors,"Location":`${APP_URL}/unsubscribed`} })
        : new Response(JSON.stringify({ok:true,unsubscribed:true}),{status:200,headers:{...cors,"Content-Type":"application/json"}});
    }
    if(req.method==="GET") return new Response("Not found",{status:404});
  }

  const res=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{...cors,"Content-Type":"application/json"}});
  const sb=createClient(SUPABASE_URL,SUPABASE_SERVICE_KEY);

  try{
    const body=await req.json();
    const{action,to_email,secret}=body;
    const slot=(body.slot==="evening")?"evening":"noon";

    // Auth: service-role/admin secret OR an admin user JWT.
    let authorized = !!secret && (secret===SUPABASE_SERVICE_KEY || (!!ADMIN_SECRET && secret===ADMIN_SECRET));
    if(!authorized){
      const authz=req.headers.get("Authorization")||"";
      if(authz.startsWith("Bearer ")){
        try{
          const{data:{user}}=await sb.auth.getUser(authz.slice(7));
          if(user){ const{data:prof}=await sb.from("profiles").select("user_type").eq("id",user.id).maybeSingle(); if(prof&&["admin","super_admin"].includes(prof.user_type)) authorized=true; }
        }catch(_){ /* fall through */ }
      }
    }
    if(!authorized) return res({error:"Unauthorized"},401);

    if(!emailConfigured()) return res({error:"Email provider not configured"},500);

    // ── TEST: preview send to one address (does not touch logs/recipients). ──
    if(action==="test"){
      if(!to_email) return res({error:"to_email required"},400);
      const today=new Date().toISOString().slice(0,10);
      let thero: Hero | null = null;
      try{
        const{data:hs}=await sb.from("site_settings").select("hero_rotation_enabled").eq("id",1).maybeSingle();
        if(hs?.hero_rotation_enabled || body.force_hero){
          const{data:h}=await sb.rpc("get_next_email_hero");
          if(h) thero = (Array.isArray(h) ? h[0] : h) as Hero;
        }
      }catch(e){ console.error("[upsell] hero unavailable:", (e as Error).message); }
      const nowTest=new Date().toISOString();
      const{data:cs}=await sb.from("castings").select("id,title,type,location,union_status,pay,synopsis,slug,created_at,deadline").eq("status","open").eq("published",true).or(`deadline.is.null,deadline.gte.${today}`).or(`expires_at.is.null,expires_at.gte.${today}`).or(`go_live_at.is.null,go_live_at.lte.${nowTest}`).order("created_at",{ascending:false}).limit(15);
      // Pull the real roles too — a test send with empty role rows does not show
      // what recipients actually get, which is the whole point of a test.
      const trb:Record<string,any[]>={};
      if(cs?.length){
        const{data:troles}=await sb.from("roles").select("id,casting_id,name,age_range,gender,pay,rate_amount,rate_unit").in("casting_id",cs.map((c:any)=>c.id));
        (troles||[]).forEach((r:any)=>{(trb[r.casting_id]??=[]).push(r);});
      }
      const preview=(cs||[]).map((c:any)=>({...c,posted_at:c.created_at,roles:trb[c.id]||[]})).filter(isPaidCasting).slice(0,3);
      if(!preview.length) preview.push({id:"preview",title:'Indie Feature — "The Long Winter"',type:"Film",location:"New York, NY",union_status:"SAG-AFTRA",pay:"$2,500/week",synopsis:"A character-driven drama about a Brooklyn ceramicist navigating her first gallery show.",slug:"sample",posted_at:new Date().toISOString(),roles:[{name:"NADIA",age_range:"28–38",gender:"Female",pay:"$2,500/week"}]});
      let taskUrl:string|null=null;
      if(body.ask_uid){ const ts=await loadRolesLinkSecret(sb); if(ts) taskUrl=`${APP_URL}/set-roles?u=${body.ask_uid}&t=${await rolesLinkToken(ts,String(body.ask_uid))}`; }
      const html=addUtm(buildEmail("",preview,"test",slot,thero,taskUrl),slot);
      const r=await sendEmail({from:FROM_EMAIL,to:[to_email],replyTo:CONTACT_EMAIL,subject:subjectFor(slot,preview.length,thero),html});
      if(!r.ok) return res({error:r.err},500);
      return res({ok:true,test:true,slot,to:to_email,provider_id:r.id});
    }

    // ── FOOTER SUBSCRIBERS (no account): Mon/Wed/Fri. Same email, free-account
    //    block instead of Premium, newsletter unsubscribe. Owner-approved 2026-12-12.
    if(action==="subscriber_test"){
      if(!to_email) return res({error:"to_email required"},400);
      const pv=await latestPaidPreview(sb); const hero=await pickHero(sb,!!body.force_hero);
      const html=subUtm(buildEmail("",pv,"sub","noon",hero,null,`${SUB_FN}?a=unsub&t=test`));
      const r=await sendEmail({from:FROM_EMAIL,to:[to_email],replyTo:CONTACT_EMAIL,subject:"[TEST] "+subSubject(pv.length,hero),html,tags:[{name:"campaign",value:"subscriber_castings"}]});
      if(!r.ok) return res({error:r.err},500);
      return res({ok:true,test:true,to:to_email,provider_id:r.id});
    }
    if(action==="subscribers"){
      const{data:scfg}=await sb.from("site_settings").select("subscriber_castings_enabled").eq("id",1).maybeSingle();
      if(scfg && scfg.subscriber_castings_enabled===false) return res({ok:false,message:"Disabled",sent:0});
      const{data:list,error:le}=await sb.rpc("subscriber_castings_recipients");
      if(le) return res({error:le.message},500);
      if(!list?.length) return res({ok:true,eligible:0,sent:0});
      const pv=await latestPaidPreview(sb);
      if(!pv.length) return res({ok:true,eligible:list.length,sent:0,message:"No paid castings open"});
      const hero=await pickHero(sb);
      const ref=new Date().toISOString().slice(0,10);
      const claimed=await claimSends(sb,"subscriber_castings",list.map((x:any)=>x.email),"40 hours",ref);
      const todo=(list as any[]).filter((x)=>!claimed||claimed.has(x.email));
      const subject=subSubject(pv.length,hero);
      let sent=0, failed=0;
      for(let i=0;i<todo.length;i+=100){
        const group=todo.slice(i,i+100);
        const results=await sendBatch(group.map((x:any)=>{const u=`${SUB_FN}?a=unsub&t=${x.token}`;return {from:FROM_EMAIL,to:[x.email],replyTo:CONTACT_EMAIL,subject,html:subUtm(buildEmail("",pv,"sub","noon",hero,null,u)),headers:{"List-Unsubscribe":`<${u}>`,"List-Unsubscribe-Post":"List-Unsubscribe=One-Click"},tags:[{name:"campaign",value:"subscriber_castings"}]};}));
        results.forEach((r,j)=>{ if(r.ok) sent++; else { failed++; console.error("[subscribers] send failed",group[j].email,r.err); } });
        const bad=group.filter((_:any,j:number)=>!results[j].ok).map((x:any)=>x.email);
        if(bad.length) await releaseSends(sb,"subscriber_castings",bad,ref);
      }
      return res({ok:true,eligible:list.length,sent,failed,skipped_already:list.length-todo.length});
    }

    if(action!=="run") return res({error:"Unknown action"},400);

    // ── RUN: the twice-daily campaign. ──
    const{data:cfg}=await sb.from("site_settings").select("premium_upsell_enabled,premium_upsell_paused").eq("id",1).maybeSingle();
    if(cfg && cfg.premium_upsell_enabled===false) return res({ok:false,message:"Disabled",slot,sent:0,skipped:0});
    if(cfg && cfg.premium_upsell_paused===true)   return res({ok:false,message:"Paused",slot,sent:0,skipped:0});

    // ── Non-premium talent profiles (paginated). membership_status != 'active'
    //    (null counts as free). Anyone who upgraded is excluded here + guarded below.
    const profiles:any[]=[];
    {
      const PAGE=1000; let from=0;
      while(true){
        const{data,error}=await sb.from("profiles")
          .select("id,display_name,notification_email,membership_status,age,gender,open_to_role_genders")
          .in("user_type",["talent","actor"])
          .eq("account_status","active")
          .eq("visible",true)
          .or("membership_status.is.null,membership_status.neq.active")
          .order("created_at",{ascending:true})
          .range(from,from+PAGE-1);
        if(error){ console.error("[premium-upsell] profiles page error",error); break; }
        if(!data?.length) break;
        profiles.push(...data);
        if(data.length<PAGE) break;
        from+=PAGE;
      }
    }
    if(!profiles.length) return res({ok:true,message:"No eligible users",slot,sent:0,skipped:0});

    const uids=profiles.map((p:any)=>p.id);

    // ── Per-user email preferences (for the dedicated opt-out + notif flag). ──
    const pm:Record<string,any>={};
    {
      const CH=300;
      for(let i=0;i<uids.length;i+=CH){
        const{data:prefs}=await sb.from("email_preferences").select("*").in("user_id",uids.slice(i,i+CH));
        (prefs||[]).forEach((p:any)=>{pm[p.user_id]=p;});
      }
    }

    // ── Recipient emails direct from auth.users (authoritative, covers new accounts). ──
    const emailMap:Record<string,string>={};
    {
      const CH=1000;
      for(let i=0;i<uids.length;i+=CH){
        const{data,error}=await sb.rpc("get_digest_emails",{uids:uids.slice(i,i+CH)});
        if(error){ console.error("[premium-upsell] get_digest_emails error",error); continue; }
        (data||[]).forEach((r:any)=>{ if(r?.id&&r?.email) emailMap[r.id]=r.email; });
      }
    }

    // ── Engagement tier per user (public.email_engagement, refreshed nightly by
    //    recompute_email_tiers()). This is what stopped the campaign mailing
    //    everybody twice a day: 'warm' keeps both slots, everyone quieter gets
    //    less. A user with no row yet is treated as 'cooling' — one a day — so a
    //    missing row can never silently escalate someone to the full cadence.
    const tierMap:Record<string,string>={};
    {
      const CH=300;
      for(let i=0;i<uids.length;i+=CH){
        const{data,error}=await sb.from("email_engagement").select("user_id,tier").in("user_id",uids.slice(i,i+CH));
        if(error){ console.error("[premium-upsell] tier load error",error); continue; }
        (data||[]).forEach((r:any)=>{ if(r?.user_id) tierMap[r.user_id]=String(r.tier||"cooling"); });
      }
    }
    // First-submission day (owner 2026-12-22): anyone getting the "your first submission
    // is on us" email today gets no Premium email that day. If the lookup fails, the
    // campaign carries on as before.
    const firstSubHold=new Set<string>();
    {
      const{data,error}=await sb.rpc("first_submission_hold");
      if(error) console.error("[premium-upsell] first_submission_hold failed",error);
      ((data||[]) as any[]).forEach((r:any)=>{ if(r?.user_id) firstSubHold.add(String(r.user_id)); });
    }
    // Cold users get one email a WEEK, and the day is derived from their own id
    // so the cold cohort spreads across all seven days instead of landing as one
    // spike every Tuesday.
    const coldDay=(id:string)=>{ let h=0; for(let i=0;i<id.length;i++) h=(h*31+id.charCodeAt(i))>>>0; return h%7; };
    const todayDow=new Date().getUTCDay();
    const tierAllows=(tier:string,userId:string):boolean=>{
      if(tier==="warm")    return true;                                    // both slots
      if(tier==="cooling") return slot!=="evening";                        // morning only
      if(tier==="cold")    return slot!=="evening" && coldDay(userId)===todayDow;
      return false;                                                        // paused
    };

    // ── Suppression list (hard bounces + complaints + manual unsubs). ──
    const suppressed=new Set<string>();
    {
      const PAGE=1000; let from=0;
      while(true){
        const{data,error}=await sb.from("email_unsubscribes").select("email").range(from,from+PAGE-1);
        if(error){ console.error("[premium-upsell] suppression load error",error); break; }
        if(!data?.length) break;
        data.forEach((r:any)=>{ if(r.email) suppressed.add(String(r.email).trim().toLowerCase()); });
        if(data.length<PAGE) break; from+=PAGE;
      }
    }

    // ── Active castings + roles (for the personalized job cards). ──
    const today=new Date().toISOString().slice(0,10);
    // One still per run — every recipient in this slot gets the same frame.
    let runHero: Hero | null = null;
    try{
      const{data:hs}=await sb.from("site_settings").select("hero_rotation_enabled").eq("id",1).maybeSingle();
      if(hs?.hero_rotation_enabled){
        const{data:h}=await sb.rpc("get_next_email_hero");
        if(h) runHero = (Array.isArray(h) ? h[0] : h) as Hero;
      }
    }catch(e){ console.error("[upsell] hero unavailable:", (e as Error).message); }
    // RECENCY WINDOW — two guards, because "still open" is not the same as
    // "fresh". The pool is the N most recently POSTED active castings AND
    // nothing posted more than RECENT_DAYS ago, so this campaign can never
    // resurface a months-old listing just because it is technically still open.
    const RECENT_POOL=20;
    const RECENT_DAYS=14;
    const freshSince=new Date(Date.now()-RECENT_DAYS*86400000).toISOString();
    // Same go-live guard as the digest: a casting scheduled for a future date is
    // already published=true and merely hidden by the site, so without this it
    // would be emailed before anyone could open it.
    const goLiveGate=new Date().toISOString();
    const{data:castings}=await sb.from("castings").select("id,title,type,location,union_status,pay,synopsis,slug,created_at,deadline").eq("status","open").eq("published",true).or(`deadline.is.null,deadline.gte.${today}`).or(`expires_at.is.null,expires_at.gte.${today}`).or(`go_live_at.is.null,go_live_at.lte.${goLiveGate}`).gte("created_at",freshSince).order("created_at",{ascending:false}).limit(RECENT_POOL*3);
    const cwr:any[]=[];
    if(castings?.length){
      const cids=castings.map((c:any)=>c.id);
      const rb:Record<string,any[]>={};
      for(let i=0;i<cids.length;i+=200){
        const{data:roles}=await sb.from("roles").select("id,casting_id,name,age_range,gender,pay,rate_amount,rate_unit").in("casting_id",cids.slice(i,i+200));
        (roles||[]).forEach((r:any)=>{(rb[r.casting_id]??=[]).push(r);});
      }
      // Paid only, then the RECENT_POOL newest of those (we fetch 3x so skipping
      // unpaid listings still leaves a full pool of older paid ones).
      castings.map((c:any)=>({...c,posted_at:c.created_at,roles:rb[c.id]||[]}))
        .filter(isPaidCasting).slice(0,RECENT_POOL).forEach((c:any)=>cwr.push(c));
    }
    const shuffle=(arr:any[])=>{ for(let i=arr.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [arr[i],arr[j]]=[arr[j],arr[i]]; } return arr; };
    const JOB_CAP=3;
    const rolesSecret=await loadRolesLinkSecret(sb);

    // ── Phase 1: decide each user's email (in-memory). ──
    interface Out{ userId:string; email:string; subject:string; html:string; }
    const outbox:Out[]=[];
    const logs:Record<string,unknown>[]=[];
    let sent=0, skipped=0, failed=0;
    const skipReasons:Record<string,number>={};
    const bump=(r:string)=>{ skipReasons[r]=(skipReasons[r]||0)+1; };

    for(const p of profiles){
      const email=emailMap[p.id]||null;
      const pf=pm[p.id]??{};
      // Backstop: never email a premium member even if the query ever returns one.
      if(p.membership_status==="active"){ skipped++; bump("premium"); continue; }
      let skipReason:string|null=null;
      if(pf.premium_upsell_optout===true)     skipReason="campaign_optout";
      else if(p.notification_email===false)   skipReason="email_notifications_off";
      else if(!email)                         skipReason="no_email";
      else if(suppressed.has(String(email).trim().toLowerCase())) skipReason="suppressed";
      if(skipReason){ skipped++; bump(skipReason); logs.push({user_id:p.id,email,slot,status:"skipped",reason:skipReason}); continue; }

      if(firstSubHold.has(String(p.id))){ skipped++; bump("first_submission_day"); logs.push({user_id:p.id,email,slot,status:"skipped",reason:"first_submission_day"}); continue; }

      // Frequency gate. Logged as its own skip reason per tier so the admin page
      // shows exactly how much volume the tiering is saving on each run.
      const tier=tierMap[p.id]??"cooling";
      if(!tierAllows(tier,p.id)){
        skipped++; bump(`tier_${tier}`);
        logs.push({user_id:p.id,email,slot,status:"skipped",reason:`tier_${tier}`});
        continue;
      }

      // Personalized job cards (best-effort; email still sends with 0 matches).
      // Gender: only castings with a role this actor can play, and each card
      // leads with that role (see _shared/role-gender.ts).
      const fit=genderFit(p);
      const pool=cwr.filter((c:any)=>matches(pf,c) && castingAgeOk(c,p.age) && castingFitsGender(c,fit));
      // NEWEST-FIRST GUARANTEE. A pure shuffle means a casting posted an hour ago
      // can lose the coin toss and never appear. Hoist the newest matching casting
      // to the front so anything just posted is ALWAYS included; the remaining
      // slots stay shuffled so the rest of the mix still varies between sends.
      const newest=pool.reduce((best:any,c:any)=>
        (!best||String(c.created_at||c.posted_at||"")>String(best.created_at||best.posted_at||"")) ? c : best, null);
      const rest=shuffle(pool.filter((c:any)=>!newest||c.id!==newest.id));
      const batch=(newest?[newest,...rest]:rest).slice(0,JOB_CAP)
        .sort((a:any,b:any)=>String(b.created_at||b.posted_at||"").localeCompare(String(a.created_at||a.posted_at||"")));
      const first=greetName(p.display_name);
      // No gender on file → personal no-login link to the one-question page.
      const askUrl=(!fit.known && rolesSecret) ? `${APP_URL}/set-roles?u=${p.id}&t=${await rolesLinkToken(rolesSecret,p.id)}` : null;
      outbox.push({ userId:p.id, email, subject:subjectFor(slot,batch.length,runHero), html:addUtm(buildEmail(first,batch.map((c:any)=>withLeadRole(c,fit)),p.id,slot,runHero,askUrl),slot) });
    }

    // ── WAVES (owner 2026-12-21): sending ~550-700 emails in one minute flooded
    //    the database with delivery/open webhook writes and took the whole site
    //    down. The cron now calls this every 5 minutes with {wave, cap}; each wave
    //    sends at most `cap` people who have NOT been claimed for this slot in the
    //    last 20h. No cap given = old one-shot behaviour (admin "run now"). ──
    const cap=Number.isFinite(Number(body.cap))&&Number(body.cap)>0?Math.floor(Number(body.cap)):0;
    const wave=Number.isFinite(Number(body.wave))&&Number(body.wave)>0?Math.floor(Number(body.wave)):1;
    let pending=outbox;
    if(cap){
      const done=new Set<string>();
      const since=new Date(Date.now()-20*3600000).toISOString();
      let from=0;
      while(true){
        const{data,error}=await sb.from("email_send_ledger").select("email").eq("kind",`premium_upsell_${slot}`).eq("ref","").gt("claimed_at",since).range(from,from+999);
        if(error){ console.error("[premium-upsell] ledger read failed; sending nothing this wave",error); return res({error:"ledger read failed"},500); }
        (data||[]).forEach((r:any)=>done.add(String(r.email).toLowerCase()));
        if(!data||data.length<1000) break; from+=1000;
      }
      pending=outbox.filter((o)=>!done.has(String(o.email).trim().toLowerCase())).slice(0,cap);
      if(wave>1){ for(let i=logs.length-1;i>=0;i--) if(logs[i].status==="skipped") logs.splice(i,1); }
      if(!pending.length && !logs.length) return res({ok:true,slot,wave,sent:0,message:"Nothing left for this slot"});
    }

    // ── Universal repeat-send guard: one copy per slot per address per ~day,
    //    enforced by the database even if premium_upsell_logs ever fails to write. ──
    const guardKind=`premium_upsell_${slot}`;
    const claimed=await claimSends(sb,guardKind,pending.map((o)=>o.email),"20 hours");
    if(!claimed) return res({error:"send-guard claim failed; nothing sent"},500);
    const blocked=pending.filter((o)=>!claimed.has(String(o.email).toLowerCase()));
    if(blocked.length){ console.error(`[premium-upsell] send-guard blocked ${blocked.length} repeat recipient(s)`); skipReasons["send_guard_repeat"]=blocked.length; skipped+=blocked.length; }
    const guarded=pending.filter((o)=>claimed.has(String(o.email).toLowerCase()));

    // ── Phase 2: send in batches of 100 via Resend, log each result. ──
    const BATCH=100;
    for(let i=0;i<guarded.length;i+=BATCH){
      const group=guarded.slice(i,i+BATCH);
      const results=await sendBatch(group.map((o)=>({from:FROM_EMAIL,to:[o.email],replyTo:CONTACT_EMAIL,subject:o.subject,html:o.html,headers:{"List-Unsubscribe":`<${UNSUB_BASE}?action=unsubscribe&uid=${o.userId}&slot=${slot}>`,"List-Unsubscribe-Post":"List-Unsubscribe=One-Click"},tags:[{name:"campaign",value:"premium_upsell"},{name:"slot",value:slot==="evening"?"evening":"morning"},{name:"uid",value:o.userId}]})));
      const failedEmails:string[]=[];
      group.forEach((o,idx)=>{
        const r=results[idx];
        if(r?.ok){ sent++; logs.push({user_id:o.userId,email:o.email,slot,status:"sent",provider_message_id:r.id}); }
        else{ failed++; failedEmails.push(o.email); logs.push({user_id:o.userId,email:o.email,slot,status:"failed",error_message:r?.err}); }
      });
      await releaseSends(sb,guardKind,failedEmails);
      if(i+BATCH<guarded.length) await new Promise((r)=>setTimeout(r,600));
    }

    // ── Bulk-write logs. ──
    for(let i=0;i<logs.length;i+=500){
      try{ await sb.from("premium_upsell_logs").insert(logs.slice(i,i+500)); }catch(e){ console.error("[premium-upsell] log insert failed",e); }
    }

    const summary={ok:true,slot,wave,cap,sent,skipped,failed,total_users:profiles.length,skip_reasons:skipReasons};
    console.log("[premium-upsell] run complete",JSON.stringify(summary));
    return res(summary);
  }catch(e){
    console.error("[premium-upsell]",e);
    return res({error:String(e)},500);
  }
});
