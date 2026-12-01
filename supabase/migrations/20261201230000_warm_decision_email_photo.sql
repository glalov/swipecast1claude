-- Owner 2026-12-01: shortlist/hold email photo took ~20s to appear the first time (Supabase image
-- transform generated on first open). When a CD moves an application to selected or hold, request the
-- exact email-sized photo once in the background so it is already made and cached before the actor opens it.
-- Same URL the send-notification-email function builds (submissionPhotoUrl). Never blocks or fails the update.
create or replace function public.cs_warm_decision_photo()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  pfx constant text := 'https://mvqhqbjjvgkftninjcby.supabase.co/storage/v1/object/public/';
  u text;
begin
  if new.status in ('selected','hold') and new.status is distinct from old.status
     and coalesce(new.selected_photo_url,'') like pfx || '%' then
    u := replace(trim(new.selected_photo_url), '/storage/v1/object/public/', '/storage/v1/render/image/public/')
         || '?width=232&height=292&resize=cover&quality=75';
    perform net.http_get(url := u, timeout_milliseconds := 15000);
  end if;
  return new;
exception when others then
  return new;
end;
$$;
revoke all on function public.cs_warm_decision_photo() from public, anon, authenticated;
drop trigger if exists cs_warm_decision_photo on public.applications;
create trigger cs_warm_decision_photo after update of status on public.applications
for each row execute function public.cs_warm_decision_photo();
