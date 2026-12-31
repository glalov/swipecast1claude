-- Read only. Why did a timed web call fail? Shown on the public status page, so: answer codes and
-- settings only, never a key, an address of a member or the text of an answer.
SET default_transaction_read_only = on;
SELECT json_build_object(
  'answers_6h', (SELECT json_object_agg(k, n) FROM (SELECT coalesce(status_code::text, CASE WHEN timed_out THEN 'ran out of time' ELSE 'no answer' END) k, count(*) n FROM net._http_response GROUP BY 1) a),
  'news_minute', (SELECT json_agg(json_build_object('at', to_char(created AT TIME ZONE 'UTC', 'HH24:MI:SS'), 'code', status_code, 'timed_out', timed_out, 'refused', content ILIKE '%unauthorized%', 'error', error_msg IS NOT NULL) ORDER BY created)
     FROM net._http_response WHERE created >= '2026-12-31 15:59:55Z' AND created < '2026-12-31 16:01:10Z'),
  'not_ok', (SELECT json_agg(x) FROM (SELECT to_char(created AT TIME ZONE 'UTC', 'HH24:MI:SS') || ' ' || coalesce(status_code::text, CASE WHEN timed_out THEN 'time' ELSE 'none' END) x FROM net._http_response WHERE status_code IS DISTINCT FROM 200 ORDER BY created DESC LIMIT 25) b),
  'timers', (SELECT json_agg(json_build_object('name', p.proname, 'owner', p.proowner::regrole::text, 'definer', p.prosecdef, 'config', p.proconfig,
       'to', (SELECT array_agg(DISTINCT m[1]) FROM regexp_matches(p.prosrc, '(https?://[a-z0-9.:-]+)', 'g') m),
       'vault_names', (SELECT array_agg(DISTINCT s.name) FROM vault.secrets s WHERE position(s.name IN p.prosrc) > 0),
       'reads_vault', p.prosrc ILIKE '%decrypted_secrets%', 'uses_reader', p.prosrc ILIKE '%news_get_refresh_token%',
       'timeout', (SELECT max(m[1]) FROM regexp_matches(p.prosrc, 'timeout_milliseconds\s*:?=>?\s*([0-9]+)', 'g') m),
       'hours', (SELECT max(m[1]) FROM regexp_matches(p.prosrc, '([0-9]+)\s*hour', 'gi') m)))
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('run_news_auto_refresh', 'run_events_auto_refresh', 'news_get_refresh_token')),
  'vault', (SELECT json_agg(json_build_object('name', name, 'opens', length(coalesce(decrypted_secret, '')) > 0)) FROM vault.decrypted_secrets WHERE name IN ('news_refresh_token', 'gemini_api_key')),
  'job', (SELECT json_agg(json_build_object('schedule', schedule, 'user', username, 'command', left(command, 80), 'active', active)) FROM cron.job WHERE jobname = 'news-auto-refresh-daily' AND command NOT ILIKE '%bearer%')
);
