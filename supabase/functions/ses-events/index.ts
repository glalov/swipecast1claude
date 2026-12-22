// ses-events — Supabase Edge Function (2026-12-11)
// The Amazon SES counterpart of resend-webhook. SES publishes events to an SNS
// topic; the topic posts them here over HTTPS.
//
//   Bounce (Permanent) and Complaint → public.email_unsubscribes (reason bounce /
//     complaint) and any still-queued campaign rows are skipped, exactly as
//     resend-webhook does. Transient bounces are ignored.
//   Open, Click → public.record_email_engagement(), which feeds the
//     30-day activity tiers that decide who gets the premium upsell.
//   Every event (Delivery, Open, Click, Bounce, Complaint, Reject, DeliveryDelay,
//     Rendering Failure) → public.email_log_event() for the admin Emails page.
//
// Since 2026-12-21 the last two go through public.email_event_queue: reports that arrive within
// the same half second are saved together in one request, and the database files them once a
// minute (process_email_events). If saving fails we answer 500 and Amazon sends the report again;
// its message id is the queue's key, so a repeat is never counted twice. Bounces and complaints
// are still put on the do-not-email list right away.
//
// Security: every SNS message is checked against Amazon's signature (the signing
// certificate must come from sns.<region>.amazonaws.com) and must come from a topic
// in CastSlate's AWS account. Anything else gets 401 and is not processed.
// The subscription is confirmed automatically on SNS's first call.
//
// verify_jwt:false (SNS sends no Supabase JWT). Accepts both configuration-set events
// ("eventType") and identity notifications ("notificationType").

import { createClient } from "npm:@supabase/supabase-js@2";

const AWS_ACCOUNT = "876717166706";
const TOPIC_RE = new RegExp(`^arn:aws:sns:[a-z0-9-]+:${AWS_ACCOUNT}:[A-Za-z0-9_-]+$`);
const CERT_RE = /^https:\/\/sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?\/[^?#]+\.pem$/;

// deno-lint-ignore no-explicit-any
type Any = any;

const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });

// ── SNS signature check ────────────────────────────────────────────────────────
function pemToDer(pem: string): Uint8Array {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
// Minimal DER walk: Certificate → tbsCertificate → subjectPublicKeyInfo.
function spkiFromCert(der: Uint8Array): Uint8Array {
  const read = (pos: number) => {
    const tag = der[pos];
    let len = der[pos + 1], hdr = 2;
    if (len & 0x80) {
      const n = len & 0x7f;
      len = 0;
      for (let i = 0; i < n; i++) len = (len << 8) | der[pos + 2 + i];
      hdr = 2 + n;
    }
    return { tag, start: pos, body: pos + hdr, end: pos + hdr + len };
  };
  const cert = read(0);
  const tbs = read(cert.body);
  let p = tbs.body;
  let el = read(p);
  if (el.tag === 0xa0) { p = el.end; el = read(p); }      // optional [0] version
  for (let i = 0; i < 5; i++) { p = read(p).end; }         // serial, sigAlg, issuer, validity, subject
  const spki = read(p);
  return der.slice(spki.start, spki.end);
}
const certCache = new Map<string, CryptoKey>();
async function verifySns(m: Any): Promise<boolean> {
  try {
    const certUrl = String(m.SigningCertURL ?? m.SigningCertUrl ?? "");
    if (!CERT_RE.test(certUrl)) return false;
    const hash = String(m.SignatureVersion) === "2" ? "SHA-256" : "SHA-1";
    const cacheKey = `${certUrl}|${hash}`;
    let key = certCache.get(cacheKey);
    if (!key) {
      const pem = await (await fetch(certUrl)).text();
      key = await crypto.subtle.importKey("spki", spkiFromCert(pemToDer(pem)), { name: "RSASSA-PKCS1-v1_5", hash }, false, ["verify"]);
      certCache.set(cacheKey, key);
    }
    const fields = m.Type === "Notification"
      ? ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"]
      : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
    let s = "";
    for (const f of fields) if (m[f] !== undefined && m[f] !== null) s += `${f}\n${m[f]}\n`;
    const sig = Uint8Array.from(atob(String(m.Signature ?? "")), (c) => c.charCodeAt(0));
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, new TextEncoder().encode(s));
  } catch (e) {
    console.error("[ses-events] signature check error", e);
    return false;
  }
}

