// notify-admin-booking — Supabase Edge Function
// Emails EVERY admin / super_admin when a talent submits a class booking request.
// Called from the submit_class_booking_request RPC (via pg_net) so the site owner
// is guaranteed an email, not just the in-app bell notification.
//
// Recipients are always the site's own admins (looked up server-side), so the
// blast radius of an unauthenticated call is limited to the owner's own inbox.
// If ADMIN_ALERT_SECRET is set, a matching x-admin-alert-secret header is required.

import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL         = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const RESEND_API_KEY       = Deno.env.get("RESEND_API_KEY");
const FROM_EMAIL           = Deno.env.get("NOTIFY_FROM_EMAIL") ?? "CastSlate <notifications@castslate.com>";
const CONTACT_EMAIL        = Deno.env.get("CONTACT_EMAIL") ?? "team@castslate.com";
const APP_URL              = (Deno.env.get("APP_URL") ?? "https://www.castslate.com").replace(/\/$/, "");
const ADMIN_ALERT_SECRET   = Deno.env.get("ADMIN_ALERT_SECRET");

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-alert-secret",
};

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function adminBookingRequestHtml(talentName: string, classTitle: string, slotLabel?: string, note?: string): string {
  const when = slotLabel ? `<p style="margin:6px 0;color:#334155;font-size:15px;"><strong>Requested time:</strong> ${esc(slotLabel)}</p>` : "";
  const noteRow = note ? `<p style="margin:6px 0;color:#334155;font-size:15px;"><strong>Their note:</strong> ${esc(note)}</p>` : "";
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:560px;margin:0 auto;padding:28px 24px;background:#ffffff;">
    <div style="background:#0f172a;border-radius:14px 14px 0 0;padding:18px 24px;">
      <span style="display:inline-block;background:#14b8a6;color:#062e2a;font-weight:700;font-size:12px;letter-spacing:.4px;padding:5px 11px;border-radius:999px;">NEW BOOKING REQUEST</span>
    </div>
    <div style="border:1px solid #e2e8f0;border-top:0;border-radius:0 0 14px 14px;padding:24px;">
      <h1 style="margin:0 0 12px;font-size:20px;color:#0f172a;">${esc(talentName)} wants to book a class</h1>
      <p style="margin:6px 0;color:#334155;font-size:15px;"><strong>Class:</strong> ${esc(classTitle)}</p>
      ${when}
      ${noteRow}
      <a href="${APP_URL}/admin" style="display:inline-block;margin-top:18px;background:#14b8a6;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:10px;">Review in admin &rarr;</a>
      <p style="margin:18px 0 0;color:#64748b;font-size:13px;">Approve or decline it from your admin dashboard. Approving lets the talent pay to confirm the booking.</p>
    </div>
  </div>`;
}

async function sendResend(to: string, subject: string, html: string): Promise<{ ok: boolean; err: string | null }> {
  if (!RESEND_API_KEY) return { ok: false, err: "RESEND_API_KEY not set" };
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: FROM_EMAIL, to: [to], reply_to: CONTACT_EMAIL, subject, html }),
  });
  if (r.ok) return { ok: true, err: null };
  return { ok: false, err: await r.text() };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

  // Optional shared-secret gate (only enforced if the env var is configured).
  if (ADMIN_ALERT_SECRET && req.headers.get("x-admin-alert-secret") !== ADMIN_ALERT_SECRET) {
    return json({ error: "Unauthorized" }, 401);
  }

  let body: { talent_name?: string; class_title?: string; slot_label?: string; note?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  const talentName = (body.talent_name ?? "").trim() || "A talent";
  const classTitle = (body.class_title ?? "").trim() || "a class";
  const slotLabel  = (body.slot_label ?? "").trim() || undefined;
  const note       = (body.note ?? "").trim() || undefined;

  if (!RESEND_API_KEY) {
    console.warn("[notify-admin-booking] RESEND_API_KEY not configured — cannot send");
    return json({ ok: true, results: "skipped:EMAIL_NOT_CONFIGURED" });
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  const { data: admins, error: adminErr } = await supabase
    .from("profiles")
    .select("id, display_name")
    .in("user_type", ["admin", "super_admin"]);

  if (adminErr || !admins || admins.length === 0) {
    console.error("[notify-admin-booking] no admins found:", adminErr);
    return json({ ok: false, error: "No admins found" }, 500);
  }

  const subject = `\u{1F3AC} New class booking request — ${talentName}`;
  const html = adminBookingRequestHtml(talentName, classTitle, slotLabel, note);

  const results: Record<string, string> = {};
  for (const a of admins) {
    try {
      const { data: authData, error: authErr } = await supabase.auth.admin.getUserById(a.id);
      const toEmail = authData?.user?.email;
      if (authErr || !toEmail) { results[a.id] = "error:no_email"; continue; }
      const sent = await sendResend(toEmail, subject, html);
      results[a.id] = sent.ok ? "sent" : `error:${sent.err}`;
      if (!sent.ok) console.error(`[notify-admin-booking] send failed for ${toEmail}:`, sent.err);
    } catch (e) {
      results[a.id] = `error:${String(e)}`;
      console.error("[notify-admin-booking] loop error:", e);
    }
  }

  return json({ ok: true, results });
});
