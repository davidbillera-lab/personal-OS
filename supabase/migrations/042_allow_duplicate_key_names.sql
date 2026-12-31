-- 042: lets several rows hold the same key_name (one per project or global slot and environment).
--
-- APPLY ONLY AFTER all of these run the new code: the app, the ebay-sold-comps function, the pinned git-main
-- Vercel alias and the local MCP servers. Older code cannot be put back once duplicate names exist: its
-- name-only lookups fail or pick the wrong row.
--
-- Also turns off the is_default column default that 040 set for old writers.
-- Safe to run again.

DO $$
DECLARE
  r record;
BEGIN
  -- Every reader and writer is new code from here, and names is_default itself.
  ALTER TABLE public.credentials ALTER COLUMN is_default SET DEFAULT false;

  -- The live database has drifted before: find the unconditional unique constraint or index on exactly (key_name),
  -- whatever its name. Partial indexes (the default rule among them) are somebody's own and stay.
  FOR r IN
    SELECT i.indexrelid::regclass::text AS index_name, c.conname
    FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid AND c.conrelid = i.indrelid AND c.contype = 'u'
    WHERE i.indrelid = 'public.credentials'::regclass
      AND i.indisunique AND NOT i.indisprimary
      AND i.indnkeyatts = 1 AND a.attname = 'key_name'
      AND i.indpred IS NULL
  LOOP
    IF r.conname IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.credentials DROP CONSTRAINT %I', r.conname);
    ELSE
      EXECUTE 'DROP INDEX ' || r.index_name;
    END IF;
  END LOOP;
END $$;
