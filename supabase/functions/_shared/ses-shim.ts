// ses-shim — sends CastSlate's Resend API calls through Amazon SES instead (2026-12-11).
//
// Every email function talks to Resend with fetch("https://api.resend.com/emails")
// or fetch(".../emails/batch"). Importing this module once swaps the global fetch
// so that, when the secret EMAIL_PROVIDER is "ses", those two calls are turned into
// Amazon SES v2 SendEmail calls and answered in Resend's own response shape. The
// functions themselves do not change, so the switch (and the way back) is one secret:
//
//   EMAIL_PROVIDER = ses     → Resend email calls go to SES
//   EMAIL_PROVIDER = resend  → (or unset) this module does nothing at all
//
// Deployed by adding one line to a function's wrapper, ahead of its own import:
//   import "https://raw.githubusercontent.com/glalov/swipecast1claude/<sha>/supabase/functions/_shared/ses-shim.ts";
//
// Secrets read: EMAIL_PROVIDER, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
// AWS_SES_REGION (else AWS_REGION, else us-east-1), optional SES_CONFIGURATION_SET
// (not needed when the castslate.com identity has a default configuration set) and
// optional SES_MAX_RATE (sends per second, default 10).
//
// Every SES send (and every failed one) is also written to public.email_log for the
// admin Emails page (see email-log.ts).
//
// Mapping: from, to, cc, bcc, reply_to/replyTo, subject, html, text, headers
// (List-Unsubscribe etc.) and tags carry over. Anything else Resend-specific is
// dropped. If SES credentials are missing the call goes to Resend unchanged, so a
// half-finished setup can never stop the mail.
//
// Batches: Resend's /emails/batch is all-or-nothing; SES has no batch call, so each
// message is sent on its own (rate-limited). If SOME fail, the reply is still 200
// with id:null for the failed ones, because every caller treats a failed batch as
// "nobody got it" and would re-send to the people who already did. Only a batch
// where every message failed comes back as an error.

// deno-lint-ignore-file no-explicit-any
import { AwsClient } from "https://esm.sh/aws4fetch@1.0.20";
import { logEmails, tagObj, type LogRow } from "./email-log.ts";

// Which function this is, for the admin Emails log: wrappers import "ses-shim.ts?fn=<name>".
const FN = (() => { try { return new URL(import.meta.url).searchParams.get("fn"); } catch { return null; } })();

const env = (k: string) => (Deno.env.get(k) ?? "").trim();
const PROVIDER = env("EMAIL_PROVIDER").toLowerCase() || "resend";
const REGION = env("AWS_SES_REGION") || env("AWS_REGION") || "us-east-1";
const CONFIG_SET = env("SES_CONFIGURATION_SET");
const MAX_RATE = Math.max(1, Number(env("SES_MAX_RATE")) || 10);
const RESEND_EMAILS = "https://api.resend.com/emails";
const SES_URL = `https://email.${REGION}.amazonaws.com/v2/email/outbound-emails`;

