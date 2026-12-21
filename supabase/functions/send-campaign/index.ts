// send-campaign — Supabase Edge Function (bulk email tool for CastSlate promo campaigns)
// Auth: `secret` === SUPABASE_SERVICE_ROLE_KEY or ADMIN_CAMPAIGN_SECRET, OR an admin user JWT.
// Public unsubscribe GET. Actions: create_campaign, import_recipients, list_campaigns,
// status, reset_campaign, requeue_failed, send_batch (+ test_email), provider_debug.

import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const RESEND_API_KEY       = Deno.env.get("RESEND_API_KEY");
const SUPABASE_URL         = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ADMIN_SECRET         = Deno.env.get("ADMIN_CAMPAIGN_SECRET") ?? "cmpn_9e872b254fab6297129ac7ee95c021831a2163dd1f7a9906";
const DEFAULT_FROM         = Deno.env.get("NOTIFY_FROM_EMAIL") ?? "CastSlate <notifications@castslate.com>";
const CONTACT_EMAIL        = Deno.env.get("CONTACT_EMAIL") ?? "team@castslate.com";
const APP_URL              = (Deno.env.get("APP_URL") ?? "https://www.castslate.com").replace(/\/$/,"");
const FN_BASE              = `${SUPABASE_URL}/functions/v1/send-campaign`;

const SENDER_API_KEY        = Deno.env.get("SENDER_API_KEY");
// Forced to Resend: the Sender.net/SES paths are dormant/unverified and silently drop
// mail (accept but never deliver). All campaign mail goes through Resend. A per-call
// `provider` override remains for testing. Revert this line to restore multi-provider.
const EMAIL_PROVIDER        = "resend";
const AWS_ACCESS_KEY_ID     = Deno.env.get("AWS_ACCESS_KEY_ID");
const AWS_SECRET_ACCESS_KEY = Deno.env.get("AWS_SECRET_ACCESS_KEY");
const AWS_SES_REGION        = Deno.env.get("AWS_SES_REGION") ?? Deno.env.get("AWS_REGION") ?? "us-east-1";

// A provider call with no timeout can hang past the 150s edge-function wall clock. When
// that happened the gateway returned 504 to the admin UI *while the isolate kept sending*,
// so the operator saw a hard error on a batch that was still in flight. Every provider
// call now aborts at 20s, and send_batch keeps enough headroom to always return cleanly.
const SEND_TIMEOUT_MS = 20_000;
const fetchT = (url: string, init: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });

function emailConfigured(): boolean {
  if (EMAIL_PROVIDER === "ses")    return !!(AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY);
  if (EMAIL_PROVIDER === "sender") return !!SENDER_API_KEY;
  return !!RESEND_API_KEY;
}

interface SendEmailArgs { from:string; to:string[]; subject:string; html:string; text?:string; replyTo?:string; headers?:Record<string,string>; }
interface SendEmailResult { ok:boolean; id:string|null; err:string|null; status:number; }

async function sendEmail(a: SendEmailArgs, providerOverride?: string): Promise<SendEmailResult> {
  const provider = (providerOverride ?? EMAIL_PROVIDER).toLowerCase();
  if (provider === "ses") {
    if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) return { ok:false, id:null, err:"AWS SES credentials not set", status:500 };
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
      const r = await aws.fetch(`https://email.${AWS_SES_REGION}.amazonaws.com/v2/email/outbound-emails`, { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload), signal:AbortSignal.timeout(SEND_TIMEOUT_MS) });
      if (r.ok) { const d = await r.json().catch(()=>({})); return { ok:true, id:d.MessageId ?? null, err:null, status:r.status }; }
      return { ok:false, id:null, err:await r.text(), status:r.status };
    } catch (e) { return { ok:false, id:null, err:String(e), status:500 }; }
  }
  if (provider === "sender") {
    if (!SENDER_API_KEY) return { ok:false, id:null, err:"SENDER_API_KEY not set", status:500 };
    const parseAddr = (s:string) => { const m = s.match(/^\s*(.*?)\s*<([^>]+)>\s*$/); return m ? { email:m[2].trim(), name:(m[1].replace(/^"|"$/g,"").trim()||undefined) } : { email:s.trim() }; };
    // deno-lint-ignore no-explicit-any
    const sbody:any = { from:parseAddr(a.from), to:parseAddr(a.to[0]), subject:a.subject, html:a.html };
    if (a.text) sbody.text = a.text;
    try {
      const r = await fetchT("https://api.sender.net/v2/message/send", { method:"POST", headers:{ Authorization:`Bearer ${SENDER_API_KEY}`, "Content-Type":"application/json", Accept:"application/json" }, body:JSON.stringify(sbody) });
      if (r.ok) { const d = await r.json().catch(()=>({})); return { ok:true, id:(d.message_id ?? d.id ?? null), err:null, status:r.status }; }
      return { ok:false, id:null, err:await r.text(), status:r.status };
    } catch (e) { return { ok:false, id:null, err:`provider_timeout after ${SEND_TIMEOUT_MS}ms — delivery uncertain: ${String(e)}`, status:504 }; }
  }
  if (!RESEND_API_KEY) return { ok:false, id:null, err:"RESEND_API_KEY not set", status:500 };
  // deno-lint-ignore no-explicit-any
  const body:any = { from:a.from, to:a.to, subject:a.subject, html:a.html };
  if (a.text) body.text = a.text;
  if (a.replyTo) body.reply_to = a.replyTo;
  if (a.headers) body.headers = a.headers;
  try {
    const r = await fetchT("https://api.resend.com/emails", { method:"POST", headers:{ Authorization:`Bearer ${RESEND_API_KEY}`, "Content-Type":"application/json" }, body:JSON.stringify(body) });
    if (r.ok) { const d = await r.json().catch(()=>({})); return { ok:true, id:d.id ?? null, err:null, status:r.status }; }
    return { ok:false, id:null, err:await r.text(), status:r.status };
  } catch (e) {
    // Aborted or network-dropped: Resend may or may not have accepted it. Reported as a
    // hard failure on purpose — requeueing a maybe-sent address would double-mail someone.
    return { ok:false, id:null, err:`provider_timeout after ${SEND_TIMEOUT_MS}ms — delivery uncertain: ${String(e)}`, status:504 };
  }
}

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, GET, OPTIONS" };
const EMAIL_RE = /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/;

