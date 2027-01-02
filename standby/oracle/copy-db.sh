#!/bin/bash
# CastSlate standby: copy the live database onto this server (nightly, and once at first setup).
# Reads the live Supabase database with the read-only login backup_reader; if Supabase can't be
# reached, uses the newest weekly copy in Cloudflare R2. Checks every table's row count against
# the source. Never runs once the server is live (/opt/castslate/mode = live).
# Changing this file or after-restore.sql makes a standby take a fresh copy (last: 2026-12-31 00:12).
set -uo pipefail
C=/opt/castslate; O=$C/repo/standby/oracle; D=$C/dumps
DC="docker compose -f $O/docker-compose.yml"
log() { echo "$(date -u +%FT%TZ) $*" | tee -a $D/report.txt; }
[ "$(cat $C/mode 2>/dev/null)" = live ] && { echo "Live server: the copy never overwrites live data."; exit 0; }
[ -f $C/secrets/copy.env ] || { echo "No keys to read the live database yet."; exit 1; }
set -a; . $C/secrets/copy.env; set +a
: > $D/report.txt; rm -f $D/.last-ok
cat $O/copy-db.sh $O/after-restore.sql | sha256sum > $D/.copy-hash
cp $C/repo/tools/db-backup/count-rows.sql $C/repo/tools/db-backup/compare.py $D/
SRC="-h aws-1-us-east-1.pooler.supabase.com -p 5432 -U backup_reader.mvqhqbjjvgkftninjcby -d postgres"
rm -f $D/new.dump $D/live-*.txt
source=""
if $DC exec -T -e PGPASSWORD="$BACKUP_DB_PASSWORD" db psql -X -q -tA $SRC -v ON_ERROR_STOP=1 -f /dumps/count-rows.sql -o /dumps/live-before.txt 2>> $D/report.txt \
   && $DC exec -T -e PGPASSWORD="$BACKUP_DB_PASSWORD" db pg_dump $SRC --format=custom --compress=6 --file=/dumps/new.dump 2>> $D/report.txt \
   && $DC exec -T -e PGPASSWORD="$BACKUP_DB_PASSWORD" db psql -X -q -tA $SRC -f /dumps/count-rows.sql -o /dumps/live-after.txt 2>> $D/report.txt; then
  source="live Supabase"
elif rm -f $D/new.dump $D/live-*.txt; [ -n "$(find $D/last-good.dump -mmin -2160 -size +1M 2>/dev/null)" ]; then
  # This server's own last good copy (up to 36 hours old) is newer than the weekly one in R2.
  log "Live Supabase could not be read; keeping this server's own last good copy."
  cp -p $D/last-good.dump $D/new.dump && source="this server's copy of $(date -u -r $D/last-good.dump +%FT%TZ)"
else
  log "Live Supabase could not be read; using the newest copy in Cloudflare R2."
  R2="-e RCLONE_CONFIG_R2_TYPE=s3 -e RCLONE_CONFIG_R2_PROVIDER=Cloudflare -e RCLONE_CONFIG_R2_REGION=auto -e RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
      -e RCLONE_CONFIG_R2_ENDPOINT=https://97d0d3766d32ac099d7f5c45d7c4fc6f.r2.cloudflarestorage.com \
      -e RCLONE_CONFIG_R2_ACCESS_KEY_ID=$R2_ACCESS_KEY_ID -e RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=$R2_SECRET_ACCESS_KEY"
  newest=$(docker run --rm $R2 rclone/rclone lsf r2:castslate-db-backups/database/ 2>/dev/null | sort | tail -1)
  [ -n "$newest" ] && docker run --rm $R2 -v $D:/d rclone/rclone copyto "r2:castslate-db-backups/database/$newest" /d/new.dump 2>> $D/report.txt \
    && source="R2 copy $newest"
fi
[ -s $D/new.dump ] || { log "FAILED: no database copy could be made."; exit 1; }
log "Copy taken from $source."

$DC stop auth rest functions realtime >/dev/null 2>&1
PSQL="$DC exec -T db psql -X -q -U supabase_admin -d postgres"
$PSQL -v ON_ERROR_STOP=1 <<'SQL'
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['backup_reader','supabase_etl_admin','supabase_privileged_role','supabase_read_only_user','dashboard_user'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF;
  END LOOP; END $$;
CREATE EXTENSION IF NOT EXISTS pg_cron;
DROP EXTENSION IF EXISTS pg_net;
DROP SCHEMA IF EXISTS public CASCADE;
DROP SCHEMA IF EXISTS auth CASCADE;
DROP SCHEMA IF EXISTS storage CASCADE;
-- pg_restore with --schema restores what is IN each schema, not the schema itself.
CREATE SCHEMA public; CREATE SCHEMA auth; CREATE SCHEMA storage;
-- Kept outside public, as in Supabase, so clearing public never removes it.
CREATE EXTENSION pg_net WITH SCHEMA extensions;
GRANT ALL ON SCHEMA public TO postgres;
GRANT USAGE ON SCHEMA public, storage TO anon, authenticated, service_role;
DELETE FROM cron.job;
SQL
$DC exec -T db pg_restore -U supabase_admin -d postgres --no-owner --schema=public --schema=auth --schema=storage /dumps/new.dump 2> $D/restore.err
log "Restore finished with $(grep -c 'error:' $D/restore.err) messages (role and extension notices are expected)."
$DC exec -T db pg_restore -U supabase_admin -d postgres --data-only --schema=cron --table=job /dumps/new.dump 2>> $D/restore.err
. $C/secrets/core.env
$PSQL -v ON_ERROR_STOP=1 -v pw="$POSTGRES_PASSWORD" -f /dev/stdin < $O/after-restore.sql 2> >(sed "s/$POSTGRES_PASSWORD/***/g" >> $D/report.txt) || { log "after-restore had errors"; after=failed; }
$PSQL -tA -f /dumps/count-rows.sql -o /dumps/restored.txt
ok=1
if [ -f $D/live-before.txt ]; then
  python3 -I $D/compare.py $D/live-before.txt $D/live-after.txt $D/restored.txt $D/compare.json >> $D/report.txt 2>&1 && ok=0
else
  log "Row counts not compared (R2 copy has no live counts)."; ok=0
fi
$DC up -d >/dev/null 2>&1
if [ "${after:-ok}" = failed ]; then log "FAILED: the steps after the copy did not finish."; exit 1
elif [ $ok = 0 ]; then date -u +%FT%TZ > $D/.last-ok; log "OK: standby database matches the copy."; mv -f $D/new.dump $D/last-good.dump
else log "FAILED: row counts differ, see compare.json."; exit 1; fi
