-- CastSlate standby: run after each database copy (psql -v pw=<the server's database password>).
-- Gives the copy the same owners and passwords this server's login and data servers use, and
-- switches every timed job OFF so the standby never emails members. go-live.sql turns them on.
-- First of all, before anything that could fail:
-- Timed jobs: remember which were on, then switch all off while this is a standby.
CREATE SCHEMA IF NOT EXISTS castslate_standby;
REVOKE ALL ON SCHEMA castslate_standby FROM PUBLIC;
CREATE TABLE IF NOT EXISTS castslate_standby.cron_was_active (jobname text PRIMARY KEY, active boolean NOT NULL);
TRUNCATE castslate_standby.cron_was_active;
INSERT INTO castslate_standby.cron_was_active SELECT jobname, active FROM cron.job WHERE jobname IS NOT NULL ON CONFLICT DO NOTHING;
UPDATE cron.job SET active = false;
ALTER ROLE authenticator WITH LOGIN PASSWORD :'pw';
ALTER ROLE supabase_auth_admin WITH LOGIN PASSWORD :'pw';
ALTER ROLE supabase_admin WITH PASSWORD :'pw';
ALTER ROLE postgres WITH PASSWORD :'pw';
ALTER SCHEMA auth OWNER TO supabase_auth_admin;
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT format('%I.%I', schemaname, tablename) t FROM pg_tables WHERE schemaname = 'auth' LOOP
    EXECUTE 'ALTER TABLE ' || r.t || ' OWNER TO supabase_auth_admin'; END LOOP;
  FOR r IN SELECT p.oid::regprocedure f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'auth' LOOP
    EXECUTE 'ALTER FUNCTION ' || r.f || ' OWNER TO supabase_auth_admin'; END LOOP;
  FOR r IN SELECT format('%I.%I', n.nspname, t.typname) t FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'auth' AND t.typtype = 'e' LOOP
    EXECUTE 'ALTER TYPE ' || r.t || ' OWNER TO supabase_auth_admin'; END LOOP;
END $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA extensions TO supabase_auth_admin;
-- Nothing queued from the copy goes out.
TRUNCATE net.http_request_queue;
