-- CastSlate standby: everything Supabase provides around the database that plain Postgres
-- (and Neon) lacks. Safe to run more than once. Run as the database owner BEFORE loading
-- the schema dump. Passwords come from psql variables: -v pw_auth=... -v pw_rest=... -v pw_fn=...

-- 1. Roles the schema's GRANTs and security rules name.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','dashboard_user',
                           'supabase_admin','supabase_storage_admin','supabase_realtime_admin',
                           'supabase_replication_admin','supabase_read_only_user','supabase_etl_admin',
                           'supabase_privileged_role','supabase_functions_admin','backup_reader','postgres'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', r);
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    CREATE ROLE authenticator LOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
    CREATE ROLE supabase_auth_admin LOGIN NOINHERIT CREATEROLE;
  END IF;
END $$;
ALTER ROLE anon NOINHERIT;
ALTER ROLE authenticated NOINHERIT;
ALTER ROLE service_role NOINHERIT BYPASSRLS;     -- server functions read past the security rules, as on Supabase
ALTER ROLE authenticator WITH PASSWORD :'pw_rest';
ALTER ROLE supabase_auth_admin WITH PASSWORD :'pw_auth';
GRANT anon, authenticated, service_role TO authenticator;   -- the data API switches into these per request
GRANT anon, authenticated, service_role TO supabase_auth_admin;
ALTER ROLE authenticator SET statement_timeout = '15s';
ALTER ROLE anon SET statement_timeout = '8s';
ALTER ROLE authenticated SET statement_timeout = '8s';

-- 2. Schemas and extensions (Supabase keeps extensions in schema "extensions").
CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role, supabase_auth_admin;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA extensions;
DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET search_path TO "$user", public, extensions', current_database()); END $$;

-- 3. pg_net stand-in. Neon has no pg_net, so net.http_post/http_get write to a queue table;
--    the standby's dispatcher sends each row and records the answer. Same signatures as pg_net.
CREATE SCHEMA IF NOT EXISTS net;
CREATE TABLE IF NOT EXISTS net.http_request_queue (
  id bigserial PRIMARY KEY,
  method text NOT NULL,
  url text NOT NULL,
  headers jsonb NOT NULL DEFAULT '{}'::jsonb,
  body jsonb,
  timeout_milliseconds int NOT NULL DEFAULT 5000,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  attempts int NOT NULL DEFAULT 0,
  status_code int,
  error text
);
CREATE INDEX IF NOT EXISTS http_request_queue_pending ON net.http_request_queue (id) WHERE sent_at IS NULL;
CREATE OR REPLACE FUNCTION net.http_post(url text, body jsonb DEFAULT '{}'::jsonb, params jsonb DEFAULT '{}'::jsonb,
  headers jsonb DEFAULT '{"Content-Type": "application/json"}'::jsonb, timeout_milliseconds int DEFAULT 5000)
RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = net, pg_temp AS $$
  INSERT INTO net.http_request_queue (method, url, headers, body, timeout_milliseconds)
  VALUES ('POST', url || CASE WHEN params IS NULL OR params = '{}'::jsonb THEN '' ELSE '?' ||
          (SELECT string_agg(k || '=' || v, '&') FROM jsonb_each_text(params) AS p(k, v)) END,
          COALESCE(headers, '{}'::jsonb), body, timeout_milliseconds)
  RETURNING id;
$$;
CREATE OR REPLACE FUNCTION net.http_get(url text, params jsonb DEFAULT '{}'::jsonb,
  headers jsonb DEFAULT '{}'::jsonb, timeout_milliseconds int DEFAULT 5000)
RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = net, pg_temp AS $$
  INSERT INTO net.http_request_queue (method, url, headers, timeout_milliseconds)
  VALUES ('GET', url || CASE WHEN params IS NULL OR params = '{}'::jsonb THEN '' ELSE '?' ||
          (SELECT string_agg(k || '=' || v, '&') FROM jsonb_each_text(params) AS p(k, v)) END,
          COALESCE(headers, '{}'::jsonb), timeout_milliseconds)
  RETURNING id;
