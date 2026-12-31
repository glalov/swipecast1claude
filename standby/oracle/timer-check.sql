-- Read only, shown on the public status page: does the daily news timer have what it needs?
-- Never a key. One question per statement, so one that fails does not hide the others.
SET default_transaction_read_only = on;
SELECT 'news and events key opens: ' || (length(coalesce(decrypted_secret, '')) >= 32)::text FROM vault.decrypted_secrets WHERE name = 'news_refresh_token';
SELECT 'daily news timer on: ' || active::text || ', at ' || schedule || ' (UTC)' FROM cron.job WHERE jobname = 'news-auto-refresh-daily';
SELECT 'last news run: ' || to_char(news_last_run AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') || ' UTC' FROM public.site_settings WHERE id = 1;
SELECT 'newest story saved: ' || to_char(max(written_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') || ' UTC' FROM public.news_articles WHERE published;
