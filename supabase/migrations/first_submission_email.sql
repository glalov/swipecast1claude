-- "Your first submission is on us" email (first-submission edge function), 2026-12-22.
create or replace function public.first_submission_eligible(p_limit integer default 60, p_asof timestamptz default now())
returns table(id uuid, first_name text, email text, has_headshot boolean)
language sql stable security definer set search_path to 'public' as $fn$
  select p.id, public.greeting_name(p.display_name), lower(u.email),
         (p.headshot_url is not null and p.headshot_url <> '')
  from public.profiles p
  join auth.users u on u.id = p.id
  left join public.email_engagement g on g.user_id = p.id
  where p.user_type in ('talent','actor')
    and coalesce(p.account_status,'active') = 'active'
    and coalesce(p.banned,false) = false and p.deleted_at is null
    and u.email_confirmed_at is not null and u.email is not null
    and p.created_at <= p_asof - interval '3 days'
    and coalesce(p.membership_status,'') <> 'active'
    and coalesce(p.notification_email,true) = true
    -- nobody inactive for 30+ days (owner's standing rule)
    and (g.tier in ('warm','cooling') or (g.user_id is null and p.created_at > now() - interval '30 days'))
    and not exists (select 1 from public.applications a where a.talent_id = p.id)
    and not exists (select 1 from public.email_unsubscribes e where lower(e.email) = lower(u.email))
    and not exists (select 1 from public.email_preferences ep
                    where ep.user_id = p.id and (ep.announce_optout = true or ep.unsubscribed_at is not null))
    and not exists (select 1 from public.member_announce_logs l
                    where l.user_id = p.id and l.announce_key = 'first_submission_d3')
  order by p.created_at desc
  limit p_limit;
$fn$;
revoke all on function public.first_submission_eligible(integer, timestamptz) from public, anon, authenticated;
grant execute on function public.first_submission_eligible(integer, timestamptz) to service_role;

-- People who got it today (New York day) or are due at noon today: no Premium email today.
create or replace function public.first_submission_hold()
returns table(user_id uuid)
language sql stable security definer set search_path to 'public' as $fn$
  with d as (select date_trunc('day', now() at time zone 'America/New_York') as ny)
  select l.user_id from public.member_announce_logs l, d
   where l.announce_key = 'first_submission_d3' and l.sent_at >= (d.ny at time zone 'America/New_York')
  union
  select e.id from d, public.first_submission_eligible(900, (d.ny + interval '14 hours') at time zone 'America/New_York') e
   where now() < (d.ny + interval '14 hours') at time zone 'America/New_York';
$fn$;
revoke all on function public.first_submission_hold() from public, anon, authenticated;
grant execute on function public.first_submission_hold() to service_role;

-- run_first_submission() copies run_agd_intro's caller, so the secret is never in this repo.
do $do$
declare src text;
begin
  select prosrc into src from pg_proc where oid = 'public.run_agd_intro()'::regprocedure;
  src := replace(src, '/functions/v1/agd-intro', '/functions/v1/first-submission');
  src := regexp_replace(src, 'begin', E'begin\n      if extract(hour from now() at time zone ''America/New_York'') not in (12,13) then return; end if;\n      if not exists (select 1 from public.first_submission_eligible(1)) then return; end if;');
  if src not like '%first-submission%' then raise exception 'caller not rewritten'; end if;
  execute format('create or replace function public.run_first_submission() returns void language plpgsql security definer set search_path to ''public'' as %L', src);
end $do$;
revoke all on function public.run_first_submission() from public, anon, authenticated;

-- Turned on after the test send:
-- select cron.schedule('first-submission-noon','2-57/5 16-18 * * *','select public.run_first_submission()');
