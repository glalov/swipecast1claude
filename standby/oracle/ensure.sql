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

-- Terms of Service: Addendum AC, Who Hires and Pays Performers (owner approved 2027-01-01).
-- Runs once: the private backup table is the marker, so a later edit or removal of the Addendum is never undone here.
-- All or nothing: if any check fails, the Terms stay exactly as they were.
DO $do$
DECLARE
  anchor constant text := '<h2>Ownership, License and Acceptable Use</h2>';
  oldc text; newc text; n int;
  ac constant text := $ac$<h3>Addendum AC — Who Hires and Pays Performers</h3>
<h3>AC.1 The Hiring Party.</h3>
<p>The "Hiring Party" is the person, company or production that selects, hires or engages a performer for a project found through CastSlate.</p>
<h3>AC.2 What the Hiring Party is responsible for.</h3>
<p>The Hiring Party is solely responsible for its project and for every performer it engages. This includes contracts, wages, overtime, expenses, payroll and other taxes, workers' compensation, insurance, permits, union rules, rules for minors, and safety at auditions and on set.</p>
<h3>AC.3 CastSlate's role.</h3>
<p>CastSlate provides an online platform. CastSlate does not hire, supervise, schedule, direct or pay performers for a Hiring Party's project, and does not control their pay or working conditions. Displaying, formatting or editing a casting, or passing along messages and submissions, does not make CastSlate an employer, joint employer, producer or payroll provider.</p>
<h3>AC.4 Employee or independent contractor.</h3>
<p>Whether a performer is an employee or an independent contractor is a matter between the performer and the Hiring Party, under the law that applies to them.</p>
<h3>AC.5 Claims about work.</h3>
<p>To the fullest extent permitted by law, any claim about pay, working conditions, injury or treatment on a project must be made against the Hiring Party, not CastSlate.</p>
<h3>AC.6 Hiring Party's promise to CastSlate.</h3>
<p>To the fullest extent permitted by law, the Hiring Party will defend CastSlate and cover its losses, including reasonable legal fees, from any claim arising from the Hiring Party's project or from its failure to meet its duties under AC.2. This includes any claim that CastSlate was an employer or joint employer.</p>
<h3>AC.7 Limits.</h3>
<p>Nothing here removes a right that the law does not allow a person to give up. This Addendum does not apply where CastSlate itself agrees, in a signed written agreement, to hire a performer.</p>
<h3>AC.8 When this starts.</h3>
<p>This Addendum was added on January 2, 2027. It applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>

