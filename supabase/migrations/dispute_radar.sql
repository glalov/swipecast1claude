-- 2026-12-21 Dispute Radar. Both tables are private: only the dispute-radar edge function reads them.
create table if not exists public.dispute_radar_watch (
  customer_id text primary key,
  user_id uuid,              -- no foreign key: must survive the member deleting their account
  name text not null,
  email text,
  auto_refund boolean not null default false,
  added_at timestamptz not null default now()
);
create table if not exists public.dispute_radar_log (
  id bigint generated always as identity primary key,
  customer_id text not null,
  charge_id text,
  source_id text not null,
  kind text not null,
  action text not null,
  amount integer,
  detail text,
  created_at timestamptz not null default now(),
  unique (source_id, action)
);
alter table public.dispute_radar_watch enable row level security;
alter table public.dispute_radar_log enable row level security;
revoke all on public.dispute_radar_watch, public.dispute_radar_log from public, anon, authenticated;
grant select, insert, update, delete on public.dispute_radar_watch, public.dispute_radar_log to service_role;

-- Stop billing when an account is deleted or banned, and keep trying until Stripe confirms.
-- The live stripe-ban-cancel function already writes its result to this table when given queue_id;
-- this database half had never been applied, so a self-deleted member kept being charged.
create table if not exists public.stripe_termination_cancels (
  id bigint generated always as identity primary key,
  user_id uuid,
  email text,
  subscription_id text,
  customer_id text,
  action text not null,
  status text not null default 'pending',
  attempts integer not null default 0,
  canceled text[] not null default '{}',
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.stripe_termination_cancels enable row level security;
revoke all on public.stripe_termination_cancels from public, anon, authenticated;
grant select, insert, update, delete on public.stripe_termination_cancels to service_role;

create or replace function public._stripe_cancel_post(p_id bigint)
returns void language plpgsql security definer set search_path to 'public' as $function$
declare r record;
begin
  select * into r from public.stripe_termination_cancels where id = p_id;
  if not found then return; end if;
  perform net.http_post(
    url     := 'https://mvqhqbjjvgkftninjcby.supabase.co/functions/v1/stripe-ban-cancel',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body    := jsonb_build_object(
      'secret', (select value from public.app_secrets where key = 'ban_cancel_secret'),
      'queue_id', r.id, 'user_id', r.user_id, 'subscription_id', r.subscription_id,
      'customer_id', r.customer_id, 'action', r.action),
    timeout_milliseconds := 20000);
end $function$;

-- Same name and arguments as before, so the admin ban and admin delete paths get the retry too.
create or replace function public._cancel_stripe_for_termination(p_user_id uuid, p_sub text, p_cust text, p_action text)
returns void language plpgsql security definer set search_path to 'public' as $function$
declare v_id bigint;
begin
  if p_sub is null and p_cust is null then return; end if;
  insert into public.stripe_termination_cancels (user_id, subscription_id, customer_id, action)
  values (p_user_id, p_sub, p_cust, p_action) returning id into v_id;
  perform public._stripe_cancel_post(v_id);
end $function$;

create or replace function public.retry_stripe_termination_cancels()
returns void language plpgsql security definer set search_path to 'public' as $function$
declare r record;
begin
  for r in select id from public.stripe_termination_cancels
           where status <> 'done' and attempts < 8 and updated_at < now() - interval '10 minutes'
             and created_at > now() - interval '7 days'
           order by id limit 10 loop
    perform public._stripe_cancel_post(r.id);
  end loop;
end $function$;

create or replace function public.delete_own_account()
returns void language plpgsql security definer set search_path to 'public', 'auth' as $function$
declare
  v_uid uuid := auth.uid();
  v_sub text; v_cust text;
begin
  if v_uid is null then
    raise exception 'Not authenticated';
  end if;
  select stripe_subscription_id, stripe_customer_id into v_sub, v_cust from public.profiles where id = v_uid;
  delete from auth.users where id = v_uid;
  -- Sent only if this delete commits. Cancels future billing, never refunds.
  perform public._cancel_stripe_for_termination(v_uid, v_sub, v_cust, 'self_delete');
end;
$function$;

revoke all on function public._stripe_cancel_post(bigint) from public, anon, authenticated;
revoke all on function public.retry_stripe_termination_cancels() from public, anon, authenticated;
revoke all on function public._cancel_stripe_for_termination(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.delete_own_account() from public, anon;
grant execute on function public.delete_own_account() to authenticated;

select cron.schedule('stripe-cancel-retry', '7,22,37,52 * * * *', 'select public.retry_stripe_termination_cancels()');
