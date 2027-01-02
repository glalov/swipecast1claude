-- What the owner's scheduled writing tasks may do on the live server (function db-tasks).
-- Safe to repeat; sync.sh runs it when this file changes. No DELETE anywhere, no member emails,
-- castings and roles only while the casting is a draft.
BEGIN;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'castslate_writer') THEN CREATE ROLE castslate_writer NOLOGIN; END IF; END $$;
ALTER ROLE castslate_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
GRANT USAGE ON SCHEMA public TO castslate_writer;
GRANT SELECT ON public.castings, public.roles, public.casting_writers_room, public.casting_generator_seen, public.blog_posts,
  public.seo_landing_pages, public.seo_agent_runs, public.story_bank, public.generator_editor_log, public.manager_note_drafts,
  public.cdx_recheck_runs, public.draft_simple_rewrite TO castslate_writer;
GRANT SELECT (id, membership_status) ON public.profiles TO castslate_writer;
GRANT INSERT ON public.castings, public.roles, public.casting_writers_room, public.casting_generator_seen, public.blog_posts, public.story_bank, public.generator_editor_log TO castslate_writer;
GRANT UPDATE ON public.castings, public.roles, public.casting_writers_room, public.blog_posts, public.story_bank, public.draft_simple_rewrite TO castslate_writer;
DO $$ DECLARE s regclass; BEGIN
  FOR s IN SELECT d.objid::regclass FROM pg_depend d JOIN pg_class c ON c.oid = d.objid AND c.relkind = 'S'
    WHERE d.refobjid IN ('public.castings'::regclass,'public.roles'::regclass,'public.casting_writers_room'::regclass,'public.casting_generator_seen'::regclass,'public.blog_posts'::regclass,'public.story_bank'::regclass,'public.generator_editor_log'::regclass)
  LOOP EXECUTE format('GRANT USAGE ON SEQUENCE %s TO castslate_writer', s); END LOOP; END $$;

CREATE OR REPLACE FUNCTION public.task_drafts_only() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_TABLE_NAME = 'castings' THEN
    IF NEW.status IS DISTINCT FROM 'draft' OR (TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM 'draft') THEN RAISE EXCEPTION 'the writing tasks may only touch draft castings'; END IF;
  ELSIF EXISTS (SELECT 1 FROM public.castings c WHERE c.id = NEW.casting_id AND c.status IS DISTINCT FROM 'draft')
     OR (TG_OP = 'UPDATE' AND OLD.casting_id IS DISTINCT FROM NEW.casting_id) THEN RAISE EXCEPTION 'the writing tasks may only touch roles of draft castings';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS zz_task_drafts_only ON public.castings;
CREATE TRIGGER zz_task_drafts_only BEFORE INSERT OR UPDATE ON public.castings FOR EACH ROW WHEN (current_user = 'castslate_writer') EXECUTE FUNCTION public.task_drafts_only();
DROP TRIGGER IF EXISTS zz_task_drafts_only ON public.roles;
CREATE TRIGGER zz_task_drafts_only BEFORE INSERT OR UPDATE ON public.roles FOR EACH ROW WHEN (current_user = 'castslate_writer') EXECUTE FUNCTION public.task_drafts_only();

-- Manager Mode notes: ask this server to prepare the notes due soon (the task never sees the secret).
CREATE OR REPLACE FUNCTION public.task_prepare_manager_notes(days int DEFAULT 10) RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT net.http_post(url := 'http://gateway:8000/functions/v1/weekly-checkin-run', headers := jsonb_build_object('Content-Type','application/json'),
    body := jsonb_build_object('secret', (SELECT value FROM public.app_secrets WHERE key = 'checkin_cron_secret'), 'action', 'prepare', 'days', least(days, 31)), timeout_milliseconds := 120000);
$$;
REVOKE ALL ON FUNCTION public.task_prepare_manager_notes(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.task_prepare_manager_notes(int) TO castslate_writer;
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('save_manager_note','run_cdx_recheck')
  LOOP EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO castslate_writer', f); END LOOP; END $$;

-- Runs one task query as castslate_writer. dry = do it, report, undo it.
CREATE OR REPLACE FUNCTION public.task_sql(q text, dry boolean DEFAULT false) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE r record; rows jsonb := '[]'; n bigint; returned boolean := true;
BEGIN
  BEGIN
    BEGIN
      FOR r IN EXECUTE q LOOP rows := rows || jsonb_build_array(to_jsonb(r)); END LOOP;
    EXCEPTION WHEN invalid_cursor_definition THEN
      returned := false; EXECUTE q; GET DIAGNOSTICS n = ROW_COUNT;
    END;
    IF dry THEN RAISE EXCEPTION USING ERRCODE = 'TD001', MESSAGE = 'undo'; END IF;
  EXCEPTION WHEN SQLSTATE 'TD001' THEN NULL;
  END;
  RETURN CASE WHEN returned THEN jsonb_build_object('rows', rows) ELSE jsonb_build_object('rows', '[]'::jsonb, 'affected', n) END;
END $$;
ALTER FUNCTION public.task_sql(text, boolean) OWNER TO castslate_writer;
REVOKE ALL ON FUNCTION public.task_sql(text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.task_sql(text, boolean) TO service_role;
COMMIT;
NOTIFY pgrst, 'reload schema';
