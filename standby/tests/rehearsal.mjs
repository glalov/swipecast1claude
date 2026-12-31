// The rehearsal's tests, run on the standby server by standby/oracle/rehearsal.sh, through the
// public address like a real visitor. Writes results only: no member data, keys or passwords.
import { createClient } from '@supabase/supabase-js';
import Stripe from 'stripe';
import { S3Client, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { execFile, execFileSync } from 'node:child_process';
import { writeFileSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
const { ANON_KEY, SERVICE_ROLE_KEY, STRIPE_KEY, WEBHOOK_SECRET, OUT, SECRETS, COMPOSE_BASE, COMPOSE_FULL } = process.env;
const API = 'https://api.castslate.com', run = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (v) => String(v?.message ?? v ?? '').replace(/[\w.+-]+@[\w.-]+/g, '<email>').replace(/eyJ[\w.-]+|(sk|rk|whsec)_\w+|[a-f0-9]{40,}/g, '<key>').slice(0, 260);
const R = { state: 'running', phase: 'start', started: new Date().toISOString(), database_switch_step: process.env.GOLIVE === '0' ? 'ok' : 'FAILED', tests: [], jobs: [], samples: [] };
const save = () => { writeFileSync(OUT + '.tmp', JSON.stringify(R, null, 1)); renameSync(OUT + '.tmp', OUT); };
const phase = (p) => { R.phase = p; save(); };
const test = async (name, fn) => {
  const t = Date.now(); let ok = false, detail = '';
  try { const d = await Promise.race([fn(), sleep(60000).then(() => { throw new Error('took over 60 seconds'); })]); ok = true; detail = d ? clean(d) : ''; } catch (e) { detail = clean(e); }
  R.tests.push({ name, ok, ms: Date.now() - t, detail }); save(); return ok;
};
const must = (c, m) => { if (!c) throw new Error(m); };
const good = (r) => { if (r.error) throw new Error(r.error.message || JSON.stringify(r.error)); return r.data; };
const sql = (q, ms = 60000) => new Promise((ok, no) => {
  const a = `${COMPOSE_BASE} exec -T db psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -tA`.split(' ');
  const p = execFile(a[0], a.slice(1), { timeout: ms, maxBuffer: 1e7 }, (e, so, se) => e ? no(new Error(se || e.message)) : ok(so.trim())); p.stdin.end(q);
});
const until = async (fn, what, s = 30) => { for (let i = 0; i < s * 2; i++) { const v = await fn(); if (v) return v; await sleep(500); } throw new Error('did not happen in ' + s + 's: ' + what); };
const client = (key = ANON_KEY) => createClient(API, key, { auth: { persistSession: false, autoRefreshToken: false } });
const admin = client(SERVICE_ROLE_KEY), anon = client();
const pw = () => 'Rh1!' + randomBytes(12).toString('hex');
const people = { actor: { email: `success+rh-actor-${run}@simulator.amazonses.com`, pass: pw(), sb: client(), meta: { user_type: 'talent', full_name: 'Rehearsal Actor', display_name: 'Rehearsal Actor', first_name: 'Rehearsal', last_name: 'Actor', gender: 'Female' } },
  cd: { email: `success+rh-cd-${run}@simulator.amazonses.com`, pass: pw(), sb: client(), meta: { user_type: 'cd', full_name: 'Rehearsal Director', display_name: 'Rehearsal Director', company_name: 'Rehearsal Productions' } } };
const mail = async (to, subject) => until(async () => {
  const l = await (await fetch('http://127.0.0.1:8025/api/v1/search?query=' + encodeURIComponent('to:"' + to + '"'))).json();
  const m = (l.messages || []).find((x) => x.Subject === subject); return m && (await fetch('http://127.0.0.1:8025/api/v1/message/' + m.ID)).json();
}, 'email "' + subject + '"', 20);
const emailed = (to, since) => until(async () => (await sql(`select string_agg(status||': '||coalesce(subject,'')||coalesce(' ['||error||']',''), ' | ') from public.email_log e where lower(to_email)=lower('${to}') and coalesce(to_jsonb(e)->>'sent_at', to_jsonb(e)->>'created_at')::timestamptz >= '${since}'::timestamptz - interval '2 seconds'`)) || null, 'an email in the log', 25);
const now = () => new Date().toISOString();

// ---- signing up, logging in
phase('accounts');
for (const [who, p] of Object.entries(people)) {
  await test(`${who}: sign up`, async () => { const d = good(await p.sb.auth.signUp({ email: p.email, password: p.pass, options: { emailRedirectTo: 'https://www.castslate.com', data: p.meta } })); p.id = d.user.id; must(!d.session, 'logged in without confirming'); });
  await test(`${who}: confirmation email has the right sender, design and link`, async () => {
    const m = await mail(p.email, 'Confirm your CastSlate account'); must(m.From.Address === 'noreply@castslate.com', 'sender is ' + m.From.Address);
    const links = [...m.HTML.matchAll(/token_hash=([\w-]+)&(?:amp;)?type=signup/g)]; must(links.length, 'no confirm link in the email'); must(m.HTML.length > 5000, 'the plain default design was used'); p.hash = links[0][1];
  });
  await test(`${who}: cannot log in before confirming`, async () => { const r = await client().auth.signInWithPassword({ email: p.email, password: p.pass }); must(r.error, 'was let in'); return r.error.message; });
  await test(`${who}: confirm link works`, async () => { good(await p.sb.auth.verifyOtp({ type: 'signup', token_hash: p.hash })); });
  await test(`${who}: profile was made`, async () => { const d = good(await admin.from('profiles').select('user_type,display_name').eq('id', p.id).single()); must(d.user_type === p.meta.user_type, 'type is ' + d.user_type); });
  await test(`${who}: log in with password`, async () => { good(await p.sb.auth.signInWithPassword({ email: p.email, password: p.pass })); });
  await test(`${who}: stay logged in (session refresh)`, async () => { good(await p.sb.auth.refreshSession()); });
}
const { actor, cd } = people;
await test('wrong password is refused', async () => { must((await client().auth.signInWithPassword({ email: actor.email, password: 'nope-nope-1' })).error, 'was let in'); });
await test('password reset: email, link, new password', async () => {
  good(await anon.auth.resetPasswordForEmail(actor.email, { redirectTo: 'https://www.castslate.com' }));
  const m = await mail(actor.email, 'Reset your CastSlate password'); const link = m.HTML.match(/https:\/\/api\.castslate\.com\/auth\/v1\/verify\?[^"\s<]+/)?.[0]?.replace(/&amp;/g, '&'); must(link, 'no reset link in the email');
  const r = await fetch(link, { redirect: 'manual' }), to = r.headers.get('location') || ''; must(to.startsWith('https://www.castslate.com') && /type=recovery/.test(to) && /access_token=/.test(to), 'link went to ' + r.status + ' ' + to.split('#')[0]);
  const h = new URLSearchParams(to.split('#')[1]), s = client(); good(await s.auth.setSession({ access_token: h.get('access_token'), refresh_token: h.get('refresh_token') }));
  const np = pw(); good(await s.auth.updateUser({ password: np })); must((await client().auth.signInWithPassword({ email: actor.email, password: actor.pass })).error, 'old password still works'); actor.pass = np;
  good(await actor.sb.auth.signInWithPassword({ email: actor.email, password: np }));
});
await test('members who are logged in today can stay logged in', async () => {
  const [all, plain] = (await sql(`select count(*)||'|'||count(*) filter (where exists (select 1 from auth.refresh_tokens t where t.session_id=s.id and not t.revoked)) from auth.sessions s where coalesce(s.refreshed_at, s.created_at) > now() - interval '7 days' and s.user_id not in ('${actor.id}','${cd.id}')`)).split('|').map(Number);
  must(all && plain / all > 0.9, plain + ' of ' + all + ' recent logins carry over'); return plain + ' of ' + all + ' recent logins carry over';
});
await test('Google sign-in is switched on', async () => { const r = await anon.auth.signInWithIdToken({ provider: 'google', token: 'not-a-real-token' }); must(r.error && !/not enabled|unsupported|disabled/i.test(r.error.message), 'answer: ' + r.error?.message); return r.error.message; });

// ---- casting, applying, messages, privacy
phase('casting');
let casting, role;
await test('a new director cannot post before approval', async () => { const r = await cd.sb.from('castings').insert({ cd_id: cd.id, title: 'x', status: 'pending_review', published: false }).select(); must(r.error, 'could post'); });
good(await admin.from('profiles').update({ can_post_castings: true }).eq('id', cd.id));
await test('director posts a casting with a role', async () => {
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  casting = good(await cd.sb.from('castings').insert({ cd_id: cd.id, title: 'Rehearsal Feature ' + run, type: 'Feature Film', synopsis: 'A test casting made by the rehearsal.', location: 'New York, NY', pay: '$200/day', union_status: 'Non-Union', deadline: day(20), go_live_at: now(), status: 'pending_review', published: false }).select().single());
  role = good(await cd.sb.from('roles').insert({ casting_id: casting.id, name: 'Maya', gender: 'Female', role_type: 'Lead' }).select().single());
});
await test('director cannot approve their own casting', async () => { await cd.sb.from('castings').update({ status: 'open', published: true }).eq('id', casting.id); const d = good(await admin.from('castings').select('status,published').eq('id', casting.id).single()); must(d.status !== 'open', 'it went live without review'); });
await test('approved casting shows on Browse', async () => { good(await admin.from('castings').update({ status: 'open', published: true }).eq('id', casting.id)); const d = good(await anon.from('castings').select('id,title').eq('id', casting.id)); must(d.length === 1, 'not visible to visitors'); });
let app, t0 = now();
await test('actor applies', async () => { good(await actor.sb.rpc('submit_application', { p_casting: casting.id, p_role: role.id, p_cover: 'Rehearsal note', p_photo: null, p_video_url: null })); app = good(await admin.from('applications').select('id,status').eq('talent_id', actor.id).single()); });
await test('second free application is stopped', async () => { const r = await actor.sb.rpc('submit_application', { p_casting: casting.id, p_role: role.id, p_cover: null, p_photo: null, p_video_url: null }); must(r.error && /submission limit/i.test(r.error.message), 'answer: ' + r.error?.message); });
await test('director sees the application', async () => { const d = good(await cd.sb.from('applications').select('id').eq('id', app.id)); must(d.length === 1, 'not visible'); });
await test('director shortlists the actor and the actor is emailed', async () => { t0 = now(); good(await cd.sb.rpc('decide_application', { p_application: app.id, p_status: 'shortlisted' })); const d = good(await actor.sb.from('applications').select('status').eq('id', app.id).single()); must(d.status === 'shortlisted', 'actor sees ' + d.status); return emailed(actor.email, t0); });
await test('message arrives instantly without refreshing', async () => {
  const sb = actor.sb; let got, state; sb.realtime.setAuth((await sb.auth.getSession()).data.session.access_token);
  const ch = sb.channel('inbox-' + actor.id).on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: `to_id=eq.${actor.id}` }, (p) => { got = p.new; }).subscribe((s) => { state = s; });
  await until(() => state === 'SUBSCRIBED', 'live connection (' + state + ')', 15); await sleep(2500);
  const t = Date.now(); good(await cd.sb.from('messages').insert({ from_id: cd.id, to_id: actor.id, application_id: app.id, body: 'Hello from the rehearsal' }));
  await until(() => got, 'live message', 15); const ms = Date.now() - t; await sb.removeChannel(ch); return ms + ' ms';
});
await test('actor replies and the director reads it', async () => { good(await actor.sb.from('messages').insert({ from_id: actor.id, to_id: cd.id, application_id: app.id, body: 'Thank you' })); const d = good(await cd.sb.from('messages').select('body').eq('from_id', actor.id)); must(d.length === 1, 'director sees ' + d.length); });
await test('strangers cannot read emails, messages or applications', async () => {
  for (const [t, f, v] of [['messages', 'to_id', actor.id], ['applications', 'talent_id', actor.id]]) { const r = await anon.from(t).select('id').eq(f, v); must(r.error || !r.data.length, t + ' can be read'); }
  const e = await anon.from('profiles').select('email').eq('id', actor.id); must(e.error || !e.data[0]?.email, 'email can be read');
  const u = await actor.sb.from('profiles').update({ membership_status: 'active' }).eq('id', actor.id).select('membership_status'); must(u.error || u.data[0]?.membership_status !== 'active', 'actor could give themselves Premium');
});
await test('photo upload from a phone is saved', async () => {
  const s = good(await actor.sb.rpc('create_phone_upload_session')), token = (Array.isArray(s) ? s[0] : s)?.token ?? s; must(/^[a-f0-9]{64}$/.test(token), 'no upload link');
  const f = new FormData(); f.append('token', token); f.append('file', new Blob([Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AN//Z', 'base64')], { type: 'image/jpeg' }), 'a.jpg');
  const r = await fetch(API + '/functions/v1/phone-upload', { method: 'POST', body: f }), b = await r.json(); must(r.ok, r.status + ' ' + JSON.stringify(b));
  const key = decodeURI(new URL(b.url).pathname.slice(1)); must(key.startsWith('talent-media/' + actor.id + '/phone-upload/'), 'odd place ' + key);
  const shown = await fetch(b.url + '?t=' + Date.now()), size = (await shown.arrayBuffer()).byteLength;
  const s3 = new S3Client({ region: 'auto', endpoint: 'https://97d0d3766d32ac099d7f5c45d7c4fc6f.r2.cloudflarestorage.com', forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED', credentials: { accessKeyId: process.env.R2_ID, secretAccessKey: process.env.R2_SECRET } });
  await s3.send(new DeleteObjectCommand({ Bucket: 'castslate-media', Key: key })); must(shown.ok && size > 100, 'photo does not open: ' + shown.status);
});

// ---- payments (live Stripe account: pages are opened and closed, nothing is paid)
phase('payments');
const stripe = new Stripe(STRIPE_KEY), fnCall = async (n, who, body) => { const r = await fetch(`${API}/functions/v1/${n}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (await who.sb.auth.getSession()).data.session.access_token }, body: JSON.stringify(body) }); const b = await r.json().catch(() => ({})); must(r.ok, r.status + ' ' + JSON.stringify(b)); return b; };
let customer;
for (const [plan, cents] of [['monthly', 1799], ['six_month', 7900], ['yearly', 12900]]) await test(`checkout page opens with the right price: ${plan}`, async () => {
  const b = await fnCall('stripe-checkout', actor, { type: 'premium', plan_key: plan }); must(/^https:\/\/checkout\.stripe\.com\//.test(b.url), 'no Stripe page');
  customer = good(await admin.from('profiles').select('stripe_customer_id').eq('id', actor.id).single()).stripe_customer_id;
  const s = (await stripe.checkout.sessions.list({ customer, limit: 1 })).data[0]; await stripe.checkout.sessions.expire(s.id); must(s.amount_total === cents, 'price is ' + s.amount_total); return '$' + s.amount_total / 100;
});
await test('server can set up its own payment notices in Stripe', async () => execFileSync('node', ['stripe-webhooks.mjs', 'test'], { env: process.env, cwd: process.env.BUILD_DIR }).toString().trim());
await test('billing page opens', async () => { const b = await fnCall('stripe-portal', actor, {}); must(/^https:\/\/billing\.stripe\.com\//.test(b.url), 'no billing page'); });
const hook = (type, object, secret = WEBHOOK_SECRET) => { const payload = JSON.stringify({ id: 'evt_rehearsal_' + type.replace(/\W/g, ''), object: 'event', api_version: '2024-11-20.acacia', created: Math.floor(Date.now() / 1000), type, data: { object } }); return fetch(API + '/functions/v1/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret }) }, body: payload }); };
const member = async () => good(await admin.from('profiles').select('membership_status,plan_type').eq('id', actor.id).single());
await test('a faked payment notice is refused', async () => { const r = await hook('checkout.session.completed', {}, 'whsec_wrong'); must(r.status === 400, 'answer ' + r.status); });
await test('a payment turns Premium on and sends the welcome email', async () => {
  t0 = now(); const r = await hook('checkout.session.completed', { id: 'cs_rehearsal', object: 'checkout.session', mode: 'subscription', customer, subscription: 'sub_rehearsal', metadata: { user_id: actor.id, type: 'premium_subscription', plan_key: 'monthly' } }); must(r.ok, r.status + ' ' + await r.text());
  const m = await member(); must(m.membership_status === 'active', 'membership is ' + m.membership_status); return emailed(actor.email, t0);
});
await test('cancelling turns Premium off', async () => { const r = await hook('customer.subscription.deleted', { id: 'sub_rehearsal', object: 'subscription', status: 'canceled', customer, metadata: { user_id: actor.id }, items: { data: [] } }); must(r.ok, r.status + ' ' + await r.text()); const m = await member(); must(m.membership_status !== 'active', 'still ' + m.membership_status); return m.membership_status; });
if (customer) await test('clean up the test customer in Stripe', async () => { const c = await stripe.customers.retrieve(customer); must(c.metadata?.supabase_user_id === actor.id, 'not ours'); await stripe.customers.del(customer); });

// ---- every timed job once, by hand (emails to real addresses are kept on the server)
phase('jobs');
const names = JSON.parse(await sql(`select coalesce(json_agg(j.jobname order by j.jobname),'[]') from cron.job j join castslate_standby.cron_was_active w using (jobname) where w.active`));
for (const n of names) {
  const J = { job: n }; R.jobs.push(J); const t = Date.now();
  try {
    const last = await sql('select coalesce(max(id),0) from net._http_response');
    const cmd = await sql(`select command from cron.job where jobname='${n.replace(/'/g, "''")}'`);
    await sql(cmd, 90000);
    for (let i = 0; i < 12; i++) { await sleep(500); const a = await sql(`select string_agg(coalesce(status_code::text,'no answer: '||coalesce(error_msg,'')) || case when status_code>=400 then ' '||left(content,160) else '' end, ' | ') from net._http_response where id > ${last}`); if (a) { J.answer = clean(a); break; } }
    J.ok = !/\b[45]\d\d\b|no answer/.test(J.answer || '');
  } catch (e) { J.ok = false; J.answer = clean(e); }
  J.ms = Date.now() - t; save();
}

// ---- heavy traffic: visitors come from outside (crowd script); this only watches the server
phase('traffic');
for (let i = 0; i < 40; i++) {
  const mem = execFileSync('free', ['-m']).toString().split('\n'), load = execFileSync('cat', ['/proc/loadavg']).toString().split(' ')[0];
  R.samples.push({ t: now().slice(11, 19), memory_mb: +mem[1].split(/\s+/)[2], swap_mb: +mem[2].split(/\s+/)[2], load: +load });
  if (i === 12) sql(`select command from cron.job where jobname ilike '%premium-upsell%' limit 1`).then((c) => c && sql(c, 60000)).catch(() => {});
  save(); await sleep(3000);
}
R.emails_kept_on_server = await sql(`select count(*) from public.email_log where message_id like 'rehearsal-%'`).catch(clean);
R.emails_to_test_mailbox = await sql(`select count(*) from public.email_log e where to_email like '%@simulator.amazonses.com' and message_id not like 'rehearsal-%' and coalesce(to_jsonb(e)->>'sent_at', to_jsonb(e)->>'created_at')::timestamptz >= '${R.started}'`).catch(clean);
R.function_errors = (() => { try { return Object.entries(execFileSync('bash', ['-c', `${COMPOSE_FULL} logs --no-log-prefix --since 40m functions 2>&1 | grep -iE 'error|\\[rehearsal\\] blocked|memory|exceed' | tail -400`], { maxBuffer: 1e7 }).toString().split('\n').filter(Boolean).reduce((m, l) => { const k = clean(l.replace(/\x1b\[[0-9;]*m/g, '').replace(/[0-9a-f-]{36}|\d{4,}/g, '#')).slice(0, 170); m[k] = (m[k] || 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]).slice(0, 40); } catch (e) { return clean(e); } })();

// ---- login server with its real settings: robot check on, emails through Amazon
phase('login with real settings');
writeFileSync(SECRETS + '/rehearsal-auth.env', ''); execFileSync('bash', ['-c', `${COMPOSE_FULL} up -d --force-recreate --no-deps auth`]); await sleep(8000);
await test('login without the robot check is refused', async () => { const r = await client().auth.signInWithPassword({ email: actor.email, password: actor.pass }); must(r.error && /captcha/i.test(r.error.message), 'answer: ' + (r.error?.message || 'let in')); });
await test('login emails go out through Amazon', async () => { await sleep(1000); good(await admin.auth.resetPasswordForEmail(cd.email, { redirectTo: 'https://www.castslate.com' })); });
R.state = 'finished'; R.phase = 'done'; R.finished = now(); save();
process.exit(0); // an open live-message connection must not keep this running
