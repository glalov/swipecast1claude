-- Unpaid-month rule (owner, 2026-12-21; FAQ + Terms 10.3).
-- A member who cancels a MONTHLY plan while this month's payment is unpaid still
-- owes that month, and keeps Premium until it ends. So the 7-day pause skips
-- them, and one who was already paused gets Premium back until period end.
-- Everything else is unchanged from past_due_grace_7_days.sql.
-- 6-month / yearly: the unpaid renewal is dropped by the card-update function.
CREATE OR REPLACE FUNCTION public.enforce_past_due_downgrades()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  n integer;
  m integer;
  r integer;
begin
  -- Never leave a past-due member without a clock.
  update public.profiles
     set past_due_since = now()
   where membership_status = 'active'
     and subscription_status in ('past_due', 'unpaid')
     and past_due_since is null;

  with locked as (
    update public.profiles
       set membership_status  = 'free',
           premium_locked_at  = coalesce(premium_locked_at, now()),
           updated_at         = now()
     where membership_status = 'active'
       and subscription_status in ('past_due', 'unpaid')
       and past_due_since is not null
       and past_due_since <= now() - interval '7 days'
       -- Cancelled monthly plan: the month is still owed, so they keep it.
       and not (coalesce(cancel_at_period_end, false)
                and coalesce(plan_type, 'monthly') = 'monthly'
                and coalesce(current_period_end > now(), false))
    returning id
  )
  select count(*) into n from locked;

  if n > 0 then
    raise log '[past-due-sweep] downgraded % member(s) to free for non-payment', n;
  end if;

  -- Already paused, then cancelled the monthly plan: they still owe this month,
  -- so give the month back until it ends.
  with restored as (
    update public.profiles
       set membership_status  = 'active',
           premium_locked_at  = null,
           updated_at         = now()
     where membership_status = 'free'
       and premium_locked_at is not null
       and subscription_status = 'past_due'
       and cancel_at_period_end
       and coalesce(plan_type, 'monthly') = 'monthly'
       and stripe_subscription_id is not null
       and current_period_end > now()
    returning id
  )
  select count(*) into r from restored;

  if r > 0 then
    raise log '[past-due-sweep] restored % cancelled monthly member(s) until period end', r;
  end if;

  -- Canceled/expired subscriptions whose paid-through date has passed
  with expired as (
    update public.profiles
       set membership_status = 'free',
           updated_at        = now()
     where membership_status = 'active'
       and subscription_status in ('canceled', 'incomplete_expired')
       and coalesce(membership_end_date, current_period_end) is not null
       and coalesce(membership_end_date, current_period_end) < now()
    returning id
  )
  select count(*) into m from expired;

  if m > 0 then
    raise log '[past-due-sweep] expired % canceled member(s) past end date', m;
  end if;

  return n + m;
end;
$function$;
