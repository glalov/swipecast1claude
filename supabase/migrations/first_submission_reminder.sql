-- Day-10 reminder for the first-submission email, 2026-12-22. Same people rules as
-- first_submission_eligible(), plus: got the day-3 email 7+ days ago.
create or replace function public.first_submission_reminder_eligible(p_limit integer default 60, p_asof timestamptz default now())
returns table(id uuid, first_name text, email text, has_headshot boolean, age integer, gender text, open_to_role_genders text[])
language sql stable security definer set search_path to 'public' as $fn$
  select p.id, public.greeting_name(p.display_name), lower(u.email),
         (p.headshot_url is not null and p.headshot_url <> ''),
         p.age::integer, p.gender::text, p.open_to_role_genders::text[]
  from public.member_announce_logs d3
  join public.profiles p on p.id = d3.user_id
  join auth.users u on u.id = p.id
  left join public.email_engagement g on g.user_id = p.id
  where d3.announce_key = 'first_submission_d3'
    and d3.sent_at <= p_asof - interval '6 days 23 hours'
    and p.user_type in ('talent','actor')
    and coalesce(p.account_status,'active') = 'active'
    and coalesce(p.banned,false) = false and p.deleted_at is null
    and u.email_confirmed_at is not null and u.email is not null
    and coalesce(p.membership_status,'') <> 'active'
    and coalesce(p.notification_email,true) = true
    and (g.tier in ('warm','cooling') or (g.user_id is null and p.created_at > now() - interval '30 days'))
    and not exists (select 1 from public.applications a where a.talent_id = p.id)
    and not exists (select 1 from public.email_unsubscribes e where lower(e.email) = lower(u.email))
    and not exists (select 1 from public.email_preferences ep
                    where ep.user_id = p.id and (ep.announce_optout = true or ep.unsubscribed_at is not null))
    and not exists (select 1 from public.member_announce_logs l
                    where l.user_id = p.id and l.announce_key = 'first_submission_d10')
  order by d3.sent_at
  limit p_limit;
$fn$;
revoke all on function public.first_submission_reminder_eligible(integer, timestamptz) from public, anon, authenticated;
grant execute on function public.first_submission_reminder_eligible(integer, timestamptz) to service_role;

-- No Premium email on either day.
create or replace function public.first_submission_hold()
returns table(user_id uuid)
language sql stable security definer set search_path to 'public' as $fn$
  with d as (select date_trunc('day', now() at time zone 'America/New_York') as ny),
       w as (select ny at time zone 'America/New_York' as day_start, (ny + interval '14 hours') at time zone 'America/New_York' as win_end from d)
  select l.user_id from public.member_announce_logs l, w
   where l.announce_key in ('first_submission_d3','first_submission_d10') and l.sent_at >= w.day_start
  union
  select e.id from w, public.first_submission_eligible(900, w.win_end) e where now() < w.win_end
  union
  select e.id from w, public.first_submission_reminder_eligible(900, w.win_end) e where now() < w.win_end;
$fn$;

-- The noon caller now also wakes for reminders.
do $do$
declare src text; was text;
begin
  select prosrc into src from pg_proc where oid = 'public.run_first_submission()'::regprocedure;
  was := src;
  src := replace(src, 'if not exists (select 1 from public.first_submission_eligible(1)) then return; end if;',
    'if not exists (select 1 from public.first_submission_eligible(1)) and not exists (select 1 from public.first_submission_reminder_eligible(1)) then return; end if;');
  if src = was then raise exception 'caller not changed'; end if;
  execute format('create or replace function public.run_first_submission() returns void language plpgsql security definer set search_path to ''public'' as %L', src);
end $do$;