$ac$;
BEGIN
  IF to_regclass('public.legal_pages_backup_20270102') IS NOT NULL THEN RETURN; END IF;
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT content INTO STRICT oldc FROM public.legal_pages WHERE slug = 'terms-of-use' FOR UPDATE;
  IF strpos(oldc, 'Addendum AC') > 0 THEN RAISE EXCEPTION 'Addendum AC is already there'; END IF;
  n := (length(oldc) - length(replace(oldc, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'expected one place to add it, found %', n; END IF;
  CREATE TABLE public.legal_pages_backup_20270102 AS SELECT * FROM public.legal_pages WHERE slug = 'terms-of-use';
  ALTER TABLE public.legal_pages_backup_20270102 ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.legal_pages_backup_20270102 FROM PUBLIC, anon, authenticated;
  newc := replace(oldc, anchor, ac || anchor);
  UPDATE public.legal_pages SET content = newc, updated_at = now() WHERE slug = 'terms-of-use';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF;
  SELECT content INTO STRICT newc FROM public.legal_pages WHERE slug = 'terms-of-use';
  IF replace(newc, ac, '') <> oldc THEN RAISE EXCEPTION 'the rest of the Terms changed'; END IF;
  -- New accounts are recorded as accepting this version.
  ALTER TABLE public.profiles ALTER COLUMN terms_version SET DEFAULT '2027-01-02';
END $do$;

-- Terms of Service: Addendum AD, What You Bring to Auditions and Meetings (owner approved 2027-01-01).
-- Runs once: the private backup table is the marker, so a later edit or removal of the Addendum is never undone here.
-- All or nothing: if any check fails, the Terms stay exactly as they were.
DO $do$
DECLARE
  anchor constant text := '<h2>Ownership, License and Acceptable Use</h2>';
  oldc text; newc text; n int;
  ac constant text := $ac$<h3>Addendum AD — What You Bring to Auditions and Meetings</h3>
<h3>AD.1 Your belongings.</h3>
<p>You are responsible for everything you bring to an audition, callback, meeting, class, event or set. CastSlate does not hold, store or guard your belongings and is not responsible if they are lost, stolen or damaged.</p>
<h3>AD.2 Items you choose to bring.</h3>
<p>CastSlate does not check or approve what anyone brings. You are responsible for any item you bring and for any harm it causes. Do not bring weapons, replicas that look real, illegal items or anything dangerous.</p>
<h3>AD.3 Your choices and state of mind.</h3>
<p>You decide whether you are ready and well enough to attend. CastSlate does not assess anyone's intentions, motivation, or mental or emotional state, and is not responsible for what a person decides, intends or does.</p>
<h3>AD.4 Limits.</h3>
<p>This Addendum applies to the fullest extent permitted by law and does not remove any right the law does not allow a person to give up.</p>
<h3>AD.5 When this starts.</h3>
<p>This Addendum was added on January 2, 2027. It applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>

$ac$;
BEGIN
  IF to_regclass('public.legal_pages_backup_20270102_ad') IS NOT NULL THEN RETURN; END IF;
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT content INTO STRICT oldc FROM public.legal_pages WHERE slug = 'terms-of-use' FOR UPDATE;
  IF strpos(oldc, 'Addendum AD') > 0 THEN RAISE EXCEPTION 'Addendum AD is already there'; END IF;
  n := (length(oldc) - length(replace(oldc, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'expected one place to add it, found %', n; END IF;
  CREATE TABLE public.legal_pages_backup_20270102_ad AS SELECT * FROM public.legal_pages WHERE slug = 'terms-of-use';
  ALTER TABLE public.legal_pages_backup_20270102_ad ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.legal_pages_backup_20270102_ad FROM PUBLIC, anon, authenticated;
  newc := replace(oldc, anchor, ac || anchor);
  UPDATE public.legal_pages SET content = newc, updated_at = now() WHERE slug = 'terms-of-use';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF;
  SELECT content INTO STRICT newc FROM public.legal_pages WHERE slug = 'terms-of-use';
  IF replace(newc, ac, '') <> oldc THEN RAISE EXCEPTION 'the rest of the Terms changed'; END IF;
  -- New accounts are recorded as accepting this version.
  ALTER TABLE public.profiles ALTER COLUMN terms_version SET DEFAULT '2027-01-02.2';
END $do$;

-- Terms of Service: Addendum AE, Safety Reports and CastSlate's Own Conduct (owner approved 2027-01-01).
-- Runs once: the private backup table is the marker, so a later edit or removal of the Addendum is never undone here.
-- All or nothing: if any check fails, the Terms stay exactly as they were.
DO $do$
DECLARE
  anchor constant text := '<h2>Ownership, License and Acceptable Use</h2>';
  oldc text; newc text; n int;
  ac constant text := $ac$<h3>Addendum AE — Safety Reports and CastSlate's Own Conduct</h3>
<h3>AE.1 Not an emergency service.</h3>
<p>If you or anyone else is in danger, call 911 or your local emergency number first. Do not wait for CastSlate.</p>
<h3>AE.2 Reports.</h3>
<p>We take reports seriously, but we do not promise that a report will be reviewed by a certain time, lead to a certain result or prevent harm. Statements elsewhere on the site about reading or answering reports or messages describe our goals and are not guarantees.</p>
<h3>AE.3 CastSlate's own negligence.</h3>
<p>To the fullest extent permitted by law, the releases and limits in these Terms, including Addendum N, also cover claims that CastSlate itself was negligent, including in how it received, reviewed, handled or did not act on a report.</p>
<h3>AE.4 What is not excused.</h3>
<p>Nothing in these Terms excuses gross negligence, intentional harm, fraud or anything else the law does not allow to be excused.</p>
<h3>AE.5 When this starts.</h3>
<p>This Addendum was added on January 2, 2027. It applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>

$ac$;
BEGIN
  IF to_regclass('public.legal_pages_backup_20270102_ae') IS NOT NULL THEN RETURN; END IF;
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT content INTO STRICT oldc FROM public.legal_pages WHERE slug = 'terms-of-use' FOR UPDATE;
  IF strpos(oldc, 'Addendum AE') > 0 THEN RAISE EXCEPTION 'Addendum AE is already there'; END IF;
  n := (length(oldc) - length(replace(oldc, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'expected one place to add it, found %', n; END IF;
  CREATE TABLE public.legal_pages_backup_20270102_ae AS SELECT * FROM public.legal_pages WHERE slug = 'terms-of-use';
  ALTER TABLE public.legal_pages_backup_20270102_ae ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.legal_pages_backup_20270102_ae FROM PUBLIC, anon, authenticated;
  newc := replace(oldc, anchor, ac || anchor);
  UPDATE public.legal_pages SET content = newc, updated_at = now() WHERE slug = 'terms-of-use';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF;
  SELECT content INTO STRICT newc FROM public.legal_pages WHERE slug = 'terms-of-use';
  IF replace(newc, ac, '') <> oldc THEN RAISE EXCEPTION 'the rest of the Terms changed'; END IF;
  -- New accounts are recorded as accepting this version.
  ALTER TABLE public.profiles ALTER COLUMN terms_version SET DEFAULT '2027-01-02.3';
END $do$;

-- Terms of Service: Addendum AF, If a Casting Is Not Real or Does Not Go Ahead (owner approved 2027-01-01).
-- Runs once: the private backup table is the marker, so a later edit or removal of the Addendum is never undone here.
-- All or nothing: if any check fails, the Terms stay exactly as they were.
DO $do$
DECLARE
  anchor constant text := '<h2>Ownership, License and Acceptable Use</h2>';
  oldc text; newc text; n int;
  ac constant text := $ac$<h3>Addendum AF — If a Casting Is Not Real or Does Not Go Ahead</h3>
<h3>AF.1 No promise that a casting is real.</h3>
<p>Unless CastSlate says in writing that it has confirmed a specific casting, you should assume it has not. A casting may be inaccurate, changed, paused, canceled, already filled or never produced.</p>
<h3>AF.2 Who is responsible.</h3>
<p>The person who posts a casting is responsible for it being real, accurate and lawful. They must have a genuine project and the right to cast it, and must show proof if CastSlate asks.</p>
<h3>AF.3 Castings created by CastSlate.</h3>
<p>Some castings are created by CastSlate to build its talent pool, as explained in Section 19B and Addendum V. They are not confirmed productions or job offers.</p>
<h3>AF.4 What Premium pays for.</h3>
<p>Premium pays for access to CastSlate's tools and features. It does not pay for a role, an audition, a reply or any specific casting. A casting that is not real or does not go ahead does not by itself entitle you to a refund, except where the law requires one.</p>
<h3>AF.5 Tell us first.</h3>
<p>If you believe a casting is not real, report it with the link and what happened, so we can look into it. This does not limit your right to contact your bank, a regulator or the police.</p>
<h3>AF.6 Limits.</h3>
<p>This Addendum applies to the fullest extent permitted by law and does not excuse CastSlate's own fraud or intentional deception.</p>
<h3>AF.7 When this starts.</h3>
<p>This Addendum was added on January 2, 2027. It applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>

$ac$;
BEGIN
  IF to_regclass('public.legal_pages_backup_20270102_af') IS NOT NULL THEN RETURN; END IF;
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT content INTO STRICT oldc FROM public.legal_pages WHERE slug = 'terms-of-use' FOR UPDATE;
  IF strpos(oldc, 'Addendum AF') > 0 THEN RAISE EXCEPTION 'Addendum AF is already there'; END IF;
  n := (length(oldc) - length(replace(oldc, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'expected one place to add it, found %', n; END IF;
  CREATE TABLE public.legal_pages_backup_20270102_af AS SELECT * FROM public.legal_pages WHERE slug = 'terms-of-use';
  ALTER TABLE public.legal_pages_backup_20270102_af ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.legal_pages_backup_20270102_af FROM PUBLIC, anon, authenticated;
  newc := replace(oldc, anchor, ac || anchor);
  UPDATE public.legal_pages SET content = newc, updated_at = now() WHERE slug = 'terms-of-use';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF;
  SELECT content INTO STRICT newc FROM public.legal_pages WHERE slug = 'terms-of-use';
  IF replace(newc, ac, '') <> oldc THEN RAISE EXCEPTION 'the rest of the Terms changed'; END IF;
  -- New accounts are recorded as accepting this version.
  ALTER TABLE public.profiles ALTER COLUMN terms_version SET DEFAULT '2027-01-02.4';
END $do$;

-- Terms of Service: Addendum AG, Honest Mistakes by People Who Post Castings (owner approved 2027-01-01).
-- Runs once: the private backup table is the marker, so a later edit or removal of the Addendum is never undone here.
-- All or nothing: if any check fails, the Terms stay exactly as they were.
DO $do$
DECLARE
  anchor constant text := '<h2>Ownership, License and Acceptable Use</h2>';
  oldc text; newc text; n int;
  ac constant text := $ac$<h3>Addendum AG — Honest Mistakes by People Who Post Castings</h3>
<h3>AG.1 Plans change.</h3>
<p>A casting posted in good faith may contain a mistake, change or be canceled. That alone does not mean the person who posted it was dishonest or broke these Terms.</p>
<h3>AG.2 Fix it quickly.</h3>
<p>If you posted something by mistake, or while you were not thinking clearly, correct it or take it down as soon as you can, and tell anyone who applied. CastSlate may take this into account when deciding what to do with your account.</p>
<h3>AG.3 What is not protected.</h3>
<p>This Addendum does not cover fraud, asking for money or private information under false pretenses, harassment, or putting anyone in danger. Being under the influence does not remove a person's responsibility.</p>
<h3>AG.4 Limits.</h3>
<p>This Addendum does not take away anyone's legal rights or make CastSlate responsible for a casting.</p>
<h3>AG.5 When this starts.</h3>
<p>This Addendum was added on January 2, 2027. It applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>

$ac$;
BEGIN
  IF to_regclass('public.legal_pages_backup_20270102_ag') IS NOT NULL THEN RETURN; END IF;
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT content INTO STRICT oldc FROM public.legal_pages WHERE slug = 'terms-of-use' FOR UPDATE;
  IF strpos(oldc, 'Addendum AG') > 0 THEN RAISE EXCEPTION 'Addendum AG is already there'; END IF;
  n := (length(oldc) - length(replace(oldc, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'expected one place to add it, found %', n; END IF;
  CREATE TABLE public.legal_pages_backup_20270102_ag AS SELECT * FROM public.legal_pages WHERE slug = 'terms-of-use';
  ALTER TABLE public.legal_pages_backup_20270102_ag ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.legal_pages_backup_20270102_ag FROM PUBLIC, anon, authenticated;
  newc := replace(oldc, anchor, ac || anchor);
  UPDATE public.legal_pages SET content = newc, updated_at = now() WHERE slug = 'terms-of-use';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF;
  SELECT content INTO STRICT newc FROM public.legal_pages WHERE slug = 'terms-of-use';
  IF replace(newc, ac, '') <> oldc THEN RAISE EXCEPTION 'the rest of the Terms changed'; END IF;
  -- New accounts are recorded as accepting this version.
  ALTER TABLE public.profiles ALTER COLUMN terms_version SET DEFAULT '2027-01-02.5';
END $do$;

-- Terms of Service: Addendum AH, Posts Made to Encourage Actors (owner approved 2027-01-01).
-- Runs once: the private backup table is the marker, so a later edit or removal of the Addendum is never undone here.
-- All or nothing: if any check fails, the Terms stay exactly as they were.
DO $do$
DECLARE
  anchor constant text := '<h2>Ownership, License and Acceptable Use</h2>';
  oldc text; newc text; n int;
  ac constant text := $ac$<h3>Addendum AH — Posts Made to Encourage Actors</h3>
<h3>AH.1 Kindness is welcome.</h3>
<p>We welcome posts made to encourage actors, build their confidence or give them something fun to perform.</p>
<h3>AH.2 Say what it is.</h3>
<p>The post must clearly say, where actors will see it before they apply, that it is for practice or encouragement and is not a real production or paid job.</p>
<h3>AH.3 Keep it kind.</h3>
<p>Do not ask for money, private information, intimate content or an in-person meeting, and do not promise pay, a role or a career opportunity.</p>
<h3>AH.4 If you already posted one without saying so.</h3>
<p>Add the label or take it down right away, and tell anyone who applied. CastSlate may consider your good intentions when deciding what to do with your account.</p>
<h3>AH.5 Limits.</h3>
<p>Good intentions do not make a misleading post acceptable, and this Addendum does not take away anyone's legal rights.</p>
<h3>AH.6 When this starts.</h3>
<p>This Addendum was added on January 2, 2027. It applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>

$ac$;
BEGIN
  IF to_regclass('public.legal_pages_backup_20270102_ah') IS NOT NULL THEN RETURN; END IF;
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT content INTO STRICT oldc FROM public.legal_pages WHERE slug = 'terms-of-use' FOR UPDATE;
  IF strpos(oldc, 'Addendum AH') > 0 THEN RAISE EXCEPTION 'Addendum AH is already there'; END IF;
  n := (length(oldc) - length(replace(oldc, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'expected one place to add it, found %', n; END IF;
  CREATE TABLE public.legal_pages_backup_20270102_ah AS SELECT * FROM public.legal_pages WHERE slug = 'terms-of-use';
  ALTER TABLE public.legal_pages_backup_20270102_ah ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.legal_pages_backup_20270102_ah FROM PUBLIC, anon, authenticated;
  newc := replace(oldc, anchor, ac || anchor);
  UPDATE public.legal_pages SET content = newc, updated_at = now() WHERE slug = 'terms-of-use';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF;
  SELECT content INTO STRICT newc FROM public.legal_pages WHERE slug = 'terms-of-use';
  IF replace(newc, ac, '') <> oldc THEN RAISE EXCEPTION 'the rest of the Terms changed'; END IF;
  -- New accounts are recorded as accepting this version.
  ALTER TABLE public.profiles ALTER COLUMN terms_version SET DEFAULT '2027-01-02.6';
END $do$;

-- Terms of Service: Addenda AI to AM (AI and likeness, nudity, payment scams, uploads, mailing lists) (owner approved 2027-01-01).
-- Runs once: the private backup table is the marker, so a later edit or removal of the Addendum is never undone here.
-- All or nothing: if any check fails, the Terms stay exactly as they were.
DO $do$
DECLARE
  anchor constant text := '<h2>Ownership, License and Acceptable Use</h2>';
  oldc text; newc text; n int;
  ac constant text := $ac$<h3>Addendum AI — AI and Your Face, Voice and Performance</h3>
<h3>AI.1 Permission first.</h3>
<p>No one may use an actor's photo, video, voice or performance from CastSlate to train AI, or to make a digital copy, deepfake or cloned voice, without that actor's clear written permission for that specific use.</p>
<h3>AI.2 Tell actors before they apply.</h3>
<p>A casting that involves AI training, voice cloning, body scanning or a digital copy must say so clearly, including how it will be used, for how long and what it pays.</p>
<h3>AI.3 Who is responsible.</h3>
<p>Anyone who breaks this rule is responsible for it. CastSlate cannot control what others do with material after they receive it.</p>
<h3>AI.4 Limits and start.</h3>
<p>This Addendum applies to the fullest extent permitted by law. It was added on January 2, 2027 and applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>
<h3>Addendum AJ — Nudity and Intimate Scenes</h3>
<h3>AJ.1 Say it clearly.</h3>
<p>A casting with nudity, simulated sex or intimate contact must say so before anyone applies and describe what is required.</p>
<h3>AJ.2 Adults only.</h3>
<p>No one under 18 may be cast in or asked to apply for these roles.</p>
<h3>AJ.3 Never ask for this.</h3>
<p>Do not ask for nude or sexual photos or videos through CastSlate, or require nudity or sexual contact at an audition.</p>
<h3>AJ.4 The right to say no.</h3>
<p>An actor may refuse or stop at any time. Any agreement about these scenes is between the actor and the production and should be in writing.</p>
<h3>AJ.5 Limits and start.</h3>
<p>This Addendum applies to the fullest extent permitted by law. It was added on January 2, 2027 and applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>
<h3>Addendum AK — Payment Scams</h3>
<h3>AK.1 No fees to actors.</h3>
<p>No one may charge an actor to apply, audition or be cast, or require them to buy photos, classes or services to get a role.</p>
<h3>AK.2 Warning signs.</h3>
<p>Never cash a check and send part of it back, buy gift cards, or share bank logins or codes for a casting. Report anyone who asks.</p>
<h3>AK.3 CastSlate's own charges.</h3>
<p>CastSlate charges only for its own memberships and services, as shown at checkout. They never guarantee a role.</p>
<h3>AK.4 Money between users.</h3>
<p>CastSlate does not handle payments between actors and the people who post castings, and is not responsible for money lost to them.</p>
<h3>AK.5 Limits and start.</h3>
<p>This Addendum applies to the fullest extent permitted by law. It was added on January 2, 2027 and applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>
<h3>Addendum AL — Headshots and Other Material You Upload</h3>
<h3>AL.1 Have permission.</h3>
<p>Upload only photos, videos and other material you own or have permission to use. A photographer may still own the rights to your headshot, even if you paid for it.</p>
<h3>AL.2 If someone complains.</h3>
<p>You are responsible for claims about what you upload. CastSlate may remove it while the complaint is reviewed.</p>
<h3>AL.3 Limits and start.</h3>
<p>This Addendum applies to the fullest extent permitted by law. It was added on January 2, 2027 and applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>
<h3>Addendum AM — Mailing Lists and Directories</h3>
<h3>AM.1 You are the sender.</h3>
<p>You are responsible for the letters, emails and materials you send using our directories or mailing lists, and for following the law.</p>
<h3>AM.2 Be respectful.</h3>
<p>Follow each office's submission rules, do not send bulk or repeated messages, and stop when asked.</p>
<h3>AM.3 No copying.</h3>
<p>Do not sell, share or republish our directories or lists.</p>
<h3>AM.4 No promises.</h3>
<p>Contact details can change, and being listed does not mean an office works with CastSlate or will reply.</p>
<h3>AM.5 Limits and start.</h3>
<p>This Addendum applies to the fullest extent permitted by law. It was added on January 2, 2027 and applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>

$ac$;
BEGIN
  IF to_regclass('public.legal_pages_backup_20270102_ai') IS NOT NULL THEN RETURN; END IF;
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT content INTO STRICT oldc FROM public.legal_pages WHERE slug = 'terms-of-use' FOR UPDATE;
  IF strpos(oldc, 'Addendum AI') > 0 THEN RAISE EXCEPTION 'Addendum AI is already there'; END IF;
  n := (length(oldc) - length(replace(oldc, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'expected one place to add it, found %', n; END IF;
  CREATE TABLE public.legal_pages_backup_20270102_ai AS SELECT * FROM public.legal_pages WHERE slug = 'terms-of-use';
  ALTER TABLE public.legal_pages_backup_20270102_ai ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.legal_pages_backup_20270102_ai FROM PUBLIC, anon, authenticated;
  newc := replace(oldc, anchor, ac || anchor);
  UPDATE public.legal_pages SET content = newc, updated_at = now() WHERE slug = 'terms-of-use';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF;
  SELECT content INTO STRICT newc FROM public.legal_pages WHERE slug = 'terms-of-use';
  IF replace(newc, ac, '') <> oldc THEN RAISE EXCEPTION 'the rest of the Terms changed'; END IF;
  -- New accounts are recorded as accepting this version.
  ALTER TABLE public.profiles ALTER COLUMN terms_version SET DEFAULT '2027-01-02.7';
END $do$;

-- Terms of Service: Addendum AN, Dignity and Fair Treatment for Everyone (owner approved 2027-01-01).
-- Runs once: the private backup table is the marker, so a later edit or removal of the Addendum is never undone here.
-- All or nothing: if any check fails, the Terms stay exactly as they were.
DO $do$
DECLARE
  anchor constant text := '<h2>Ownership, License and Acceptable Use</h2>';
  oldc text; newc text; n int;
  ac constant text := $ac$<h3>Addendum AN — Dignity and Fair Treatment for Everyone</h3>
<h3>AN.1 Everyone matters.</h3>
<p>We aim to treat every person with respect, whatever their background, faith, disability, health or past mistakes.</p>
<h3>AN.2 Mental health.</h3>
<p>A mental health condition is not misconduct. We will not treat someone as dishonest just because they have one.</p>
<h3>AN.3 If a post was made while unwell.</h3>
<p>The person, or someone they trust, can ask us to correct or remove it. They do not need to share a diagnosis. We will consider what happened before deciding what to do with the account.</p>
<h3>AN.4 A chance to explain.</h3>
<p>Anyone whose post or account we remove may write to us and tell their side. We may give a second chance when it is safe to do so.</p>
<h3>AN.5 Privacy.</h3>
<p>We will not publicly share health information someone gives us for this reason.</p>
<h3>AN.6 Keeping everyone safe.</h3>
<p>Respect for a person does not mean accepting harm. We may still remove a post, pause or close an account, tell people who applied, or contact the authorities.</p>
<h3>AN.7 Limits.</h3>
<p>This Addendum does not excuse fraud or harm, decide anyone's legal responsibility, take away anyone's legal rights, require CastSlate to restore an account or make CastSlate responsible for a post.</p>
<h3>AN.8 When this starts.</h3>
<p>This Addendum was added on January 2, 2027. It applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>

$ac$;
BEGIN
  IF to_regclass('public.legal_pages_backup_20270102_an') IS NOT NULL THEN RETURN; END IF;
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT content INTO STRICT oldc FROM public.legal_pages WHERE slug = 'terms-of-use' FOR UPDATE;
  IF strpos(oldc, 'Addendum AN') > 0 THEN RAISE EXCEPTION 'Addendum AN is already there'; END IF;
  n := (length(oldc) - length(replace(oldc, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'expected one place to add it, found %', n; END IF;
  CREATE TABLE public.legal_pages_backup_20270102_an AS SELECT * FROM public.legal_pages WHERE slug = 'terms-of-use';
  ALTER TABLE public.legal_pages_backup_20270102_an ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.legal_pages_backup_20270102_an FROM PUBLIC, anon, authenticated;
  newc := replace(oldc, anchor, ac || anchor);
  UPDATE public.legal_pages SET content = newc, updated_at = now() WHERE slug = 'terms-of-use';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF;
  SELECT content INTO STRICT newc FROM public.legal_pages WHERE slug = 'terms-of-use';
  IF replace(newc, ac, '') <> oldc THEN RAISE EXCEPTION 'the rest of the Terms changed'; END IF;
  -- New accounts are recorded as accepting this version.
  ALTER TABLE public.profiles ALTER COLUMN terms_version SET DEFAULT '2027-01-02.8';
END $do$;

-- Terms of Service: Addendum AO, Made-Up Castings: How to Stay Protected (owner approved 2027-01-01).
-- Runs once: the private backup table is the marker, so a later edit or removal of the Addendum is never undone here.
-- All or nothing: if any check fails, the Terms stay exactly as they were.
DO $do$
DECLARE
  anchor constant text := '<h2>Ownership, License and Acceptable Use</h2>';
  oldc text; newc text; n int;
  ac constant text := $ac$<h3>Addendum AO — Made-Up Castings: How to Stay Protected</h3>
<h3>AO.1 You may be creative.</h3>
<p>You may post a made-up casting for practice, fun, encouragement or to develop an idea, if it is clearly labeled "Not a real production" where actors will see it before they apply.</p>
<h3>AO.2 If you label it.</h3>
<p>CastSlate will not treat a clearly labeled made-up casting as fraud or a false casting, or penalize your account just because the project is not real.</p>
<h3>AO.3 If you forgot the label.</h3>
<p>Add it or take the casting down within 7 days of posting, or within 7 days of this Addendum applying to you, and tell anyone who applied. If you do this before anyone is harmed, CastSlate will not close your account for that casting alone.</p>
<h3>AO.4 What is never protected.</h3>
<p>Asking for money, private information or intimate content, promising pay or a role that does not exist, arranging to meet someone under false pretenses, or leaving a false casting up after you were told to fix it.</p>
<h3>AO.5 Limits.</h3>
<p>This covers only how CastSlate treats your account. It does not stop an actor, a court or the authorities from acting, and does not make CastSlate responsible for your casting.</p>
<h3>AO.6 When this starts.</h3>
<p>This Addendum was added on January 2, 2027. It applies right away to accounts created on or after that date. For accounts created before that date, it applies 14 days after CastSlate gives notice as described in AB.8.</p>

$ac$;
BEGIN
  IF to_regclass('public.legal_pages_backup_20270102_ao') IS NOT NULL THEN RETURN; END IF;
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT content INTO STRICT oldc FROM public.legal_pages WHERE slug = 'terms-of-use' FOR UPDATE;
  IF strpos(oldc, 'Addendum AO') > 0 THEN RAISE EXCEPTION 'Addendum AO is already there'; END IF;
  n := (length(oldc) - length(replace(oldc, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'expected one place to add it, found %', n; END IF;
  CREATE TABLE public.legal_pages_backup_20270102_ao AS SELECT * FROM public.legal_pages WHERE slug = 'terms-of-use';
  ALTER TABLE public.legal_pages_backup_20270102_ao ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.legal_pages_backup_20270102_ao FROM PUBLIC, anon, authenticated;
  newc := replace(oldc, anchor, ac || anchor);
  UPDATE public.legal_pages SET content = newc, updated_at = now() WHERE slug = 'terms-of-use';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'updated % rows', n; END IF;
  SELECT content INTO STRICT newc FROM public.legal_pages WHERE slug = 'terms-of-use';
  IF replace(newc, ac, '') <> oldc THEN RAISE EXCEPTION 'the rest of the Terms changed'; END IF;
  -- New accounts are recorded as accepting this version.
  ALTER TABLE public.profiles ALTER COLUMN terms_version SET DEFAULT '2027-01-02.9';
END $do$;
