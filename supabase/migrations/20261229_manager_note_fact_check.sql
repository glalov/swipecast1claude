-- Manager Mode fact check (owner 2026-12-29). Notes are saved only through save_manager_note().
alter table public.manager_note_drafts
  add column if not exists evidence jsonb,
  add column if not exists checked_at timestamptz,
  add column if not exists check_note text;

-- "twenty-five" / "thirty" -> digits, so a number is checked however it is written.
create or replace function public.mm_digits(p text) returns text
language plpgsql immutable set search_path to '' as $f$
declare
  s text := lower(coalesce(p,''));
  u text[] := array['one','two','three','four','five','six','seven','eight','nine'];
  t text[] := array['twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety'];
  w text[] := array['ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen'];
  i int; j int;
begin
  for i in 1..8 loop
    if s ~ ('\y'||t[i]) then
      for j in 1..9 loop s := regexp_replace(s, '\y'||t[i]||'[- ]'||u[j]||'\y', ((i+1)*10+j)::text, 'g'); end loop;
      s := regexp_replace(s, '\y'||t[i]||'\y', ((i+1)*10)::text, 'g');
    end if;
  end loop;
  for i in 1..10 loop s := regexp_replace(s, '\y'||w[i]||'\y', (i+9)::text, 'g'); end loop;
  for i in 2..9 loop s := regexp_replace(s, '\y'||u[i]||'\y', i::text, 'g'); end loop;
  -- "one" only when it is a count, not "the one who" or "this one"
  s := regexp_replace(s, '\yone (of your|was|is a|came|lead|role|submission|shortlist|photo|supporting|background)', '1 \1', 'g');
  return s;
end $f$;

create or replace function public.manager_note_problems(p_id uuid, p_content jsonb, p_evidence jsonb) returns text[]
language plpgsql stable security definer set search_path to '' as $f$
declare
  d record; out text[] := '{}'; k text; body text; plain text; full_text text; e jsonb; v jsonb; n text; r record; m text;
  photos text[]; seen text[]; role jsonb; rec uuid; ev jsonb := coalesce(p_evidence,'{}'::jsonb); ok boolean; val text; names text[];
