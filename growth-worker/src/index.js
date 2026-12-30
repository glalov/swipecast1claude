// CastSlate Growth Agent — Cloudflare Worker + D1 (2026-12-19).
// Rebuilt from the DeepSeek handoff (growth_agent.py). The owner runs it from Admin > Growth Agent.
//
// Flow: Find actors (Tavily search -> one page check per request, so each request stays small)
//   -> a draft per actor -> owner edits / approves -> "Send approved" sends ONE email per request
//   through the owner's SEPARATE mailbox over SMTP (never Amazon SES, never a castslate.com address).
//
// Who can call it: POST /api needs the signed-in Admin session token; this Worker asks Supabase Auth
// who it belongs to and only lets a super_admin through. All data lives in D1 (castslate-growth).
// Public: GET/POST /u/<token> unsubscribes (one click, permanent, no login).
import { WorkerMailer } from "worker-mailer";
import {
  DEFAULT_QUERIES, SKIP_DOMAINS, urlRejectReason, hostOf, isSkippedHost, pageTitle, pageSummary, pickEmail,
  cleanName, isActorProfile, emergingFit, detectRole, robotsAllows, unescapeHtml, PLACES, laOnly, newsPage,
} from "./filters.js";

const UA = "CastSlateGrowthAgent/1.0 (+https://www.castslate.com; public professional contact discovery)";
const SIGNUP = "https://www.castslate.com"; // plain link on purpose: tracking codes look spammy
const ORIGINS = ["https://www.castslate.com", "https://castslate.com", "https://cf-test.castslate.com", "http://localhost:8000", "http://127.0.0.1:8000"];
// Bulk-mail services whose terms forbid cold email, plus the services CastSlate's own member mail uses.
const BLOCKED_SMTP = /amazonaws|amazonses|resend|brevo|sendinblue|sender\.net|sendersrv|mailgun|sendgrid|postmark|mandrill|mailchimp|mailjet|sparkpost/i;
const MAX_CAP = 50;

const now = () => new Date().toISOString();
const dayStart = () => new Date().toISOString().slice(0, 10) + "T00:00:00";

function cors(req) {
  const o = req.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin",
  };
}
const json = (req, obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...cors(req), "Content-Type": "application/json" } });

async function settings(db) {
  const { results } = await db.prepare("SELECT key, value FROM settings").all();
  const s = {};
  for (const r of results) s[r.key] = r.value;
  return s;
}
async function log(db, leadId, type, detail = "") {
  await db.prepare("INSERT INTO events (lead_id, type, detail, created_at) VALUES (?,?,?,?)")
    .bind(leadId ?? null, type, String(detail).slice(0, 1000), now()).run();
}

// ---------------------------------------------------------------- auth
async function whoIs(env, token) {
  if (!token) return null;
  const h = { apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + token };
  const u = await fetch(env.SUPABASE_URL + "/auth/v1/user", { headers: h });
  if (!u.ok) return null;
  const user = await u.json();
  if (!user?.id) return null;
  const p = await fetch(env.SUPABASE_URL + "/rest/v1/profiles?select=user_type&id=eq." + encodeURIComponent(user.id), { headers: h });
  const rows = p.ok ? await p.json() : [];
  if (rows?.[0]?.user_type !== "super_admin") return null;
  return { id: user.id, email: user.email, token };
}
// Skip people who already have a CastSlate account or unsubscribed from CastSlate mail.
// Read with the owner's own session; if Supabase refuses, the check is skipped (never blocks).
async function knownToCastSlate(env, me, email) {
  const h = { apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + me.token };
  const q = encodeURIComponent(email);
  const tries = [
    env.SUPABASE_URL + "/rest/v1/profiles?select=id&limit=1&email=ilike." + q,
    env.SUPABASE_URL + "/rest/v1/email_unsubscribes?select=email&limit=1&email=ilike." + q,
  ];
  const res = await Promise.all(tries.map((u) => fetch(u, { headers: h }).then((r) => (r.ok ? r.json() : [])).catch(() => [])));
  if (res[0]?.length) return "already a CastSlate member";
  if (res[1]?.length) return "unsubscribed from CastSlate email";
  return null;
}

