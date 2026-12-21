-- 2026-12-21 (owner: "only real human visitors should count, no bots, no Claude tests").
-- Nothing is deleted. page_views.is_test hides a visit by hand; is_bot = rule OR is_test.
-- Undo: update public.page_views set is_test=false; and restore the previous pv_is_bot().
create or replace function public.pv_is_bot(p_ua text, p_as_org text, p_city text, p_asn integer)
 returns boolean language sql immutable set search_path to 'public', 'extensions'
as $function$
select
  coalesce(p_ua,'') ~* '(bot|crawl|spider|slurp|headless|phantom|python|curl|wget|axios|go-http|java/|libwww|monitor|pingdom|uptime|lighthouse|gtmetrix|facebookexternalhit|embedly|scrape|semrush|ahrefs|dataprovider|vercel|playwright|puppeteer)'
  -- Claude's own browser / Electron shells
  or coalesce(p_ua,'') ~ '( Claude/| Electron/)'
  -- Desktop Chrome has reported N.0.0.0 since v110; a full build number there is automation.
  -- Desktop only: some real phones and tablets still send full numbers.
  or coalesce(p_ua,'') ~ '\((Windows NT|Macintosh|X11).* Chrome/1[1-9][0-9]\.0\.[1-9][0-9]*\.[0-9]+ Safari/537\.36$'
  or (p_ua ~ '(iPhone|iPad|iPod).* OS [0-9]+_' and p_ua ~ 'Version/[0-9]+'
      and ((regexp_match(p_ua, ' OS ([0-9]+)_'))[1])::int <= 17
      and (regexp_match(p_ua, ' OS ([0-9]+)_'))[1] <> (regexp_match(p_ua, 'Version/([0-9]+)'))[1])
  -- Cloudflare and Akamai are NOT listed: iCloud Private Relay and WARP send real people through them.
  or regexp_replace(coalesce(p_as_org,''), 'cloudflare', '', 'gi') ~* '(amazon|aws|google cloud|google llc|microsoft|azure|digitalocean|linode|ovh|hetzner|vultr|oracle|alibaba|tencent|choopa|leaseweb|contabo|m247|datacamp|cdn77|hostinger|scaleway|gthost|hosting|data ?center|server|cloud)'
  or (p_asn is null and p_city in ('San Antonio','San Jose') and p_ua ~ '(Version/26\.4 |Firefox/150\.0)')
$function$;

alter table public.page_views add column if not exists is_test boolean not null default false;

-- Past tests: any visit id that ever came from Claude's browser or a local copy of the site,
-- plus the 2026-12-21 page-check scripts (bare Mac webview; Safari 26.4 with no network info).
update public.page_views set is_test = true
where not is_test and (
  session_id in (select session_id from public.page_views where session_id is not null
     and (user_agent ~ ' Claude/' or referrer ~* '^https?://(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|192\.168\.)'))
  or (created_at >= '2026-12-21 05:00+00' and created_at < '2026-12-22 05:00+00' and not is_logged_in
     and (user_agent ~ 'Macintosh.*\(KHTML, like Gecko\)$'
       or (user_agent ~ 'Macintosh.*Version/26\.4 Safari' and asn is null))));

-- A signed-in member is never hidden because of their network (VPNs).
alter table public.page_views alter column is_bot set expression as
  (public.pv_is_bot(user_agent, case when is_logged_in then null else as_org end, city, asn) or is_test);

-- Every visitor report now reads the one stored flag.
do $$
declare f text; d text;
begin
  foreach f in array array['public.admin_google_search_stats()','public.admin_visitor_locations(text,boolean)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position('not public.pv_is_bot(user_agent, as_org, city, asn)' in d) = 0 then raise exception 'filter not found in %', f; end if;
    execute replace(d, 'not public.pv_is_bot(user_agent, as_org, city, asn)', 'not is_bot');
  end loop;
end $$;

create or replace function public.dashboard_traffic()
 returns json language sql security definer set search_path to 'public'
as $function$
  with clean as (
    select session_id, created_at from page_views
    where coalesce(path,'') not ilike '%/admin%' and not is_bot
  )
  select json_build_object(
    'views_today',    (select count(*) from clean where created_at > now()-interval '1 day'),
    'views_7d',       (select count(*) from clean where created_at > now()-interval '7 days'),
    'views_30d',      (select count(*) from clean where created_at > now()-interval '30 days'),
    'views_total',    (select count(*) from clean),
    'visitors_today', (select count(distinct session_id) from clean where created_at > now()-interval '1 day'),
    'visitors_7d',    (select count(distinct session_id) from clean where created_at > now()-interval '7 days'),
    'visitors_30d',   (select count(distinct session_id) from clean where created_at > now()-interval '30 days'),
    'visitors_total', (select count(distinct session_id) from clean)
  );
$function$;
