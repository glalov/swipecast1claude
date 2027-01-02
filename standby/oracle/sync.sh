#!/bin/bash
# CastSlate standby: every 5 minutes, take the newest standby code from GitHub, unpack any
# encrypted keys meant for this server, rebuild the server functions if they changed, keep the
# services running, and publish a status page (no secrets) at /.standby/status.json.
set -uo pipefail
C=/opt/castslate; R=$C/repo; O=$R/standby/oracle
exec 9>/run/castslate-sync.lock; flock -n 9 || exit 0
# Leave the services alone while a database copy is running.
[ "$(systemctl is-active castslate-copy-db.service)" = activating ] && exit 0
log() { echo "$(date -u +%FT%TZ) $*" >> /var/log/castslate-sync.log; }

# db-override.yml exists once update-db.sh has moved the database to a newer version.
dc() { if [ -f $C/db-override.yml ]; then docker compose -f $O/docker-compose.yml -f $C/db-override.yml "$@"; else docker compose -f $O/docker-compose.yml "$@"; fi; }
# A database update cut off in the middle (power cut) is undone before anything else.
[ -f $C/db-update.running ] && { log "database update was interrupted"; bash $O/update-db.sh recover; }

before=$(git -C $R rev-parse HEAD)
git -C $R fetch -q --depth 1 origin "$(git -C $R rev-parse --abbrev-ref HEAD)" && git -C $R reset -q --hard FETCH_HEAD
after=$(git -C $R rev-parse HEAD)
[ "$before" != "$after" ] && log "code $before -> $after"
install -m 755 $O/sync.sh /usr/local/bin/castslate-sync
install -m 755 $O/copy-db.sh /usr/local/bin/castslate-copy-db

