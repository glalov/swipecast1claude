-- Owner 2026-12-04: promo emails feature PAID castings only. An unpaid listing is
-- skipped even if it is the newest; the next newest paid one takes its place.
-- "Paid" = at least one role with rate_amount > 0. Pinned slugs (":slug" in the
-- tag) are the owner's explicit choice and still show. Applied live via MCP.
CREATE OR REPLACE FUNCTION public.get_campaign_castings(n integer DEFAULT 3, pinned text[] DEFAULT '{}'::text[])
 RETURNS TABLE(title text, slug text, ctype text, union_status text, location text, image_url text, role_count integer, age_lo integer, age_hi integer, rate_lo numeric, rate_hi numeric, rate_unit text, posted_at timestamp with time zone, is_pinned boolean, synopsis text, top_roles jsonb)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with lim as (select greatest(1, least(coalesce(n, 3), 10)) as k),
  live as (
    select c.*, coalesce(c.go_live_at, c.created_at) as posted,
           exists (select 1 from roles r where r.casting_id = c.id and r.rate_amount > 0) as is_paid
    from castings c
    where c.status = 'open'
      and c.published = true
      and (c.deadline is null or c.deadline >= current_date)
      and (c.go_live_at is null or c.go_live_at <= now())
  ),
  picked as (
    select l.*, 0 as rank_grp, array_position(pinned, l.slug) as pin_ix
    from live l where l.slug = any(coalesce(pinned, '{}'))
    union all
    select l.*, 1 as rank_grp, null::int
    from live l where not (l.slug = any(coalesce(pinned, '{}'))) and l.is_paid
  ),
  top as (
    select * from picked order by rank_grp, pin_ix nulls last, posted desc
    limit (select k from lim)
  )
  select
    t.title, t.slug, t.type, t.union_status, t.location, t.casting_image_url,
    (select count(*)::int from roles r where r.casting_id = t.id),
    (select min(nullif(substring(r.age_range from '^\s*(\d+)'), '')::int)
       from roles r where r.casting_id = t.id),
    (select max(nullif(substring(r.age_range from '(\d+)\s*$'), '')::int)
       from roles r where r.casting_id = t.id),
    (select min(r.rate_amount) from roles r
       where r.casting_id = t.id and r.rate_amount is not null),
    (select max(r.rate_amount) from roles r
       where r.casting_id = t.id and r.rate_amount is not null),
    (select mode() within group (order by r.rate_unit) from roles r
       where r.casting_id = t.id and r.rate_unit is not null),
    t.posted,
    (t.rank_grp = 0),
    coalesce(nullif(t.synopsis, ''), nullif(t.tagline, ''), ''),
    coalesce((
      select jsonb_agg(jsonb_build_object('name', s.name, 'age', s.age_range, 'gender', s.gender))
      from (
        select r.name, r.age_range, r.gender
        from roles r
        where r.casting_id = t.id
        order by r.created_at
        limit 3
      ) s
    ), '[]'::jsonb)
  from top t
  order by t.rank_grp, t.pin_ix nulls last, t.posted desc
$function$;
