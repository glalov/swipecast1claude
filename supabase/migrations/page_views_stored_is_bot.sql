-- Applied 2026-12-20. Admin traffic tiles showed "—": _admin_extra_stats_impl ran pv_is_bot()
-- regexes over every page_views row (75k rows, ~5.3s) and hit the authenticated role's 8s
-- statement_timeout. The bot flag is now stored once per row; the stats query takes ~0.36s.
-- NOTE: if pv_is_bot() changes, recompute: drop column is_bot, then re-run this file.
alter table public.page_views
  add column if not exists is_bot boolean generated always as (public.pv_is_bot(user_agent, as_org, city, asn)) stored;

create or replace function public._admin_extra_stats_impl()
 returns json language sql security definer set search_path to 'public'
as $function$
with d as (select (date_trunc('day', now() at time zone 'America/New_York') at time zone 'America/New_York') as t0),
s as (
  select session_id, max(created_at) last_at, count(*) n,
    count(*) filter (where created_at >= (select t0 from d)) n_today,
    count(*) filter (where created_at > now()-interval '7 days') n_7,
    count(*) filter (where created_at > now()-interval '30 days') n_30
  from page_views
  where coalesce(path,'') not ilike '%/admin%'
    and not is_bot
  group by session_id)
select json_build_object(
 'visitors_today', count(*) filter (where session_id is not null and last_at >= (select t0 from d)),
 'visitors_7d', count(*) filter (where session_id is not null and last_at > now()-interval '7 days'),
 'visitors_30d', count(*) filter (where session_id is not null and last_at > now()-interval '30 days'),
 'visitors_total', count(*) filter (where session_id is not null),
 'views_today', coalesce(sum(n_today),0), 'views_7d', coalesce(sum(n_7),0), 'views_30d', coalesce(sum(n_30),0), 'views_total', coalesce(sum(n),0),
 'unsubscribes', (select count(*) from email_unsubscribes)) from s;
$function$;
