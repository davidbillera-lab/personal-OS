-- 042: lets several rows hold the same key_name (one per project or global slot and environment).
--
-- APPLY ONLY AFTER all of these run the new code: the app, the ebay-sold-comps function, the pinned git-main
-- Vercel alias and the local MCP servers. Older code cannot be put back once duplicate names exist: its
-- name-only lookups fail or pick the wrong row.
--
-- Safe to run again, and does nothing where the old rule is already gone.

DO $$
DECLARE
  r record;
BEGIN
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
END $$;
