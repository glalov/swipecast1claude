CastSlate database backups (written 2026-12-18)
==============================================

Supabase moved to the Free plan on 2026-12-18. Free keeps NO restorable backups, so the database
is backed up by GitHub Actions instead. Nothing here changes the live database: the dump runs as
the read-only login backup_reader.

WHAT RUNS
---------
.github/workflows/backup-scheduler.yml  every hour (GitHub skips most of these; that's fine). Starts
                                        "Weekly backup" when the last good one is over 6 days old.
                                        Waits 24 h after a failed run before trying again.
.github/workflows/weekly-backup.yml     pg_dump (custom format, all schemas incl. auth + storage),
                                        restore test, upload to R2 and S3, mirror files R2 -> S3.
tools/db-backup/count-rows.sql          row count of every table in public, auth and storage
tools/db-backup/compare.py              live counts (before + after the dump) vs restored counts
supabase/functions/backup-watch         daily email to the owner if the latest run failed or no
                                        good backup in 8 days (pg_cron job "backup-watch", 13:10 UTC)

WHERE THE COPIES ARE
--------------------
Cloudflare R2, bucket castslate-db-backups (PRIVATE: no custom domain, r2.dev off; never add one)
  database/castslate-YYYY-MM-DD-HHMM.dump     newest 8 kept (about 2 months)
  reports/latest.txt, reports/<stamp>.txt     size + restore-check result
  reports/latest-restore-check.json           per-table restored row counts + any mismatches
Amazon S3, bucket castslate-backups-876717166706 (us-east-2)
  database/castslate-YYYY-MM-DD.dump          kept 90 days (bucket rule)
  reports/...                                 same reports
The R2 key in GitHub (R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY) must be allowed on both
castslate-media and castslate-db-backups.

WHAT IS AND ISN'T IN A DUMP
---------------------------
In: every table, row, function, trigger, policy and sequence in the database, including auth
(users, password hashes, sessions) and storage (bucket list; the files themselves live on R2 and
in the S3 mirror). Also pg_cron jobs and Vault secrets (restore fine into a Supabase project).
Not in: database roles/passwords (Supabase recreates its own; backup_reader would need recreating),
Edge Function code and secrets, Auth settings in the dashboard (providers, URLs, email templates).

HOW TO RESTORE
--------------
1. Download the dump: Cloudflare dashboard > R2 > castslate-db-backups > database/ > Download
   (or from the S3 bucket).
2. Check it on your own computer first (needs Postgres 17 tools):
     pg_restore --list castslate-....dump | head
3a. Undo a mistake in a few tables: restore into a scratch Postgres (or a new Supabase project),
    then copy just the rows you need back with SQL. Safest; the live site keeps running.
3b. Full restore into a NEW Supabase project (connection string from Project Settings > Database
    > Connection string, "Session pooler"):
     pg_restore --dbname "<connection string>" --no-owner --no-privileges --clean --if-exists \
       --schema=public --schema=auth --schema=storage castslate-....dump
    Then point the site and Edge Functions at the new project and redeploy the functions.
Never run --clean against the live project unless you mean to replace it.
