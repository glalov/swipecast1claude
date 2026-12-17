// custom-domain — Premium members show their public page at their own domain (2026-11-29).
// Rebuilt on Cloudflare for SaaS on 2026-12-17 (was the Vercel API); the site left Vercel on 2026-12-15.
//
// Member actions (signed-in, Bearer token):
//   status  → their row (or null)
//   connect → { domain }  adds www.<domain> as a Cloudflare custom hostname on castslate.com
//   check   → re-checks the custom hostname and the bare-domain forward, updates status
//   remove  → deletes the custom hostname and the row
// Cron action (body.secret = app_secrets.custom_domain_cron_secret):
//   sweep   → re-checks pending/live domains, pauses lapsed members, removes
//             domains paused for 30+ days.
//
// The member adds two things at their registrar:
//   1. CNAME  www → customers.castslate.com (CF_CNAME_TARGET). Cloudflare checks it and issues the
//      certificate by itself (HTTP validation), so no TXT records are needed.
//   2. A forward of <domain> (no www) to https://www.<domain>. Cloudflare for SaaS can't serve a bare
//      domain outside Enterprise, so the registrar's own forwarding does it. Optional: the site is
//      "live" once www works, as before.
//
// Needs function secrets CLOUDFLARE_API_TOKEN (zone castslate.com: "SSL and Certificates: Edit") and
// CLOUDFLARE_ZONE_ID. Without them every member action answers { error: "not_configured" } and the
// app hides the card. One-time Cloudflare setup: worker/README.txt, "Member domains".
// The site looks domains up through public.member_site_for_host (SQL), not here.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const CF_TOKEN = Deno.env.get("CLOUDFLARE_API_TOKEN") ?? "";
const CF_ZONE = Deno.env.get("CLOUDFLARE_ZONE_ID") ?? "";
const CNAME_TARGET = Deno.env.get("CF_CNAME_TARGET") ?? "customers.castslate.com";
const CONFIGURED = !!(CF_TOKEN && CF_ZONE);
const PAUSE_DAYS = 30;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

// ── Domain validation ────────────────────────────────────────────────────────
const RESERVED = /(^|\.)(castslate\.com|vercel\.app|vercel\.com|workers\.dev|supabase\.co|localhost)$/;
function normDomain(input: unknown): string | null {
  let d = String(input ?? "").trim().toLowerCase();
  d = d.replace(/^[a-z]+:\/\//, "").split("/")[0].split("?")[0].split("#")[0].replace(/:\d+$/, "").replace(/\.$/, "");
  d = d.replace(/^www\./, "");
  if (d.length < 4 || d.length > 120) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d)) return null;
  if (!/\.[a-z]{2,}$/.test(d)) return null;          // needs a real TLD, not an IP
  if (RESERVED.test(d)) return null;
  return d;
}

// ── Cloudflare API (custom hostnames on the castslate.com zone) ──────────────
async function cf(method: string, path: string, body?: unknown) {
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/zones/${CF_ZONE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${CF_TOKEN}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data: any = null;
    try { data = await r.json(); } catch (_) { /* empty body */ }
    const message = data?.errors?.[0]?.message || `Cloudflare said ${r.status}`;
    return { ok: r.ok && data?.success !== false, status: r.status, data, message };
  } catch (e) {
    return { ok: false, status: 0, data: null, message: String((e as Error)?.message || e) };
  }
}
const SSL = { method: "http", type: "dv", settings: { min_tls_version: "1.2" } };

async function findHostname(hostname: string) {
  const r = await cf("GET", `/custom_hostnames?hostname=${encodeURIComponent(hostname)}`);
  if (!r.ok) return { ok: false, ch: null, message: r.message };
  const ch = (r.data?.result || []).find((x: any) => String(x?.hostname || "").toLowerCase() === hostname) || null;
  return { ok: true, ch, message: "" };
}

