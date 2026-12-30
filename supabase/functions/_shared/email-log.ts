// email-log — keeps a copy of every email CastSlate sends through Amazon SES (2026-12-12).
//
// Amazon SES has no per-email history like Resend's "Emails" page, so we keep our own:
// one row per email in public.email_log (who, subject, when, full HTML gzipped), and
// ses-events fills in Delivered / Opened / Clicked / Bounced / Complained as SES reports
// them. The admin "Emails" page reads it. Bodies are trimmed after 30 days by cron.
//
// Logging must never stop or slow a send: every error is caught, and the first insert
// gives up after 5 seconds. If it fails (2026-12-21: a busy database lost 243 copies),
// the save is tried again in the background after 5, 15 and 30 seconds, in small groups.
// Retries only save the copy; they never send anything. A copy that did get in the
// first time is not doubled: message_id is unique and duplicates are ignored.

// deno-lint-ignore-file no-explicit-any
const SB_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

export interface LogRow {
  message_id: string | null;
  to: string;
  from?: string;
  subject?: string;
  html?: string;
  text?: string;
  tags?: Record<string, string> | null;
  kind?: string | null;
  error?: string | null;
}

async function gzipB64(s: string): Promise<string> {
  const stream = new Blob([s]).stream().pipeThrough(new CompressionStream("gzip"));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function logEmails(rows: LogRow[], fn: string | null, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!rows.length || !SB_URL || !SB_KEY) return;
  try {
    const body = [];
    for (const r of rows) {
      let html_gz: string | null = null;
      try { html_gz = r.html ? await gzipB64(r.html) : null; } catch { /* keep null */ }
      body.push({
        message_id: r.message_id,
        fn: fn || null,
        kind: r.kind || r.tags?.campaign || fn || null,
        to_email: String(r.to ?? "").toLowerCase().slice(0, 320),
        from_email: r.from ?? null,
        subject: (r.subject ?? "").slice(0, 998),
        tags: r.tags && Object.keys(r.tags).length ? r.tags : null,
        status: r.message_id ? "sent" : "failed",
        html_gz,
        text_body: r.text ? r.text.slice(0, 100000) : null,
        html_bytes: r.html ? r.html.length : 0,
        error: r.error ? String(r.error).slice(0, 2000) : null,
      });
    }
    if (await insertRows(body, fetchImpl, 5000) !== "retry") return;
    const later = retryRows(body, fetchImpl);
    // Keeps the function alive for the retries without making the sender wait for them.
    try { (globalThis as any).EdgeRuntime?.waitUntil?.(later); } catch { /* runs anyway while the function is up */ }
  } catch (e) {
    console.error("[email-log] error", String(e));
  }
}

// "ok" = saved, "bad" = the database refused it (trying again would not help), "retry" = busy or timed out.
async function insertRows(rows: any[], fetchImpl: typeof fetch, timeoutMs: number): Promise<"ok" | "bad" | "retry"> {
  try {
    const res = await fetchImpl(`${SB_URL}/rest/v1/email_log?on_conflict=message_id`, {
      method: "POST",
      headers: {
        apikey: SB_KEY,
        Authorization: `Bearer ${SB_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal,resolution=ignore-duplicates",
      },
      body: JSON.stringify(rows),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const txt = res.ok ? "" : (await res.text()).slice(0, 300);
    if (res.ok) return "ok";
    console.error("[email-log] insert failed", res.status, txt);
    return res.status >= 500 || res.status === 429 || res.status === 408 ? "retry" : "bad";
  } catch (e) {
    console.error("[email-log] error", String(e));
    return "retry";
  }
}

export const RETRY_WAITS_MS = [5000, 15000, 30000];
const RETRY_GROUP = 20;

async function retryRows(rows: any[], fetchImpl: typeof fetch): Promise<void> {
  let left = rows;
  for (const wait of RETRY_WAITS_MS) {
    await new Promise((r) => setTimeout(r, wait));
    const still: any[] = [];
    for (let i = 0; i < left.length; i += RETRY_GROUP) {
      const group = left.slice(i, i + RETRY_GROUP);
      if (await insertRows(group, fetchImpl, 10000) === "retry") {
        // Still busy: leave the rest for the next round instead of piling on.
        still.push(...left.slice(i));
        break;
      }
    }
    left = still;
    if (!left.length) { console.log(`[email-log] retry finished for ${rows.length} email(s)`); return; }
  }
  console.error(`[email-log] gave up: ${left.length} email cop${left.length === 1 ? "y" : "ies"} not saved`);
}

// Resend-style tags ([{name,value}] or {name:value}) → plain object.
export function tagObj(t: any): Record<string, string> | null {
  const arr = Array.isArray(t) ? t : t && typeof t === "object" ? Object.entries(t).map(([name, value]) => ({ name, value })) : [];
  const o: Record<string, string> = {};
  for (const x of arr) if (x?.name && x?.value != null) o[String(x.name)] = String(x.value);
  return Object.keys(o).length ? o : null;
}
