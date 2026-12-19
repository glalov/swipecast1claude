CastSlate standby backend (started 2026-12-19)
=============================================

Why: if Supabase pauses or closes the project, CastSlate needs somewhere else to run. This folder
runs the SAME open-source servers Supabase runs (GoTrue for logins, PostgREST for the data API,
edge-runtime for the server functions) against a plain Postgres 17 database (Neon), so the website
needs no code changes: only its backend address moves. Members keep their passwords and Google
logins, because the login tables move as they are.

Nothing here is used by the live site. The live site still runs on Supabase.

What is here
------------
prep/00-roles-and-shims.sql   Run on the new database BEFORE loading the dump. Creates the roles
                              Supabase has (anon, authenticated, service_role, ...), the extensions
                              schema, and stand-ins for three Supabase-only extensions:
                                pg_net -> net.http_post/http_get write to net.http_request_queue
                                vault  -> vault.secrets + vault.decrypted_secrets view
                                pg_cron -> cron.job table and cron.schedule/unschedule/alter_job
prep/10-after-schema.sql      Run AFTER the load. Hands the auth schema to the login server's role.
router/index.ts               Entry for edge-runtime: /functions/v1/<name> -> that function.
                              Keeps Supabase's "verify JWT" setting per function.
compat/                       Local copies of the two deno.land files the functions import.
extra-functions/              Functions deployed on Supabase but missing from supabase/functions.
tools/bundle-functions.mjs    Builds every function into one file (no esm.sh/deno.land/npm at start).
tools/point-site-at.py        Points every page, app.js and the Worker/api code at a new backend
                              address (or back). Leaves the old photo-address prefix alone.
tools/mint-keys.mjs           Makes the anon and service_role keys from the JWT secret.
gateway/                      Local stand-in for the api Worker: Supabase's paths on one address,
                              CORS for the login server, and swaps the site's sb_publishable_ key
                              for the standby's own anon key, so old cached pages keep working.
dispatcher/                   Runs due cron jobs every minute and sends the queued web requests.
                              src/worker.js = Cloudflare cron Worker; src/local-runner.mjs = Node.
docker-compose.yml            The whole standby on one machine (rehearsals).
tests/                        api-check (sign-up, email, login, rules, refresh, reset),
                              site-check (the real site in a browser: login, Browse, casting page,
                              apply, message, dashboard, logout), schedule-check, seed-test-data.

Rehearsal on one machine (done 2026-12-19, all passed)
------------------------------------------------------
1. Postgres 17 with a non-superuser owner (as on Neon). Run prep/00 with
   -v pw_auth=... -v pw_rest=..., then the schema/data dump, then prep/10.
2. node tools/mint-keys.mjs <jwt secret>  -> ANON_KEY, SERVICE_ROLE_KEY.
3. In a folder with esbuild and the functions' npm packages installed:
   node bundle-functions.mjs <repo>/supabase/functions,<repo>/standby/extra-functions standby/built standby/compat
4. docker compose --env-file <env file> up -d   (env: DB_HOST, DB_NAME, PW_AUTH, PW_REST,
   JWT_SECRET, ANON_KEY, SERVICE_ROLE_KEY, plus SMTP_* and GOOGLE_* for real email and Google).
5. python3 -I tools/point-site-at.py <copy of the site> http://localhost:8000, serve the copy,
   run tests/.

Results of the first rehearsal (schema from the live database, test accounts only):
- Schema loads with no real errors: 153 tables, 142 security rules, 44 triggers, 192 functions.
  (42 "default privileges" lines fail and don't matter; prep/00 sets them for the new owner.)
- Login server starts on Supabase's own auth tables with nothing to upgrade.
- Sign-up, confirmation email, confirm link, password login, refresh, password reset email,
  own-profile read/update, RPC calls: all pass. A member inserted with a bcrypt password hash, as
  the dump stores them, logs in with that password.
- All 42 functions start and answer. og-card needs media.castslate.com, which the rehearsal
  machine couldn't reach.
- The real site, pointed at the standby: login screen -> talent dashboard, Browse lists castings,
  casting page shows roles, apply and message work, logout works.
- Not covered yet: Google login (needs Google's callback address added), Turnstile, live chat
  updates (realtime, not built yet: chat updates on refresh), Stripe test checkout and webhook,
  real email sending through SES/Resend, uploads through the Worker.

Still to build before the standby is "ready"
---------------------------------------------
- Neon project (owner's account) and a nightly copy into it.
- Cloudflare: api Worker at api.castslate.com in front of the three servers as Containers
  (Workers Paid plan), plus the dispatcher's cron trigger.
- Secrets: Supabase never shows function secrets again, so each one is collected from its own
  service (Stripe, AWS SES, Resend, Twilio, Cloudflare, Anthropic, Turnstile, Google OAuth) and
  stored as Worker/Container secrets.
- Deployed functions differ from supabase/functions in places (see the warning at the top of
  send-notification-email). Pull the deployed source of each function into the repo first.
- Realtime (live chat updates), if wanted.
