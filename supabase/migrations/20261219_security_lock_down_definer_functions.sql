-- Applied 2026-12-19 (Supabase migration security_lock_down_definer_functions_20261219).
-- Server-only SECURITY DEFINER functions (cron as postgres, edge functions as service_role) and trigger functions:
-- no EXECUTE for public/anon/authenticated. admin_* and sign-in-only functions: no EXECUTE for anon.
-- admin_extra_stats gets an admin check (old body kept as _admin_extra_stats_impl).
-- Every public function without a fixed search_path gets "public, extensions".
do $$
declare r record;
  server_only text[] := array['day2_eligible_actors','winback_candidates','weekly_upsell_user_apps','cs_campaign_premium_emails',
    'run_activity_digest','run_day2_getnoticed','run_premium_upsell','run_weekly_upsell','run_winback','dashboard_traffic'];
  login_only text[] := array['decide_application','get_cd_applications','get_email_tier_counts','get_my_cd_castings','get_my_class_invitations',
    'get_my_class_notif_count','get_my_system_notifications','get_all_class_invitations','get_talent_daily_match','mark_all_notifications_read',
    'mark_notifs_read_by_type','mark_system_notifications_read','notify_admin_generated_application_activity','send_class_invitation',
    'resolve_class_booking_request','cancel_class_booking_request','submit_application','submit_audition','submit_class_booking_request',
    'update_class_invitation_status','log_checkout_consent'];
begin
  for r in select p.oid::regprocedure sig, p.proname, pg_get_function_result(p.oid) ret from pg_proc p
           where p.pronamespace='public'::regnamespace and p.prosecdef loop
    if r.proname = any(server_only) or r.ret = 'trigger' then
      execute format('revoke execute on function %s from public, anon, authenticated', r.sig);
      execute format('grant execute on function %s to service_role', r.sig);
    elsif r.proname like 'admin\_%' or r.proname = any(login_only) then
      execute format('revoke execute on function %s from public, anon', r.sig);
      execute format('grant execute on function %s to authenticated, service_role', r.sig);
    end if;
  end loop;
end $$;

alter function public.admin_extra_stats() rename to _admin_extra_stats_impl;
revoke execute on function public._admin_extra_stats_impl() from public, anon, authenticated;
grant execute on function public._admin_extra_stats_impl() to service_role;
create function public.admin_extra_stats() returns json
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  return public._admin_extra_stats_impl();
end $$;
revoke execute on function public.admin_extra_stats() from public, anon;
grant execute on function public.admin_extra_stats() to authenticated, service_role;

do $$
declare r record;
begin
  for r in select p.oid::regprocedure sig from pg_proc p
           where p.pronamespace='public'::regnamespace and p.prokind='f'
             and not exists (select 1 from unnest(coalesce(p.proconfig,'{}')) c where c like 'search_path=%')
             and not exists (select 1 from pg_depend d where d.objid=p.oid and d.deptype='e') loop
    execute format('alter function %s set search_path = public, extensions', r.sig);
  end loop;
end $$;
