-- R2 move, step "rewrite links" (written 2026-12-15).
-- Changes every stored file link from Supabase Storage to the same file on media.castslate.com:
--   https://mvqhqbjjvgkftninjcby.supabase.co/storage/v1/object/public/<bucket>/<path>
--   https://media.castslate.com/<bucket>/<path>
-- ONE identical prefix swap everywhere, so profiles.showcase_order ids and headshot_face.u keep
-- matching headshot_url / additional_photos exactly.
--
-- Run ONLY when: tools/r2/copy.mjs says ALL BUCKETS MATCH (run it again right before this, to catch
-- uploads made during the switch), media.castslate.com serves a file, and the new site code is live.
--
-- Everything is ONE statement (a single DO block), so it is atomic however it is run: if any check
-- fails, nothing changes. Set dry_run := true to run every step and then roll back, reporting counts.
--   1. Backup tables with the old values of every row that changes (RLS on, no API access).
--   2. Pause the user triggers on the 11 tables. A link swap is not a user edit: touch_updated_at
--      would re-date ~3,400 rows and verify_checkin_task_completion runs on every profile update.
--      (session_replication_role is not allowed on Supabase, so the triggers are paused by name.)
--   3. Swap the prefix. 4. Re-enable exactly the triggers that were paused.
--   5. Fail if any old link is left in these columns.
--   6. cs_warm_decision_photo pre-loads the new email crop (Cloudflare resizer).
-- Left alone on purpose: _backup_* tables, account_delete_backups, audit_logs (history).
-- Undo: tools/r2/url-rewrite-undo.sql

do $do$
declare
  dry_run constant boolean := false;   -- true: do everything, report, then roll back
  o constant text := 'https://mvqhqbjjvgkftninjcby.supabase.co/storage/v1/object/public/';
  n constant text := 'https://media.castslate.com/';
  tbls constant text[] := array['applications','audition_takes','castings','class_booking_requests','classes','messages',
                                'phone_upload_files','profile_media','profiles','roles','talent_casting_fit_dna'];
  t text;
  paused text[] := '{}';
  r record;
  k bigint;
  report text := '';
  left_over bigint;
