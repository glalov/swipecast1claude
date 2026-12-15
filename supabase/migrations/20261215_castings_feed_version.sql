-- 2026-12-15: tiny "has the public castings list changed?" check for /api/castings-feed.
-- The Browse page and the landing slider read the castings list from a copy kept on R2
-- (api/castings-feed.js). That function asks this for the current version (a short md5) and only
-- pulls the full list from Supabase (~0.7 MB) when the version differs from the stored copy.
-- Supabase Free plan allows 5 GB egress a month; one full pull per visitor was ~3/4 of it.
--
-- The version changes when: a visible casting is added, removed, edited (castings_touch bumps
-- updated_at), or goes live (go_live_at passes); roles are added or removed; and every hour on
-- the hour, which picks up role edits and CD verification changes (neither has its own timestamp).
-- Runs as the caller (anon), so it only sees what the castings/roles read policies allow.

create or replace function public.castings_feed_version()
returns text
language sql
stable
set search_path to 'public'
as $fn$
  select md5(concat_ws('|',
    (select count(*)::text || '/' || coalesce(max(c.updated_at)::text, '') || '/' || coalesce(max(c.go_live_at)::text, '')
       from public.castings c
      where c.status in ('open', 'archived') and c.published
        and (c.go_live_at is null or c.go_live_at <= now())),
    (select count(*)::text || '/' || coalesce(max(r.created_at)::text, '') from public.roles r),
    to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24')
  ));
$fn$;

revoke all on function public.castings_feed_version() from public;
grant execute on function public.castings_feed_version() to anon, authenticated, service_role;