async function addToCloudflare(domain: string) {
  const www = `www.${domain}`;
  // Already there (a retry, or removed and added back): nothing to add.
  const f = await findHostname(www);
  if (f.ok && f.ch) return { ok: true };
  const a = await cf("POST", `/custom_hostnames`, { hostname: www, ssl: SSL });
  if (a.ok) return { ok: true };
  return { ok: false, message: a.message };
}
async function removeFromCloudflare(domain: string) {
  const f = await findHostname(`www.${domain}`);
  if (f.ok && f.ch?.id) await cf("DELETE", `/custom_hostnames/${f.ch.id}`);
}

// Does <domain> (no www) send visitors to https://www.<domain>? Read-only, short timeout.
async function apexForwards(domain: string) {
  for (const scheme of ["https", "http"]) {
    try {
      const r = await fetch(`${scheme}://${domain}/`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      const loc = r.headers.get("location") || "";
      if (r.status >= 300 && r.status < 400 && loc) {
        const h = new URL(loc, `${scheme}://${domain}/`).hostname.toLowerCase();
        if (h === `www.${domain}`) return true;
      }
    } catch (_) { /* not set up yet, or no certificate on the bare domain: try the next */ }
  }
  return false;
}

// The two settings the member adds, with what's found so far. "live" needs www only.
async function inspect(domain: string, retrigger = false) {
  const www = `www.${domain}`;
  const f = await findHostname(www);
  let ch = f.ch;
  if (f.ok && !ch) {
    // Lost on Cloudflare's side (or the zone changed): add it back.
    const a = await cf("POST", `/custom_hostnames`, { hostname: www, ssl: SSL });
    if (a.ok) ch = a.data?.result || null;
  } else if (retrigger && ch?.id && ch.ssl?.status && ch.ssl.status !== "active") {
    // Member pressed "Check now": ask Cloudflare to look again instead of waiting for its next try.
    const p = await cf("PATCH", `/custom_hostnames/${ch.id}`, { ssl: SSL });
    if (p.ok && p.data?.result) ch = p.data.result;
  }
  const hostOk = ch?.status === "active";
  const sslOk = ch?.ssl?.status === "active";
  const apexOk = await apexForwards(domain);
  const records = [
    { type: "CNAME", name: "www", value: CNAME_TARGET, ok: hostOk },
    { type: "FORWARD", name: "@", value: `https://${www}`, ok: apexOk },
  ];
  let problem: string | null = null;
  if (!f.ok) problem = "We couldn't check right now. We'll try again shortly.";
  else if (!hostOk) problem = `www.${domain} doesn't point to CastSlate yet.`;
  else if (!sslOk) problem = `www.${domain} is connected. Its security certificate is still being issued, usually within minutes.`;
  else if (!apexOk) problem = `${domain} (without www) doesn't forward to www.${domain} yet.`;
  return { records, live: hostOk && sslOk, apexOk, problem };
}

async function refresh(row: any, retrigger = false) {
  const r = await inspect(row.domain, retrigger);
  const now = new Date().toISOString();
  const status = r.live ? "live" : "pending";
  const patch: Record<string, unknown> = {
    status, dns: r.records, last_error: r.live ? (r.apexOk ? null : r.problem) : r.problem,
    last_checked_at: now, updated_at: now,
  };
  if (r.live && !row.live_at) patch.live_at = now;
  const { data } = await sb.from("profile_domains").update(patch).eq("user_id", row.user_id).select().maybeSingle();
  return data;
}

async function isPremium(uid: string) {
  const { data } = await sb.from("profiles").select("membership_status,user_type,public_slug").eq("id", uid).maybeSingle();
  return { premium: data?.membership_status === "active", talent: data?.user_type === "talent", slug: data?.public_slug || null };
}

// ── Handler ──────────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: any = {};
  try { body = await req.json(); } catch (_) { /* empty */ }
  const action = String(body.action || "status");

  // Cron sweep
  if (action === "sweep") {
    const { data: s } = await sb.from("app_secrets").select("value").eq("key", "custom_domain_cron_secret").maybeSingle();
    if (!s?.value || body.secret !== s.value) return json({ error: "Unauthorized" }, 401);
    if (!CONFIGURED) return json({ error: "not_configured" }, 503);
    const { data: rows } = await sb.from("profile_domains").select("*");
    // Health check: can the token read custom hostnames? (reported in the cron response)
    const ping = await cf("GET", `/custom_hostnames?per_page=1`);
    const out = { cloudflare: ping.ok ? "ok" : `error ${ping.status}: ${ping.message}`, checked: 0, paused: 0, resumed: 0, removed: 0 };
    for (const row of rows || []) {
      const { premium } = await isPremium(row.user_id);
      const now = Date.now();
      if (!premium) {
        if (row.status !== "paused") {
          await sb.from("profile_domains").update({ status: "paused", paused_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("user_id", row.user_id);
          out.paused++;
        } else if (row.paused_at && now - new Date(row.paused_at).getTime() > PAUSE_DAYS * 86400000) {
          await removeFromCloudflare(row.domain);
          await sb.from("profile_domains").delete().eq("user_id", row.user_id);
          out.removed++;
        }
        continue;
      }
      if (row.status === "paused") {
        await sb.from("profile_domains").update({ status: "pending", paused_at: null }).eq("user_id", row.user_id);
        out.resumed++;
      }
      await refresh({ ...row, status: "pending" });
      out.checked++;
    }
    return json(out);
  }

  // Member actions
  const authz = req.headers.get("Authorization") || "";
  if (!authz.startsWith("Bearer ")) return json({ error: "Sign in first." }, 401);
  const { data: u } = await sb.auth.getUser(authz.slice(7));
  const uid = u?.user?.id;
  if (!uid) return json({ error: "Sign in first." }, 401);

  const { data: row } = await sb.from("profile_domains").select("*").eq("user_id", uid).maybeSingle();
  if (action === "status") return json({ domain: row ?? null, configured: CONFIGURED });
  if (!CONFIGURED) return json({ error: "not_configured" }, 503);

  if (action === "remove") {
    if (row) { await removeFromCloudflare(row.domain); await sb.from("profile_domains").delete().eq("user_id", uid); }
    return json({ domain: null });
  }

  const me = await isPremium(uid);
  if (!me.talent) return json({ error: "Custom domains are for actor pages." }, 403);
  if (!me.premium) return json({ error: "Your own domain is included with Premium." }, 403);
  if (!me.slug) return json({ error: "Your public page isn't set up yet. Add a headshot first." }, 400);

  if (action === "check") {
    if (!row) return json({ domain: null });
    const fresh = await refresh(row, true);
    return json({ domain: fresh });
  }

  if (action === "connect") {
    const domain = normDomain(body.domain);
    if (!domain) return json({ error: "That doesn't look like a domain. Type it like yourname.com" }, 400);
    const { data: taken } = await sb.from("profile_domains").select("user_id").eq("domain", domain).maybeSingle();
    if (taken && taken.user_id !== uid) return json({ error: "That domain is already connected to another CastSlate page." }, 409);
    if (row && row.domain !== domain) await removeFromCloudflare(row.domain);
    if (!row || row.domain !== domain) {
      const added = await addToCloudflare(domain);
      if (!added.ok) return json({ error: `We couldn't add ${domain}: ${added.message}` }, 400);
    }
    const now = new Date().toISOString();
    const { error } = await sb.from("profile_domains").upsert({
      user_id: uid, domain, status: "pending", last_error: null, dns: [], created_at: row && row.domain === domain ? row.created_at : now,
      updated_at: now, live_at: null, paused_at: null,
    }, { onConflict: "user_id" });
    if (error) { await removeFromCloudflare(domain); return json({ error: error.message }, 400); }
    const fresh = await refresh({ user_id: uid, domain, live_at: null });
    return json({ domain: fresh });
  }

  return json({ error: "Unknown action" }, 400);
});