begin
  -- 1. Backups of every row that will change (RLS on, no API access) --------------------------------
  execute $q$create table public._backup_r2_applications_20261215 as select id, selected_photo_url, video_note_url from public.applications
    where strpos(coalesce(selected_photo_url,'') || ' ' || coalesce(video_note_url,''), 'supabase.co/storage/v1/object/public/') > 0$q$;
  execute $q$create table public._backup_r2_audition_takes_20261215 as select id, video_url from public.audition_takes
    where strpos(coalesce(video_url,''), 'supabase.co/storage/v1/object/public/') > 0$q$;
  execute $q$create table public._backup_r2_castings_20261215 as select id, casting_image_url, casting_images from public.castings
    where strpos(coalesce(casting_image_url,'') || ' ' || coalesce(casting_images::text,''), 'supabase.co/storage/v1/object/public/') > 0$q$;
  execute $q$create table public._backup_r2_class_booking_requests_20261215 as select id, headshot_url, resume_url from public.class_booking_requests
    where strpos(coalesce(headshot_url,'') || ' ' || coalesce(resume_url,''), 'supabase.co/storage/v1/object/public/') > 0$q$;
  execute $q$create table public._backup_r2_classes_20261215 as select id, instructor_poster_urls from public.classes
    where strpos(coalesce(instructor_poster_urls::text,''), 'supabase.co/storage/v1/object/public/') > 0$q$;
  execute $q$create table public._backup_r2_messages_20261215 as select id, attachments from public.messages
    where strpos(coalesce(attachments::text,''), 'supabase.co/storage/v1/object/public/') > 0$q$;
  execute $q$create table public._backup_r2_phone_upload_files_20261215 as select id, url from public.phone_upload_files
    where strpos(coalesce(url,''), 'supabase.co/storage/v1/object/public/') > 0$q$;
  execute $q$create table public._backup_r2_profile_media_20261215 as select id, url from public.profile_media
    where strpos(coalesce(url,''), 'supabase.co/storage/v1/object/public/') > 0$q$;
  execute $q$create table public._backup_r2_profiles_20261215 as
    select id, headshot_url, headshot_face, additional_photos, showcase_order, resume_url, slate_video_url from public.profiles
    where strpos(concat_ws(' ', headshot_url, headshot_face::text, additional_photos::text, showcase_order::text, resume_url, slate_video_url),
                 'supabase.co/storage/v1/object/public/') > 0$q$;
  execute $q$create table public._backup_r2_roles_20261215 as select id, sides_pdf_url from public.roles
    where strpos(coalesce(sides_pdf_url,''), 'supabase.co/storage/v1/object/public/') > 0$q$;
  execute $q$create table public._backup_r2_talent_casting_fit_dna_20261215 as select id, supporting_photo_urls from public.talent_casting_fit_dna
    where strpos(coalesce(supporting_photo_urls::text,''), 'supabase.co/storage/v1/object/public/') > 0$q$;
  foreach t in array tbls loop
    execute format('alter table public.%I enable row level security', '_backup_r2_' || t || '_20261215');
    execute format('revoke all on public.%I from anon, authenticated', '_backup_r2_' || t || '_20261215');
    execute format('select count(*) from public.%I', '_backup_r2_' || t || '_20261215') into k;
    report := report || t || '=' || k || ' ';
  end loop;

  -- 2. Pause the active user triggers on the 11 tables ------------------------------------------------
  for r in select c.relname, t2.tgname from pg_trigger t2 join pg_class c on c.oid = t2.tgrelid
           join pg_namespace s on s.oid = c.relnamespace
           where s.nspname = 'public' and c.relname = any(tbls) and not t2.tgisinternal and t2.tgenabled <> 'D' loop
    execute format('alter table public.%I disable trigger %I', r.relname, r.tgname);
    paused := paused || (r.relname || '.' || r.tgname);
  end loop;

  -- 3. Swap the prefix ------------------------------------------------------------------------------
  update public.applications set selected_photo_url = replace(selected_photo_url, o, n), video_note_url = replace(video_note_url, o, n)
    where strpos(coalesce(selected_photo_url,'') || ' ' || coalesce(video_note_url,''), o) > 0;
  update public.audition_takes set video_url = replace(video_url, o, n) where strpos(video_url, o) > 0;
  update public.castings set casting_image_url = replace(casting_image_url, o, n), casting_images = replace(casting_images::text, o, n)::jsonb
    where strpos(coalesce(casting_image_url,'') || ' ' || coalesce(casting_images::text,''), o) > 0;
  update public.class_booking_requests set headshot_url = replace(headshot_url, o, n), resume_url = replace(resume_url, o, n)
    where strpos(coalesce(headshot_url,'') || ' ' || coalesce(resume_url,''), o) > 0;
  update public.classes set instructor_poster_urls = replace(instructor_poster_urls::text, o, n)::jsonb
    where strpos(instructor_poster_urls::text, o) > 0;
  update public.messages set attachments = replace(attachments::text, o, n)::jsonb where strpos(attachments::text, o) > 0;
  update public.phone_upload_files set url = replace(url, o, n) where strpos(url, o) > 0;
  update public.profile_media set url = replace(url, o, n) where strpos(url, o) > 0;
  update public.profiles set
      headshot_url = replace(headshot_url, o, n),
      headshot_face = replace(headshot_face::text, o, n)::jsonb,
      additional_photos = case when additional_photos is null then null else
        array(select replace(x, o, n) from unnest(additional_photos) with ordinality u(x, i) order by i) end,
      showcase_order = replace(showcase_order::text, o, n)::jsonb,
      resume_url = replace(resume_url, o, n),
      slate_video_url = replace(slate_video_url, o, n)
    where strpos(concat_ws(' ', headshot_url, headshot_face::text, additional_photos::text, showcase_order::text, resume_url, slate_video_url), o) > 0;
  update public.roles set sides_pdf_url = replace(sides_pdf_url, o, n) where strpos(sides_pdf_url, o) > 0;
  update public.talent_casting_fit_dna set supporting_photo_urls = replace(supporting_photo_urls::text, o, n)::jsonb
    where strpos(supporting_photo_urls::text, o) > 0;

  -- 4. Re-enable exactly what was paused -------------------------------------------------------------
  for r in select split_part(x, '.', 1) tbl, split_part(x, '.', 2) trg from unnest(paused) x loop
    execute format('alter table public.%I enable trigger %I', r.tbl, r.trg);
  end loop;

  -- 5. Checks ------------------------------------------------------------------------------------------
  select
    (select count(*) from public.applications where strpos(coalesce(selected_photo_url,'') || coalesce(video_note_url,''), o) > 0)
  + (select count(*) from public.audition_takes where strpos(coalesce(video_url,''), o) > 0)
  + (select count(*) from public.castings where strpos(coalesce(casting_image_url,'') || coalesce(casting_images::text,''), o) > 0)
  + (select count(*) from public.class_booking_requests where strpos(coalesce(headshot_url,'') || coalesce(resume_url,''), o) > 0)
  + (select count(*) from public.classes where strpos(coalesce(instructor_poster_urls::text,''), o) > 0)
  + (select count(*) from public.messages where strpos(coalesce(attachments::text,''), o) > 0)
  + (select count(*) from public.phone_upload_files where strpos(coalesce(url,''), o) > 0)
  + (select count(*) from public.profile_media where strpos(coalesce(url,''), o) > 0)
  + (select count(*) from public.profiles where strpos(concat_ws(' ', headshot_url, headshot_face::text, additional_photos::text, showcase_order::text, resume_url, slate_video_url), o) > 0)
  + (select count(*) from public.roles where strpos(coalesce(sides_pdf_url,''), o) > 0)
  + (select count(*) from public.talent_casting_fit_dna where strpos(coalesce(supporting_photo_urls::text,''), o) > 0)
  into left_over;
  if left_over > 0 then raise exception 'R2 rewrite: % rows still hold Supabase links, rolling back', left_over; end if;
  if exists (select 1 from pg_trigger t2 join pg_class c on c.oid = t2.tgrelid
             where c.relname || '.' || t2.tgname = any(paused) and t2.tgenabled = 'D') then
    raise exception 'R2 rewrite: a paused trigger did not come back on, rolling back';
  end if;
  -- headshot_face.u must still equal headshot_url wherever it did before
  select count(*) into k from public.profiles p join public._backup_r2_profiles_20261215 b on b.id = p.id
    where (b.headshot_face->>'u') = b.headshot_url and (p.headshot_face->>'u') is distinct from p.headshot_url;
  if k > 0 then raise exception 'R2 rewrite: % headshot_face links no longer match, rolling back', k; end if;

  -- 6. Email photo pre-load: same 232x292 crop as send-notification-email, now from Cloudflare ------
  execute $fn$
