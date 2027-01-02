#!/bin/bash
# CastSlate live server: moves the database program to a newer version of the same major release.
# Started by sync.sh when standby/oracle/DB_UPDATE holds a new line ("off" = nothing):
#   test <tag> <word>   pull the new version and load tonight's backup into it, away from the live site
#   go <tag> <word>     the real update: needs a passed test of the same tag in the last 2 days
#   recover             after a power cut in the middle: put the old version back
# "go": backup, everything stops, an exact copy of the data is kept, the new version starts alone and
# is checked. Any doubt = old version and that copy come back before a member can write anything.
# After the site is on, a late problem only brings the old program back and keeps the data.
# Report (no member data): https://api.castslate.com/.standby/db-update.json
set -uo pipefail
C=${C:-/opt/castslate}; O=${O:-$C/repo/standby/oracle}; D=$C/dumps; OV=$C/db-override.yml; MARK=$C/db-update.running
what=${1:?}; tag=${2:-}; word=${3:-}; IMG=supabase/postgres:$tag
LOG=${LOG:-/var/log/castslate-sync.log}; CHECK_URL=${CHECK_URL:-https://api.castslate.com}
log() { echo "$(date -u +%FT%TZ) db update: $*" >> $LOG; }
say() { log "$1: $2"; jq -n --arg state "$1" --arg detail "$2" --arg tag "$tag" --arg word "$word" --arg at "$(date -u +%FT%TZ)" '{state:$state, detail:$detail, version:$tag, word:$word, at:$at}' > $C/public/db-update.json; }
dc() { if [ -f $OV ]; then docker compose -f $O/docker-compose.yml -f $OV "$@"; else docker compose -f $O/docker-compose.yml "$@"; fi; }
sql() { dc exec -T db psql -X -q -tA -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -c "$1" 2>>$LOG | tr -d '\r'; }
others="auth rest functions realtime"
KEY=$C/secrets/db-root.key

# What must be the same before and after. The vault line proves the database still has its own secret key.
FACTS="select 'tables ' || (select count(*) from pg_class where relkind in ('r','p') and relnamespace in ('public'::regnamespace,'auth'::regnamespace))
  || ' members ' || (select count(*) from auth.users) || ' castings ' || (select count(*) from public.castings) || ' jobs ' || (select count(*) from cron.job)
  || ' policies ' || (select count(*) from pg_policy) || ' functions ' || (select count(*) from pg_proc where pronamespace='public'::regnamespace)"
VAULT="select coalesce(md5(string_agg(coalesce(decrypted_secret,'-'), ',' order by name)), 'none') from vault.decrypted_secrets"
# Every add-on the database uses must load in this version.
LIBS="do \$x\$ declare l text; begin for l in select distinct probin from pg_proc where probin is not null and prolang=(select oid from pg_language where lanname='c') loop execute format('load %L', l); end loop; end \$x\$"

# The old version comes back with the database's own key too: a new container would otherwise make a new one.
start_old() { rm -f $OV; [ -s $KEY ] && printf 'services:\n  db:\n    volumes:\n      - %s:/etc/postgresql-custom/pgsodium_root.key:ro\n' "$KEY" > $OV; dc up -d --wait db >>$LOG 2>&1; dc up -d >>$LOG 2>&1
  [ "$(sql 'select 1')" = 1 ] || { say failed "the old version did NOT start again; the next sync tries again"; exit 1; }; }
undo_with_copy() {
  say undoing "$1"; docker compose -f $O/docker-compose.yml stop -t 60 $others db >>$LOG 2>&1
  if [ -f $C/pgdata.before/PG_VERSION ] && [ -f $C/pgdata.before.ok ]; then
    rm -rf $C/pgdata.failed && mv $C/pgdata $C/pgdata.failed && mv $C/pgdata.before $C/pgdata && rm -f $C/pgdata.before.ok && rm -rf $C/pgdata.failed; fi
  start_old; rm -f $MARK; say undone "$1. The old version is back with all data."; exit 1; }
undo_program() { say undoing "$1"; start_old; rm -f $MARK; say undone "$1. The old version is back; data kept."; exit 1; }
answers() { local k; k=$(sed -n 's/^ANON_KEY=//p' $C/secrets/core.env | tr -d '"'"'")
  [ "$(curl -s -m 10 -o /dev/null -w '%{http_code}' -H "apikey: $k" $CHECK_URL/auth/v1/health)" = 200 ] \
  && [ "$(curl -s -m 10 -o /dev/null -w '%{http_code}' -H "apikey: $k" -H "Authorization: Bearer $k" "$CHECK_URL/rest/v1/castings?select=id&limit=1")" = 200 ]; }

if [ "$what" = recover ]; then
  export CRON_JOBS=on
  case "$(cat $MARK 2>/dev/null)" in alone) undo_with_copy "interrupted during the update";; open) undo_program "interrupted after the update";; *) rm -f $MARK; start_old;; esac; exit