const g = globalThis as any;
if (PROVIDER === "ses" && !g.__csSesShim) {
  g.__csSesShim = true;
  const origFetch: typeof fetch = g.fetch.bind(g);

  // retries: 0 — aws4fetch would otherwise retry 5xx answers by itself, and a 5xx
  // after SES accepted a message would send it twice. Only 429 is retried (below).
  let client: any = null;
  const aws = () => {
    client ??= new AwsClient({
      accessKeyId: env("AWS_ACCESS_KEY_ID"),
      secretAccessKey: env("AWS_SECRET_ACCESS_KEY"),
      region: REGION,
      service: "ses",
      retries: 0,
    });
    return client;
  };
  const credsSet = () => !!(env("AWS_ACCESS_KEY_ID") && env("AWS_SECRET_ACCESS_KEY"));

  // One send may start every 1000/MAX_RATE ms (per running function).
  let nextSlot = 0;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const gate = async () => {
    const now = Date.now();
    const start = Math.max(now, nextSlot);
    nextSlot = start + 1000 / MAX_RATE;
    if (start > now) await sleep(start - now);
  };

  const list = (v: unknown): string[] =>
    v == null ? [] : (Array.isArray(v) ? v : [v]).map((x) => String(x ?? "").trim()).filter(Boolean);

  // "Name <a@b.com>" with a non-ASCII name must be RFC 2047-encoded for SES.
  const addr = (s: string): string => {
    const m = s.match(/^\s*"?(.*?)"?\s*<([^>]+)>\s*$/);
    if (!m || !m[1] || /^[\x20-\x7E]*$/.test(m[1])) return s;
    const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(m[1])));
    return `=?UTF-8?B?${b64}?= <${m[2].trim()}>`;
  };
  const tagSafe = (s: unknown) => String(s ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256);

  const toSes = (e: any): any => {
    const simple: any = { Subject: { Data: String(e?.subject ?? ""), Charset: "UTF-8" }, Body: {} };
    if (e?.html) simple.Body.Html = { Data: String(e.html), Charset: "UTF-8" };
    if (e?.text) simple.Body.Text = { Data: String(e.text), Charset: "UTF-8" };
    if (e?.headers && typeof e.headers === "object") {
      const h = Object.entries(e.headers)
        .filter(([, v]) => v != null && String(v) !== "")
        .map(([Name, Value]) => ({ Name, Value: String(Value) }));
      if (h.length) simple.Headers = h;
    }
    const out: any = {
      FromEmailAddress: addr(String(e?.from ?? "")),
      Destination: { ToAddresses: list(e?.to).map(addr) },
      Content: { Simple: simple },
    };
    const cc = list(e?.cc).map(addr), bcc = list(e?.bcc).map(addr), rt = list(e?.reply_to ?? e?.replyTo).map(addr);
    if (cc.length) out.Destination.CcAddresses = cc;
    if (bcc.length) out.Destination.BccAddresses = bcc;
    if (rt.length) out.ReplyToAddresses = rt;
    const rawTags = Array.isArray(e?.tags)
      ? e.tags
      : e?.tags && typeof e.tags === "object"
      ? Object.entries(e.tags).map(([name, value]) => ({ name, value }))
      : [];
    const tags = rawTags
      .map((t: any) => ({ Name: tagSafe(t?.name), Value: tagSafe(t?.value) }))
      .filter((t: any) => t.Name && t.Value);
    if (tags.length) out.EmailTags = tags;
    if (CONFIG_SET) out.ConfigurationSetName = CONFIG_SET;
    return out;
  };

  type One = { ok: boolean; id: string | null; status: number; name: string; message: string };

  const sendOne = async (e: any): Promise<One> => {
    const c = aws();
    const body = JSON.stringify(toSes(e));
    for (let attempt = 0; ; attempt++) {
      await gate();
      let r: Response;
      try {
        r = await c.fetch(SES_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      } catch (err) {
        // Network failure: delivery is uncertain, so never retry (a retry could double-send).
        return { ok: false, id: null, status: 504, name: "ses_network_error", message: `Amazon SES: ${String(err)}` };
      }
      const txt = await r.text();
      if (r.ok) {
        let id: string | null = null;
        try { id = JSON.parse(txt)?.MessageId ?? null; } catch { /* keep null */ }
        return { ok: true, id, status: 200, name: "", message: "" };
      }
      // 429 = throttled before sending, so a retry cannot double-send.
      if (r.status === 429 && attempt < 4) { await sleep(1000 * (attempt + 1)); continue; }
      let message = txt;
      try { message = JSON.parse(txt)?.message ?? txt; } catch { /* raw text */ }
      const name = (r.headers.get("x-amzn-errortype") ?? "ses_error").split(":")[0];
      return { ok: false, id: null, status: r.status, name, message: `Amazon SES ${name}: ${message}` };
    }
  };

  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const errBody = (o: One) => ({ statusCode: o.status, name: o.name, message: o.message });

  g.fetch = async (input: any, init?: any): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? "";
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const path = url.replace(/[?#].*$/, "").replace(/\/+$/, "");
    const isOne = path === RESEND_EMAILS, isBatch = path === `${RESEND_EMAILS}/batch`;
    if (method !== "POST" || !(isOne || isBatch)) return origFetch(input, init);
    if (!credsSet()) {
      console.warn("[ses-shim] EMAIL_PROVIDER=ses but AWS keys are missing, sending through Resend");
      return origFetch(input, init);
    }
    let payload: any;
    try {
      const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : "");
      payload = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return reply(422, { statusCode: 422, name: "validation_error", message: "ses-shim: body is not JSON" });
    }

    const logRow = (e: any, o: One): LogRow => ({
      message_id: o.id, to: list(e?.to)[0] ?? "", from: String(e?.from ?? ""), subject: String(e?.subject ?? ""),
      html: e?.html ? String(e.html) : undefined, text: e?.text ? String(e.text) : undefined,
      tags: tagObj(e?.tags), error: o.ok ? null : o.message,
    });

    if (isOne) {
      const o = await sendOne(payload);
      if (!o.ok) console.error("[ses-shim] send failed:", o.message);
      await logEmails([logRow(payload, o)], FN, origFetch);
      return o.ok ? reply(200, { id: o.id }) : reply(o.status, errBody(o));
    }

    const items: any[] = Array.isArray(payload) ? payload : [];
    const results: One[] = [];
    for (const e of items) results.push(await sendOne(e));
    await logEmails(items.map((e, i) => logRow(e, results[i])), FN, origFetch);
    const failed = results.filter((r) => !r.ok);
    if (failed.length) console.error(`[ses-shim] batch: ${failed.length}/${results.length} failed, first:`, failed[0].message);
    if (items.length && failed.length === items.length) return reply(failed[0].status, errBody(failed[0]));
    return reply(200, { data: results.map((r) => ({ id: r.id })) });
  };
  console.log(`[ses-shim] on: Resend email calls go to Amazon SES (${REGION})`);
}

export {};
