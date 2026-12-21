// track-view — Supabase Edge Function
// Public, lightweight pageview beacon. Called by the SPA on each route change.
// Inserts one row into page_views. No auth (it's a public analytics beacon);
// basic length caps guard against abuse.
// 2026-12-16: on www.castslate.com the beacon goes through the Cloudflare Worker (/api/tv), which
// adds the visit's approximate country / state / city from Cloudflare. No IP address is stored.

import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL         = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const cap = (s: unknown, n: number) => (typeof s === "string" && s.trim() ? s.trim().slice(0, n) : null);

// Skip bots, crawlers, headless tools, and previewers so counts reflect real people.
const BOT_RE = /bot|crawl|spider|slurp|dataprovider|headless|phantom|puppeteer|playwright|lighthouse|python|curl|wget|httpclient|java\/|go-http|facebookexternalhit|embedly|bingpreview|ahrefs|semrush|mj12|dotbot|petalbot|yandex|baidu|duckduck|applebot|whatsapp|telegrambot|discordbot|preview|scan|monitor|uptime/i;

// Only real people (owner 2026-12-21): Claude's own browser, and local copies of the site (which ping
// this function directly from localhost), are never recorded.
const TEST_UA_RE = / (Claude|Electron)\//;
const LOCAL_RE = /^(null|file:.*|https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.).*)$/i;

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return new Response("ok", { headers: cors });
  try {
    const ua = req.headers.get("user-agent") || "";
    if (!ua || BOT_RE.test(ua)) return new Response("ok", { headers: cors }); // ignore bots / empty UA
    if (TEST_UA_RE.test(ua) || LOCAL_RE.test(req.headers.get("origin") || "")) return new Response("ok", { headers: cors });
    const body = await req.json().catch(() => ({}));
    if (body && body.skip === true) return new Response("ok", { headers: cors }); // client asked to skip (e.g. admin)
    if (body && LOCAL_RE.test(String(body.referrer || ""))) return new Response("ok", { headers: cors });
    const geo = (body && typeof body.geo === "object" && body.geo) || {};
    const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    await sb.from("page_views").insert({
      path: cap(body.path, 300),
      page: cap(body.page, 80),
      referrer: cap(body.referrer, 300),
      session_id: cap(body.session_id, 60),
      is_logged_in: body.is_logged_in === true,
      user_agent: cap(ua, 300),
      country: cap(geo.country, 2),
      region: cap(geo.region, 80),
      region_code: cap(geo.region_code, 10),
      city: cap(geo.city, 80),
      asn: Number.isInteger(geo.asn) ? geo.asn : null,
      as_org: cap(geo.as_org, 120),
    });
  } catch (_) { /* never block the client */ }
  return new Response("ok", { headers: cors });
});