function b64urlEncode(s: string): string { return btoa(s).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,""); }
function b64urlDecode(s: string): string { s = s.replace(/-/g,"+").replace(/_/g,"/"); while (s.length % 4) s += "="; return atob(s); }
function unsubUrl(email: string, campaignId: string): string { return `${FN_BASE}?action=unsubscribe&e=${encodeURIComponent(b64urlEncode(email))}&c=${encodeURIComponent(campaignId)}`; }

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

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  // Unsubscribe — handle BOTH the visible in-email link (GET) and the native
  // one-click button Gmail/Apple Mail render from List-Unsubscribe-Post (RFC 8058:
  // a POST with body "List-Unsubscribe=One-Click", not JSON). Both carry
  // ?action=unsubscribe&e=<email>&c=<campaign> in the URL; must run before req.json().
  {
    const url = new URL(req.url);
    if ((req.method === "GET" || req.method === "POST") && url.searchParams.get("action") === "unsubscribe" && url.searchParams.get("e")) {
      try {
        const email = b64urlDecode(url.searchParams.get("e")!).toLowerCase().trim();
        const campaignId = url.searchParams.get("c") || null;
        await sb.from("email_unsubscribes").upsert({ email, unsubscribed_at: new Date().toISOString(), campaign_id: campaignId }, { onConflict: "email" });
        await sb.from("email_campaign_recipients").update({ status: "skipped_unsub" }).eq("email", email).eq("status", "queued");
      } catch (e) { console.error("[send-campaign] unsubscribe error", e); }
      return req.method === "GET"
        ? new Response(null, { status: 302, headers: { ...cors, "Location": `${APP_URL}/unsubscribed` } })
        : new Response(JSON.stringify({ ok: true, unsubscribed: true }), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
    }
    if (req.method === "GET") return new Response("Not found", { status: 404 });
  }

  const res = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

  try {
    const body = await req.json();
    const { action, secret } = body;

    let authorized = !!secret && (secret === SUPABASE_SERVICE_KEY || (ADMIN_SECRET && secret === ADMIN_SECRET));
    if (!authorized) {
      const authz = req.headers.get("Authorization") || "";
      if (authz.startsWith("Bearer ")) {
        try {
          const { data: { user } } = await sb.auth.getUser(authz.slice(7));
          if (user) { const { data: prof } = await sb.from("profiles").select("user_type").eq("id", user.id).maybeSingle(); if (prof && ["admin", "super_admin"].includes(prof.user_type)) authorized = true; }
        } catch (_) { /* fall through */ }
      }
    }
    if (!authorized) return res({ error: "Unauthorized" }, 401);

    if (action === "provider_debug") {
      return res({ resolved_provider: EMAIL_PROVIDER, bulk_env: Deno.env.get("BULK_EMAIL_PROVIDER") ?? null, email_env: Deno.env.get("EMAIL_PROVIDER") ?? null, configured: emailConfigured(), has_resend: !!RESEND_API_KEY, has_sender: !!SENDER_API_KEY, has_ses: !!(AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY) });
    }

    if (!emailConfigured()) return res({ error: "Email provider not configured" }, 500);

    if (action === "create_campaign") {
      const { name, subject, html, from_email, reply_to } = body;
      if (!name || !subject || !html) return res({ error: "name, subject, html required" }, 400);
      const { data, error } = await sb.from("email_campaigns").insert({ name, subject, html, from_email: from_email || DEFAULT_FROM, reply_to: reply_to || CONTACT_EMAIL, status: "draft" }).select("id").single();
      if (error) return res({ error: error.message }, 500);
      return res({ id: data.id });
    }

    // Swap the design (or subject) on a campaign that already has its list
    // attached — a casting can expire halfway through a send, and re-uploading
    // an 11K CSV just to fix the HTML would re-queue people already emailed.
    // Recipients are untouched: only the still-queued rows pick up the new HTML,
    // because send_batch reads camp.html fresh on every batch.
    if (action === "update_campaign") {
      const { campaign_id, name, subject, html, from_email, reply_to } = body;
      if (!campaign_id) return res({ error: "campaign_id required" }, 400);
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (typeof name === "string" && name.trim()) patch.name = name;
      if (typeof subject === "string" && subject.trim()) patch.subject = subject;
      if (typeof html === "string" && html.trim()) {
        // An email without the unsubscribe tag is not sendable — refuse rather
        // than let a campaign go out that cannot be opted out of.
        if (!html.includes("{{UNSUB_URL}}")) return res({ error: "html is missing {{UNSUB_URL}} — refusing to save" }, 400);
        patch.html = html;
      }
      if (typeof from_email === "string" && from_email.trim()) patch.from_email = from_email;
      if (typeof reply_to === "string" && reply_to.trim()) patch.reply_to = reply_to;
      if (Object.keys(patch).length === 1) return res({ error: "nothing to update" }, 400);
      const { error } = await sb.from("email_campaigns").update(patch).eq("id", campaign_id);
      if (error) return res({ error: error.message }, 500);
      const { count } = await sb.from("email_campaign_recipients").select("*", { count: "exact", head: true }).eq("campaign_id", campaign_id).eq("status", "queued");
      return res({ ok: true, updated: Object.keys(patch).filter((k) => k !== "updated_at"), still_queued: count ?? 0 });
    }

    if (action === "import_recipients") {
      const { campaign_id, recipients } = body;
      if (!campaign_id || !Array.isArray(recipients)) return res({ error: "campaign_id and recipients[] required" }, 400);
      const seen = new Set<string>(); const rows: { campaign_id: string; email: string; name: string | null }[] = []; let skipped = 0;
      for (const r of recipients) { const email = String(r.email ?? "").toLowerCase().trim(); if (!EMAIL_RE.test(email) || seen.has(email)) { skipped++; continue; } seen.add(email); rows.push({ campaign_id, email, name: (r.name ?? "").toString().trim() || null }); }
      const CH = 500;
      for (let i = 0; i < rows.length; i += CH) { const { error } = await sb.from("email_campaign_recipients").upsert(rows.slice(i, i + CH), { onConflict: "campaign_id,email", ignoreDuplicates: true }); if (error) return res({ error: error.message }, 500); }
      const { count } = await sb.from("email_campaign_recipients").select("*", { count: "exact", head: true }).eq("campaign_id", campaign_id);
      await sb.from("email_campaigns").update({ total_recipients: count ?? rows.length, updated_at: new Date().toISOString() }).eq("id", campaign_id);
      return res({ imported: rows.length, skipped_invalid: skipped, total: count ?? rows.length });
    }

    if (action === "list_campaigns") {
      const { data: camps } = await sb.from("email_campaigns").select("id,name,subject,status,total_recipients,sent_count,failed_count,created_at").order("created_at", { ascending: false }).limit(30);
      const out = [];
      for (const c of camps || []) { const cnt = async (st: string) => (await sb.from("email_campaign_recipients").select("*", { count: "exact", head: true }).eq("campaign_id", c.id).eq("status", st)).count ?? 0; const [queued, sent, failed, skipped, skippedIsUser] = await Promise.all([cnt("queued"), cnt("sent"), cnt("failed"), cnt("skipped_unsub"), cnt("skipped_is_user")]); out.push({ ...c, queued, sent, failed, skipped, skipped_is_user: skippedIsUser }); }
      return res({ campaigns: out });
    }

    if (action === "status") {
      const { campaign_id } = body; if (!campaign_id) return res({ error: "campaign_id required" }, 400);
      const cnt = async (status: string) => (await sb.from("email_campaign_recipients").select("*", { count: "exact", head: true }).eq("campaign_id", campaign_id).eq("status", status)).count ?? 0;
      const [queued, sent, failed, skipped, skippedIsUser] = await Promise.all([cnt("queued"), cnt("sent"), cnt("failed"), cnt("skipped_unsub"), cnt("skipped_is_user")]);
      return res({ queued, sent, failed, skipped, skipped_is_user: skippedIsUser, remaining: queued });
    }

    if (action === "reset_campaign") {
      const { campaign_id } = body; if (!campaign_id) return res({ error: "campaign_id required" }, 400);
      // Set-based in cs_campaign_reset: never resurrects an unsubscribe, a registered
      // user, or a known-bad address; premium members re-skip; old rows are snapshotted
      // into email_campaign_reset_backup first. A plain PATCH here ran the per-row
      // premium guard 10k+ times, hit the 8s statement timeout, and failed silently.
      const { data: requeued, error } = await sb.rpc("cs_campaign_reset", { p_campaign: campaign_id });
      if (error) return res({ error: `re-queue failed: ${error.message}` }, 500);
      return res({ ok: true, requeued: requeued ?? 0 });
    }

    if (action === "requeue_failed") {
      const { campaign_id } = body; if (!campaign_id) return res({ error: "campaign_id required" }, 400);
      const { data: rows } = await sb.from("email_campaign_recipients").select("id,error_message").eq("campaign_id", campaign_id).eq("status", "failed");
      const ids = (rows || []).filter((r: any) => { const e = (r.error_message || "").toLowerCase(); return e.includes("429") || e.includes("rate_limit") || e.includes("too many requests") || e.includes("quota") || e.includes("throttl") || e.includes("sending rate"); }).map((r: any) => r.id);
      for (let i = 0; i < ids.length; i += 500) { await sb.from("email_campaign_recipients").update({ status: "queued", error_message: null }).in("id", ids.slice(i, i + 500)); }
      if (ids.length) await sb.from("email_campaigns").update({ status: "sending", updated_at: new Date().toISOString() }).eq("id", campaign_id);
      return res({ ok: true, requeued: ids.length });
    }

    if (action === "send_batch") {
      const { campaign_id } = body; if (!campaign_id) return res({ error: "campaign_id required" }, 400);
      const { data: camp, error: ce } = await sb.from("email_campaigns").select("*").eq("id", campaign_id).single();
      if (ce || !camp) return res({ error: "Campaign not found" }, 404);
      const sendProvider = (body.provider ?? "").toString().toLowerCase() || undefined;
      const utmCampaign = ((camp.name || "campaign").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)) || "campaign";
      const addUtm = (html: string) => html.replace(/href="(https?:\/\/(?:www\.)?castslate\.com[^"]*)"/gi, (_m: string, url: string) => { if (/[?&]utm_source=/i.test(url)) return `href="${url}"`; const sep = url.includes("?") ? "&" : "?"; return `href="${url}${sep}utm_source=email&utm_medium=campaign&utm_campaign=${encodeURIComponent(utmCampaign)}"`; });
      // First-name personalization: {{FIRST_NAME}} → recipient's first name, with a
      // friendly "there" fallback for blank or handle-style names (e.g. "user8").
      const firstNameOf = (name?: string | null) => { const core = (name ?? "").replace(/\([^)]*\)|“[^”]*”|"[^"]*"/g, " "); if (/(^|[^\p{L}])(llc|inc|ltd|corp|co|company|productions?|studios?|films|pictures|media|entertainment|casting|agency|management|models|records|tv|official)([^\p{L}]|$)/iu.test(core)) return "there"; const first = (core.trim().split(/\s+/)[0] || "").replace(/_+$/, ""); if (!first || /[0-9_@.]/.test(first) || first.length > 20 || !/[aeiouy]/i.test(first) || first.replace(/[^\p{L}]/gu, "").length < 2) return "there"; return first.charAt(0).toUpperCase() + first.slice(1); };

      // ── {{CASTINGS}} — live listings, resolved once per batch ──────────────
      // A campaign's HTML is written weeks before it finishes sending, so any
      // casting hardcoded into it is guaranteed to expire mid-list. Templates
      // carry a tag instead, filled here from the DB, so every batch and every
      // test send mails whatever is genuinely open right now. When a listing
      // expires it drops out of the RPC and the next newest takes its place
      // with no edit to the campaign.
      //   {{CASTINGS}}        index rows      (The Marquee)
      //   {{CASTINGS_CARDS}}  full cards      (Classic Cards)
      //   {{CASTINGS_LATE}}   lead + two-up   (The Late Show)
      //   {{CASTINGS_CINE}}   one dark "Gold line" night card per casting (2026-12-07), B&W icons, Fraunces,
      //                       navy pill — the cinematic promo (2026-12-04),
      //                       same card as the premium-upsell emails
      //   {{CASTINGS_WIDE_NAVY}} / {{CASTINGS_WIDE_SAGE}}
      //                       wide two-column rows (full-page Obsession /
      //                       Backrooms promos, same shape as the noon/evening
      //                       premium-upsell rows; the suffix picks the palette)
      // Any of them takes an optional ":slug" that pins that casting to the top
      // for as long as it is live.
      const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      const money = (n: number) => "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 0 });
      const clip = (v: unknown, n: number) => { const t = String(v ?? "").trim(); return t.length <= n ? esc(t) : esc(t.slice(0, n).replace(/\s+\S*$/, "")) + "&hellip;"; };
      const rateLine = (lo: number | null, hi: number | null, unit: string | null) => {
        if (lo == null || hi == null) return "";
        const sfx = unit === "flat" ? " flat" : unit === "week" ? "/week" : unit === "hour" ? "/hour" : "/day";
        return (Number(lo) === Number(hi) ? money(lo) : `${money(lo)}&ndash;${money(hi)}`) + sfx;
      };
      const payOf = (c: any) => rateLine(c.rate_lo, c.rate_hi, c.rate_unit);
      const urlOf = (c: any) => `${APP_URL}/casting/${encodeURIComponent(c.slug)}`;
      const rolesOf = (c: any) => Array.isArray(c.top_roles) ? c.top_roles : [];
      const moreOf = (c: any) => Math.max(0, (c.role_count || 0) - rolesOf(c).length);
      const unionOf = (c: any) => /not applicable/i.test(c.union_status || "") ? "" : (c.union_status || "");
      const metaOf = (c: any) => {
        const roles = c.role_count === 1 ? "1 role" : `${c.role_count} roles`;
        const ages = (c.age_lo != null && c.age_hi != null && c.age_hi > c.age_lo) ? `, ages ${c.age_lo}&ndash;${c.age_hi}` : "";
        return `${c.location ? esc(c.location) + " &mdash; " : ""}${roles}${ages}.`;
      };
      // Imageless castings get a flat tile with the type set in it rather than a
      // broken frame — automatic for every future casting posted without a
      // still. Colour follows the design it lands in: the two light templates
      // get black-on-white, the dark one a lifted charcoal, because pure black
      // on a #0d0d10 page is an invisible hole.
      //
      // Sized by PADDING, not height. The first version was a width:100% table
      // with a CSS height, which held up on desktop and collapsed to a thin
      // strip on mobile: once .twoup td becomes display:block the nested table
      // has no definite height to resolve against and falls back to content
      // height. Padding has nothing to resolve against, so it renders the same
      // at every width and in every client.
      const tile = (c: any, padY: number, bg: string, fg: string) =>
        `<div style="background:${bg};text-align:center;padding:${padY}px 12px;font-family:Helvetica,Arial,sans-serif;font-size:11px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:${fg};line-height:1.45;">${esc(c.ctype || "Casting")}</div>`;

      // ── The Marquee: 140x96 thumb + index row ──
      const marqueeRow = (c: any) => {
        const eyebrow = [c.ctype, unionOf(c), "Paid"].filter(Boolean).map(esc).join(" &bull; ");
        const pay = payOf(c);
        // The mobile rule shrinks .thumb img to 100x74; the tile needs the same
        // class hook or the photo ends up smaller than the tiles beside it.
        const thumb = c.image_url
          ? `<img src="${esc(c.image_url)}" width="140" alt="${esc(c.title)}" style="display:block;width:140px;height:96px;object-fit:cover;border:none;outline:none;" />`
          : `<table width="140" cellpadding="0" cellspacing="0" role="presentation" class="tile" style="width:140px;height:96px;background:#101014;"><tr><td class="tile-td" style="height:96px;text-align:center;vertical-align:middle;padding:0 8px;font-family:Helvetica,Arial,sans-serif;font-size:11px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:#ffffff;line-height:1.45;">${esc(c.ctype || "Casting")}</td></tr></table>`;
        const payLine = pay
          ? `\n        <div style="margin-top:7px;font-family:Helvetica,Arial,sans-serif;font-size:13.5px;font-weight:800;color:#0F6B33;line-height:1.5;">${pay}</div>`
          : "";
        return `  <tr><td class="pad" style="padding:14px 24px 0;">
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation"><tr>
      <td class="thumb" width="140" style="vertical-align:top;padding-right:14px;line-height:0;">${thumb}</td>
      <td style="vertical-align:top;">
        <div style="font-family:Helvetica,Arial,sans-serif;font-size:10px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:#0F6B66;margin-bottom:4px;">${eyebrow}</div>
        <div style="font-family:Georgia,'Times New Roman',serif;font-size:19px;font-weight:700;color:#101014;line-height:1.25;margin-bottom:5px;">${esc(c.title)}</div>
        <div style="font-family:Helvetica,Arial,sans-serif;font-size:12.5px;color:#332e24;line-height:1.6;">${metaOf(c)}</div>${payLine}
        <a href="${urlOf(c)}" style="display:inline-block;margin-top:8px;font-family:Helvetica,Arial,sans-serif;font-size:12.5px;font-weight:800;color:#3a35c9;text-decoration:underline;">See the roles &rarr;</a>
      </td>
    </tr></table>
  </td></tr>`;
      };

      // ── Classic Cards: full-width image + pills + role table ──
      const pill = (t: string, bg: string, fg: string) => `<span style="display:inline-block;background:${bg};color:${fg};padding:3px 10px;border-radius:20px;font-size:11px;font-weight:700;margin:0 4px 4px 0;">${esc(t)}</span>`;
      const cardBlock = (c: any) => {
        const img = c.image_url
          ? `<img src="${esc(c.image_url)}" width="600" class="card-img" alt="${esc(c.title)}" style="display:block;width:100%;height:auto;border:none;outline:none;" />`
          : tile(c, 67, "#101014", "#ffffff");
        const roleRows = rolesOf(c).map((r: any) =>
          `          <tr><td style="padding:5px 0;border-bottom:1px solid #f8fafc;"><strong style="color:#0f172a;font-size:12px">${esc(r.name)}</strong>${r.age ? ` <span style="color:#cbd5e1">&middot;</span> <span style="color:#64748b;font-size:12px">${esc(r.age)}</span>` : ""}${r.gender ? ` <span style="color:#cbd5e1">&middot;</span> <span style="color:#64748b;font-size:12px">${esc(r.gender)}</span>` : ""}</td></tr>`).join("\n");
        const more = moreOf(c) ? `\n          <tr><td style="padding:4px 0;font-size:11px;color:#94a3b8;">+${moreOf(c)} more role${moreOf(c) === 1 ? "" : "s"}</td></tr>` : "";
        const pay = payOf(c);
        return `    <table cellpadding="0" cellspacing="0" role="presentation" style="width:100%;margin-bottom:14px;border-radius:10px;overflow:hidden;border:1px solid #e2e8f0;background:#ffffff;">
      <tr><td style="padding:0;line-height:0;">${img}</td></tr>
      <tr><td style="height:3px;background:#4338ca;line-height:0;font-size:0;">&nbsp;</td></tr>
      <tr><td style="padding:16px 18px;">
        <div style="font-size:16px;font-weight:800;color:#0f172a;line-height:1.3;margin-bottom:4px;">${esc(c.title)}</div>
        <div style="font-size:12px;color:#94a3b8;margin-bottom:8px;">&#128205;&nbsp;${esc(c.location || "")}</div>
        <div style="margin:0 0 10px;">${pill(c.ctype || "Casting", "#f0f0ff", "#4338ca")}${unionOf(c) ? pill(unionOf(c), "#f8fafc", "#475569") : ""}${pill("$ PAID", "#f0fdf4", "#15803d")}</div>
        <p style="margin:0 0 8px;font-size:13px;color:#64748b;line-height:1.65;">${clip(c.synopsis, 230)}</p>
        ${pay ? `<div style="font-size:13px;color:#0f172a;margin:0 0 12px;"><strong style="color:#15803d;">${pay}</strong></div>` : ""}
        <table cellpadding="0" cellspacing="0" role="presentation" style="width:100%;margin:10px 0 14px;border-top:1px solid #f1f5f9;">
${roleRows}${more}
        </table>
        <a href="${urlOf(c)}" style="display:inline-block;background:#0F6B66;color:#ffffff;text-decoration:none;padding:12px 26px;border-radius:12px;font-size:13px;font-weight:700;">View Casting &rarr;</a>
      </td></tr>
    </table>`;
      };

      // ── The Late Show: first casting is the lead, the rest go two-up ──
      const lateLead = (c: any) => {
        const img = c.image_url
          ? `<img src="${esc(c.image_url)}" width="548" alt="${esc(c.title)}" style="display:block;width:100%;height:auto;border:none;outline:none;" />`
          : tile(c, 92, "#1d1d25", "#F0B860");
        const roleRows = rolesOf(c).map((r: any) =>
          `          <tr><td style="padding:8px 0;border-bottom:1px solid #26262f;font-family:Helvetica,Arial,sans-serif;font-size:12.5px;color:#dedae8;"><strong style="color:#ffffff;">${esc(r.name)}</strong>${r.age ? ` <span style="color:#4e4a5c;">&middot;</span> ${esc(r.age)}` : ""}${r.gender ? ` <span style="color:#4e4a5c;">&middot;</span> ${esc(r.gender)}` : ""}</td></tr>`).join("\n");
        const more = moreOf(c) ? `\n          <tr><td style="padding:8px 0;font-family:Helvetica,Arial,sans-serif;font-size:11.5px;color:#7d7890;">+${moreOf(c)} more role${moreOf(c) === 1 ? "" : "s"}</td></tr>` : "";
        const pay = payOf(c);
        return `  <tr><td class="pad" style="padding:22px 26px 0;">
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#17171d;">
      <tr><td style="padding:0;line-height:0;">${img}</td></tr>
      <tr><td style="padding:20px 22px 22px;">
        <div style="font-family:Helvetica,Arial,sans-serif;font-size:10px;font-weight:800;letter-spacing:1.4px;text-transform:uppercase;color:#F0B860;margin-bottom:7px;">Lead listing &bull; ${esc(c.ctype || "Casting")} &bull; Paid</div>
        <div style="font-family:Georgia,'Times New Roman',serif;font-size:23px;font-weight:700;color:#ffffff;line-height:1.25;margin-bottom:8px;">${esc(c.title)}</div>
        <p style="margin:0 0 12px;font-family:Helvetica,Arial,sans-serif;font-size:13.5px;line-height:1.75;color:#a9a4b6;">${clip(c.synopsis, 260)}</p>
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-top:1px solid #26262f;margin-bottom:16px;">
${roleRows}${more}
        </table>
        ${pay ? `<div style="font-family:Helvetica,Arial,sans-serif;font-size:13px;color:#dedae8;margin-bottom:16px;"><strong style="color:#5dcaa5;">${pay}</strong></div>` : ""}
        <a href="${urlOf(c)}" style="display:inline-block;background:#0F6B66;color:#ffffff;text-decoration:none;padding:13px 28px;font-family:Helvetica,Arial,sans-serif;font-size:13px;font-weight:800;">View Casting &rarr;</a>
      </td></tr>
    </table>
  </td></tr>`;
      };
      const lateCell = (c: any, side: "left" | "right") => {
        const img = c.image_url
          ? `<img src="${esc(c.image_url)}" width="270" alt="${esc(c.title)}" style="display:block;width:100%;height:120px;object-fit:cover;border:none;outline:none;" />`
          : tile(c, 52, "#1d1d25", "#F0B860");
        const pay = payOf(c);
        return `      <td width="50%" style="vertical-align:top;padding-${side === "left" ? "right" : "left"}:8px;">
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#17171d;">
          <tr><td style="padding:0;line-height:0;">${img}</td></tr>
          <tr><td style="padding:14px 16px 18px;">
            <div style="font-family:Helvetica,Arial,sans-serif;font-size:9.5px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:#F0B860;margin-bottom:6px;">${esc(c.ctype || "Casting")}${unionOf(c) ? " &bull; " + esc(unionOf(c)) : ""}</div>
            <div style="font-family:Georgia,'Times New Roman',serif;font-size:16px;font-weight:700;color:#ffffff;line-height:1.3;margin-bottom:6px;">${esc(c.title)}</div>
            <p style="margin:0 0 10px;font-family:Helvetica,Arial,sans-serif;font-size:12px;line-height:1.65;color:#a9a4b6;">${clip(c.synopsis, 110)}</p>
            ${pay ? `<div style="font-family:Helvetica,Arial,sans-serif;font-size:12.5px;font-weight:800;color:#5dcaa5;margin-bottom:10px;">${pay}</div>` : ""}
            <a href="${urlOf(c)}" style="font-family:Helvetica,Arial,sans-serif;font-size:12px;font-weight:800;color:#5dcaa5;text-decoration:underline;">View Casting &rarr;</a>
          </td></tr>
        </table>
      </td>`;
      };

      // ── Full-page promos: wide two-column rows, as in premium-upsell ──
      // Left: type tile + pay + View Now. Right: title, location, lead role.
      // Stacks under 620px via the template's .col rule.
      const WIDE: Record<string, { ink: string; body: string; line: string; kicker: string; cta: string; radius: string }> = {
        NAVY: { ink: "#221F2E", body: "#605C6B", line: "#E6E4E0", kicker: "#45476E", cta: "#3E4168", radius: "999px" },
        SAGE: { ink: "#22322E", body: "#5F7069", line: "#E3E8E4", kicker: "#2F5B52", cta: "#C3653F", radius: "10px" },
      };
      const typeSlug = (t: unknown) => String(t || "casting").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      const wideRow = (c: any, p: typeof WIDE.NAVY) => {
        const pay = payOf(c);
        const r = rolesOf(c)[0];
        const more = Math.max(0, (c.role_count || 0) - 1);
        let roleLine = "Open casting call";
        if (r) {
          const bits = [esc(r.name || "Role")];
          if (r.age) bits.push(esc(r.age));
          if (r.gender && !/^(any|all genders)$/i.test(String(r.gender))) bits.push(esc(r.gender));
          roleLine = bits.join(" &middot; ") + (more ? ` &middot; <span style="color:${p.body}">+${more} more role${more === 1 ? "" : "s"}</span>` : "");
        }
        const union = unionOf(c);
        const payHtml = pay
          ? `Paid &mdash; ${pay}`
          : "Paid";
        return `
      <tr><td class="row-pad" style="padding:22px 40px;border-top:1px solid ${p.line};">
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation"><tr>
          <td class="col" width="44%" style="width:44%;vertical-align:top;padding-right:24px;">
            <table cellpadding="0" cellspacing="0" role="presentation"><tr>
              <td style="vertical-align:middle;padding-right:12px;"><img src="${APP_URL}/email/type-icons/${typeSlug(c.ctype)}.png" width="46" height="46" alt="" style="display:block;width:46px;height:46px;border:0;"/></td>
              <td style="vertical-align:middle;font-size:12px;font-weight:800;letter-spacing:2px;text-transform:uppercase;color:${p.kicker};">${esc(c.ctype || "Casting").toUpperCase()}</td>
            </tr></table>
            <div style="font-family:Georgia,'Times New Roman',serif;font-size:17px;color:#1F6B4A;font-weight:700;margin:12px 0 16px;white-space:nowrap;overflow:hidden;">${payHtml}</div>
            <a href="${urlOf(c)}" style="display:inline-block;background:${p.cta};color:#FFFFFF;text-decoration:none;padding:13px 30px;border-radius:${p.radius};font-size:14px;font-weight:800;letter-spacing:.3px;">View Now</a>
          </td>
          <td class="col" width="56%" style="width:56%;vertical-align:top;">
            <div style="font-family:Georgia,'Times New Roman',serif;font-size:23px;font-weight:700;color:${p.ink};line-height:1.25;margin:0 0 10px;">&lsquo;${esc(String(c.title || "").trim() || "Open casting")}&rsquo;</div>
            <div style="font-size:14.5px;line-height:2;color:${p.body};">
              <strong style="color:${p.ink};">Location:</strong> ${esc(c.location || "Location TBD")}${union ? " &middot; " + esc(union) : ""}<br/>
              <strong style="color:${p.ink};">Role:</strong> ${roleLine}<br/>
              <strong style="color:${p.ink};">Status:</strong> Open now &middot; free to submit
            </div>
          </td>
        </tr></table>
      </td></tr>`;
      };

      // Cinematic card (owner-approved 2026-12-04, "Golden Hour" palette).
      // Night card E5 "Gold line" (owner-picked 2026-12-07), same as the premium-upsell emails:
      // dark card, thin gold outline, cream text, champagne button. Was a white card.
      const CINE = { ink: "#FFF6E6", body: "#B9B2A6", detail: "#B9B2A6", line: "rgba(226,196,142,.42)", kicker: "#F2B45A", cta: "#E2C48E", ctaInk: "#17182A", card: "#171824" };
      const CINE_SERIF = "'Fraunces',Georgia,'Times New Roman',serif";
      const cleanTitle = (t: unknown) => String(t ?? "").trim().replace(/^['‘’"“”]+|['‘’"“”]+(?=,|\s|$)/g, "").replace(/,'/g, ",") || "Open casting";
      const cineCard = (c: any, i: number) => {
        const p = CINE;
        const pay = payOf(c);
        const r = rolesOf(c)[0];
        const more = Math.max(0, (c.role_count || 0) - 1);
        let roleLine = "Open casting call";
        if (r) {
          const bits = [esc(r.name || "Role")];
          if (r.age) bits.push(esc(r.age));
          if (r.gender && !/^(any|all genders)$/i.test(String(r.gender))) bits.push(esc(r.gender));
          roleLine = bits.join(" &middot; ") + (more ? ` &middot; <span style="color:${p.detail};font-weight:600">+${more} more role${more === 1 ? "" : "s"}</span>` : "");
        }
        const union = unionOf(c);
        const payHtml = pay
          ? `Paid &mdash; ${pay}`
          : "Paid";
        return `
  <tr><td class="card-out" style="padding:${i === 0 ? "18" : "0"}px 28px 16px;">
  <table width="100%" align="center" cellpadding="0" cellspacing="0" role="presentation" style="max-width:760px;margin:0 auto;background:${p.card};border:1px solid ${p.line};border-radius:14px;border-collapse:separate;"><tr><td class="card-in" style="padding:24px 26px;">
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation"><tr>
      <td class="col" width="40%" style="width:40%;vertical-align:top;padding-right:24px;">
        <table cellpadding="0" cellspacing="0" role="presentation"><tr>
          <td style="vertical-align:middle;padding-right:12px;"><img class="cico" src="${APP_URL}/email/type-icons-cream/${typeSlug(c.ctype)}.png" width="36" height="36" alt="" style="display:block;width:36px;height:36px;border:0;"/></td>
          <td class="ckind" style="vertical-align:middle;font-size:12px;font-weight:800;letter-spacing:2px;text-transform:uppercase;color:${p.kicker};">${esc(c.ctype || "Casting").toUpperCase()}</td>
        </tr></table>
        <div class="dk"><div class="cpay" style="font-family:${CINE_SERIF};font-size:17px;font-weight:600;color:${p.ink};margin:12px 0 16px;white-space:nowrap;overflow:hidden;">${payHtml}</div>
        <a class="cbtn" href="${urlOf(c)}" style="display:inline-block;background:${p.cta};color:${p.ctaInk};text-decoration:none;padding:13px 30px;border-radius:10px;font-size:14px;font-weight:800;letter-spacing:.3px;">View Casting</a></div>
      </td>
      <td class="col colR" width="60%" style="width:60%;vertical-align:top;border-left:1px solid rgba(255,255,255,.10);padding-left:30px;">
        <div class="ctitle" style="font-family:${CINE_SERIF};font-size:23px;font-weight:600;color:${p.ink};line-height:1.25;margin:0 0 10px;">&lsquo;${esc(cleanTitle(c.title))}&rsquo;</div>
        <div class="cdet" style="font-size:15.5px;line-height:2;color:${p.detail};">
          <strong style="color:${p.ink};">Location:</strong> ${esc(c.location || "Location TBD")}${union ? " &middot; " + esc(union) : ""}<br/>
          <strong style="color:${p.ink};">Role:</strong> ${roleLine}<br/>
          ${postedAgo(c.posted_at) ? `<strong style="color:${p.ink};">Posted:</strong> ${postedAgo(c.posted_at)} &middot; free to submit` : `<strong style="color:${p.ink};">Status:</strong> Open now &middot; free to submit`}
        </div>
        <div class="mb" style="display:none;max-height:0;overflow:hidden;mso-hide:all;"><div class="cpay" style="font-family:${CINE_SERIF};font-size:17px;font-weight:600;color:${p.ink};margin:12px 0 16px;white-space:nowrap;overflow:hidden;">${payHtml}</div>
        <a class="cbtn" href="${urlOf(c)}" style="display:inline-block;background:${p.cta};color:${p.ctaInk};text-decoration:none;padding:13px 30px;border-radius:10px;font-size:14px;font-weight:800;letter-spacing:.3px;">View Casting</a></div>
      </td>
    </tr></table>
  </td></tr></table>
  </td></tr>`;
      };

      const CASTINGS_TAG = /\{\{CASTINGS(_CARDS|_LATE|_CINE|_WIDE_NAVY|_WIDE_SAGE)?(?::([a-z0-9-]+))?\}\}/i;
      let castingsBlock: string | null = null;
      const tagMatch = (camp.html || "").match(CASTINGS_TAG);
      if (tagMatch) {
        const variant = (tagMatch[1] || "").toUpperCase();
        const pinned = tagMatch[2] ? [tagMatch[2]] : [];
        const { data: live, error: le } = await sb.rpc("get_campaign_castings", { n: 3, pinned });
        const rows = (live || []) as any[];
        // Refuse rather than mail an empty listings section.
        if (le || !rows.length) return res({ error: le ? `castings lookup failed: ${le.message}` : "no live castings to feature — refusing to send" }, 500);
        if (variant === "_CARDS") {
          castingsBlock = rows.map(cardBlock).join("\n");
        } else if (variant === "_CINE") {
          // Section heading over the cards (owner option D, 2026-12-04): reads as
          // casting calls at a glance, not a film listing.
          const castHead = rows.length ? `
  <tr><td class="card-out" style="padding:34px 28px 0;"><table width="100%" align="center" cellpadding="0" cellspacing="0" role="presentation" style="max-width:760px;margin:0 auto;"><tr><td class="ch" style="padding:0 2px 12px;border-bottom:1px solid rgba(255,246,230,.14);font-size:12px;font-weight:700;letter-spacing:3px;text-transform:uppercase;color:#F2B45A;text-align:left;">Open casting calls <span style="color:#8E8778;font-weight:600;">&nbsp;&middot;&nbsp; ${rows.length} paid project${rows.length === 1 ? "" : "s"}</span></td></tr></table></td></tr>` : "";
          castingsBlock = castHead + rows.map((c, i) => cineCard(c, i)).join("");
        } else if (variant.startsWith("_WIDE_")) {
          castingsBlock = rows.map((c) => wideRow(c, WIDE[variant.slice(6)])).join("");
        } else if (variant === "_LATE") {
          const [lead, ...rest] = rows;
          const grid = rest.length
            ? `\n  <tr><td class="pad" style="padding:16px 26px 0;">
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" class="twoup"><tr>
${rest.map((c, i) => lateCell(c, i === 0 ? "left" : "right")).join("\n")}
    </tr></table>
  </td></tr>`
            : "";
          castingsBlock = lateLead(lead) + grid;
        } else {
          const rule = `  <tr><td class="pad" style="padding:14px 24px 0;"><div style="height:1px;background:#e2ddd0;"></div></td></tr>`;
          castingsBlock = rows.map(marqueeRow).join("\n" + rule + "\n") + "\n";
        }
      }
      // The replacement MUST be a function, never a string. In a string
      // replacement JS treats $1/$2/$& as backreferences, and the listings are
      // full of "$100" and "$250" — those became group-2 (the pinned slug) plus
      // "00", so a $100–$250/day rate mailed out as
      // "00–the-seventh-landing-8f89e67150/day". A function replacement takes
      // the text literally. Same reason the two below are functions.
      // Phone sizing for the CINE cards (2026-12-04): the campaign HTML owns the
      // <style> block, so the card rules are added into its 620px media query here
      // (or as their own block if a template has none) — every CINE campaign gets them.
      const CINE_PHONE_CSS = ".card-in{padding:18px 16px!important;} .ctitle{font-size:20px!important;} .cdet{font-size:14px!important;line-height:1.7!important;} .cico{width:28px!important;height:28px!important;} .ckind{font-size:11px!important;letter-spacing:1.5px!important;} .cpay{font-size:16px!important;margin:10px 0 12px!important;} .cbtn{padding:11px 22px!important;font-size:13px!important;}";
      const withCinePhone = (html: string) => {
        const mq = "@media only screen and (max-width:620px){";
        if (html.includes(mq)) return html.replace(mq, () => mq + "\n  " + CINE_PHONE_CSS);
        const style = "<style>" + mq + CINE_PHONE_CSS + "}</style>";
        return html.includes("</head>") ? html.replace("</head>", () => style + "</head>") : style + html;
      };
      const withCastings = (html: string) => castingsBlock == null ? html
        : (tagMatch && (tagMatch[1] || "").toUpperCase() === "_CINE" ? withCinePhone(html) : html).replace(CASTINGS_TAG, () => castingsBlock as string);

      // withCastings first, then addUtm — the injected listing links have to be
      // in the HTML before the UTM pass runs or they go out untagged.
      const buildHtml = (email: string, name?: string | null) => {
        const first = firstNameOf(name), unsub = unsubUrl(email, campaign_id);
        return addUtm(withCastings(camp.html))
          .replaceAll("{{FIRST_NAME}}", () => first)
          .replaceAll("{{UNSUB_URL}}", () => unsub);
      };
      const send = async (to: string, html: string) => { const out = await sendEmail({ from: camp.from_email, to: [to], replyTo: camp.reply_to || CONTACT_EMAIL, subject: camp.subject, html, headers: { "List-Unsubscribe": `<${unsubUrl(to, campaign_id)}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } }, sendProvider); if (out.ok) return { ok: true, id: out.id as string }; return { ok: false, err: out.err ?? "", status: out.status }; };

      const testEmail = (body.test_email ?? "").toString().toLowerCase().trim();
      if (testEmail) {
        if (!EMAIL_RE.test(testEmail)) return res({ error: "invalid test_email" }, 400);
        const out = await send(testEmail, buildHtml(testEmail, body.test_name));
        return out.ok ? res({ ok: true, test: true, to: testEmail, provider_id: out.id, provider: sendProvider ?? EMAIL_PROVIDER }) : res({ ok: false, test: true, error: out.err, status: out.status, provider: sendProvider ?? EMAIL_PROVIDER }, 500);
      }

      const batchSize = Math.min(Math.max(parseInt(body.batch_size ?? "50", 10) || 50, 1), 100);
      const { data: recips } = await sb.from("email_campaign_recipients").select("id,email,name").eq("campaign_id", campaign_id).eq("status", "queued").order("created_at", { ascending: true }).limit(batchSize);
      if (!recips?.length) { await sb.from("email_campaigns").update({ status: "sent", updated_at: new Date().toISOString() }).eq("id", campaign_id); return res({ sent: 0, failed: 0, skipped: 0, remaining: 0, done: true }); }
      await sb.from("email_campaigns").update({ status: "sending" }).eq("id", campaign_id);
      const emails = recips.map((r: any) => r.email);
      const { data: unsubs } = await sb.from("email_unsubscribes").select("email").in("email", emails);
      const unsubSet = new Set((unsubs || []).map((u: any) => u.email));
      // Cold-list campaigns skip anyone who has since become a CastSlate user, free
      // or premium. A DB trigger already pulls them out of the queue at signup; this
      // is the backstop for rows requeued by hand or a signup mid-run.
      let memberSet = new Set<string>();
      if (camp.exclude_registered_users !== false) {
        const { data: mem, error: me } = await sb.rpc("cs_campaign_member_emails", { addrs: emails });
        // Fail closed: a broken filter must not turn into a blast at paying members.
        if (me) return res({ error: `member filter failed, batch not sent: ${me.message}` }, 500);
        memberSet = new Set(((mem as string[]) || []).map((e) => e.toLowerCase()));
      }
      // Budget + per-send timeout must both fit inside the 150s edge-function wall clock:
      // 85s of loop, plus at most one 20s send in flight, plus the tallies = ~110s worst
      // case. Anything left over is reported as remaining and picked up by the next batch.
      const started = Date.now(); const TIME_BUDGET_MS = 85_000;
      let sent = 0, failed = 0, skipped = 0, skippedMember = 0, deferred = 0, quotaHit = false, timedOut = false; let rateLimitStreak = 0;
      for (const r of recips) {
        if (Date.now() - started > TIME_BUDGET_MS) { timedOut = true; break; }
        if (unsubSet.has(r.email)) { await sb.from("email_campaign_recipients").update({ status: "skipped_unsub" }).eq("id", r.id); skipped++; continue; }
        if (memberSet.has(r.email)) { await sb.from("email_campaign_recipients").update({ status: "skipped_is_user" }).eq("id", r.id); skippedMember++; continue; }
        const out = await send(r.email, buildHtml(r.email, r.name));
        if (out.ok) { await sb.from("email_campaign_recipients").update({ status: "sent", provider_message_id: out.id, sent_at: new Date().toISOString(), error_message: null }).eq("id", r.id); sent++; rateLimitStreak = 0; }
        else {
          const e = (out.err || "").toLowerCase();
          const temporary = out.status === 429 || e.includes("rate_limit") || e.includes("rate limit") || e.includes("too many requests") || e.includes("quota") || e.includes("throttl") || e.includes("sending rate");
          if (temporary) { deferred++; rateLimitStreak++; if (e.includes("quota") || e.includes("daily") || rateLimitStreak >= 3) { quotaHit = true; break; } await new Promise((res2) => setTimeout(res2, 1000)); continue; }
          await sb.from("email_campaign_recipients").update({ status: "failed", error_message: out.err }).eq("id", r.id); failed++; rateLimitStreak = 0;
        }
        // 1 email per second (was 250ms) = at most ~60/min: a faster burst floods the
        // database with delivery/open webhook writes (site outage 2026-12-21).
        await new Promise((res2) => setTimeout(res2, 1000));
      }
      const cnt = async (status: string) => (await sb.from("email_campaign_recipients").select("*", { count: "exact", head: true }).eq("campaign_id", campaign_id).eq("status", status)).count ?? 0;
      const [totalSent, totalFailed, remaining] = await Promise.all([cnt("sent"), cnt("failed"), cnt("queued")]);
      await sb.from("email_campaigns").update({ sent_count: totalSent, failed_count: totalFailed, status: remaining === 0 ? "sent" : "sending", updated_at: new Date().toISOString() }).eq("id", campaign_id);
      return res({ sent, failed, skipped, skipped_is_user: skippedMember, deferred, quota_hit: quotaHit, timed_out: timedOut, remaining });
    }

    return res({ error: "Unknown action" }, 400);
  } catch (e) { console.error("[send-campaign]", e); return res({ error: String(e) }, 500); }
});
