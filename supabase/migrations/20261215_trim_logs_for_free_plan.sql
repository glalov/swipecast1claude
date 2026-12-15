-- 2026-12-15: keep the database small enough for Supabase's Free plan (500 MB database limit).
-- Owner asked: "trim everything needed to fit the free plan".
--
-- cs_trim_logs() deletes log rows that no code reads any more, keeping:
--   premium_upsell_logs      30 days  (live code only writes; admin panel reads today + last 100;
--                                      'signup_catchup' rows are kept forever: one catch-up per account)
--   email_digest_logs        60 days  (digest reads the last 3 days; admin panel today + last 100)
--   email_send_ledger        14 days, ONLY kinds premium_upsell_noon/evening (their guard window is
--                                      20 hours). Every other kind is untouched: welcome, day-2,
--                                      casting_live etc. use 365-day windows to stop repeat emails.
--   email_engagement_events  60 days  (tiers look back 30 days; each person's last open/click lives
--                                      in email_engagement, which is not touched)
--   cron.job_run_details      7 days  (scheduled-job run history)
-- Before deleting, upsell and digest rows are counted into log_daily_summary (day, source, slot,
-- status, reason, n), so the sent/skipped history survives as numbers.
-- page_views and email_log are NOT trimmed (analytics totals; admin Emails page).
-- Runs daily at 04:40 UTC (cron job "trim-logs-daily").

create table if not exists public.log_daily_summary (
  day    date    not null,
  source text    not null,
  slot   text    not null default '',
  status text    not null default '',
  reason text    not null default '',
  n      integer not null,
  primary key (day, source, slot, status, reason)
);
alter table public.log_daily_summary enable row level security;
revoke all on public.log_daily_summary from anon, authenticated;

create or replace function public.cs_trim_logs()
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  out jsonb := '{}';
  k bigint;
begin
  insert into public.log_daily_summary (day, source, slot, status, reason, n)
    select (sent_at at time zone 'UTC')::date, 'premium_upsell_logs', coalesce(slot, ''), coalesce(status, ''),
           coalesce(left(reason, 120), ''), count(*)
    from public.premium_upsell_logs
    where sent_at < now() - interval '30 days' and coalesce(reason, '') <> 'signup_catchup'
    group by 1, 2, 3, 4, 5
  on conflict (day, source, slot, status, reason) do update set n = public.log_daily_summary.n + excluded.n;
  delete from public.premium_upsell_logs
    where sent_at < now() - interval '30 days' and coalesce(reason, '') <> 'signup_catchup';
  get diagnostics k = row_count; out := out || jsonb_build_object('premium_upsell_logs', k);

  insert into public.log_daily_summary (day, source, slot, status, reason, n)
    select (sent_at at time zone 'UTC')::date, 'email_digest_logs', '', coalesce(status, ''),
           coalesce(left(reason, 120), ''), count(*)
    from public.email_digest_logs
    where sent_at < now() - interval '60 days'
    group by 1, 2, 3, 4, 5
  on conflict (day, source, slot, status, reason) do update set n = public.log_daily_summary.n + excluded.n;
  delete from public.email_digest_logs where sent_at < now() - interval '60 days';
  get diagnostics k = row_count; out := out || jsonb_build_object('email_digest_logs', k);

  delete from public.email_send_ledger
    where kind in ('premium_upsell_noon', 'premium_upsell_evening') and claimed_at < now() - interval '14 days';
  get diagnostics k = row_count; out := out || jsonb_build_object('email_send_ledger_upsell', k);

  delete from public.email_engagement_events where occurred_at < now() - interval '60 days';
  get diagnostics k = row_count; out := out || jsonb_build_object('email_engagement_events', k);

  delete from cron.job_run_details where end_time < now() - interval '7 days';
  get diagnostics k = row_count; out := out || jsonb_build_object('cron_job_run_details', k);

  return out;
end;
$fn$;
revoke all on function public.cs_trim_logs() from public, anon, authenticated;

select cron.unschedule('trim-logs-daily') where exists (select 1 from cron.job where jobname = 'trim-logs-daily');
select cron.schedule('trim-logs-daily', '40 4 * * *', 'select public.cs_trim_logs()');