// ---------------------------------------------------------------- fetching
async function fetchText(url, ms, maxBytes, wantHtml) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, Accept: wantHtml ? "text/html,application/xhtml+xml" : "text/plain" }, redirect: "follow", signal: ctrl.signal });
    if (!r.ok) return null;
    const ct = (r.headers.get("Content-Type") || "").toLowerCase();
    if (wantHtml && ct && !ct.includes("html")) return null;
    const reader = r.body.getReader();
    const chunks = [];
    let n = 0;
    while (n < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      n += value.length;
    }
    try { reader.cancel(); } catch (_) {}
    const buf = new Uint8Array(Math.min(n, maxBytes));
    let off = 0;
    for (const c of chunks) { const take = Math.min(c.length, buf.length - off); buf.set(c.subarray(0, take), off); off += take; if (off >= buf.length) break; }
    return new TextDecoder("utf-8", { fatal: false }).decode(buf);
  } catch (_) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// ---------------------------------------------------------------- drafting
function draft(lead, s) {
  const first = (lead.name || "there").split(" ")[0];
  const sender = s.sender_name || "[your first name]";
  const title = s.sender_title || "Founder";
  const subject = `${first}, casting calls on CastSlate`;
  const body = [
    `Hi ${first},`,
    `I'm ${sender}, ${title.toLowerCase()} at CastSlate. I came across your acting website and wanted to reach out personally.`,
    `CastSlate is a casting site for film, TV, theatre and commercials. Actors make a profile and submit to open roles, and casting teams look at each submission one profile at a time. Making a profile is free, and your first submission is free too.`,
    `If that sounds useful, you can set up your profile here: ${SIGNUP}`,
    `Either way, good luck with your work.`,
    `${sender}\n${title}, CastSlate`,
  ].join("\n\n");
  return { subject, body };
}
function finalBody(body, lead, s, base) {
  // Short footer: the postal address (required by CAN-SPAM) and the reply-to-opt-out line. The draft above
  // already ends with the sender's name and title, so they are not repeated here.
  const addr = String(s.company_address || "").replace(/\s*\n\s*/g, ", ").trim();
  return body.trim() + "\n\n--\n" +
    (/^castslate\b/i.test(addr) ? addr.replace(/^castslate\s*,\s*/i, "CastSlate · ") : `CastSlate · ${addr}`) + "\n" +
    "Found your email on your acting site. Reply \"no thanks\" and I won't write again.";
}

// ---------------------------------------------------------------- sending
function smtpProblem(s, env) {
  const missing = [];
  if (!s.sender_name) missing.push("your first name");
  if (!s.company_address) missing.push("a postal address");
  if (!s.smtp_host) missing.push("the mailbox's SMTP server");
  if (!s.smtp_from) missing.push("the mailbox's email address");
  if (!s.smtp_user) missing.push("the mailbox's username");
  if (!s.smtp_pass) missing.push("the mailbox's password");
  if (missing.length) return "Fill in " + missing.join(", ") + " in Settings first.";
  if (BLOCKED_SMTP.test(s.smtp_host)) return "That SMTP server is a bulk-email service whose rules forbid cold email, or one CastSlate's own member mail uses. Use a separate ordinary mailbox (for example Zoho Mail or Google Workspace on a second domain).";
  const fromDomain = (s.smtp_from.split("@")[1] || "").toLowerCase();
  if (fromDomain === "castslate.com" || fromDomain.endsWith(".castslate.com"))
    return "Send from a separate domain, not castslate.com, so cold email can never hurt the domain your members' email comes from.";
  return null;
}
async function smtpSend(s, to, subject, text, unsubUrl) {
  const port = Number(s.smtp_port || 465);
  const domain = s.smtp_from.split("@")[1];
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  const headers = { "Message-ID": messageId };
  // No List-Unsubscribe headers on purpose: they label a message as bulk marketing. The opt-out is a reply
  // ("no thanks"), which the footer of every email offers; mark those people Do not contact in Admin.
  await WorkerMailer.send(
    { host: s.smtp_host, port, secure: port === 465, startTls: port !== 465, credentials: { username: s.smtp_user, password: s.smtp_pass },
      authType: ["plain", "login"], socketTimeoutMs: 20000, responseTimeoutMs: 15000 },
    { from: { name: `${s.sender_name} from CastSlate`, email: s.smtp_from }, to, reply: s.reply_to || s.smtp_from, subject, text, headers },
  );
  return messageId;
}
async function sentToday(db) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM leads WHERE sent_at >= ?").bind(dayStart()).first();
  return r?.n || 0;
}