create or replace function public.cs_warm_decision_photo()
 returns trigger language plpgsql security definer set search_path to 'public'
as $body$
declare
  sb_pfx constant text := 'https://mvqhqbjjvgkftninjcby.supabase.co/storage/v1/object/public/';
  md_pfx constant text := 'https://media.castslate.com/';
  src text;
  rest text;
begin
  if new.status in ('selected','hold') and new.status is distinct from old.status then
    src := trim(coalesce(new.selected_photo_url, ''));
    if left(src, length(md_pfx)) = md_pfx then rest := substr(src, length(md_pfx) + 1);
    elsif left(src, length(sb_pfx)) = sb_pfx then rest := substr(src, length(sb_pfx) + 1);
    end if;
    if rest is not null and rest <> '' and rest not like 'booking-uploads/%' and rest not like 'casting-verification/%' then
      perform net.http_get(url := md_pfx || 'cdn-cgi/image/width=232,height=292,fit=cover,quality=75/' || rest,
                           timeout_milliseconds := 15000);
    end if;
  end if;
  return new;
exception when others then
  return new;
end;
$body$$fn$;

  report := 'rows backed up and rewritten: ' || report || '| triggers paused and restored: ' || coalesce(array_length(paused, 1), 0);
  if dry_run then raise exception 'DRY RUN OK (nothing kept): %', report; end if;
  raise notice 'R2 rewrite done: %', report;
end $do$;
