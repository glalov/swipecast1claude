-- Headshot Catalog (admin) "Not shortlisted yet" tab (owner 2026-12-17).
-- Lists actors who have applied to a casting that is still live
-- (public.casting_is_browse_visible: open, published, gone live, not past
-- expires_at or deadline) and have no shortlisted ("selected") application on
-- any live casting. Once shortlisted they drop out of the tab. Applications to
-- expired castings don't count. Hold counts as not shortlisted yet.
-- Aggregated in Postgres (PostgREST caps responses at 1000 rows).
-- Returns {talent_id: {n: live applications not shortlisted, hold: on-hold
-- count, last: newest such application}} for qualifying actors only; null for
-- non-admins.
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
               'n', n, 'hold', hold, 'last', last))
      from (select a.talent_id,
                   count(*) filter (where a.status is distinct from 'selected') n,
                   count(*) filter (where a.status = 'selected') sel,
                   count(*) filter (where a.status = 'hold') hold,
                   max(a.created_at) filter (where a.status is distinct from 'selected') last
            from public.applications a
            join public.castings c on c.id = a.casting_id
            where a.talent_id is not null
              and public.casting_is_browse_visible(c)
            group by a.talent_id) t
      where n > 0 and sel = 0
    ), '{}'::jsonb)
  else null end;
$$;
revoke all on function public.admin_talent_application_summary() from public, anon;
grant execute on function public.admin_talent_application_summary() to authenticated;
