-- 041: versioned, all-or-nothing credential saves. Safe to run again.
-- updated_at is the row's version: a replacement, edit or delete only applies to the version the user saw.

UPDATE public.credentials SET updated_at = coalesce(created_at, now()) WHERE updated_at IS NULL;

-- The database sets it, so every writer changes it, even twice within one millisecond.
CREATE OR REPLACE FUNCTION public.credentials_bump_updated_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.updated_at := greatest(clock_timestamp(), OLD.updated_at + interval '1 microsecond');
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS credentials_bump_updated_at ON public.credentials;
CREATE TRIGGER credentials_bump_updated_at BEFORE UPDATE ON public.credentials
  FOR EACH ROW EXECUTE FUNCTION public.credentials_bump_updated_at();

-- p_inserts: new rows. p_updates: {id, updated_at, value, category, notes}. p_checks: {id, updated_at} of rows left as they are.
-- MC001 = a row is no longer the approved version. Errors are re-raised with our own text: the database's
-- detail can quote the failing row, ciphertext included.
CREATE OR REPLACE FUNCTION public.save_credentials(p_inserts jsonb, p_updates jsonb, p_checks jsonb) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
  r record;
BEGIN
  -- A new row changes who answers its name, so it waits for a capture of that name (below), and the reverse.
  -- Names in one order, before any row lock: no deadlock.
  FOR r IN SELECT DISTINCT x->>'key_name' AS key_name FROM jsonb_array_elements(p_inserts) AS x ORDER BY 1 LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('credentials:' || r.key_name, 0));
  END LOOP;

  -- Every row this save touches is locked first, in id order (as make_default_credential does): no deadlock.
  PERFORM 1 FROM public.credentials c
    WHERE c.id IN (SELECT (x->>'id')::uuid FROM jsonb_array_elements(p_checks || p_updates) AS x)
    ORDER BY c.id FOR UPDATE;

  FOR r IN SELECT * FROM jsonb_to_recordset(p_checks) AS x(id uuid, updated_at timestamptz) ORDER BY id LOOP
    PERFORM 1 FROM public.credentials c WHERE c.id = r.id AND c.updated_at = r.updated_at FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'MC001'; END IF;
  END LOOP;

  FOR r IN SELECT * FROM jsonb_to_recordset(p_updates)
    AS x(id uuid, updated_at timestamptz, value text, category text, notes text) ORDER BY id LOOP
    UPDATE public.credentials c SET value = r.value, category = r.category, notes = r.notes, updated_at = now()
      WHERE c.id = r.id AND c.updated_at = r.updated_at;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'MC001'; END IF;
  END LOOP;

  INSERT INTO public.credentials (id, name, key_name, value, tier, project_id, is_default, is_mcp_accessible, notes, category, environment)
  SELECT id, name, key_name, value, tier, project_id, false, false, notes, category, environment
  FROM jsonb_populate_recordset(NULL::public.credentials, p_inserts)
  ORDER BY key_name; -- two saves adding the same names wait instead of deadlocking
EXCEPTION WHEN OTHERS THEN
  RAISE EXCEPTION 'credential save refused' USING ERRCODE = SQLSTATE;
END $$;

REVOKE ALL ON FUNCTION public.save_credentials(jsonb, jsonb, jsonb) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_credentials(jsonb, jsonb, jsonb) TO service_role;

