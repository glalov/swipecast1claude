-- CastSlate standby -> live ("apply"). Run by sync.sh with psql variables:
--   svc, anon: this server's service and anon keys; news_token: a new random token;
--   gemini: the Gemini key (may be empty); admin: this server's own ADMIN_CAMPAIGN_SECRET.
-- 1. The database's own web requests and timed jobs go to this server instead of the old
--    Supabase address (the old photo-address prefix /storage/v1/object/public/ stays).
-- 2. Supabase's keys written inside database functions become this server's keys.
-- 3. The two Vault secrets are put back. 4. Timed jobs that were on in Supabase go back on.
SELECT set_config('cs.svc', :'svc', false), set_config('cs.anon', :'anon', false);
DO $$
DECLARE r record; def text; tok text; role text; new_def text;
BEGIN
  FOR r IN SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND (p.prosrc LIKE '%mvqhqbjjvgkftninjcby.supabase.co%' OR p.prosrc ~ 'eyJ[A-Za-z0-9_-]{10,}') LOOP
    def := pg_get_functiondef(r.oid);
    new_def := regexp_replace(def, 'https://mvqhqbjjvgkftninjcby\.supabase\.co(?!/storage/v1/object/public/)', 'http://gateway:8000', 'g');
    FOR tok IN SELECT DISTINCT m[1] FROM regexp_matches(def, '(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)', 'g') AS m LOOP
      BEGIN
        role := convert_from(decode(translate(rpad(split_part(tok, '.', 2), ((length(split_part(tok, '.', 2)) + 3) / 4) * 4, '='), '-_', '+/'), 'base64'), 'utf8')::jsonb ->> 'role';
      EXCEPTION WHEN others THEN role := NULL; END;
      IF role = 'service_role' THEN new_def := replace(new_def, tok, current_setting('cs.svc'));
      ELSIF role = 'anon' THEN new_def := replace(new_def, tok, current_setting('cs.anon')); END IF;
    END LOOP;
    IF new_def <> def THEN EXECUTE new_def; END IF;
  END LOOP;
  UPDATE cron.job SET command = regexp_replace(command, 'https://mvqhqbjjvgkftninjcby\.supabase\.co(?!/storage/v1/object/public/)', 'http://gateway:8000', 'g')
   WHERE command LIKE '%mvqhqbjjvgkftninjcby.supabase.co%';
END $$;
-- The admin key the timed emails send with their calls: the old one, written inside the database
-- functions and jobs, becomes this server's own.
SELECT set_config('cs.admin', :'admin', false);
DO $$
DECLARE r record; def text; new_def text; olds text[]; o text; adm text := current_setting('cs.admin');
  pat text := '(?:''secret''\s*,\s*''|\mBearer |secret\w*\s*(?:constant\s+)?(?:text\s*)?(?::=|default)\s*'')([A-Za-z0-9_-]{16,})(?='')';
BEGIN
  IF length(adm) < 20 THEN RAISE EXCEPTION 'no admin key given'; END IF;
  SELECT array_agg(DISTINCT m[1]) INTO olds FROM (
    SELECT prosrc AS t FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.prokind = 'f'
    UNION ALL SELECT command FROM cron.job) x, LATERAL regexp_matches(x.t, pat, 'g') m WHERE m[1] NOT LIKE 'eyJ%' AND m[1] <> adm;
  RAISE NOTICE 'old admin keys found: %', coalesce(array_length(olds, 1), 0);
  FOREACH o IN ARRAY coalesce(olds, '{}') LOOP
    FOR r IN SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.prokind = 'f' AND position(o in p.prosrc) > 0 LOOP
      def := pg_get_functiondef(r.oid); new_def := replace(def, o, adm);
      IF new_def <> def THEN EXECUTE new_def; END IF;
    END LOOP;
    UPDATE cron.job SET command = replace(command, o, adm) WHERE position(o in command) > 0;
  END LOOP;
END $$;
-- Vault: a fresh token for the news and events refresh (both sides read it from Vault), and the Gemini key.
DELETE FROM vault.secrets WHERE name IN ('news_refresh_token', 'gemini_api_key');
SELECT vault.create_secret(:'news_token', 'news_refresh_token', 'Bearer token the news cron sends to news-refresh (made at switch)');
SELECT vault.create_secret(:'gemini', 'gemini_api_key', 'Gemini API key') WHERE length(:'gemini') > 0;
UPDATE cron.job j SET active = w.active FROM castslate_standby.cron_was_active w WHERE w.jobname = j.jobname;
SELECT count(*) FILTER (WHERE active) AS timed_jobs_on, count(*) AS timed_jobs FROM cron.job;