# Keys sent to this server: a tarball encrypted to vm-public.pem by the standby-secrets workflow.
if [ -f $O/secrets/bundle.enc ] && [ "$(sha256sum < $O/secrets/bundle.enc)" != "$(cat $C/secrets/.bundle-sha 2>/dev/null)" ]; then
  t=$(mktemp -d)
  if openssl pkeyutl -decrypt -inkey $C/secrets/vm-private.pem -in $O/secrets/key.enc -out $t/k 2>/dev/null \
     && openssl enc -d -aes-256-cbc -pbkdf2 -in $O/secrets/bundle.enc -out $t/b.tgz -pass file:$t/k \
     && tar xzf $t/b.tgz -C $C/secrets; then
    chmod 600 $C/secrets/*.env* ; sha256sum < $O/secrets/bundle.enc > $C/secrets/.bundle-sha; log "new keys unpacked"
  else log "keys bundle could not be opened (made for another server?)"; fi
  rm -rf $t
fi

# Keys only this server needs to know (admin tools, address scrambling): random, made here once.
if [ ! -s $C/secrets/generated.env ]; then
  (umask 077; printf 'ADMIN_CAMPAIGN_SECRET=%s\nPRIVACY_IP_SALT=%s\nNEWSLETTER_IP_SALT=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" > $C/secrets/generated.env)
  log "made this server's own admin keys"
fi

MODE=$(cat $C/mode 2>/dev/null || echo standby)
# "apply": the repository's MODE file says live. From then on the nightly copy never runs again.
if [ "$(cat $O/MODE 2>/dev/null)" = live ] && [ "$MODE" != live ]; then
  # The last copy of the old server, taken at this very moment. No good copy = no switch.
  log "switch: taking the final copy"; started=$(date -u +%FT%TZ)
  bash $O/copy-db.sh > /dev/null 2>&1
  [ -f $C/dumps/.last-ok ] || { log "switch stopped: the final copy failed"; exit 1; }
  grep -q "Copy taken from live Supabase" $C/dumps/report.txt || { log "switch stopped: the live database could not be read, so the copy is an older one"; exit 1; }
  echo "$started" > $C/dumps/.switch-copy
  log "switching to live"
  [ -f $C/secrets/auth.env.live ] && cp $C/secrets/auth.env.live $C/secrets/auth.env
  [ -f $C/secrets/functions.env.live ] && cp $C/secrets/functions.env.live $C/secrets/functions.env
  # Payment notices from Stripe: made here, before anything else changes.
  cp $R/standby/tools/stripe-webhooks.mjs $C/build/
  (cd $C/build && STRIPE_KEY="$(sed -n 's/^STRIPE_SECRET_KEY=//p' $C/secrets/functions.env.live)" node stripe-webhooks.mjs $C/secrets/generated.env) >> /var/log/castslate-sync.log 2>&1 && log "payment notices ready" || log "payment notices could NOT be set up"
  echo live > $C/mode; MODE=live
  systemctl disable --now castslate-copy-db.timer
  set -a; . $C/secrets/core.env; . $C/secrets/generated.env; [ -f $C/secrets/vault.env ] && . $C/secrets/vault.env; set +a
  dc exec -T db psql -U supabase_admin -d postgres -q -v ON_ERROR_STOP=1 \
    -v svc="$SERVICE_ROLE_KEY" -v anon="$ANON_KEY" -v admin="$ADMIN_CAMPAIGN_SECRET" -v news_token="$(openssl rand -hex 32)" -v gemini="${GEMINI_API_KEY:-}" \
    -f /dev/stdin < $O/go-live.sql >> /var/log/castslate-sync.log 2>&1 && log "database pointed at this server; timed jobs switched on"
fi

# Timed jobs only ever run on the live server.
if [ "$MODE" = live ]; then export CRON_JOBS=on; else export CRON_JOBS=off; fi

# Server functions, built into single files so nothing is downloaded when they start.
src_hash=$( (cd $R && git ls-files -s supabase/functions standby/extra-functions standby/router standby/compat standby/tools/bundle-functions.mjs) | sha256sum | cut -c1-16)
if [ "$src_hash" != "$(cat $C/built/.hash 2>/dev/null)" ]; then
  B=$C/build
  [ -f $B/package.json ] || (cd $B && npm init -y >/dev/null && npm i -s esbuild @supabase/supabase-js@2.45.4 aws4fetch@1.0.20 @aws-sdk/client-s3@3.1190.0 stripe@14 @vercel/og@0.8.5 >/dev/null 2>&1 && printf '@jsr:registry=https://npm.jsr.io\n' > .npmrc && npm i -s @jsr/std__encoding@1 >/dev/null 2>&1)
  cp $R/standby/tools/bundle-functions.mjs $B/
  rm -rf $C/built.new && mkdir -p $C/built.new/main && cp $R/standby/router/index.ts $C/built.new/main/
  if (cd $B && node bundle-functions.mjs $R/supabase/functions,$R/standby/extra-functions $C/built.new $R/standby/compat >> /var/log/castslate-sync.log 2>&1); then
    echo "$src_hash" > $C/built.new/.hash; rm -rf $C/built.old; mv $C/built $C/built.old; mv $C/built.new $C/built
    dc restart functions >/dev/null 2>&1; log "functions rebuilt $src_hash"
  else log "function build failed, kept the previous build"; fi
fi

dc up -d --wait db >/dev/null 2>&1 || log "database did not start"
dc exec -T db psql -X -q -U supabase_admin -d postgres -f /dev/stdin < $O/ensure.sql >/dev/null 2>&1
dc up -d --remove-orphans >/dev/null 2>&1 || log "compose up failed"
# A changed front door (Caddyfile) is checked first, then the gateway starts again with it.
gate=$(sha256sum < $O/Caddyfile)
if [ "$gate" != "$(cat $C/.gateway-sha 2>/dev/null)" ]; then
  if dc run --rm -T --no-deps gateway caddy validate --config /etc/caddy/Caddyfile >> /var/log/castslate-sync.log 2>&1; then
    dc up -d --no-deps --force-recreate gateway >/dev/null 2>&1 && echo "$gate" > $C/.gateway-sha && log "gateway restarted with the new Caddyfile"
  else log "new Caddyfile is not valid, kept the running gateway"; fi
fi

# A rehearsal of the switch: runs once for each new word in the REHEARSAL file ("off" = none).
want=$(cat $O/REHEARSAL 2>/dev/null || echo off)
if [ "$MODE" = standby ] && [ "$want" != off ] && [ "$want" != "$(cat $C/.rehearsal-done 2>/dev/null)" ] && [ -f $C/dumps/.last-ok ]; then
  echo "$want" > $C/.rehearsal-done; log "rehearsal $want"; bash $O/rehearsal.sh; exit 0
fi

# First data: copy the live database once the keys to read it have arrived, and again if the
# copy steps themselves changed. A failed copy waits for the nightly run or a fix.
if [ "$MODE" = standby ] && [ -f $C/secrets/copy.env ] && [ "$(cat $O/copy-db.sh $O/after-restore.sql | sha256sum)" != "$(cat $C/dumps/.copy-hash 2>/dev/null)" ]; then
  systemctl start --no-block castslate-copy-db.service
fi

# Web port: only Cloudflare may reach it. Docker's published ports skip the INPUT rules made in
# setup.sh, so the rule has to sit in Docker's own DOCKER-USER chain. Rebuilt only from a good list.
nets=$(curl -fsS -m 15 https://www.cloudflare.com/ips-v4 | grep -E '^[0-9.]+/[0-9]+$')
wan=$(ip -o -4 route show default | awk '{print $5; exit}')
if [ "$(echo "$nets" | wc -l)" -ge 10 ] && [ -n "$wan" ] && iptables -n -L DOCKER-USER >/dev/null 2>&1; then
  { echo '*filter'; echo ':CASTSLATE-WEB - [0:0]'
    for net in $nets; do echo "-A CASTSLATE-WEB -s $net -j RETURN"; done
    echo '-A CASTSLATE-WEB -j DROP'; echo COMMIT; } | iptables-restore --noflush \
  && { iptables -C DOCKER-USER -i "$wan" -p tcp --dport 443 -j CASTSLATE-WEB 2>/dev/null || iptables -I DOCKER-USER 1 -i "$wan" -p tcp --dport 443 -j CASTSLATE-WEB; } \
  || log "web port rule could not be set"
fi

# The limited way in for the owner's writing tasks (task-access.sql), again whenever that file changes.
if [ "$MODE" = live ] && [ "$(sha256sum < $O/task-access.sql)" != "$(cat $C/dumps/.task-access 2>/dev/null)" ]; then
  if dc exec -T db psql -X -q -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -f /dev/stdin < $O/task-access.sql > $C/dumps/task-access.log 2>&1; then
    sha256sum < $O/task-access.sql > $C/dumps/.task-access; log "writing tasks' access set up"
  else log "writing tasks' access FAILED"; fi
fi

# Just after the switch: fetch anything new that open pages still sent to the old server.
if [ "$MODE" = live ]; then bash $O/catch-up.sh; fi

# Once live: a backup every night (first sync after 08:00 UTC), and one soon after the switch.
if [ "$MODE" = live ] && [ "$(date -u +%F)" != "$(cat $C/dumps/.backup-day 2>/dev/null)$([ -f $C/dumps/.counts-tried ] || echo first)" ] && { [ ! -f $C/dumps/.last-backup ] || [ ! -f $C/dumps/.counts-tried ] || [ "$(date -u +%H)" -ge 8 ]; }; then
  date -u +%F > $C/dumps/.backup-day; touch $C/dumps/.counts-tried; bash $O/backup-db.sh
fi

# A database update asked for in the DB_UPDATE file: each new line is done once.
want=$(head -1 $O/DB_UPDATE 2>/dev/null || echo off)
if [ "$MODE" = live ] && [ "$want" != off ] && [ "$want" != "$(cat $C/.db-update-done 2>/dev/null)" ]; then
  echo "$want" > $C/.db-update-done; log "database update: $want"; bash $O/update-db.sh $want
fi

# Health facts for the monthly check and the crash alarm. Only "ok" or "look": the page is public, so it never says what is wrong.
if [ -z "$(find $C/dumps/.updates -mmin -720 2>/dev/null)" ]; then timeout 60 apt list --upgradable 2>/dev/null | grep -c -- '-security' > $C/dumps/.updates; fi
disk=$(df --output=pcent / | tail -1 | tr -dc 0-9)

# The news and events timers' key: made again if it does not open. Then, once per word, a real test of the news timer.
if [ "$MODE" = live ]; then
  dc exec -T db psql -X -q -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -f /dev/stdin < $O/news-key.sql >/dev/null 2>>/var/log/castslate-sync.log || log "news key check failed"
  want=$(head -1 $O/NEWS_TEST 2>/dev/null || echo off)
  if [ "$want" != off ] && [ "$want" != "$(cat $C/.news-test-done 2>/dev/null)" ]; then echo "$want" > $C/.news-test-done; . $O/news-test.sh "$want"; fi
fi
{ dc exec -T db psql -X -q -U supabase_admin -d postgres -tA -f /dev/stdin < $O/timer-check.sql 2>&1 | grep -vE '^(DETAIL|CONTEXT|LINE|HINT)' | cut -c1-300; cat $C/dumps/news-test.txt 2>/dev/null; } > $C/public/timer-check.tmp; mv $C/public/timer-check.tmp $C/public/timer-check.txt; rm -f $C/public/timer-check.json

# Status page (no secrets).
q() { dc exec -T db psql -U supabase_admin -d postgres -tAc "$1" 2>/dev/null | tr -d '\r'; }
jq -n --arg mode "$MODE" --arg code "$after" --arg functions "$(cat $C/built/.hash 2>/dev/null)" \
  --arg last_copy "$(cat $C/dumps/.last-ok 2>/dev/null)" --arg copy_report "$(tail -c 900 $C/dumps/report.txt 2>/dev/null)" \
  --arg members "$(q 'select count(*) from auth.users')" --arg castings "$(q 'select count(*) from public.castings')" \
  --arg jobs "$(q "select count(*) filter (where active) || '/' || count(*) from cron.job")" --arg launch "$(q 'show cron.launch_active_jobs')" \
  --arg job_runs "$(q "select coalesce(string_agg(x, '; '), 'none') from (select coalesce(j.jobname, d.jobid::text) || ' ' || d.status || ' x' || count(*) || ' last ' || to_char(max(d.start_time) at time zone 'UTC', 'MM-DD HH24:MI') x from cron.job_run_details d left join cron.job j using (jobid) group by j.jobname, d.jobid, d.status) t")" \
  --arg window "$(q "select coalesce(string_agg(x, '; '), 'none') from (select 'log ' || coalesce(l->>'fn','?') || '/' || coalesce(l->>'kind','?') || ' ' || count(*) || ' to ' || count(distinct coalesce(l->>'to_email', l->>'to_addr', l->>'recipient', l->>'to')) x from (select to_jsonb(e) l from public.email_log e) t where coalesce(l->>'sent_at', l->>'created_at')::timestamptz between '2026-12-30 22:52Z' and '2026-12-30 22:59Z' group by l->>'fn', l->>'kind' union all select 'claims ' || kind || ' ' || count(*) || ' to ' || count(distinct email) from public.email_send_ledger where claimed_at between '2026-12-30 22:52Z' and '2026-12-30 22:59Z' group by kind) t")" \
  --arg memory "$(free -m | awk '/Mem:/{m=$3"/"$2} /Swap:/{print m" MB, swap "$3"/"$2" MB"}')" \
  --arg dbv "$(q 'show server_version' | cut -d' ' -f1)" --arg disk "${disk}% used" --arg restart "$([ -f /var/run/reboot-required ] && echo "yes, since $(date -u -r /var/run/reboot-required +%F)" || echo no)" \
  --arg updates "$([ "$(cat $C/dumps/.updates 2>/dev/null || echo 0)" -gt 0 ] && echo waiting || echo ok)" --arg up "$(uptime -p)" \
  --arg security "$([ "$(q "select (select count(*) from pg_class c where c.relnamespace='public'::regnamespace and c.relkind in ('r','p') and not c.relrowsecurity) + (select count(*) from pg_class c where c.relnamespace='public'::regnamespace and c.relkind='v' and not coalesce(array_to_string(c.reloptions,',') ~ 'security_invoker=(true|on|1)', false) and has_table_privilege('anon', c.oid, 'select'))")" = 0 ] && echo ok || echo look)" \
  --arg failed "$(q "select count(*) from cron.job_run_details where status='failed' and start_time > now() - interval '24 hours'")" \
  --arg keys "$(ls $C/secrets | grep -c '\.env' )" \
  --arg services "$(dc ps --format '{{.Service}}={{.State}}' 2>/dev/null | tr '\n' ' ')" \
  --arg late "$(cat $C/dumps/catch-up.txt 2>/dev/null)" --arg tasks "$([ -f $C/dumps/.task-access ] && echo ok; grep -a ERROR $C/dumps/task-access.log 2>/dev/null | head -2 | cut -c1-200)" --arg payments "$(grep -c '^STRIPE_WEBHOOK_SECRET=whsec_' $C/secrets/generated.env 2>/dev/null)" --arg switch "$(grep -aE 'switch|payment notices|database pointed|old admin' /var/log/castslate-sync.log | tail -5)" --arg backup "$(cat $C/dumps/.last-backup 2>/dev/null)" --arg checked "$(date -u +%FT%TZ)" \
  '{mode:$mode, code:$code, functions_build:$functions, last_db_copy:$last_copy, copy_report:$copy_report, timed_jobs_active:$jobs, timed_jobs_allowed:$launch, timed_job_runs_here:$job_runs, live_emails_during_first_copy:$window, memory:$memory, members:$members, castings:$castings, key_files:$keys, services:$services, last_backup:$backup, payment_notices_ready:$payments, switch_log:$switch, catch_up:$late, writing_tasks:$tasks, database_version:$dbv, disk:$disk, up:$up, security_updates:$updates, restart_needed:$restart, table_protection:$security, timed_job_failures_24h:$failed, checked:$checked}' \
  > $C/public/status.json.tmp && mv $C/public/status.json.tmp $C/public/status.json
