-- 040: per-project and per-environment credentials (specs/2026-12-22-env-import.md, piece 1).
-- key_name stops being globally unique; is_default keeps name-only lookups returning the row they return today.
-- One DO block, so it is all-or-nothing under both `psql -f` and the Supabase CLI. Safe to run again.

DO $$
DECLARE
  r record;
BEGIN
  -- Backfill ONLY in the run that creates the column: a later run must not mark rows added since.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'credentials' AND column_name = 'is_default'
  ) THEN
    ALTER TABLE public.credentials ADD COLUMN is_default boolean NOT NULL DEFAULT false;
    UPDATE public.credentials SET is_default = true;
  END IF;

  ALTER TABLE public.credentials ADD COLUMN IF NOT EXISTS category text;
  ALTER TABLE public.credentials ADD COLUMN IF NOT EXISTS environment text; -- null = unlabeled

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.credentials'::regclass AND conname = 'credentials_environment_check'
  ) THEN
    ALTER TABLE public.credentials ADD CONSTRAINT credentials_environment_check
      CHECK (environment IN ('development', 'live', 'both'));
  END IF;

  -- The live database has drifted before: find the unique constraint or index on exactly (key_name), whatever its name.
  FOR r IN
    SELECT i.indexrelid::regclass::text AS index_name, c.conname
    FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    JOIN pg_class ic ON ic.oid = i.indexrelid
    LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid AND c.conrelid = i.indrelid AND c.contype = 'u'
    WHERE i.indrelid = 'public.credentials'::regclass
      AND i.indisunique AND NOT i.indisprimary
      AND i.indnkeyatts = 1 AND a.attname = 'key_name'
      AND ic.relname <> 'credentials_default_key_name_uidx'
  LOOP
    IF r.conname IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.credentials DROP CONSTRAINT %I', r.conname);
    ELSE
      EXECUTE 'DROP INDEX ' || r.index_name;
    END IF;
  END LOOP;

  CREATE UNIQUE INDEX IF NOT EXISTS credentials_project_key_env_uidx
    ON public.credentials (project_id, key_name, (coalesce(environment, ''))) WHERE project_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS credentials_global_key_env_uidx
    ON public.credentials (key_name, (coalesce(environment, ''))) WHERE tier = 'global';
  CREATE UNIQUE INDEX IF NOT EXISTS credentials_default_key_name_uidx
    ON public.credentials (key_name) WHERE is_default;

  -- Only the service-role client reads these two tables; a signed-in browser session gets nothing.
  -- Every policy goes, whatever live calls it: with RLS on and no policy, only the service role gets in.
  FOR r IN
    SELECT policyname, tablename FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN ('credentials', 'credential_access_log')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
  END LOOP;
  ALTER TABLE public.credentials ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.credential_access_log ENABLE ROW LEVEL SECURITY;
END $$;
