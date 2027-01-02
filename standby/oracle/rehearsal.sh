#!/bin/bash
# CastSlate standby: a full rehearsal of the switch, on the copy. Started by sync.sh when the
# REHEARSAL file holds a new word. Real members can't be reached: functions run with the email
# guard, timed jobs stay off, the database can't call the outside, and files go to the test bucket.
# Always ends by putting the normal standby settings back and taking a fresh copy of the live data.
# Results (no member data, no keys): https://api.castslate.com/.standby/rehearsal.json
set -uo pipefail
C=/opt/castslate; O=$C/repo/standby/oracle; P=$C/public; S=$C/secrets
[ "$(cat $C/mode 2>/dev/null)" = live ] && exit 1
BASE="docker compose -f $O/docker-compose.yml"; FULL="$BASE -f $O/rehearsal-compose.yml"
log() { echo "$(date -u +%FT%TZ) rehearsal: $*" >> /var/log/castslate-sync.log; }
wan=$(ip -o -4 route show default | awk '{print $5; exit}')
finish() {
  [ -n "${dbip:-}" ] && iptables -D DOCKER-USER -s "$dbip" -o "$wan" -j DROP 2>/dev/null
  $BASE exec -T db psql -q -U supabase_admin -d postgres -c 'update cron.job set active=false; truncate net.http_request_queue;' >/dev/null 2>&1
  $BASE up -d --remove-orphans >/dev/null 2>&1
  rm -f $S/rehearsal-auth.env $S/rehearsal-functions.env
  systemctl start --no-block castslate-copy-db.service
  log "finished; normal standby settings are back"
}
trap finish EXIT
echo '{"state":"starting"}' > $P/rehearsal.json
export CRON_JOBS=off
umask 077
WH="whsec_$(openssl rand -hex 24)"
printf 'STRIPE_WEBHOOK_SECRET=%s\n' "$WH" > $S/rehearsal-functions.env
printf 'GOTRUE_SMTP_HOST=mailbox\nGOTRUE_SMTP_PORT=1025\nGOTRUE_SMTP_USER=\nGOTRUE_SMTP_PASS=\nGOTRUE_SECURITY_CAPTCHA_ENABLED=false\n' > $S/rehearsal-auth.env
umask 022
# The database may talk to the server's own gateway, never to the outside.
dbip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$($BASE ps -q db)")
[ -n "$dbip" ] && iptables -I DOCKER-USER 1 -s "$dbip" -o "$wan" -j DROP || { log "could not fence the database"; exit 1; }
set -a; . $S/core.env; . $S/generated.env; set +a
# The same step the real switch uses; timed jobs still can't run by themselves (CRON_JOBS=off).
$BASE exec -T db psql -U supabase_admin -d postgres -q -v ON_ERROR_STOP=1 -v svc="$SERVICE_ROLE_KEY" -v anon="$ANON_KEY" -v admin="$ADMIN_CAMPAIGN_SECRET" \
  -v news_token="$(openssl rand -hex 32)" -v gemini="" -f /dev/stdin < $O/go-live.sql > $C/dumps/rehearsal-golive.txt 2>&1
golive=$?
$FULL up -d >/dev/null 2>&1; sleep 12
cp $C/repo/standby/tools/stripe-webhooks.mjs $C/repo/standby/tests/rehearsal.mjs $C/repo/standby/compat/outside-guard.ts $C/build/
( cd $C/build && node_modules/.bin/esbuild outside-guard.ts --format=esm --outfile=outside-guard.mjs --log-level=error )
COMPOSE_BASE="$BASE" COMPOSE_FULL="$FULL" BUILD_DIR=$C/build SECRETS=$S OUT=$P/rehearsal.json GOLIVE=$golive WEBHOOK_SECRET="$WH" \
  R2_ID="$(sed -n 's/^R2_ACCESS_KEY_ID=//p' $S/functions.env.live)" R2_SECRET="$(sed -n 's/^R2_SECRET_ACCESS_KEY=//p' $S/functions.env.live)" \
  STRIPE_KEY="$(sed -n 's/^STRIPE_SECRET_KEY=//p' $S/functions.env.live)" \
  timeout 1500 node $C/build/rehearsal.mjs >> /var/log/castslate-sync.log 2>&1
log "tests ended with $?"
