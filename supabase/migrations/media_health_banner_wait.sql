-- 2026-12-24 (owner: "Fix the number"): time the cosmonaut from when a visitor can first SEE the banner (after the
-- opening curtain and the "Be Inspired" veil), not from page load. One new column; media_health_summary uses it for
-- reports that carry it and keeps the old page-load rule (<=4 s on time, 4-10 s late, >10 s never) for older ones.
-- New rule: wait <= 0.5 s = moving when first seen, 0.5-8 s = late, still 8 s+ once seen = never started (problem).
alter table public.media_health add column if not exists banner_wait_ms integer;

CREATE OR REPLACE FUNCTION public.media_health_summary(p_since timestamp with time zone)
 RETURNS json
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
with bots as (
  -- Owner 2026-12-11: around-the-clock visitors are machines, not people (first one: a Windows PC opening the
  -- homepage every hour at ~:50, day and night). One browser reporting from 6+ different clock hours inside any
  -- 24 hours is left out of every count, the card and the daily alarm alike. Its rows stay in the table.
  select distinct a.session_id
  from public.media_health a
  where a.session_id is not null
    and (select count(distinct date_trunc('hour', b.created_at)) from public.media_health b
         where b.session_id = a.session_id
           and b.created_at > a.created_at - interval '24 hours' and b.created_at <= a.created_at) >= 6
), base as (
  select m.* from public.media_health m
  where m.created_at >= p_since
    and (m.session_id is null or m.session_id not in (select session_id from bots))
    -- the same report arriving twice (identical numbers from one browser within 2 minutes) counts once
    and not exists (select 1 from public.media_health d
         where d.session_id = m.session_id and d.id < m.id
           and d.created_at >= m.created_at - interval '2 minutes'
           and d.visible_ms is not distinct from m.visible_ms
           and d.banner_seen_ms is not distinct from m.banner_seen_ms
           and d.photos_seen is not distinct from m.photos_seen)
), r as (
  select m.*, coalesce(m.slow_line,false) as slow,
    (m.banner_file is not null and coalesce(m.banner_seen_ms, 0) >= 8000) as b_judged,
    (m.banner_file is not null and m.banner_wait_ms is not null) as b_shown
  from base m
), c as (
  select r.*,
    (b_shown and banner_wait_ms <= 500) as b_moving_seen,
    (case when b_shown then banner_wait_ms <= 500
          else banner_file is not null and banner_start_ms is not null and banner_start_ms <= 4000 end) as b_ok,
    (case when b_shown then banner_start_ms is not null and banner_wait_ms > 500 and banner_wait_ms <= 8000
          else banner_file is not null and banner_start_ms > 4000 and banner_start_ms <= 10000 end) as b_late,
    (case when b_shown then not slow and not coalesce(banner_blocked,false) and banner_wait_ms > 8000
          else b_judged and not slow and not coalesce(banner_blocked,false) and (banner_start_ms is null or banner_start_ms > 10000) end) as b_never,
    (coalesce(banner_frozen,false) or coalesce(banner_freezes,0) > 0) as b_frozen,
    coalesce(banner_blocked,false) as b_blocked,
    (not slow and not coalesce(banner_blocked,false) and coalesce(clips_late,0) > 0) as c_late,
    coalesce(photos_slow,0) > 0 as p_slow,
    coalesce(photos_failed,0) > 0 as p_failed,
    (slow and (coalesce(clips_late,0) > 0 or (b_judged and banner_start_ms is null))) as slow_wait
  from r
), f as (
  select c.*, (b_never or b_frozen or c_late or p_failed) as problem from c
)
select json_build_object(
  'since', p_since,
  'visits', (select count(*) from f),
  'left_out_machines', (select count(*) from public.media_health m where m.created_at >= p_since and m.session_id in (select session_id from bots)),
  'problem_visits', (select count(*) from f where problem),
  'banner_visits', (select count(*) from f where banner_file is not null),
  'banner_shown', (select count(*) from f where b_shown),
  'banner_moving_seen', (select count(*) from f where b_moving_seen),
  'banner_ok', (select count(*) from f where b_ok),
  'banner_late', (select count(*) from f where b_late),
  'banner_never', (select count(*) from f where b_never),
  'banner_frozen', (select count(*) from f where b_frozen),
  'banner_blocked', (select count(*) from f where b_blocked),
  'clips_late', (select count(*) from f where c_late),
  'photos_slow', (select count(*) from f where p_slow),
  'photos_failed', (select count(*) from f where p_failed),
  'slow_line', (select count(*) from f where slow),
  'slow_wait', (select count(*) from f where slow_wait),
  'groups', (select coalesce(json_agg(g order by g.visits desc), '[]'::json) from (
      select coalesce(browser,'other') browser, coalesce(os,'other') os, coalesce(device,'other') device, count(*) visits,
        count(*) filter (where problem) problem_visits,
        count(*) filter (where banner_file is not null) banner_visits,
        count(*) filter (where b_shown) banner_shown, count(*) filter (where b_moving_seen) banner_moving_seen,
        count(*) filter (where b_ok) banner_ok, count(*) filter (where b_late) banner_late,
        count(*) filter (where b_never) banner_never, count(*) filter (where b_frozen) banner_frozen,
        count(*) filter (where b_blocked) banner_blocked, count(*) filter (where c_late) clips_late,
        count(*) filter (where p_slow) photos_slow, count(*) filter (where p_failed) photos_failed,
        count(*) filter (where slow) slow_line
      from f group by 1, 2, 3) g),
  'recent', (select coalesce(json_agg(w), '[]'::json) from (
      select created_at, browser, os, device, banner_file, banner_start_ms, banner_wait_ms, b_never, b_frozen, b_blocked, banner_freezes, banner_stalls,
        clips_seen, clips_late, photos_seen, photos_slow, photos_failed, photo_max_ms, conn, slow, first_visit, build
      from f where problem or b_late or p_slow order by created_at desc limit 20) w)
);
$function$;