// ---------------------------------------------------------------- unsubscribe
async function unsubscribe(env, token, reason) {
  const lead = await env.DB.prepare("SELECT id, email, status FROM leads WHERE token = ?").bind(token).first();
  if (!lead) return false;
  await env.DB.prepare("INSERT INTO suppression (email, reason, created_at) VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET reason=excluded.reason")
    .bind(lead.email.toLowerCase(), reason, now()).run();
  if (!["sent", "replied"].includes(lead.status))
    await env.DB.prepare("UPDATE leads SET status='unsubscribed', updated_at=? WHERE id=?").bind(now(), lead.id).run();
  await log(env.DB, lead.id, "unsubscribed", reason);
  return true;
}

// ---------------------------------------------------------------- admin actions
async function api(req, env, me, body, base) {
  const db = env.DB;
  const a = body.action;

  if (a === "state") {
    const s = await settings(db);
    const { results: leads } = await db.prepare(
      "SELECT id,name,email,role,profile_url,snippet,fit_reason,tier,score,status,subject,body,error,sent_at,created_at FROM leads ORDER BY id DESC LIMIT 300").all();
    const { results: events } = await db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT 40").all();
    const counts = await db.prepare("SELECT status, COUNT(*) n FROM leads GROUP BY status").all();
    const supp = await db.prepare("SELECT COUNT(*) n FROM suppression").first();
    // "Joined": emailed actors whose address now belongs to a CastSlate account (read with the owner's session).
    const sentRows = leads.filter((l) => ["sent", "replied"].includes(l.status));
    const joined = [];
    for (let i = 0; i < sentRows.length; i += 40) {
      const chunk = sentRows.slice(i, i + 40);
      const list = chunk.map((l) => '"' + l.email.toLowerCase().replace(/"/g, "") + '"').join(",");
      try {
        const r = await fetch(env.SUPABASE_URL + "/rest/v1/profiles?select=email&email=in.(" + encodeURIComponent(list) + ")",
          { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + me.token } });
        const rows = r.ok ? await r.json() : [];
        const have = new Set(rows.map((x) => String(x.email || "").toLowerCase()));
        for (const l of chunk) if (have.has(l.email.toLowerCase())) joined.push(l.id);
      } catch (_) {}
    }
    return json(req, {
      ok: true, leads, events, counts: Object.fromEntries(counts.results.map((r) => [r.status, r.n])),
      suppressed: supp?.n || 0, sent_today: await sentToday(db), joined,
      settings: {
        sender_name: s.sender_name || "", sender_title: s.sender_title || "Founder", company_address: s.company_address || "",
        smtp_host: s.smtp_host || "", smtp_port: s.smtp_port || "465", smtp_user: s.smtp_user || "", smtp_from: s.smtp_from || "",
        reply_to: s.reply_to || "", daily_cap: Number(s.daily_cap || 10),
        queries: s.queries ? JSON.parse(s.queries) : DEFAULT_QUERIES,
        has_tavily: !!s.tavily_key, has_smtp_pass: !!s.smtp_pass,
      },
      sending_problem: smtpProblem(s, env),
    });
  }

  if (a === "save_settings") {
    const v = body.settings || {};
    const put = (k, val) => db.prepare("INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(k, val);
    const stmts = [];
    for (const k of ["sender_name", "sender_title", "company_address", "smtp_host", "smtp_user", "smtp_from", "reply_to"])
      if (typeof v[k] === "string") stmts.push(put(k, v[k].trim()));
    if (v.smtp_port) stmts.push(put("smtp_port", String([465, 587].includes(Number(v.smtp_port)) ? Number(v.smtp_port) : 465)));
    if (v.daily_cap) stmts.push(put("daily_cap", String(Math.max(1, Math.min(MAX_CAP, Number(v.daily_cap) || 10)))));
    if (Array.isArray(v.queries)) stmts.push(put("queries", JSON.stringify(v.queries.map((q) => String(q).trim()).filter(Boolean).slice(0, 30))));
    // Keys: only replaced when a new value is typed; never sent back to the browser.
    if (typeof v.tavily_key === "string" && v.tavily_key.trim()) stmts.push(put("tavily_key", v.tavily_key.trim()));
    if (typeof v.smtp_pass === "string" && v.smtp_pass.trim()) stmts.push(put("smtp_pass", v.smtp_pass.trim()));
    if (stmts.length) await db.batch(stmts);
    await log(db, null, "settings", "Settings saved");
    return json(req, { ok: true });
  }

  if (a === "search") {
    const s = await settings(db);
    if (!s.tavily_key) return json(req, { ok: false, error: "Add your Tavily key in Settings first." });
    // The page sends the whole search list; the Worker keeps a cursor so every click moves on to searches
    // not run before. After the list is used up, the same searches run again with a city added.
    const list = (Array.isArray(body.queries) ? body.queries : [body.query]).map((q) => String(q || "").trim()).filter(Boolean).slice(0, 50);
    if (!list.length) return json(req, { ok: false, error: "Empty search." });
    // Every search names a place (New York area first, never Los Angeles), so each one brings back different pages.
    // Cursor: place-major, so all searches run for New York City before Brooklyn, and so on (owner 2026-12-24).
    const total = list.length * PLACES.length;
    const pos = Math.max(0, parseInt(s.query_pos2 || "0", 10) || 0) % total;
    const place = PLACES[Math.floor(pos / list.length)], phrase = list[pos % list.length];
    const query = phrase.includes("{place}") ? phrase.split("{place}").join(place) : `"${place}" ${phrase}`;
    await db.prepare("INSERT INTO settings(key,value) VALUES('query_pos2',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(pos + 1)).run();
    const r = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + s.tavily_key },
      body: JSON.stringify({ query, search_depth: "basic", topic: "general", max_results: 20, include_answer: false, exclude_domains: SKIP_DOMAINS }),
    });
    if (!r.ok) return json(req, { ok: false, error: `Tavily said ${r.status}${r.status === 401 ? " (check the key)" : r.status === 432 || r.status === 429 ? " (out of free searches for now)" : ""}.` });
    const data = await r.json();
    const out = [];
    let skipped = 0;
    for (const it of data.results || []) {
      const url = it.url || "";
      if (!url || urlRejectReason(url)) { skipped++; continue; }
      const seen = await db.prepare("SELECT 1 FROM seen_urls WHERE url=? UNION SELECT 1 FROM leads WHERE profile_url=?").bind(url, url).first();
      if (seen) { skipped++; continue; }
      out.push({ url, title: it.title || "", snippet: String(it.content || "").slice(0, 800) });
    }
    await log(db, null, "search", `"${query.slice(0, 80)}": ${out.length} new pages to check, ${skipped} skipped`);
    return json(req, { ok: true, candidates: out, skipped, query, pos: pos + 1, total });
  }

  if (a === "check") {
    const { url, title: rTitle = "", snippet: rSnippet = "" } = body;
    const reject = urlRejectReason(url || "");
    const mark = async (outcome) => {
      await db.prepare("INSERT OR IGNORE INTO seen_urls(url,outcome,created_at) VALUES (?,?,?)").bind(url, outcome, now()).run();
      return json(req, { ok: true, added: false, reason: outcome });
    };
    if (reject) return mark(reject);
    const u = new URL(url);
    const robots = await fetchText(u.origin + "/robots.txt", 5000, 100000, false);
    if (!robotsAllows(robots, u.pathname + u.search, UA)) return mark("site asks not to be crawled");
    const page = await fetchText(url, 8000, 500000, true);
    if (!page) return mark("page didn't load");
    const host = hostOf(url);
    const title = rTitle || pageTitle(page);
    const snippet = unescapeHtml(rSnippet).replace(/\s+/g, " ").trim().slice(0, 800);
    const summary = pageSummary(page);
    if (!isActorProfile(title, snippet, summary, page)) return mark("not an individual actor's site");
    if (laOnly([title, snippet, summary].join(" "))) return mark("based in Los Angeles");
    let email = pickEmail(page, host);
    if (!email) {
      // Many actor sites keep the address on a separate Contact/About page: try up to 3 of those on the same site.
      const cands = [];
      const add = (href) => {
        try {
          const v = new URL(href, url);
          if (v.host !== u.host || !/^https?:$/.test(v.protocol)) return;
          v.hash = "";
          const k = v.toString();
          if (k !== url && !cands.includes(k)) cands.push(k);
        } catch (_) {}
      };
      for (const m of page.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi)) {
        const txt = (m[1] + " " + m[2].replace(/<[^>]+>/g, " ")).toLowerCase();
        if (/contact|about|get in touch|reach me|bio/.test(txt)) add(m[1]);
      }
      const base = u.origin + (/\.wixsite\.com$/i.test(u.host) ? "/" + (u.pathname.split("/")[1] || "") : "");
      add(base.replace(/\/$/, "") + "/contact");
      add(base.replace(/\/$/, "") + "/");
      for (const c of cands.slice(0, 3)) {
        const cu = new URL(c);
        if (!robotsAllows(robots, cu.pathname + cu.search, UA)) continue;
        const extra = await fetchText(c, 6000, 400000, true);
        if (extra && (email = pickEmail(extra, host))) break;
      }
    }
    if (!email) return mark("no public email on the site");
    if (newsPage(url, email)) return mark("a news article, not the actor's own site");
    const fit = emergingFit(title, snippet, summary, page, email, url);
    if (!fit) return mark("established, represented, under 18, or not early-career");
    const name = cleanName(title, email) || cleanName(pageTitle(page), email);
    if (!name) return mark("couldn't find the person's name");
    if (await db.prepare("SELECT 1 FROM leads WHERE email=? COLLATE NOCASE").bind(email).first()) return mark("already on the list");
    if (await db.prepare("SELECT 1 FROM suppression WHERE email=? COLLATE NOCASE").bind(email).first()) return mark("on the do-not-contact list");
    const known = await knownToCastSlate(env, me, email);
    if (known) return mark(known);
    const s = await settings(db);
    const lead = { name, email, role: detectRole(title + " " + (summary || snippet)), profile_url: url, snippet: (summary || snippet).slice(0, 500) };
    const d = draft(lead, s);
    const ts = now();
    const ins = await db.prepare(
      "INSERT INTO leads (name,email,role,profile_url,snippet,fit_reason,tier,score,status,subject,body,token,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,'drafted',?,?,?,?,?)")
      .bind(lead.name, email, lead.role, url, lead.snippet, fit.reason, fit.tier, fit.score, d.subject, d.body, crypto.randomUUID(), ts, ts).run();
    const id = ins.meta.last_row_id;
    await db.prepare("INSERT OR IGNORE INTO seen_urls(url,outcome,created_at) VALUES (?,?,?)").bind(url, "added", ts).run();
    await log(db, id, "found", `${name} · ${fit.reason} · ${host}`);
    return json(req, { ok: true, added: true, name });
  }

  if (a === "update") {
    const lead = await db.prepare("SELECT * FROM leads WHERE id=?").bind(body.id).first();
    if (!lead) return json(req, { ok: false, error: "Not found." });
    if (["sent", "replied"].includes(lead.status)) return json(req, { ok: false, error: "Already sent; it can't be changed." });
    const ts = now();
    const subject = typeof body.subject === "string" ? body.subject.trim() : lead.subject;
    const text = typeof body.body === "string" ? body.body.trim() : lead.body;
    const op = body.op;
    if (op === "save" || op === "approve") {
      if (!subject || text.length < 20) return json(req, { ok: false, error: "A subject and a real message are needed." });
      if (lead.status === "unsubscribed") return json(req, { ok: false, error: "This person unsubscribed." });
      if (op === "approve" && await db.prepare("SELECT 1 FROM suppression WHERE email=? COLLATE NOCASE").bind(lead.email).first())
        return json(req, { ok: false, error: "On the do-not-contact list." });
      const status = op === "approve" ? "approved" : (lead.status === "rejected" ? "drafted" : lead.status);
      await db.prepare("UPDATE leads SET subject=?, body=?, status=?, error=NULL, updated_at=? WHERE id=?").bind(subject, text, status, ts, lead.id).run();
      if (op === "approve") await log(db, lead.id, "approved", lead.name);
      return json(req, { ok: true });
    }
    if (op === "unapprove" || op === "restore") {
      await db.prepare("UPDATE leads SET status='drafted', updated_at=? WHERE id=?").bind(ts, lead.id).run();
      return json(req, { ok: true });
    }
    if (op === "reject") {
      await db.prepare("UPDATE leads SET status='rejected', updated_at=? WHERE id=?").bind(ts, lead.id).run();
      await log(db, lead.id, "rejected", lead.name);
      return json(req, { ok: true });
    }
    if (op === "dnc") {
      await unsubscribe(env, (await db.prepare("SELECT token FROM leads WHERE id=?").bind(lead.id).first()).token, "marked do-not-contact in Admin");
      return json(req, { ok: true });
    }
    return json(req, { ok: false, error: "Unknown change." });
  }

  if (a === "approve_all") {
    const r = await db.prepare(
      "UPDATE leads SET status='approved', updated_at=? WHERE status='drafted' AND email NOT IN (SELECT email FROM suppression)").bind(now()).run();
    await log(db, null, "approved", `Approved all drafts (${r.meta.changes})`);
    return json(req, { ok: true, approved: r.meta.changes });
  }

  if (a === "send_next") {
    const s = await settings(db);
    const problem = smtpProblem(s, env);
    if (problem) return json(req, { ok: false, error: problem });
    const cap = Math.max(1, Math.min(MAX_CAP, Number(s.daily_cap || 10)));
    const done = await sentToday(db);
    if (done >= cap) return json(req, { ok: true, finished: true, note: `Daily limit reached (${done}/${cap}). The rest wait for tomorrow.` });
    const lead = await db.prepare("SELECT * FROM leads WHERE status='approved' ORDER BY id LIMIT 1").first();
    if (!lead) return json(req, { ok: true, finished: true, note: "Nothing approved is waiting." });
    if (await db.prepare("SELECT 1 FROM suppression WHERE email=? COLLATE NOCASE").bind(lead.email).first()) {
      await db.prepare("UPDATE leads SET status='unsubscribed', updated_at=? WHERE id=?").bind(now(), lead.id).run();
      return json(req, { ok: true, finished: false, skipped: lead.email });
    }
    // Claim it first so a double click can never send twice.
    const claim = await db.prepare("UPDATE leads SET status='sending', updated_at=? WHERE id=? AND status='approved'").bind(now(), lead.id).run();
    if (!claim.meta.changes) return json(req, { ok: true, finished: false });
    try {
      const unsub = `${base}/u/${lead.token}`;
      const mid = await smtpSend(s, { name: lead.name, email: lead.email }, lead.subject, finalBody(lead.body, lead, s, base), unsub);
      const ts = now();
      await db.prepare("UPDATE leads SET status='sent', sent_at=?, message_id=?, error=NULL, updated_at=? WHERE id=?").bind(ts, mid, ts, lead.id).run();
      await log(db, lead.id, "sent", `${lead.name} <${lead.email}> from ${s.smtp_from}`);
      return json(req, { ok: true, finished: false, sent: lead.email, sent_today: done + 1, cap });
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 300);
      await db.prepare("UPDATE leads SET status='failed', error=?, updated_at=? WHERE id=?").bind(msg, now(), lead.id).run();
      await log(db, lead.id, "send_failed", msg);
      return json(req, { ok: false, error: `Sending to ${lead.email} failed: ${msg}` });
    }
  }

  if (a === "send_test") {
    const s = await settings(db);
    const problem = smtpProblem(s, env);
    if (problem) return json(req, { ok: false, error: problem });
    const sample = { name: "Test", token: "test" };
    const d = draft({ name: "Sam Example" }, s);
    try {
      await smtpSend(s, { email: me.email }, "[Test] " + d.subject, finalBody(d.body, sample, s, base), null);
      await log(db, null, "test", "Test email sent to " + me.email);
      return json(req, { ok: true, to: me.email });
    } catch (e) {
      return json(req, { ok: false, error: "Test failed: " + String(e?.message || e).slice(0, 300) });
    }
  }

  return json(req, { ok: false, error: "Unknown action" }, 400);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const base = url.origin;
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });

    const m = url.pathname.match(/^\/u\/([0-9a-f-]{36})$/i);
    if (m) {
      await unsubscribe(env, m[1], req.method === "POST" ? "one-click unsubscribe" : "unsubscribe link");
      if (req.method === "POST") return new Response("Unsubscribed", { status: 200 });
      return Response.redirect("https://www.castslate.com/unsubscribed", 302);
    }

    if (url.pathname === "/api" && req.method === "POST") {
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const me = await whoIs(env, token).catch(() => null);
      if (!me) return json(req, { ok: false, error: "Unauthorized" }, 401);
      let body = {};
      try { body = await req.json(); } catch (_) {}
      try {
        return await api(req, env, me, body, base);
      } catch (e) {
        return json(req, { ok: false, error: String(e?.message || e).slice(0, 300) }, 500);
      }
    }
    return new Response("Not found", { status: 404 });
  },
};