// ── Event handling ─────────────────────────────────────────────────────────────
const lower = (x: unknown) => String(x ?? "").trim().toLowerCase();
const firstTag = (tags: Any, name: string): string | null => {
  const v = tags?.[name];
  return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
};

let sbClient: Any = null;
const db = () => sbClient ??= createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "");

async function suppress(emails: string[], reason: "bounce" | "complaint") {
  const sb = db();
  const now = new Date().toISOString();
  for (const email of emails) {
    const a = await sb.from("email_unsubscribes").upsert({ email, unsubscribed_at: now, reason }, { onConflict: "email" });
    if (a.error) console.error("[ses-events] suppress failed", email, a.error.message);
    const b = await sb.from("email_campaign_recipients")
      .update({ status: "skipped_unsub", error_message: `auto-suppressed (${reason})` })
      .eq("email", email).eq("status", "queued");
    if (b.error) console.error("[ses-events] campaign skip failed", email, b.error.message);
  }
  console.log(`[ses-events] suppressed ${emails.length} (${reason}):`, emails.join(", "));
}

// Admin Emails log (public.email_log): every event moves that email's status/timeline.
function logArgs(evt: Any, type: string): Any | null {
  const mail = evt?.mail ?? {};
  const id = mail.messageId;
  if (!id) return null;
  let status = "", at: string | null = null, detail: Any = null;
  switch (type) {
    case "Delivery": status = "delivered"; at = evt?.delivery?.timestamp; break;
    case "Open": status = "opened"; at = evt?.open?.timestamp; detail = { ua: evt?.open?.userAgent ?? null }; break;
    case "Click": status = "clicked"; at = evt?.click?.timestamp; detail = { link: evt?.click?.link ?? null }; break;
    case "Bounce": {
      const b = evt?.bounce ?? {};
      at = b.timestamp;
      detail = { type: b.bounceType ?? null, sub: b.bounceSubType ?? null, diag: b.bouncedRecipients?.[0]?.diagnosticCode ?? null };
      status = b.bounceSubType === "OnAccountSuppressionList" || b.bounceSubType === "Suppressed" ? "suppressed"
        : b.bounceType === "Permanent" ? "bounced" : "delivery_delayed";
      break;
    }
    case "Complaint": status = "complained"; at = evt?.complaint?.timestamp; detail = { fb: evt?.complaint?.complaintFeedbackType ?? null }; break;
    case "Reject": status = "rejected"; detail = { reason: evt?.reject?.reason ?? null }; break;
    case "DeliveryDelay": status = "delivery_delayed"; at = evt?.deliveryDelay?.timestamp; detail = { why: evt?.deliveryDelay?.delayType ?? null }; break;
    case "Rendering Failure": case "RenderingFailure": status = "failed"; detail = { error: evt?.failure?.errorMessage ?? null }; break;
    default: return null;
  }
  const h = mail.commonHeaders ?? {};
  return {
    p_message_id: id, p_status: status, p_at: at || mail.timestamp || new Date().toISOString(),
    p_detail: detail, p_to: Array.isArray(mail.destination) ? mail.destination[0] ?? null : null,
    p_subject: h.subject ?? null, p_from: Array.isArray(h.from) ? h.from[0] ?? null : (mail.source ?? null),
    p_sent: mail.timestamp ?? null, p_kind: firstTag(mail.tags, "campaign"),
  };
}

// ── Queue: reports arriving close together share one database request ─────────
type Queued = { row: Any; ok: () => void; fail: (e: unknown) => void };
const FLUSH_MS = 500, FLUSH_AT = 50;
let waiting: Queued[] = [];
let timer: Any = null;
async function flush() {
  if (timer) { clearTimeout(timer); timer = null; }
  const group = waiting;
  waiting = [];
  if (!group.length) return;
  try {
    const { error } = await db().rpc("enqueue_email_events", { p_events: group.map((q) => q.row) });
    if (error) throw new Error(error.message);
    group.forEach((q) => q.ok());
  } catch (e) {
    console.error(`[ses-events] could not queue ${group.length} report(s)`, String(e));
    group.forEach((q) => q.fail(e));
  }
}
function enqueue(row: Any): Promise<void> {
  return new Promise((ok, fail) => {
    waiting.push({ row, ok, fail });
    if (waiting.length >= FLUSH_AT) flush();
    else timer ??= setTimeout(flush, FLUSH_MS);
  });
}

