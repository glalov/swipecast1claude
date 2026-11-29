// custom-domain — Premium members show their public page at their own domain (2026-11-29).
//
// Member actions (signed-in, Bearer token):
//   status  → their row (or null)
//   connect → { domain }  adds www.<domain> + <domain> (redirect → www) to the Vercel project
//   check   → re-checks DNS/verification with Vercel and updates status
//   remove  → takes both hostnames off the Vercel project and deletes the row
// Cron action (body.secret = app_secrets.custom_domain_cron_secret):
//   sweep   → re-checks pending/live domains, pauses lapsed members, removes
//             domains paused for 30+ days.
//
// Needs the VERCEL_TOKEN function secret (a Vercel access token for the team).
// Without it every member action answers { error: "not_configured" }.
// The site looks domains up through public.member_site_for_host (SQL), not here.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const VERCEL_TOKEN = Deno.env.get("VERCEL_TOKEN") ?? "";
const VERCEL_PROJECT = Deno.env.get("VERCEL_PROJECT_ID") ?? "prj_e9HLILX1vRdXf8XprSDDjWYFRIFe"; // swipecast1claude
const VERCEL_TEAM = Deno.env.get("VERCEL_TEAM_ID") ?? "team_LCFvh9Rnd1i5FUE2X7yPiBqd";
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
const RESERVED = /(^|\.)(castslate\.com|vercel\.app|vercel\.com|supabase\.co|localhost)$/;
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

