// email-log — keeps a copy of every email CastSlate sends through Amazon SES (2026-12-12).
//
// Amazon SES has no per-email history like Resend's "Emails" page, so we keep our own:
// one row per email in public.email_log (who, subject, when, full HTML gzipped), and
// ses-events fills in Delivered / Opened / Clicked / Bounced / Complained as SES reports
// them. The admin "Emails" page reads it. Bodies are trimmed after 30 days by cron.
//
// Logging must never stop or slow a send: every error is caught, and the insert gives
// up after 5 seconds.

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
    const res = await fetchImpl(`${SB_URL}/rest/v1/email_log?on_conflict=message_id`, {
      method: "POST",
      headers: {
        apikey: SB_KEY,
        Authorization: `Bearer ${SB_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal,resolution=ignore-duplicates",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.error("[email-log] insert failed", res.status, (await res.text()).slice(0, 300));
  } catch (e) {
    console.error("[email-log] error", String(e));
  }
}

// Resend-style tags ([{name,value}] or {name:value}) → plain object.
export function tagObj(t: any): Record<string, string> | null {
  const arr = Array.isArray(t) ? t : t && typeof t === "object" ? Object.entries(t).map(([name, value]) => ({ name, value })) : [];
  const o: Record<string, string> = {};
  for (const x of arr) if (x?.name && x?.value != null) o[String(x.name)] = String(x.value);
  return Object.keys(o).length ? o : null;
}
