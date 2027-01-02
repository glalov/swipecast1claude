#!/bin/bash
# For the first hours after the switch: pages still open in someone's browser keep talking to the
# old server until they reload. Brings NEW rows made there after the final copy (sign-ups,
# applications, messages, castings, unsubscribes...) over here, once each. Never changes or removes
# a row that is already here, and sends no emails (triggers are off while it adds them).
set -uo pipefail
C=/opt/castslate; O=$C/repo/standby/oracle; D=$C/dumps
since=$(cat $D/.switch-copy 2>/dev/null) || exit 0; [ -n "$since" ] || exit 0
[ $(( $(date +%s) - $(date -d "$since" +%s) )) -lt 43200 ] || exit 0
set -a; . $C/secrets/copy.env; set +a
DC="docker compose -f $O/docker-compose.yml exec -T"
SRC="-h aws-1-us-east-1.pooler.supabase.com -p 5432 -U backup_reader.mvqhqbjjvgkftninjcby -d postgres"
here() { $DC db psql -X -q -tA -U supabase_admin -d postgres -v ON_ERROR_STOP=1 "$@"; }
there() { $DC -e PGPASSWORD="$BACKUP_DB_PASSWORD" -e PGCONNECT_TIMEOUT=10 db psql -X -q -tA $SRC -v ON_ERROR_STOP=1 "$@"; }
there -c 'select 1' >/dev/null 2>&1 || { echo "old server can't be read" > $D/catch-up.txt; exit 0; }
total=0; bad=""
for t in auth.users auth.identities auth.sessions auth.refresh_tokens public.profiles public.profile_private public.castings public.roles public.applications public.messages public.email_unsubscribes public.class_booking_requests public.checkout_consents public.member_mailing_lists; do
  cols=$(here -c "select string_agg(quote_ident(attname), ',' order by attnum) from pg_attribute where attrelid = to_regclass('$t') and attnum > 0 and not attisdropped and attgenerated = ''")
  [ -n "$cols" ] || continue
  when=$(here -c "select attname from pg_attribute where attrelid = to_regclass('$t') and attname in ('created_at','unsubscribed_at','joined_at','updated_at') and not attisdropped order by attname limit 1"); [ -n "$when" ] || { bad="$bad $t(no date)"; continue; }
  there -c "copy (select $cols from $t where $when > '$since') to stdout" > $D/late.tsv 2>/dev/null || { bad="$bad $t"; continue; }
  [ -s $D/late.tsv ] || continue
  n=$( { echo "begin; set local session_replication_role = replica; create temp table late on commit drop as select $cols from $t limit 0; copy late ($cols) from stdin;"; cat $D/late.tsv; echo '\.'; echo "with a as (insert into $t ($cols) select $cols from late on conflict do nothing returning 1) select count(*) from a; commit;"; } | here -f /dev/stdin 2>/dev/null | tail -1 )
  [[ "$n" =~ ^[0-9]+$ ]] && { total=$((total+n)); [ "$n" -gt 0 ] && echo "$(date -u +%FT%TZ) catch-up: $n new in $t" >> /var/log/castslate-sync.log; } || bad="$bad $t"
done
rm -f $D/late.tsv
echo "$(date -u +%H:%M) added $total${bad:+, not checked:$bad}" > $D/catch-up.txt