// ── Vercel API ───────────────────────────────────────────────────────────────
async function vc(method: string, path: string, body?: unknown) {
  const sep = path.includes("?") ? "&" : "?";
  const r = await fetch(`https://api.vercel.com${path}${sep}teamId=${VERCEL_TEAM}`, {
    method,
    headers: { Authorization: `Bearer ${VERCEL_TOKEN}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data: any = null;
  try { data = await r.json(); } catch (_) { /* empty body */ }
  return { ok: r.ok, status: r.status, data };
}
const projDomain = (name: string) => `/v9/projects/${VERCEL_PROJECT}/domains/${encodeURIComponent(name)}`;

async function addToVercel(domain: string) {
  const www = `www.${domain}`;
  const a = await vc("POST", `/v10/projects/${VERCEL_PROJECT}/domains`, { name: www });
  if (!a.ok && a.data?.error?.code !== "domain_already_in_project" && a.status !== 409) {
    return { ok: false, message: a.data?.error?.message || `Vercel said ${a.status}` };
  }
  const b = await vc("POST", `/v10/projects/${VERCEL_PROJECT}/domains`, { name: domain, redirect: www, redirectStatusCode: 308 });
  if (!b.ok && b.data?.error?.code !== "domain_already_in_project" && b.status !== 409) {
    await vc("DELETE", projDomain(www));
    return { ok: false, message: b.data?.error?.message || `Vercel said ${b.status}` };
  }
  return { ok: true };
}
async function removeFromVercel(domain: string) {
  await vc("DELETE", projDomain(domain));
  await vc("DELETE", projDomain(`www.${domain}`));
}

// Records the member must add, plus Vercel's ownership TXT records when it asks for them.
async function inspect(domain: string) {
  const www = `www.${domain}`;
  const records: { type: string; name: string; value: string; ok?: boolean }[] = [];
  let cname = "cname.vercel-dns.com";
  let ipv4 = "76.76.21.21";
  const cfgW = await vc("GET", `/v6/domains/${encodeURIComponent(www)}/config`);
  const cfgA = await vc("GET", `/v6/domains/${encodeURIComponent(domain)}/config`);
  try {
    const rc = cfgW.data?.recommendedCNAME;
    if (Array.isArray(rc) && rc.length) cname = String(rc.sort((x: any, y: any) => (x.rank ?? 0) - (y.rank ?? 0))[0].value).replace(/\.$/, "");
    const ri = cfgA.data?.recommendedIPv4;
    if (Array.isArray(ri) && ri.length) {
      const v = ri.sort((x: any, y: any) => (x.rank ?? 0) - (y.rank ?? 0))[0].value;
      ipv4 = Array.isArray(v) ? String(v[0]) : String(v);
    }
  } catch (_) { /* keep defaults */ }
  records.push({ type: "CNAME", name: "www", value: cname });
  records.push({ type: "A", name: "@", value: ipv4 });

  let verified = true;
  for (const name of [www, domain]) {
    let pd = await vc("GET", projDomain(name));
    if (pd.ok && pd.data && pd.data.verified === false) {
      const v = await vc("POST", `${projDomain(name)}/verify`);
      if (v.ok && v.data) pd = v;
    }
    if (pd.ok && pd.data && pd.data.verified === false) {
      verified = false;
      for (const ch of pd.data.verification || []) {
        if (ch?.type && ch?.domain && ch?.value) {
          const host = String(ch.domain).replace(new RegExp(`\\.?${domain.replace(/\./g, "\\.")}$`), "") || "@";
          if (!records.some((r) => r.type === ch.type && r.name === host && r.value === ch.value)) {
            records.push({ type: String(ch.type), name: host, value: String(ch.value) });
          }
        }
      }
    }
  }
  const wwwOk = !!(cfgW.ok && cfgW.data && cfgW.data.misconfigured === false);
  const apexOk = !!(cfgA.ok && cfgA.data && cfgA.data.misconfigured === false);
  // Per-record state so the card can say "1 of 2 settings found".
  for (const r of records) {
    if (r.type === "CNAME" && r.name === "www") r.ok = wwwOk;
    else if (r.type === "A" && r.name === "@") r.ok = apexOk;
    else r.ok = verified;
  }
  let problem: string | null = null;
  if (!verified) problem = "Vercel needs the TXT record to confirm you own this domain.";
  else if (!wwwOk) problem = `www.${domain} doesn't point to CastSlate yet.`;
  else if (!apexOk) problem = `${domain} (without www) doesn't point to CastSlate yet.`;
  return { records, live: verified && wwwOk, apexOk, problem };
}

async function refresh(row: any) {
  const r = await inspect(row.domain);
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
    if (!VERCEL_TOKEN) return json({ error: "not_configured" }, 503);
    const { data: rows } = await sb.from("profile_domains").select("*");
    // Health check: can the token read the project? (reported in the cron response)
    const ping = await vc("GET", `/v9/projects/${VERCEL_PROJECT}`);
    const out = { vercel: ping.ok ? "ok" : `error ${ping.status}: ${ping.data?.error?.message || ""}`, checked: 0, paused: 0, resumed: 0, removed: 0 };
    for (const row of rows || []) {
      const { premium } = await isPremium(row.user_id);
      const now = Date.now();
      if (!premium) {
        if (row.status !== "paused") {
          await sb.from("profile_domains").update({ status: "paused", paused_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("user_id", row.user_id);
          out.paused++;
        } else if (row.paused_at && now - new Date(row.paused_at).getTime() > PAUSE_DAYS * 86400000) {
          await removeFromVercel(row.domain);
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
  if (action === "status") return json({ domain: row ?? null, configured: !!VERCEL_TOKEN });
  if (!VERCEL_TOKEN) return json({ error: "not_configured" }, 503);

  if (action === "remove") {
    if (row) { await removeFromVercel(row.domain); await sb.from("profile_domains").delete().eq("user_id", uid); }
    return json({ domain: null });
  }

  const me = await isPremium(uid);
  if (!me.talent) return json({ error: "Custom domains are for actor pages." }, 403);
  if (!me.premium) return json({ error: "Your own domain is included with Premium." }, 403);
  if (!me.slug) return json({ error: "Your public page isn't set up yet. Add a headshot first." }, 400);

  if (action === "check") {
    if (!row) return json({ domain: null });
    const fresh = await refresh(row);
    return json({ domain: fresh });
  }

  if (action === "connect") {
    const domain = normDomain(body.domain);
    if (!domain) return json({ error: "That doesn't look like a domain. Type it like yourname.com" }, 400);
    const { data: taken } = await sb.from("profile_domains").select("user_id").eq("domain", domain).maybeSingle();
    if (taken && taken.user_id !== uid) return json({ error: "That domain is already connected to another CastSlate page." }, 409);
    if (row && row.domain !== domain) await removeFromVercel(row.domain);
    if (!row || row.domain !== domain) {
      const added = await addToVercel(domain);
      if (!added.ok) return json({ error: `We couldn't add ${domain}: ${added.message}` }, 400);
    }
    const now = new Date().toISOString();
    const { error } = await sb.from("profile_domains").upsert({
      user_id: uid, domain, status: "pending", last_error: null, dns: [], created_at: row && row.domain === domain ? row.created_at : now,
      updated_at: now, live_at: null, paused_at: null,
    }, { onConflict: "user_id" });
    if (error) { await removeFromVercel(domain); return json({ error: error.message }, 400); }
    const fresh = await refresh({ user_id: uid, domain, live_at: null });
    return json({ domain: fresh });
  }

  return json({ error: "Unknown action" }, 400);
});
