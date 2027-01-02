#!/bin/bash
# One real run of the daily news timer, asked for by a word in the NEWS_TEST file (sourced by sync.sh).
# The timer runs only if the last run is over 20 hours old, so the stamp is moved back for the test
# and then put back as it was: otherwise tomorrow's 11 AM run would be skipped.
t() { dc exec -T db psql -X -q -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -tAc "$1" 2>/dev/null | tr -d '\r'; }
was=$(t "select news_last_run from public.site_settings where id = 1"); result="not run"
if [ -n "$was" ]; then
  if t "update public.site_settings set news_last_run = now() - interval '21 hours' where id = 1; select public.run_news_auto_refresh();" >/dev/null; then
    result="the timer ran but no news run finished"
    for i in $(seq ${NEWS_TRIES:-20}); do
      sleep ${NEWS_WAIT:-5}
      [ "$(t "select news_last_run > now() - interval '10 minutes' from public.site_settings where id = 1")" = t ] && { result="ok"; break; }
    done
  else result="the timer itself failed"; fi
  t "update public.site_settings set news_last_run = '$was' where id = 1" >/dev/null || result="$result, stamp NOT put back"
fi
echo "news test $1: $result ($(date -u +%FT%TZ))" > $C/dumps/news-test.txt; log "news test $1: $result"