begin
  select * into d from public.manager_note_drafts where id = p_id;
  if not found then return array['no such draft']; end if;

  -- 1. shape
  foreach k in array array['headline','note','doing_well','task','cta_label','cta_action'] loop
    if coalesce(btrim(p_content->>k),'') = '' then out := out || (k||' is empty'); end if;
  end loop;
  if array_length(out,1) > 0 then return out; end if;
  if not (p_content->>'cta_action') = any (array['profile','media','resume','skills','bio','photos','castings']) then out := out || 'cta_action is not allowed'::text; end if;
  if length(p_content->>'note') > 420 then out := out || ('note is '||length(p_content->>'note')||' characters, the limit is 420'); end if;
  if length(p_content->>'headline') > 60 then out := out || 'headline is too long'::text; end if;
  if length(p_content->>'task') > 170 then out := out || 'task is too long'::text; end if;

  body := concat_ws(E'\n', p_content->>'headline', p_content->>'note', p_content->>'doing_well');
  full_text := concat_ws(E'\n', body, p_content->>'task', p_content->>'cta_label');

  -- project and role names may hold numbers or odd words, so they are taken out before the word and number checks
  select array_agg(x order by length(x) desc) into names from (
    select distinct unnest(array[j->>'project', j->>'role']) x
    from jsonb_array_elements(coalesce(d.facts->'last_30_days'->'roles','[]') || coalesce(d.facts->'open_roles','[]')) j
    union select jsonb_array_elements_text(coalesce(d.facts->'last_30_days'->'saved_titles','[]'))) q where length(x) > 2;
  plain := full_text;
  if names is not null then foreach k in array names loop plain := replace(plain, k, ' '); body := replace(body, k, ' '); end loop; end if;

  -- 2. words that never belong in a note
  m := substring(lower(plain) from '\y(subscriptions?|subscriber|membership|premium|billing|billed|invoice|renew\w*|your (?:plan|account)|get the most|log(?:ged|ging)?[- ]?in|sign(?:ed|ing)?[- ]in|since you last|welcome back|inactive|dormant|haven''?t (?:seen|heard)|been a (?:while|month|week)|(?:quiet|slow) (?:week|month|lately)|this week|weekly|this month you|guarantee\w*|you''?ll (?:get|book|land))\y');
  if m is not null then out := out || ('never say: '||m); end if;
  m := substring(lower(plain) from '\y(journey|landscape|elevate\w*|leverag\w*|unlock\w*|showcas\w*|branding|your brand|narrative|archetype|as an actor|keep in mind|when it comes to)\y');
  if m is not null then out := out || ('sounds like AI: '||m); end if;
  m := substring(regexp_replace(lower(plain),'weight[- ](?:lifting|training)','','g') from '\y(overweight|weight|skinny|slim|curvy|chubby|fat|plus[- ]size|body type|your body|figure is|race|racial|ethnic\w*|(?:black|white|asian|latin[aox]?|hispanic|african[- ]american) (?:man|woman|actor|actress|guy|person)|skin|wrinkles?|attractive|beautiful|handsome|gorgeous|sexy|ugly|good[- ]looking|you look (?:old|young)\w*)\y');
  if m is not null then out := out || ('do not comment on looks: '||m); end if;

  -- 3. every number must be proven
  for n in select distinct x[1] from regexp_matches(public.mm_digits(body), '(\d+)', 'g') x loop
    ok := false;
    for e in select * from jsonb_array_elements(coalesce(ev->'numbers','[]')) loop
      if (e->>'n') is distinct from n then continue; end if;
      if e ? 'photos' then
        ok := (select count(distinct u) = n::int and bool_and(d.facts->'photos'->'all' ? u) from jsonb_array_elements_text(e->'photos') u);
      elsif e ? 'path' then
        v := d.facts #> string_to_array(e->>'path','.');
        if v is null then ok := false;
        elsif jsonb_typeof(v) = 'number' then ok := (v #>> '{}') = n;
        elsif jsonb_typeof(v) = 'array' then ok := jsonb_array_length(v) = n::int;
        elsif jsonb_typeof(v) = 'string' then ok := public.mm_digits(v #>> '{}') ~ ('(^|\D)'||n||'(\D|$)');
        end if;
      end if;
      exit when ok;
    end loop;
    if not coalesce(ok,false) then out := out || ('number not proven: '||n); end if;
  end loop;

  -- 4. every listed fact must really be in the member's facts
  if jsonb_array_length(coalesce(ev->'facts','[]')) = 0 then out := out || 'evidence.facts is empty: list each claim with its quote and path'::text; end if;
  for e in select * from jsonb_array_elements(coalesce(ev->'facts','[]')) loop
    val := (d.facts #> string_to_array(coalesce(e->>'path',''),'.'))::text;
    if val is null or length(coalesce(e->>'quote','')) < 3 or
       position(lower(regexp_replace(to_jsonb(e->>'quote')::text, '^"|"$', '', 'g')) in lower(val)) = 0 then
      out := out || ('quote not found in facts: '||left(coalesce(e->>'quote','(none)'),60));
    end if;
  end loop;

  -- 5. photos: nobody talks about a photo they have not opened
  select coalesce(array_agg(x),'{}') into photos from jsonb_array_elements_text(coalesce(d.facts->'photos'->'all','[]')) x;
  select coalesce(array_agg(x),'{}') into seen from jsonb_array_elements_text(coalesce(ev->'photos_viewed','[]')) x;
  if lower(body) ~ '\y(photos?|headshots?|pictures?|portraits?|smil\w+|look)\y' then
    if not photos <@ seen then out := out || 'the note talks about photos but not all of them were opened (evidence.photos_viewed)'::text; end if;
    if jsonb_array_length(coalesce(ev->'photo_claims','[]')) = 0 then out := out || 'the note talks about photos but evidence.photo_claims is empty'::text; end if;
  end if;
  for e in select * from jsonb_array_elements(coalesce(ev->'photo_claims','[]')) loop
    if jsonb_array_length(coalesce(e->'photos','[]')) = 0 or exists (select 1 from jsonb_array_elements_text(e->'photos') u where not u = any(photos)) then
      out := out || ('photo claim without a real photo: '||left(coalesce(e->>'claim',''),60)); end if;
  end loop;

  -- 6. any CastSlate project named in the note must belong to this member's facts
  for r in select distinct btrim(c.title) t from public.castings c where length(btrim(c.title)) >= 5 and position(btrim(c.title) in plain) > 0 loop
    if plain ~ ('(^|\W)'||regexp_replace(r.t,'([^\w\s])','\\\1','g')||'(\W|$)') then out := out || ('project not in this member''s facts: '||r.t); end if;
  end loop;

  -- 7. a recommended role must be real, open, fitting, not already sent, and honest about what is missing
  rec := nullif(ev->'recommend'->>'role_id','')::uuid;
  if rec is null and p_content->>'cta_action' = 'castings' and jsonb_array_length(coalesce(d.facts->'open_roles','[]')) > 0 then
    out := out || 'a submit task must name one role from open_roles (evidence.recommend.role_id)'::text; end if;
  for role in select j from jsonb_array_elements(coalesce(d.facts->'open_roles','[]')) j loop
    if rec is distinct from (role->>'role_id')::uuid and position(role->>'project' in full_text) > 0
       and not exists (select 1 from jsonb_array_elements(coalesce(d.facts->'last_30_days'->'roles','[]')) q where q->>'project' = role->>'project')
       and not exists (select 1 from jsonb_array_elements(d.facts->'open_roles') q where (q->>'role_id')::uuid = rec and q->>'project' = role->>'project') then
      out := out || ('recommends '||(role->>'project')||' without evidence.recommend'); end if;
  end loop;
  if rec is not null then
    select j into role from jsonb_array_elements(coalesce(d.facts->'open_roles','[]')) j where (j->>'role_id')::uuid = rec;
    if role is null then out := out || 'the recommended role is not in open_roles'::text;
    else
      if position(role->>'project' in full_text) = 0 and position(role->>'role' in full_text) = 0 then out := out || 'the recommended role is not named in the note or task'::text; end if;
      if role->'still_need' ? 'resume' and full_text !~* 'resume' then out := out || 'that role needs a resume and the note does not say so'::text; end if;
      if role->'still_need' ? 'video or voice clip' and full_text !~* '\y(reel|clip|video|tape|record\w*|film)\y' then out := out || 'that role needs a video or voice clip and the note does not say so'::text; end if;
      if not exists (select 1 from public.roles ro join public.castings c on c.id = ro.casting_id where ro.id = rec and c.status = 'open' and c.published
           and (c.expires_at is null or c.expires_at > greatest(d.send_on, current_date) + 3) and (c.deadline is null or c.deadline > greatest(d.send_on, current_date) + 3)) then out := out || 'the recommended role is closed or closes too soon'::text; end if;
      if exists (select 1 from public.applications a join public.roles ro on ro.casting_id = a.casting_id where ro.id = rec and a.talent_id = d.talent_id) then out := out || 'they already submitted to that casting'::text; end if;
    end if;
  end if;

  if coalesce(ev->>'theme','') not in (coalesce(d.facts->'this_months_theme'->>'id','-'), coalesce(d.facts->'backup_theme'->>'id','-')) then
    out := out || 'evidence.theme must be this_months_theme or backup_theme'::text; end if;
  return out;
end $f$;

create or replace function public.save_manager_note(p_id uuid, p_content jsonb, p_evidence jsonb) returns jsonb
language plpgsql security definer set search_path to '' as $f$
declare d record; probs text[]; per date := date_trunc('month', current_date)::date;
begin
  select * into d from public.manager_note_drafts where id = p_id for update;
  if not found or d.status <> 'to_write' then return jsonb_build_object('saved', false, 'problems', jsonb_build_array('this note is not waiting to be written')); end if;
  probs := public.manager_note_problems(p_id, p_content, p_evidence);
  if coalesce(array_length(probs,1),0) > 0 then return jsonb_build_object('saved', false, 'problems', to_jsonb(probs)); end if;
  update public.manager_note_drafts set
    content = jsonb_build_object('headline',p_content->>'headline','note',p_content->>'note','doing_well',p_content->>'doing_well','task',p_content->>'task','cta_label',p_content->>'cta_label','cta_action',p_content->>'cta_action'),
    evidence = p_evidence, theme = p_evidence->>'theme', status = 'written', written_at = now(), checked_at = now(), check_note = null,
    -- a note rewritten after month end still goes out, in the current month
    period = case when d.period < per and not exists (select 1 from public.manager_note_drafts x where x.talent_id = d.talent_id and x.period = per) then per else d.period end
  where id = p_id;
  return jsonb_build_object('saved', true);
end $f$;

-- Asked again on the day it goes out: is it still true? null = fine, else the reason.
create or replace function public.manager_note_stale(p_id uuid) returns text
language plpgsql stable security definer set search_path to '' as $f$
declare d record; p record; rec uuid; cta text; mine text[];
begin
  select * into d from public.manager_note_drafts where id = p_id;
  if not found or d.checked_at is null then return 'not checked'; end if;
  select * into p from public.profiles where id = d.talent_id;
  rec := nullif(d.evidence->'recommend'->>'role_id','')::uuid; cta := d.content->>'cta_action';
  if rec is not null then
    if not exists (select 1 from public.roles ro join public.castings c on c.id = ro.casting_id where ro.id = rec and c.status = 'open' and c.published
        and (c.expires_at is null or c.expires_at > now() + interval '1 day') and (c.deadline is null or c.deadline > current_date)) then return 'the recommended role has closed'; end if;
    if exists (select 1 from public.applications a join public.roles ro on ro.casting_id = a.casting_id where ro.id = rec and a.talent_id = d.talent_id) then return 'they already submitted to that casting'; end if;
  end if;
  if cta = 'resume' and not (d.facts->'member'->>'has_resume')::boolean and coalesce(p.resume_url,'') <> '' then return 'they already added a resume'; end if;
  if cta = 'media' and not (d.facts->'member'->>'has_video')::boolean and (coalesce(p.reel_url,'') <> '' or coalesce(array_length(p.video_links,1),0) > 0) then return 'they already added a video'; end if;
  mine := array_append(coalesce(p.additional_photos,'{}'), p.headshot_url);
  if jsonb_array_length(coalesce(d.evidence->'photo_claims','[]')) > 0 and
     (select array_agg(x order by x) from jsonb_array_elements_text(d.facts->'photos'->'all') x) is distinct from
     (select array_agg(distinct x order by x) from unnest(mine) x where coalesce(x,'') <> '') then return 'their photos have changed'; end if;
  if cta = 'photos' and jsonb_array_length(d.facts->'photos'->'all') < coalesce(array_length(p.additional_photos,1),0) then return 'they already added photos'; end if;
  return null;
end $f$;

revoke all on function public.mm_digits(text), public.manager_note_problems(uuid,jsonb,jsonb), public.save_manager_note(uuid,jsonb,jsonb), public.manager_note_stale(uuid) from public, anon, authenticated;
grant execute on function public.mm_digits(text), public.manager_note_problems(uuid,jsonb,jsonb), public.save_manager_note(uuid,jsonb,jsonb), public.manager_note_stale(uuid) to service_role;
