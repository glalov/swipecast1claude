-- Undo of tools/r2/url-rewrite.sql: puts the old Supabase links back from the _backup_r2_*_20261215
-- tables. Only for a rollback of the whole R2 move (the files are still on Supabase: nothing there is
-- ever deleted until the owner says so).
--
-- Safe against newer edits: a column is restored ONLY if it still holds exactly the rewritten value
-- (old value with the prefix swapped). Anything a member changed after the rewrite, such as a new
-- headshot, is left alone. One statement, triggers paused the same way, atomic.
-- Set dry_run := true to see the counts without keeping anything.
do $do$
declare
  dry_run constant boolean := false;
  o constant text := 'https://mvqhqbjjvgkftninjcby.supabase.co/storage/v1/object/public/';
  n constant text := 'https://media.castslate.com/';
  tbls constant text[] := array['applications','audition_takes','castings','class_booking_requests','classes','messages',
                                'phone_upload_files','profile_media','profiles','roles','talent_casting_fit_dna'];
  paused text[] := '{}';
  r record;
  k bigint;
  report text := '';
begin
  for r in select c.relname, t2.tgname from pg_trigger t2 join pg_class c on c.oid = t2.tgrelid
           join pg_namespace s on s.oid = c.relnamespace
           where s.nspname = 'public' and c.relname = any(tbls) and not t2.tgisinternal and t2.tgenabled <> 'D' loop
    execute format('alter table public.%I disable trigger %I', r.relname, r.tgname);
    paused := paused || (r.relname || '.' || r.tgname);
  end loop;

  update public.applications t set
      selected_photo_url = case when t.selected_photo_url is not distinct from replace(b.selected_photo_url, o, n) then b.selected_photo_url else t.selected_photo_url end,
      video_note_url = case when t.video_note_url is not distinct from replace(b.video_note_url, o, n) then b.video_note_url else t.video_note_url end
    from public._backup_r2_applications_20261215 b where b.id = t.id;
  get diagnostics k = row_count; report := report || 'applications=' || k || ' ';
  update public.audition_takes t set video_url = b.video_url
    from public._backup_r2_audition_takes_20261215 b where b.id = t.id and t.video_url is not distinct from replace(b.video_url, o, n);
  update public.castings t set
      casting_image_url = case when t.casting_image_url is not distinct from replace(b.casting_image_url, o, n) then b.casting_image_url else t.casting_image_url end,
      casting_images = case when t.casting_images is not distinct from replace(b.casting_images::text, o, n)::jsonb then b.casting_images else t.casting_images end
    from public._backup_r2_castings_20261215 b where b.id = t.id;
  update public.class_booking_requests t set
      headshot_url = case when t.headshot_url is not distinct from replace(b.headshot_url, o, n) then b.headshot_url else t.headshot_url end,
      resume_url = case when t.resume_url is not distinct from replace(b.resume_url, o, n) then b.resume_url else t.resume_url end
    from public._backup_r2_class_booking_requests_20261215 b where b.id = t.id;
  update public.classes t set instructor_poster_urls = b.instructor_poster_urls
    from public._backup_r2_classes_20261215 b where b.id = t.id and t.instructor_poster_urls is not distinct from replace(b.instructor_poster_urls::text, o, n)::jsonb;
  update public.messages t set attachments = b.attachments
    from public._backup_r2_messages_20261215 b where b.id = t.id and t.attachments is not distinct from replace(b.attachments::text, o, n)::jsonb;
  update public.phone_upload_files t set url = b.url
    from public._backup_r2_phone_upload_files_20261215 b where b.id = t.id and t.url is not distinct from replace(b.url, o, n);
  update public.profile_media t set url = b.url
    from public._backup_r2_profile_media_20261215 b where b.id = t.id and t.url is not distinct from replace(b.url, o, n);
  update public.profiles t set
      headshot_url = case when t.headshot_url is not distinct from replace(b.headshot_url, o, n) then b.headshot_url else t.headshot_url end,
      headshot_face = case when t.headshot_face is not distinct from replace(b.headshot_face::text, o, n)::jsonb then b.headshot_face else t.headshot_face end,
      additional_photos = case when t.additional_photos is not distinct from
          (case when b.additional_photos is null then null else
             array(select replace(x, o, n) from unnest(b.additional_photos) with ordinality u(x, i) order by i) end)
        then b.additional_photos else t.additional_photos end,
      showcase_order = case when t.showcase_order is not distinct from replace(b.showcase_order::text, o, n)::jsonb then b.showcase_order else t.showcase_order end,
      resume_url = case when t.resume_url is not distinct from replace(b.resume_url, o, n) then b.resume_url else t.resume_url end,
      slate_video_url = case when t.slate_video_url is not distinct from replace(b.slate_video_url, o, n) then b.slate_video_url else t.slate_video_url end
    from public._backup_r2_profiles_20261215 b where b.id = t.id;
  get diagnostics k = row_count; report := report || 'profiles=' || k || ' ';
  update public.roles t set sides_pdf_url = b.sides_pdf_url
    from public._backup_r2_roles_20261215 b where b.id = t.id and t.sides_pdf_url is not distinct from replace(b.sides_pdf_url, o, n);
  update public.talent_casting_fit_dna t set supporting_photo_urls = b.supporting_photo_urls
    from public._backup_r2_talent_casting_fit_dna_20261215 b where b.id = t.id
      and t.supporting_photo_urls is not distinct from replace(b.supporting_photo_urls::text, o, n)::jsonb;

  for r in select split_part(x, '.', 1) tbl, split_part(x, '.', 2) trg from unnest(paused) x loop
    execute format('alter table public.%I enable trigger %I', r.tbl, r.trg);
  end loop;

  -- The email photo pre-load goes back to Supabase's resizer (as it was before 2026-12-15).
  execute $fn$
create or replace function public.cs_warm_decision_photo()
 returns trigger language plpgsql security definer set search_path to 'public'
as $body$
declare
  pfx constant text := 'https://mvqhqbjjvgkftninjcby.supabase.co/storage/v1/object/public/';
  u text;
begin
  if new.status in ('selected','hold')
     and new.status is distinct from old.status
     and coalesce(new.selected_photo_url,'') like pfx || '%' then
    u := replace(trim(new.selected_photo_url), '/storage/v1/object/public/', '/storage/v1/render/image/public/')
         || '?width=232&height=292&resize=cover&quality=75';
    perform net.http_get(url := u, timeout_milliseconds := 15000);
  end if;
  return new;
exception when others then
  return new;
end;
$body$$fn$;

  report := report || '| triggers paused and restored: ' || coalesce(array_length(paused, 1), 0);
  if dry_run then raise exception 'UNDO DRY RUN OK (nothing kept): %', report; end if;
  raise notice 'R2 undo done: %', report;
end $do$;
