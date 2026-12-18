-- Prints "schema.table|rows" for every table in public, auth and storage.
-- Used by .github/workflows/weekly-backup.yml on the live database (before and after the dump)
-- and on the restored copy, to prove the backup holds every row. Read-only.
select format('select %L || ''|'' || count(*) from %I.%I;', n.nspname || '.' || c.relname, n.nspname, c.relname)
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind = 'r' and n.nspname in ('public', 'auth', 'storage')
order by n.nspname, c.relname
\gexec
