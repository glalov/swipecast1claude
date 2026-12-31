#!/bin/bash
# CastSlate live server: nightly database backup to Cloudflare R2 (private bucket), same place and
# names as the weekly GitHub backup. Started by sync.sh once a day when live. Newest 14 are kept.
set -uo pipefail
C=/opt/castslate; O=$C/repo/standby/oracle; D=$C/dumps; B=r2:castslate-db-backups/database
log() { echo "$(date -u +%FT%TZ) backup: $*" >> /var/log/castslate-sync.log; }
set -a; . $C/secrets/copy.env; set +a
rc() { docker run --rm -v $D:/d -e RCLONE_CONFIG_R2_TYPE=s3 -e RCLONE_CONFIG_R2_PROVIDER=Cloudflare -e RCLONE_CONFIG_R2_REGION=auto -e RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
  -e RCLONE_CONFIG_R2_ENDPOINT=https://97d0d3766d32ac099d7f5c45d7c4fc6f.r2.cloudflarestorage.com -e RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" -e RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" rclone/rclone "$@" 2>/dev/null; }
name=castslate-$(date -u +%F-%H%M).dump
count() { docker compose -f $O/docker-compose.yml exec -T db psql -X -q -tA -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -f /dumps/count-rows.sql -o /dumps/$1; }
cp $C/repo/tools/db-backup/count-rows.sql $D/ && count nightly-before.txt || { log "FAILED: counting rows"; exit 1; }
docker compose -f $O/docker-compose.yml exec -T db pg_dump -U supabase_admin -d postgres --format=custom --compress=6 --file=/dumps/nightly.dump \
  && [ "$(docker compose -f $O/docker-compose.yml exec -T db pg_restore --list /dumps/nightly.dump | grep -c 'TABLE DATA public')" -gt 150 ] || { log "FAILED: dump"; exit 1; }
rc copyto /d/nightly.dump $B/$name && [ "$(rc lsf --format s $B/$name)" = "$(stat -c %s $D/nightly.dump)" ] || { log "FAILED: upload"; exit 1; }
# Row counts taken just before and after, for the weekly restore test on GitHub (private bucket).
count nightly-after.txt && rc copyto /d/nightly-before.txt r2:castslate-db-backups/counts/before.txt && rc copyto /d/nightly-after.txt r2:castslate-db-backups/counts/after.txt \
  && echo "$name" > $D/nightly-name.txt && rc copyto /d/nightly-name.txt r2:castslate-db-backups/counts/name.txt && date -u +%FT%TZ > $D/.counts-sent || log "row counts not sent"
date -u +%FT%TZ > $D/.last-backup; log "OK $name"
for f in $(rc lsf --files-only $B/ | grep -E '^castslate-.*\.dump$' | sort | head -n -14); do rc deletefile $B/$f; done
