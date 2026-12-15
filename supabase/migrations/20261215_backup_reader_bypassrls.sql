-- 2026-12-15: the weekly backup (.github/workflows/weekly-backup.yml) logs in as backup_reader
-- (member of pg_read_all_data, read-only). pg_dump refuses to dump tables with row-level
-- security unless the login may bypass it, so without this the first run would fail.
-- Still read-only: pg_read_all_data grants SELECT only. Applied live via SQL on 2026-12-15.
alter role backup_reader with bypassrls;
