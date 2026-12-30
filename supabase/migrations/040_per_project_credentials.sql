-- 040: per-project and per-environment credentials (specs/2026-12-22-env-import.md, piece 1).
-- Prepares per-project copies of a key_name; is_default keeps name-only lookups returning the row they return today.
-- key_name stays globally unique until 042, which is applied only once every reader handles duplicates.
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
    -- Old code does not name the column: until 042, a row it writes still answers its name, as it does today.
    -- Not so for the two eBay comps names: see the trigger below.
    ALTER TABLE public.credentials ALTER COLUMN is_default SET DEFAULT true;
  END IF;

  -- eBay comps bills whatever key is the default, so only the owner's Make default (an update of is_default) may
  -- choose it. A row written or renamed into one of these names is stored, not as the default, whoever writes it.
  -- Same list as EBAY_COMPS_KEYS in scripts/lib/credential-rules.mjs.
  CREATE OR REPLACE FUNCTION public.credentials_ebay_not_default() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $f$
  BEGIN
    IF NEW.key_name IN ('EBAY_COMPS_SERVICE_TOKEN', 'APIFY_API_TOKEN') THEN
      IF TG_OP = 'INSERT' THEN
        NEW.is_default := false;
      ELSIF NEW.key_name IS DISTINCT FROM OLD.key_name THEN
        NEW.is_default := false;
      END IF;
    END IF;
    RETURN NEW;
  END $f$;
  DROP TRIGGER IF EXISTS credentials_ebay_not_default ON public.credentials;
  CREATE TRIGGER credentials_ebay_not_default BEFORE INSERT OR UPDATE OF key_name ON public.credentials
    FOR EACH ROW EXECUTE FUNCTION public.credentials_ebay_not_default();

  ALTER TABLE public.credentials ADD COLUMN IF NOT EXISTS category text;
  ALTER TABLE public.credentials ADD COLUMN IF NOT EXISTS environment text; -- null = unlabeled

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.credentials'::regclass AND conname = 'credentials_environment_check'
  ) THEN
    ALTER TABLE public.credentials ADD CONSTRAINT credentials_environment_check
      CHECK (environment IN ('development', 'live', 'both'));
  END IF;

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
