-- Non-payment grace period: 30 days -> 7 days. Applied live 2026-12-17 (owner).
--
-- When a renewal fails, the member keeps Premium for 7 days and sees a banner
-- asking them to update their card. From day 8 this sweep moves them to the
-- free plan and stamps premium_locked_at (gallery photos/videos hidden, nothing
-- deleted). Stripe keeps retrying the card; the moment a payment succeeds,
-- stripe-webhook sets membership_status back to active and clears
-- past_due_since + premium_locked_at, so Premium comes back by itself.
--
-- The 7 days run from past_due_since, which stripe-webhook stamps once, on the
-- first failed attempt of the unpaid invoice (it is never pushed out by later
-- retries). Safety net added here: a past-due member whose past_due_since was
-- never stamped (missed webhook) gets it stamped now, so the clock still runs.
--
-- Keep in sync: card-update GRACE, the site's PastDueBanner (PAST_DUE_GRACE_DAYS).
-- Run by cron job 15 "past-due-downgrade-hourly" (25 * * * *).
CREATE OR REPLACE FUNCTION public.enforce_past_due_downgrades()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  n integer;
  m integer;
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
    returning id
  )
  select count(*) into n from locked;

  if n > 0 then
    raise log '[past-due-sweep] downgraded % member(s) to free for non-payment', n;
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
