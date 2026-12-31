-- Run by sync.sh every few minutes; safe to repeat. Things the servers need even before the
-- first database copy arrives.
CREATE SCHEMA IF NOT EXISTS _realtime;
ALTER SCHEMA _realtime OWNER TO supabase_admin;
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

-- Members' own yes/no to being featured in CastSlate's marketing (owner 2026-12-31).
-- Every change is a NEW row and nobody can edit or delete one from the browser, so it stands as a dated record of
-- exactly what the member agreed to. The latest row per member is the current answer.
-- Runs on our own server from standby/oracle/ensure.sql (branch standby/neon-cloudflare). Safe to repeat: it does
-- nothing once the table exists. All or nothing: if one privacy test fails, the table is not kept.
DO $fc$
DECLARE a uuid; b uuid; n int; w text := 'Privacy test row, undone before anything is saved.';
BEGIN
  IF to_regclass('public.feature_consents') IS NOT NULL THEN RETURN; END IF;
  CREATE TABLE public.feature_consents (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    agreed boolean NOT NULL,
    wording text NOT NULL CHECK (char_length(wording) BETWEEN 20 AND 600),
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX feature_consents_user_idx ON public.feature_consents (user_id, id DESC);
  ALTER TABLE public.feature_consents ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.feature_consents FROM PUBLIC, anon, authenticated;
  GRANT SELECT ON public.feature_consents TO authenticated;
  -- id and created_at are left out on purpose: the database sets them, never the browser.
  GRANT INSERT (user_id, agreed, wording) ON public.feature_consents TO authenticated;
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.feature_consents TO service_role;
  CREATE POLICY feature_consents_read ON public.feature_consents FOR SELECT TO authenticated
    USING (user_id = (SELECT auth.uid()) OR public.is_admin());
  CREATE POLICY feature_consents_add ON public.feature_consents FOR INSERT TO authenticated
    WITH CHECK (user_id = (SELECT auth.uid()));

  SELECT p.id INTO STRICT a FROM public.profiles p JOIN auth.users u ON u.id = p.id WHERE p.user_type = 'talent' ORDER BY p.id LIMIT 1;
  SELECT p.id INTO STRICT b FROM public.profiles p JOIN auth.users u ON u.id = p.id WHERE p.user_type = 'talent' AND p.id <> a ORDER BY p.id LIMIT 1;
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', a::text, true), set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    INSERT INTO public.feature_consents (user_id, agreed, wording) VALUES (a, true, w);
    SELECT count(*) INTO n FROM public.feature_consents;
    IF n <> 1 THEN RAISE EXCEPTION 'a member cannot read their own answer'; END IF;
    BEGIN INSERT INTO public.feature_consents (user_id, agreed, wording) VALUES (b, true, w); RAISE EXCEPTION 'a member can answer for someone else'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN INSERT INTO public.feature_consents (user_id, agreed, wording, created_at) VALUES (a, true, w, '2020-01-01'); RAISE EXCEPTION 'a member can choose the date'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN UPDATE public.feature_consents SET agreed = false; RAISE EXCEPTION 'a member can edit an answer'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN DELETE FROM public.feature_consents; RAISE EXCEPTION 'a member can delete an answer'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    PERFORM set_config('request.jwt.claim.sub', b::text, true), set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
    SELECT count(*) INTO n FROM public.feature_consents;
    IF n <> 0 THEN RAISE EXCEPTION 'a member can read someone else''s answer'; END IF;
    SET LOCAL ROLE anon;
    BEGIN PERFORM 1 FROM public.feature_consents; RAISE EXCEPTION 'visitors can read answers'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    RAISE EXCEPTION 'all tests passed, undo the test row' USING ERRCODE = 'FC000';
  EXCEPTION WHEN SQLSTATE 'FC000' THEN NULL;
  END;
  NOTIFY pgrst, 'reload schema';
END $fc$;
