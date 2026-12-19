-- 2026-12-19: member contact details were readable by anyone through the data API (profiles RLS shows every
-- visible profile, and every column came with it). Private columns are now left out of the client grants:
-- email, phone, guardian_email, guardian_name, stripe_customer_id, stripe_subscription_id,
-- verification_session_id, verification_notes. The member (own row) and admins read them through
-- profile_private(). Edge functions use service_role and are unaffected.
-- A NEW profiles column must be granted explicitly:  grant select (new_col) on public.profiles to anon, authenticated;
-- and added to PROFILE_COLS in swipecast-full.jsx.

-- Part 1 (migration profile_private_rpc_20261219)
create or replace function public.profile_private(p_ids uuid[] default null)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(p.id, jsonb_build_object(
    'email', p.email, 'phone', p.phone, 'guardian_email', p.guardian_email, 'guardian_name', p.guardian_name,
    'stripe_customer_id', p.stripe_customer_id, 'stripe_subscription_id', p.stripe_subscription_id,
    'verification_session_id', p.verification_session_id, 'verification_notes', p.verification_notes)), '{}'::jsonb)
  from public.profiles p
  where auth.uid() is not null
    and (case when public.is_admin() then (p_ids is null or p.id = any(p_ids)) else p.id = auth.uid() end);
$$;
revoke execute on function public.profile_private(uuid[]) from public, anon;
grant execute on function public.profile_private(uuid[]) to authenticated, service_role;

-- Part 2 (migration profiles_private_column_grants_20261219), applied after the app that uses PROFILE_COLS was live
revoke select on public.profiles from anon, authenticated;
grant select (id,user_type,display_name,bio,age,gender,ethnicity,location,height,weight,hair,eyes,union_status,agent,skills,training,headshot_url,reel_url,additional_photos,company_name,company_role,website,credits,instagram,onboarded,visible,suspended,created_at,updated_at,video_links,resume_url,banned,featured,verified,suspended_reason,suspended_at,banned_reason,banned_at,body_type,age_range,talent_types,membership_status,plan_type,membership_start_date,membership_end_date,payment_status,is_minor,verification_provider,verification_status,identity_verified,background_check_status,can_post_castings,verification_submitted_at,verification_approved_at,verification_rejected_at,account_status,deactivated_at,deletion_requested_at,deleted_at,notification_email,notification_applications,notification_messages,notification_marketing,social_links,subscription_status,premium_started_at,current_period_end,showcase_order,public_slug,notification_sms,slate_video_url,premium_welcome_sent_at,terms_accepted_at,terms_version,welcome_email_sent_at,day2_email_sent_at,cd_review_style,cancel_at_period_end,plan_price,past_due_since,premium_locked_at,drivers_license,passport,self_recording_setup,self_recording_other,casting_types,casting_type_other,show_exact_age,open_to_role_genders,castslate_submit_opt_in,welcome_due_at,posting_approved_email_sent_at,ethnicities,unions,authentic_genders,age_play_min,age_play_max,accents,languages,size_set,sizes,wardrobe_notes,age_display,profile_look,resume_settings,card_color,pronouns,headshot_face) on public.profiles to anon, authenticated;
