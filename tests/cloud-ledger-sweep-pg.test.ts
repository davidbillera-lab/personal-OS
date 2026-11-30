// Step 3 piece 3a, spec § Handle during the build item 8: migration 036's cloud_ledger_sweep_rows, run in a real (throwaway)
// Postgres in Docker. When Docker (or the image) is not available the tests are SKIPPED (Vitest's ctx.skip, with the reason),
// so a run without Docker shows them as skipped, never as passed.
// What this proves: the function's eligibility, ordering, limit and grants in Postgres. What it does not: PostgREST's HTTP
// layer (supabase-js .rpc); the call site is unit-tested with the fake in tests/cloud-piece3a.test.ts.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'

const docker = (args: string[], input?: string, timeout = 120_000) =>
  spawnSync('docker', args, { input, encoding: 'utf8', timeout, windowsHide: true })

const name = `mc-sweep-pg-${process.pid}`
let ready = false
let why = ''

const psql = (sql: string): string => {
  const r = docker(['exec', '-i', name, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-'], sql)
  if (r.status !== 0) throw new Error(`psql failed: ${(r.stderr || r.stdout).slice(0, 400)}`)
  return r.stdout.trim()
}

beforeAll(() => {
  const info = docker(['info', '--format', '{{.ServerVersion}}'], undefined, 60_000)
  if (info.status !== 0) { why = 'Docker is not available'; return }
  const run = docker(['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_PASSWORD=postgres', 'postgres:16-alpine'], undefined, 300_000)
  if (run.status !== 0) { why = `could not start postgres:16-alpine (${(run.stderr || '').slice(0, 120).trim()})`; return }
  for (let i = 0; i < 60; i++) {
    // The image first runs a temporary init server that listens on the Unix socket only, then restarts as the final server.
    // Ask over TCP (-h 127.0.0.1): only the final server listens there.
    const q = docker(['exec', name, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-At', '-c', 'select 1'], undefined, 10_000)
    if (q.status === 0 && q.stdout.trim() === '1') { ready = true; break }
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1000)'])
  }
  if (!ready) why = 'postgres did not become ready'
}, 360_000)

afterAll(() => { docker(['rm', '-f', name], undefined, 30_000) })

describe('migration 036 against a real Postgres', { timeout: 90_000 }, () => { // Docker is slow when the whole suite runs in parallel
  const migration = readFileSync(join(__dirname, '..', 'supabase', 'migrations', '036_cloud_ledger_sweep_rpc.sql'), 'utf8')
  // A real skip: the run reports these as skipped (with the reason), not passed.
  const needPg = (ctx: TestContext) => { if (!ready) ctx.skip(`migration 036 Postgres test: ${why}; the function is untested in this run`) }

  it('250 in-flight requests holding open adopted sessions and one eligible ended request: the eligible row comes back', (ctx) => {
    needPg(ctx)
    // The minimum of the real schema (migrations 033/034) plus the Supabase roles, which a plain Postgres does not have.
    psql(`
      DO $$ BEGIN
        CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      CREATE TABLE mc_requests (id UUID PRIMARY KEY, status TEXT NOT NULL, cloud_start_claimed_at TIMESTAMPTZ, cloud_session_id TEXT);
      CREATE UNIQUE INDEX mc_requests_cloud_session_id_key ON mc_requests (cloud_session_id);
      CREATE TABLE cloud_sessions (
        session_id TEXT PRIMARY KEY, request_id UUID NOT NULL REFERENCES mc_requests(id), session_created_at TIMESTAMPTZ,
        discovered_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_attempt_at TIMESTAMPTZ, ended_at TIMESTAMPTZ,
        cost_cents INTEGER, cost_recorded_at TIMESTAMPTZ);
      ALTER TABLE mc_requests ENABLE ROW LEVEL SECURITY; ALTER TABLE cloud_sessions ENABLE ROW LEVEL SECURITY;
      GRANT SELECT ON mc_requests, cloud_sessions TO service_role, anon, authenticated;
      ALTER ROLE service_role BYPASSRLS;
    `)
    psql(migration)
    psql(migration) // idempotent: a second run changes nothing and does not fail

    psql(`
      -- 250 requests still building, each holding its adopted session open (never tried: last_attempt_at NULL sorts first)
      INSERT INTO mc_requests (id, status, cloud_start_claimed_at, cloud_session_id)
        SELECT gen_random_uuid(), 'in_progress', now(), 'adopted_' || g FROM generate_series(1, 250) g;
      INSERT INTO cloud_sessions (session_id, request_id)
        SELECT cloud_session_id, id FROM mc_requests;
      -- 1 request still waiting for its start to be settled (no session yet) with a ledger row: not eligible
      INSERT INTO mc_requests (id, status, cloud_start_claimed_at) VALUES ('00000000-0000-4000-8000-0000000000aa', 'in_progress', now());
      INSERT INTO cloud_sessions (session_id, request_id) VALUES ('unsettled_1', '00000000-0000-4000-8000-0000000000aa');
      -- 1 finished request whose session is still open, tried more recently than the rest: the only eligible row
      INSERT INTO mc_requests (id, status, cloud_session_id) VALUES ('00000000-0000-4000-8000-0000000000bb', 'awaiting_approval', 'ended_req_session');
      INSERT INTO cloud_sessions (session_id, request_id, last_attempt_at)
        VALUES ('ended_req_session', '00000000-0000-4000-8000-0000000000bb', now());
      -- a finished request whose session is fully closed out: not eligible
      INSERT INTO mc_requests (id, status, cloud_session_id) VALUES ('00000000-0000-4000-8000-0000000000cc', 'blocked', 'closed_session');
      INSERT INTO cloud_sessions (session_id, request_id, ended_at, cost_recorded_at)
        VALUES ('closed_session', '00000000-0000-4000-8000-0000000000cc', now(), now());
    `)

    // as the service role, the way supabase-js calls it
    expect(psql('SET ROLE service_role; SELECT session_id, request_id FROM cloud_ledger_sweep_rows(200);'))
      .toBe('ended_req_session|00000000-0000-4000-8000-0000000000bb')
    // ... where a naive "first 200 open rows, then filter" read would have returned only ineligible rows
    expect(psql('SELECT count(*) FROM (SELECT * FROM cloud_sessions WHERE ended_at IS NULL OR cost_recorded_at IS NULL ORDER BY last_attempt_at ASC NULLS FIRST LIMIT 200) t WHERE session_id = \'ended_req_session\';')).toBe('0')

    // an extra (a second ledger row of a request whose adopted session is a different one) is eligible too
    psql(`INSERT INTO cloud_sessions (session_id, request_id) SELECT 'extra_1', id FROM mc_requests WHERE cloud_session_id = 'adopted_1';`)
    expect(psql('SET ROLE service_role; SELECT session_id FROM cloud_ledger_sweep_rows(200) ORDER BY 1;')).toBe('ended_req_session\nextra_1')
  })

  it('orders least recently tried first and never returns more than 200 rows', (ctx) => {
    needPg(ctx)
    psql(`
      UPDATE mc_requests SET status = 'blocked' WHERE cloud_session_id LIKE 'adopted_%';   -- all 250 become eligible
      UPDATE cloud_sessions SET last_attempt_at = now() - (random() * interval '1 day') WHERE session_id LIKE 'adopted_%' AND session_id <> 'adopted_7';
      UPDATE cloud_sessions SET last_attempt_at = now() - interval '30 days' WHERE session_id = 'adopted_7';
    `)
    expect(psql('SET ROLE service_role; SELECT count(*) FROM cloud_ledger_sweep_rows(200);')).toBe('200')
    expect(psql('SET ROLE service_role; SELECT count(*) FROM cloud_ledger_sweep_rows(999);')).toBe('200') // the cap holds whatever is asked
    expect(psql('SET ROLE service_role; SELECT session_id FROM cloud_ledger_sweep_rows(1);')).toBe('extra_1') // never tried: first
    expect(psql('SET ROLE service_role; SELECT session_id FROM cloud_ledger_sweep_rows(2) OFFSET 1;')).toBe('adopted_7')
  })

  it('anon and authenticated cannot call it; the service role can', (ctx) => {
    needPg(ctx)
    for (const role of ['anon', 'authenticated']) {
      expect(() => psql(`SET ROLE ${role}; SELECT * FROM cloud_ledger_sweep_rows(1);`)).toThrow(/permission denied for function/)
    }
    expect(psql('SET ROLE service_role; SELECT count(*) FROM cloud_ledger_sweep_rows(1);')).toBe('1')
  })
})