fi

echo "$tag" | grep -qE '^17\.[0-9]+\.[0-9.]+$' || { say refused "not a version of the same major release"; exit 1; }
free=$(df --output=avail -BM $C | tail -1 | tr -dc 0-9); size=$(du -sm $C/pgdata | cut -f1)
[ "$free" -gt $((size * 2 + 5000)) ] || { say refused "not enough free disk space"; exit 1; }

if [ "$what" = test ]; then
  say testing "getting the new version and a fresh backup"
  docker pull -q $IMG >>$LOG 2>&1 || { say failed "the new version could not be downloaded"; exit 1; }
  old=$(cat $D/.last-backup 2>/dev/null); bash $O/backup-db.sh
  [ "$(cat $D/.last-backup)" != "$old" ] || { say failed "the backup did not work"; exit 1; }
  docker rm -fv castslate-dbtest >/dev/null 2>&1
  # No network: nothing in the copy can reach anyone. Timed jobs off.
  docker run -d --name castslate-dbtest --network none --memory 700m -e POSTGRES_PASSWORD=test -e POSTGRES_HOST=/var/run/postgresql -v $D/nightly.dump:/nightly.dump:ro $IMG \
    postgres -c config_file=/etc/postgresql/postgresql.conf -c shared_buffers=64MB -c cron.launch_active_jobs=off >>$LOG 2>&1
  t() { docker exec castslate-dbtest psql -X -q -tA -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -c "$1" 2>>$LOG; }
  ok=no; for i in $(seq 60); do sleep 3; [ "$(docker logs castslate-dbtest 2>&1 | grep -c 'init process complete')" -gt 0 ] && [ "$(t 'select 1')" = 1 ] && { ok=yes; break; }; done
  if [ $ok = yes ]; then
    # The same steps copy-db.sh uses; notices about roles are expected, the counts decide.
    docker exec -i castslate-dbtest psql -X -q -U supabase_admin -d postgres > $D/dbtest-restore.log 2>&1 <<'SQL'
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['backup_reader','supabase_etl_admin','supabase_privileged_role','supabase_read_only_user','dashboard_user','castslate_writer'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF;
  END LOOP; END $$;
CREATE EXTENSION IF NOT EXISTS pg_cron;
DROP EXTENSION IF EXISTS pg_net;
DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS auth CASCADE; DROP SCHEMA IF EXISTS storage CASCADE;
CREATE SCHEMA public; CREATE SCHEMA auth; CREATE SCHEMA storage;
CREATE EXTENSION pg_net WITH SCHEMA extensions;
SQL
    docker exec castslate-dbtest pg_restore -U supabase_admin -d postgres --no-owner --schema=public --schema=auth --schema=storage /nightly.dump >> $D/dbtest-restore.log 2>&1
    now=$(t "select (select count(*) from auth.users) || '/' || (select count(*) from public.castings)"); live=$(sql "select (select count(*) from auth.users) || '/' || (select count(*) from public.castings)")
    [ -n "$now" ] && [ "${now%/*}" -ge $(( ${live%/*} - 5 )) ] && [ "${now#*/}" -ge $(( ${live#*/} - 5 )) ] && t "$LIBS" >/dev/null || ok="rows or add-ons did not match"
  fi
  docker rm -fv castslate-dbtest >/dev/null 2>&1
  [ "$ok" = yes ] || { say failed "the new version did not pass the test ($ok)"; exit 1; }
  echo "$tag" > $C/.db-test-ok; say tested "the new version loaded tonight's backup correctly"; exit 0
fi

[ "$what" = go ] || exit 1
[ "$(cat $C/.db-test-ok 2>/dev/null)" = "$tag" ] && [ -n "$(find $C/.db-test-ok -mmin -2880)" ] || { say refused "this version has not passed a test in the last 2 days"; exit 1; }
say updating "taking a backup"
old=$(cat $D/.last-backup 2>/dev/null); bash $O/backup-db.sh
[ "$(cat $D/.last-backup)" != "$old" ] || { say failed "the backup did not work; nothing was changed"; exit 1; }
sql "$LIBS" >/dev/null || { say failed "the check itself does not work on the old version; nothing was changed"; exit 1; }
vault=$(sql "$VAULT"); [ -n "$vault" ] || vault=unreadable

# The key that opens the database's own secrets lives inside the old container: keep it.
# docker cp makes it root's; the database's own user must be able to read it, or neither version starts.
db=$(dc ps -q db)
docker cp -a $db:/etc/postgresql-custom/pgsodium_root.key $KEY.new >>$LOG 2>&1 && [ -s $KEY.new ] && chown --reference=$C/pgdata/PG_VERSION $KEY.new || { say failed "the database's own key could not be kept; nothing was changed"; exit 1; }
mv $KEY.new $KEY

say updating "switching; sign-in is off for a few minutes"
# A copy left by an earlier update goes first: "recover" must never bring back old data.
rm -f $C/pgdata.before.ok && rm -rf $C/pgdata.before || { say failed "the earlier safety copy could not be removed; nothing was changed"; exit 1; }
echo alone > $MARK
dc stop -t 30 $others >>$LOG 2>&1
facts=$(sql "$FACTS")
[ -n "$facts" ] || { rm -f $MARK; start_old; say failed "the database could not be counted; nothing was changed"; exit 1; }
dc stop -t 90 db >>$LOG 2>&1
cp -a $C/pgdata $C/pgdata.before && sync && touch $C/pgdata.before.ok || undo_with_copy "the safety copy could not be made"
printf 'services:\n  db:\n    image: %s\n    volumes:\n      - %s:/etc/postgresql-custom/pgsodium_root.key:ro\n' "$IMG" "$KEY" > $OV
CRON_JOBS=off dc up -d --wait --wait-timeout 180 db >>$LOG 2>&1 || undo_with_copy "the new version did not start"
[ "$(sql 'show server_version' | cut -d' ' -f1)" = "$(echo $tag | cut -d. -f1,2)" ] || undo_with_copy "the version number is not the expected one"
# Sorting rules can differ between versions: then every index is rebuilt.
if [ "$(sql "select count(*) from pg_database where datname='postgres' and datcollversion is distinct from pg_database_collation_actual_version(oid)")" != 0 ]; then
  log "rebuilding indexes"; sql "set statement_timeout=0" ; sql "reindex database postgres" >/dev/null || undo_with_copy "indexes could not be rebuilt"
  sql "alter database postgres refresh collation version" >/dev/null || undo_with_copy "indexes could not be rebuilt"
fi
sql "$LIBS" >/dev/null || undo_with_copy "an add-on does not load"
[ "$(sql "$FACTS")" = "$facts" ] || undo_with_copy "the counts are not the same as before"
[ "$vault" = unreadable ] || [ "$(sql "$VAULT")" = "$vault" ] || undo_with_copy "the database's own secrets do not open"

echo open > $MARK
CRON_JOBS=on dc up -d --wait --wait-timeout 180 db >>$LOG 2>&1 || undo_program "the new version did not start again"
export CRON_JOBS=on; dc up -d >>$LOG 2>&1
ok=no; for i in $(seq 36); do sleep 5; answers && { ok=yes; break; }; done
[ $ok = yes ] || undo_program "sign-in or data did not come back"
rm -f $MARK; echo "$tag" > $C/.db-updated
say updated "the new version runs and every check passed"
