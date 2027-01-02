-- The key the news and events timers send. Both sides read it from Vault, so a new random one is
-- always safe. At the switch it was saved just before the database container was made again with a
-- new master key, so it could not be opened, and both timers stopped without a word (2026-12-31).
-- Run every round while live: does nothing unless the key is missing or does not open.
DO $$
DECLARE k text;
BEGIN
  BEGIN
    SELECT decrypted_secret INTO k FROM vault.decrypted_secrets WHERE name = 'news_refresh_token';
  EXCEPTION WHEN OTHERS THEN k := NULL; END;
  IF length(coalesce(k, '')) >= 32 THEN RETURN; END IF;
  DELETE FROM vault.secrets WHERE name = 'news_refresh_token';
  PERFORM vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'news_refresh_token', 'Bearer token the news and events timers send (remade by news-key.sql)');
END $$;
