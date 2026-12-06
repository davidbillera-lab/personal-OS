-- CI / local-test bootstrap: the minimum that hosted Supabase provides before migration 001 runs.
-- Stubs ONLY (idempotent, safe to re-run):
--   1. the roles anon, authenticated, service_role (service_role bypasses RLS, as on Supabase);
--   2. default table privileges for those roles in public (Supabase grants them; tests run as service_role);
--   3. an empty supabase_realtime publication (migration 020 adds a table to it).
-- Not stubbed: auth.* and storage.* schemas (no migration uses them today) and the vector extension, which the
-- pgvector/pgvector:pg16 image ships and migration 012 creates itself. If a future migration needs auth.uid() or storage,
-- this file grows.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN CREATE PUBLICATION supabase_realtime; END IF;
END $$;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
