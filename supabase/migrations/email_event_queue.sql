-- 2026-12-21 (owner: "Fix all four"). Amazon's delivered/opened/clicked reports arrive in bursts right
-- after an upgrade send. ses-events used to write each one straight into email_log + email_engagement;
-- during the 12-21 freeze that took ~50 s each and 768 were lost. Now ses-events only drops them here
-- (many per request), and this procedure files them once a minute, 25 at a time.
create table public.email_event_queue (
  id          text primary key,             -- Amazon's own message id: a repeated delivery is ignored
  received_at timestamptz not null default now(),
  log         jsonb,                         -- arguments for email_log_event
  eng         jsonb,                         -- list of arguments for record_email_engagement
  attempts    int not null default 0,
  last_error  text,
  done_at     timestamptz
);
create index email_event_queue_todo_idx on public.email_event_queue (received_at) where done_at is null;
create index email_event_queue_done_idx on public.email_event_queue (done_at) where done_at is not null;
alter table public.email_event_queue enable row level security;
revoke all on public.email_event_queue from public, anon, authenticated;
grant select, insert on public.email_event_queue to service_role;

create function public.enqueue_email_events(p_events jsonb)
returns integer language sql security definer set search_path to 'public' as $$
  with ins as (
    insert into email_event_queue (id, log, eng)
    select e->>'id', nullif(e->'log', 'null'::jsonb), nullif(e->'eng', 'null'::jsonb)
    from jsonb_array_elements(p_events) e
    where e->>'id' is not null
    on conflict (id) do nothing
    returning 1)
  select count(*)::int from ins;
$$;
revoke all on function public.enqueue_email_events(jsonb) from public, anon, authenticated;
grant execute on function public.enqueue_email_events(jsonb) to service_role;

-- Commits after every 25 so nothing else waits on a lock for long; stops after 40 s and carries on next
-- minute. One bad report never blocks the others: it is tried 5 times, then left with its error.
create procedure public.process_email_events()
language plpgsql as $$
declare
  t0 timestamptz := clock_timestamp();
  ids text[]; r record; g jsonb; l jsonb;
begin
  loop
    select array_agg(x.id order by x.received_at) into ids from (
      select q.id, q.received_at from public.email_event_queue q
      where q.done_at is null and q.attempts < 5
      order by q.received_at limit 25) x;
    exit when ids is null;
    for r in select * from public.email_event_queue q where q.id = any(ids) and q.done_at is null order by q.received_at loop
      begin
        l := r.log;
        if l is not null then
          perform public.email_log_event(
            l->>'p_message_id', l->>'p_status', (l->>'p_at')::timestamptz, nullif(l->'p_detail', 'null'::jsonb),
            l->>'p_to', l->>'p_subject', l->>'p_from', (l->>'p_sent')::timestamptz, l->>'p_kind');
        end if;
        for g in select * from jsonb_array_elements(coalesce(r.eng, '[]'::jsonb)) loop
          perform public.record_email_engagement(
            g->>'p_email', g->>'p_event', g->>'p_message_id', g->>'p_campaign', g->>'p_slot', g->>'p_url',
            (g->>'p_occurred')::timestamptz);
        end loop;
        update public.email_event_queue set done_at = now(), attempts = attempts + 1, last_error = null where id = r.id;
      exception when others then
        update public.email_event_queue set attempts = attempts + 1, last_error = left(sqlerrm, 500) where id = r.id;
      end;
    end loop;
    commit;
    exit when clock_timestamp() - t0 > interval '40 seconds';
  end loop;
  -- Only this queue's own leftovers: filed reports after 2 days, and this job's own run history.
  delete from public.email_event_queue where done_at < now() - interval '2 days';
  delete from cron.job_run_details d using cron.job j
    where d.jobid = j.jobid and j.jobname = 'email-event-queue' and d.start_time < now() - interval '1 day';
  commit;
end $$;
revoke all on procedure public.process_email_events() from public, anon, authenticated;

select cron.schedule('email-event-queue', '* * * * *', 'call public.process_email_events()');
