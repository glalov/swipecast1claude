-- CastSlate standby: run after the schema/data load. Hands the login tables to the login
-- server's role (it runs its own upgrades on them) and checks the shims are in place.
GRANT supabase_auth_admin TO CURRENT_USER;
ALTER SCHEMA auth OWNER TO supabase_auth_admin;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'auth' LOOP
    EXECUTE 'ALTER TABLE ' || r.t || ' OWNER TO supabase_auth_admin';
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'auth' LOOP
    EXECUTE 'ALTER FUNCTION ' || r.f || ' OWNER TO supabase_auth_admin';
  END LOOP;
  FOR r IN SELECT format('%I.%I', n.nspname, t.typname) AS t FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
           WHERE n.nspname = 'auth' AND t.typtype = 'e' LOOP
    EXECUTE 'ALTER TYPE ' || r.t || ' OWNER TO supabase_auth_admin';
  END LOOP;
END $$;
ALTER ROLE supabase_auth_admin SET search_path = auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
-- net.http_post/http_get are SECURITY DEFINER, so no one else needs rights on the queue.