-- Moves the name-only default to one row, in one transaction. Agent access is not touched.
-- p_default_id: the default the caller was shown, or null for none. A different one now is refused.
-- Answers with the row it committed, for the activity log. A return type cannot be replaced in place, so dropped first.
DROP FUNCTION IF EXISTS public.make_default_credential(uuid, timestamptz);
DROP FUNCTION IF EXISTS public.make_default_credential(uuid, timestamptz, uuid);
CREATE FUNCTION public.make_default_credential(p_id uuid, p_updated_at timestamptz, p_default_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
  wanted text;
BEGIN
  SELECT key_name INTO wanted FROM public.credentials WHERE id = p_id;
  PERFORM pg_advisory_xact_lock(hashtextextended('credentials:' || wanted, 0)); -- as save_credentials and capture do
  -- Every row of the name is locked in one order, so two moves at once wait for each other.
  PERFORM 1 FROM public.credentials WHERE key_name = wanted ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.credentials WHERE id = p_id AND updated_at = p_updated_at;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'MC001'; END IF;
  IF (SELECT id FROM public.credentials WHERE key_name = wanted AND is_default) IS DISTINCT FROM p_default_id THEN
    RAISE EXCEPTION USING ERRCODE = 'MC001';
  END IF;
  UPDATE public.credentials SET is_default = false WHERE key_name = wanted AND is_default AND id <> p_id;
  UPDATE public.credentials SET is_default = true WHERE id = p_id;
  RETURN (SELECT jsonb_build_object('id', id, 'key_name', key_name, 'project_id', project_id, 'environment', environment)
    FROM public.credentials WHERE id = p_id);
EXCEPTION WHEN OTHERS THEN
  RAISE EXCEPTION 'default change refused' USING ERRCODE = SQLSTATE;
END $$;

REVOKE ALL ON FUNCTION public.make_default_credential(uuid, timestamptz, uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.make_default_credential(uuid, timestamptz, uuid) TO service_role;

-- One MCP capture: whether the new row becomes the name-only default is decided and written in one step, one capture
-- or save of that name at a time. It does only if the caller allows it and nothing answers the name yet (no default,
-- no global row). Agent access is off. "answer" says who a request by name only gets now, read in the same step:
-- 'this' row, the other 'default', another 'global' row, refused as 'ambiguous', or 'none'.
CREATE OR REPLACE FUNCTION public.capture_credential(p_row jsonb, p_may_default boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
  wanted text := p_row->>'key_name';
  made jsonb;
  answer text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('credentials:' || wanted, 0));
  INSERT INTO public.credentials AS c (name, key_name, value, tier, project_id, environment, notes, is_default, is_mcp_accessible)
  SELECT name, key_name, value, tier, project_id, environment, notes,
    p_may_default
      AND NOT EXISTS (SELECT 1 FROM public.credentials d WHERE d.key_name = wanted AND d.is_default)
      AND NOT EXISTS (SELECT 1 FROM public.credentials g WHERE g.key_name = wanted AND g.tier = 'global'),
    false
  FROM jsonb_populate_record(NULL::public.credentials, p_row)
  RETURNING jsonb_build_object('id', c.id, 'name', c.name) INTO made;
  SELECT CASE
      WHEN bool_or(is_default) THEN CASE WHEN bool_or(is_default AND id = (made->>'id')::uuid) THEN 'this' ELSE 'default' END
      WHEN count(*) FILTER (WHERE tier = 'global') > 1 THEN 'ambiguous'
      WHEN bool_or(tier = 'global') THEN CASE WHEN bool_or(tier = 'global' AND id = (made->>'id')::uuid) THEN 'this' ELSE 'global' END
      ELSE 'none'
    END INTO answer
  FROM public.credentials WHERE key_name = wanted;
  RETURN made || jsonb_build_object('answer', answer);
EXCEPTION WHEN OTHERS THEN
  RAISE EXCEPTION 'credential capture refused' USING ERRCODE = SQLSTATE;
END $$;

REVOKE ALL ON FUNCTION public.capture_credential(jsonb, boolean) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capture_credential(jsonb, boolean) TO service_role;

-- The category last saved for each name, in any project.
CREATE INDEX IF NOT EXISTS credentials_category_recent_idx
  ON public.credentials (key_name, updated_at DESC) WHERE category IS NOT NULL;

CREATE OR REPLACE FUNCTION public.latest_credential_categories(p_names text[]) RETURNS TABLE (key_name text, category text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public AS $$
  SELECT DISTINCT ON (c.key_name) c.key_name, c.category
  FROM public.credentials c
  WHERE c.key_name = ANY (p_names) AND c.category IS NOT NULL
  ORDER BY c.key_name, c.updated_at DESC, c.id
$$;

REVOKE ALL ON FUNCTION public.latest_credential_categories(text[]) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.latest_credential_categories(text[]) TO service_role;

-- What happened to which row. Nullable, so code that writes only key_name and accessed_by keeps working.
-- No foreign keys: the row or project may be deleted, and the history stays.
ALTER TABLE public.credential_access_log
  ADD COLUMN IF NOT EXISTS credential_id uuid,
  ADD COLUMN IF NOT EXISTS project_id uuid,
  ADD COLUMN IF NOT EXISTS environment text,
  ADD COLUMN IF NOT EXISTS action text,
  ADD COLUMN IF NOT EXISTS claimed_name text; -- what a caller called itself; accessed_by is who was authenticated
