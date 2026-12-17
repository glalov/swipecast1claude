-- Headshot Catalog (admin): per-actor application summary, so the catalog can
-- put actors who applied but have no "selected" (shortlisted) application at
-- the top, newest application first (owner 2026-12-17).
-- Aggregated in Postgres for the same reason as admin_talent_application_counts:
-- PostgREST caps responses at 1000 rows, so never tally the table client-side.
-- Returns {talent_id: {n: total applications, sel: shortlisted/selected count,
--          hold: on-hold count, last: newest application time}}; null for non-admins.
create or replace function public.admin_talent_application_summary()
returns jsonb
language sql
stable
security definer
set search_path to 'public'
as $$
  select case when public.is_admin() then
    coalesce((
      select jsonb_object_agg(talent_id::text, jsonb_build_object(
               'n', n, 'sel', sel, 'hold', hold, 'last', last))
      from (select talent_id,
                   count(*) n,
                   count(*) filter (where status = 'selected') sel,
                   count(*) filter (where status = 'hold') hold,
                   max(created_at) last
            from public.applications
            where talent_id is not null
            group by talent_id) t
    ), '{}'::jsonb)
  else null end;
$$;
revoke all on function public.admin_talent_application_summary() from public, anon;
grant execute on function public.admin_talent_application_summary() to authenticated;