export async function handleEvent(evt: Any, snsId: string): Promise<Record<string, unknown>> {
  const type = String(evt?.eventType ?? evt?.notificationType ?? "");
  const mail = evt?.mail ?? {};
  const log = logArgs(evt, type);

  if (type === "Bounce") {
    const bt = String(evt?.bounce?.bounceType ?? "");
    if (bt !== "Permanent") {
      if (log) await enqueue({ id: snsId, log, eng: null });
      return { ignored: `bounce:${bt || "unknown"} (not permanent)` };
    }
    const emails = (evt.bounce.bouncedRecipients ?? []).map((r: Any) => lower(r?.emailAddress)).filter((e: string) => e.includes("@"));
    if (emails.length) await suppress(emails, "bounce");
    if (log) await enqueue({ id: snsId, log, eng: null });
    return { reason: "bounce", suppressed: emails.length };
  }
  if (type === "Complaint") {
    const emails = (evt?.complaint?.complainedRecipients ?? []).map((r: Any) => lower(r?.emailAddress)).filter((e: string) => e.includes("@"));
    if (emails.length) await suppress(emails, "complaint");
    if (log) await enqueue({ id: snsId, log, eng: null });
    return { reason: "complaint", suppressed: emails.length };
  }

  // Delivery only feeds the Emails log (above); the activity tiers use opens and clicks.
  const event = type === "Open" ? "opened" : type === "Click" ? "clicked" : "";
  if (!event) {
    if (log) await enqueue({ id: snsId, log, eng: null });
    return log ? { queued: type } : { ignored: type || "unknown" };
  }
  const emails = (event === "delivered" ? (evt?.delivery?.recipients ?? mail.destination) : mail.destination) ?? [];
  const list = (Array.isArray(emails) ? emails : [emails]).map(lower).filter((e: string) => e.includes("@"));
  const occurred = String(evt?.open?.timestamp ?? evt?.click?.timestamp ?? evt?.delivery?.timestamp ?? mail.timestamp ?? "") || new Date().toISOString();
  const eng = list.map((email: string) => ({
    p_email: email,
    p_event: event,
    p_message_id: mail.messageId ?? null,
    p_campaign: firstTag(mail.tags, "campaign"),
    p_slot: firstTag(mail.tags, "slot"),
    p_url: event === "clicked" ? (evt?.click?.link ?? null) : null,
    p_occurred: occurred,
  }));
  await enqueue({ id: snsId, log, eng });
  return { event, queued: eng.length };
}

export async function handle(req: Request): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  let m: Any;
  try { m = JSON.parse(await req.text()); } catch { return json({ error: "bad json" }, 400); }

  if (!TOPIC_RE.test(String(m?.TopicArn ?? ""))) return json({ error: "unknown topic" }, 401);
  if (!(await verifySns(m))) return json({ error: "invalid signature" }, 401);

  if (m.Type === "SubscriptionConfirmation") {
    const url = String(m.SubscribeURL ?? "");
    if (!/^https:\/\/sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?\//.test(url)) return json({ error: "bad subscribe url" }, 400);
    const r = await fetch(url);
    console.log("[ses-events] subscription confirmed for", m.TopicArn, r.status);
    return json({ ok: r.ok, confirmed: m.TopicArn });
  }
  if (m.Type === "UnsubscribeConfirmation") return json({ ok: true });
  if (m.Type !== "Notification") return json({ ok: true, ignored: m.Type });

  let evt: Any;
  try { evt = JSON.parse(String(m.Message ?? "")); } catch { return json({ ok: true, ignored: "message not json" }); }
  try {
    return json({ ok: true, ...(await handleEvent(evt, String(m.MessageId ?? crypto.randomUUID()))) });
  } catch (e) {
    console.error("[ses-events] handler error", e);
    return json({ error: "server_error" }, 500);   // SNS retries on 5xx
  }
}

if (typeof Deno !== "undefined" && typeof Deno.serve === "function") Deno.serve(handle);