$$;
REVOKE ALL ON SCHEMA net FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA net FROM PUBLIC;
GRANT USAGE ON SCHEMA net TO service_role, postgres;

-- 4. Vault stand-in. Secrets sit in a locked table only the owner and server role can read.
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE IF NOT EXISTS vault.secrets (
  id uuid PRIMARY KEY DEFAULT extensions.gen_random_uuid(),
  name text UNIQUE NOT NULL,
  secret text NOT NULL,
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE VIEW vault.decrypted_secrets AS
  SELECT id, name, description, secret, secret AS decrypted_secret, created_at, updated_at FROM vault.secrets;
CREATE OR REPLACE FUNCTION vault.create_secret(new_secret text, new_name text DEFAULT NULL, new_description text DEFAULT '')
RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO vault.secrets (name, secret, description) VALUES (new_name, new_secret, new_description)
  ON CONFLICT (name) DO UPDATE SET secret = excluded.secret, updated_at = now() RETURNING id;
$$;
REVOKE ALL ON SCHEMA vault FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA vault FROM PUBLIC;
GRANT USAGE ON SCHEMA vault TO service_role;
GRANT SELECT ON vault.decrypted_secrets TO service_role;

-- 5. pg_cron stand-in for when the real extension isn't available (Neon free plan sleeps,
--    so jobs run from the Cloudflare dispatcher instead). Same table and function names the
--    schema's functions use; the dispatcher reads cron.job every minute and runs what is due.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    CREATE SCHEMA IF NOT EXISTS cron;
    CREATE TABLE IF NOT EXISTS cron.job (
      jobid bigserial PRIMARY KEY, schedule text NOT NULL, command text NOT NULL,
      nodename text DEFAULT 'localhost', nodeport int DEFAULT 5432, database text DEFAULT current_database(),
      username text DEFAULT current_user, active boolean NOT NULL DEFAULT true, jobname text UNIQUE);
    CREATE TABLE IF NOT EXISTS cron.job_run_details (
      jobid bigint, runid bigserial PRIMARY KEY, job_pid int, database text, username text, command text,
      status text, return_message text, start_time timestamptz, end_time timestamptz);
    CREATE OR REPLACE FUNCTION cron.schedule(job_name text, schedule text, command text) RETURNS bigint
      LANGUAGE sql AS $f$ INSERT INTO cron.job (jobname, schedule, command) VALUES (job_name, schedule, command)
      ON CONFLICT (jobname) DO UPDATE SET schedule = excluded.schedule, command = excluded.command, active = true
      RETURNING jobid $f$;
    CREATE OR REPLACE FUNCTION cron.unschedule(job_name text) RETURNS boolean
      LANGUAGE sql AS $f$ WITH d AS (DELETE FROM cron.job WHERE jobname = job_name RETURNING 1) SELECT count(*) > 0 FROM d $f$;
    CREATE OR REPLACE FUNCTION cron.unschedule(job_id bigint) RETURNS boolean
      LANGUAGE sql AS $f$ WITH d AS (DELETE FROM cron.job WHERE jobid = job_id RETURNING 1) SELECT count(*) > 0 FROM d $f$;
    CREATE OR REPLACE FUNCTION cron.alter_job(job_id bigint, schedule text DEFAULT NULL, command text DEFAULT NULL,
      database text DEFAULT NULL, username text DEFAULT NULL, active boolean DEFAULT NULL) RETURNS void
      LANGUAGE sql AS $f$ UPDATE cron.job SET schedule = COALESCE(alter_job.schedule, job.schedule),
        command = COALESCE(alter_job.command, job.command), active = COALESCE(alter_job.active, job.active)
        WHERE jobid = job_id $f$;
    REVOKE ALL ON SCHEMA cron FROM PUBLIC;
  END IF;
END $$;

-- 6. New tables and functions get the same access Supabase gives them by default.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

-- 7. Lets the dispatcher run each minute's jobs exactly once.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    CREATE TABLE IF NOT EXISTS cron.dispatcher_runs (minute timestamptz PRIMARY KEY, ran_at timestamptz NOT NULL DEFAULT now());
  END IF;
END $$;
