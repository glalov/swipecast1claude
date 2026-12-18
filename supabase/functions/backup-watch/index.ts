// backup-watch — emails the owner when the database backup has stopped working (2026-12-18).
//
// Why: since 2026-12-18 Supabase is on the Free plan, which keeps no restorable backups. The
// GitHub workflow "Weekly backup" (.github/workflows/weekly-backup.yml) is the only copy. A failed
// run opens a GitHub issue, but if GitHub never starts the job at all (it has been skipping timed
// runs on this repo), nothing would ever say so. This runs from Supabase's own pg_cron, which is
// reliable, and reads the workflow's run history from GitHub's public API (the repo is public, so
// no key is needed).
//
// Emails when EITHER:
//   - the newest finished backup run failed, or
//   - no backup run has succeeded in the last MAX_DAYS days.
// At most one email per 20 hours, so it repeats each morning until the backup is fixed.
// If GitHub can't be reached it sends nothing and returns 502 (visible in cron.job_run_details).
//
// pg_cron 13:10 UTC (8:10am ET): POST { secret }  — verify_jwt=false, gated by app_secrets.checkin_cron_secret.
// { secret, dry_run: true } returns what it found without emailing.
// Secrets: RESEND_API_KEY (calls go to SES via ses-shim), NOTIFY_FROM_EMAIL; owner = REPORT_TO_EMAIL / CONTACT_TO_EMAIL.
import { createClient } from "npm:@supabase/supabase-js@2";
import { claimSends, releaseSends } from "../_shared/send-guard.ts";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const FROM_EMAIL = Deno.env.get("NOTIFY_FROM_EMAIL") ?? "CastSlate <notifications@castslate.com>";
const TO_EMAIL = Deno.env.get("REPORT_TO_EMAIL") ?? Deno.env.get("CONTACT_TO_EMAIL") ?? "team@castslate.com";
const REPO = "glalov/swipecast1claude";
const WORKFLOW = "weekly-backup.yml";
const MAX_DAYS = 8;
const FAILED = new Set(["failure", "timed_out", "startup_failure", "cancelled"]);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const day = (iso: string | null) => (iso ? new Date(iso).toUTCString().slice(0, 16) : "never");

async function runs(query: string) {
  const url = `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/runs?${query}`;
  for (let i = 0; i < 2; i++) {
    const r = await fetch(url, { headers: { Accept: "application/vnd.github+json", "User-Agent": "castslate-backup-watch" } });
    if (r.ok) return (await r.json())?.workflow_runs ?? [];
    await new Promise((res) => setTimeout(res, 2000));
  }
  return null;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let body: any = {};
  try { body = await req.json(); } catch (_) { return json({ error: "Bad request" }, 400); }

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: sec } = await admin.from("app_secrets").select("value").eq("key", "checkin_cron_secret").maybeSingle();
  if (!sec?.value || body?.secret !== sec.value) return json({ error: "Unauthorized" }, 401);

  const finished = await runs("status=completed&per_page=10");
  const good = await runs("status=success&per_page=1");
  if (finished === null || good === null) return json({ error: "GitHub not reachable" }, 502);

  const latest = finished[0] ?? null;
  const lastGood = good[0] ?? null;
  const goodAt: string | null = lastGood?.updated_at ?? lastGood?.created_at ?? null;
  const goodAgeDays = goodAt ? (Date.now() - new Date(goodAt).getTime()) / 86400000 : Infinity;
  const latestFailed = !!latest && FAILED.has(latest.conclusion);
  const stale = goodAgeDays > MAX_DAYS;
  const alarm = latestFailed || stale;
  const found = {
    latest_run: latest ? { conclusion: latest.conclusion, at: latest.created_at, url: latest.html_url } : null,
    last_good_at: goodAt,
    last_good_age_days: Number.isFinite(goodAgeDays) ? Math.round(goodAgeDays * 10) / 10 : null,
    alarm,
  };
  if (body?.dry_run === true) return json({ ok: true, dry_run: true, ...found });
  if (!alarm) return json({ ok: true, ...found });

  const today = new Date().toISOString().slice(0, 10);
  const claimed = await claimSends(admin, "db_backup_alert", [TO_EMAIL], "20 hours", today);
  if (claimed === null) return json({ error: "send guard unavailable" }, 503);
  if (!claimed.has(TO_EMAIL.toLowerCase())) return json({ ok: true, skipped: "already_alerted_today", ...found });
  if (!RESEND_API_KEY) { await releaseSends(admin, "db_backup_alert", [TO_EMAIL], today); return json({ error: "Email not configured" }, 503); }

  const why = latestFailed
    ? `The latest database backup run failed on ${day(latest.created_at)}.`
    : `No database backup has succeeded since ${day(goodAt)}.`;
  const link = latestFailed ? latest.html_url : `https://github.com/${REPO}/actions/workflows/${WORKFLOW}`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;background:#F7F5F0;padding:28px 16px">
  <div style="max-width:560px;margin:0 auto;background:#FFFDF8;border:1px solid #E4DCCB;border-radius:12px;padding:26px 28px;color:#241F19">
    <div style="font-size:12px;letter-spacing:.18em;text-transform:uppercase;color:#9A3B2C;font-weight:700;margin-bottom:8px">Database backup</div>
    <h1 style="margin:0 0 14px;font-size:20px">${why}</h1>
    <p style="font-size:14px;line-height:1.6;margin:0 0 12px">Supabase's Free plan keeps no backups of its own, so this weekly copy (to Cloudflare R2 and Amazon S3) is the only way back from a mistake in the database. Last good backup: <b>${day(goodAt)}</b>.</p>
    <p style="font-size:14px;line-height:1.6;margin:0 0 18px">To fix it, open the run on GitHub and start "Weekly backup" again with Run workflow, or ask Claude to look at it. This email repeats each morning until a backup succeeds.</p>
    <a href="${link}" style="display:inline-block;background:#33826A;color:#fff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 20px;border-radius:9px">Open the backup on GitHub</a>
  </div></div>`;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: FROM_EMAIL, to: [TO_EMAIL], subject: `CastSlate database backup needs attention: ${latestFailed ? "last run failed" : "none in " + MAX_DAYS + "+ days"}`, html }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out?.id) {
    await releaseSends(admin, "db_backup_alert", [TO_EMAIL], today);
    console.error("[backup-watch] send failed:", res.status, JSON.stringify(out));
    return json({ error: "send failed", status: res.status }, 502);
  }
  return json({ ok: true, emailed: true, id: out.id, ...found });
});
