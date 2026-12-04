// "Send fixes back" piece 1: migration 037's mc_start_fix_round, run in a real (throwaway) Postgres in Docker.
// Same pattern as cloud-ledger-sweep-pg.test.ts: with no Docker the tests are SKIPPED (with the reason), never passed.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'

const docker = (args: string[], input?: string, timeout = 120_000) =>
  spawnSync('docker', args, { input, encoding: 'utf8', timeout, windowsHide: true })

const name = `mc-fixround-pg-${process.pid}`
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
  // throwaway local container, trust auth, never exposed on a port
  const run = docker(['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'postgres:16-alpine'], undefined, 300_000)
  if (run.status !== 0) { why = `could not start postgres:16-alpine (${(run.stderr || '').slice(0, 120).trim()})`; return }
  for (let i = 0; i < 60; i++) {
    // the image first runs a temporary init server on the Unix socket only; ask over TCP so only the final server answers
    const q = docker(['exec', name, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-At', '-c', 'select 1'], undefined, 10_000)
    if (q.status === 0 && q.stdout.trim() === '1') { ready = true; break }
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1000)'])
  }
  if (!ready) why = 'postgres did not become ready'
}, 360_000)

afterAll(() => { docker(['rm', '-f', name], undefined, 30_000) })

const P = '00000000-0000-4000-8000-0000000000a1'
const T = '00000000-0000-4000-8000-0000000000b1'
const parentStamp = (id = P) => `(SELECT updated_at FROM mc_requests WHERE id = '${id}')`
const call = (id = P, at = parentStamp(id), note = 'NULL') => `SET ROLE service_role; SELECT mc_start_fix_round('${id}', ${at}, ${note});`
const snapshot = () => psql('SELECT id, status, updated_at, result_summary, fix_of_request_id FROM mc_requests ORDER BY id;')

describe('migration 037 against a real Postgres', { timeout: 90_000 }, () => {
  const migration = readFileSync(join(__dirname, '..', 'supabase', 'migrations', '037_cloud_fix_round.sql'), 'utf8')
  const needPg = (ctx: TestContext) => { if (!ready) ctx.skip(`migration 037 Postgres test: ${why}; the function is untested in this run`) }

  const seed = (extra = '') => psql(`
    TRUNCATE mc_requests;
    INSERT INTO mc_requests (id, title, request_text, plan, status, priority, project_id, task_id, cloud_head_sha, cloud_repo, cloud_qc, cloud_pr_url, result_summary, phase, blocker, approval_required)
    VALUES ('${P}', 'Add widget', 'Build a widget', 'the plan', 'awaiting_approval', 'high', '${T}', '${T}', 'abc123', 'o/r',
            '{"verdict":"FIX-FIRST","head_sha":"abc123"}', 'https://github.com/o/r/pull/1', 'PR https://github.com/o/r/pull/1', 'qc', 'x', true);
    ${extra}
  `)

  it('happy path: parent cancelled and child live with the link; idempotent migration; grants', (ctx) => {
    needPg(ctx)
    // The minimum of the real schema (migrations 017/020/025/030/033/034) plus the Supabase roles.
    psql(`
      DO $$ BEGIN
        CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      CREATE TABLE mc_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), title TEXT, request_text TEXT NOT NULL, priority TEXT NOT NULL DEFAULT 'normal',
        preferred_worker TEXT NOT NULL DEFAULT 'auto', source TEXT NOT NULL DEFAULT 'chatgpt_liaison', created_by TEXT NOT NULL DEFAULT 'chatgpt-liaison',
        status TEXT NOT NULL DEFAULT 'queued', assigned_to TEXT, latest_progress TEXT, blocker TEXT, approval_required BOOLEAN NOT NULL DEFAULT false,
        result_summary TEXT, project_id UUID, task_id UUID, phase TEXT, plan TEXT, plan_submitted_at TIMESTAMPTZ, plan_by TEXT,
        cloud_head_sha TEXT, cloud_repo TEXT, cloud_qc JSONB, cloud_pr_url TEXT, cloud_outcome JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE UNIQUE INDEX mc_requests_live_task_key ON mc_requests (task_id) WHERE task_id IS NOT NULL AND status NOT IN ('completed','failed','cancelled');
      ALTER TABLE mc_requests ENABLE ROW LEVEL SECURITY;
      GRANT SELECT, INSERT, UPDATE ON mc_requests TO service_role;
      ALTER ROLE service_role BYPASSRLS;
    `)
    psql(migration)
    psql(migration) // idempotent: a second run changes nothing and does not fail
    seed()
    const child = psql(call(P, parentStamp(), `'  tighten the loop  '`)).split('\n').pop()!
    expect(child).toMatch(/^[0-9a-f-]{36}$/)
    expect(psql(`SELECT status, phase IS NULL, blocker IS NULL, approval_required, cloud_pr_url, cloud_qc->>'verdict', result_summary FROM mc_requests WHERE id = '${P}'`))
      .toBe(`cancelled|t|t|f|https://github.com/o/r/pull/1|FIX-FIRST|Replaced by fix round ${child}. PR https://github.com/o/r/pull/1`)
    expect(psql(`SELECT title, status, phase, plan, plan_by, assigned_to, preferred_worker, source, created_by, priority, task_id = '${T}', fix_of_request_id = '${P}' FROM mc_requests WHERE id = '${child}'`))
      .toBe('Add widget (fix round)|submitted|planned|the plan|mc-fix-round|hermes|hermes|dashboard|owner|high|t|t')
    expect(psql(`SELECT request_text FROM mc_requests WHERE id = '${child}'`)).toContain('Owner note for the fix round:\n  tighten the loop')
    for (const role of ['anon', 'authenticated']) {
      expect(() => psql(`SET ROLE ${role}; SELECT mc_start_fix_round('${P}', now(), NULL);`)).toThrow(/permission denied for function/)
    }
  })

  it('a second call and a call on a child are refused', (ctx) => {
    needPg(ctx)
    const child = psql(`SELECT id FROM mc_requests WHERE fix_of_request_id = '${P}'`)
    expect(() => psql(call())).toThrow(/not waiting for review/)
    // make the child look like a FIX-FIRST build: it still gets no further round
    psql(`UPDATE mc_requests SET status = 'awaiting_approval', cloud_head_sha = 'def', cloud_repo = 'o/r', cloud_qc = '{"verdict":"FIX-FIRST"}' WHERE id = '${child}'`)
    expect(() => psql(call(child))).toThrow(/no further round/)
  })

  // A plain loop, not it.each: it.each passes no TestContext, so the no-Docker skip would call skip on undefined.
  for (const [label, mutate, msg, at] of [
    ['wrong status', `UPDATE mc_requests SET status = 'completed' WHERE id = '${P}'`, /not waiting for review/, undefined],
    ['stale updated_at', '', /changed since the page loaded/, `'2001-01-01'`],
    ['verdict not FIX-FIRST', `UPDATE mc_requests SET cloud_qc = '{"verdict":"SHIP"}' WHERE id = '${P}'`, /Only a FIX-FIRST/, undefined],
    ['no head sha', `UPDATE mc_requests SET cloud_head_sha = NULL WHERE id = '${P}'`, /missing its reviewed commit/, undefined],
    ['no repo', `UPDATE mc_requests SET cloud_repo = NULL WHERE id = '${P}'`, /missing its reviewed commit/, undefined],
    ['no task', `UPDATE mc_requests SET task_id = NULL WHERE id = '${P}'`, /missing its reviewed commit/, undefined],
    ['unknown id', '', /Request not found/, undefined],
  ] as Array<[string, string, RegExp, string | undefined]>) {
    it(`refusal (${label}) leaves every row unchanged`, (ctx) => {
      needPg(ctx)
      seed(mutate)
      const before = snapshot()
      const id = label === 'unknown id' ? '00000000-0000-4000-8000-0000000000ff' : P
      expect(() => psql(call(id, at ?? parentStamp()))).toThrow(msg)
      expect(snapshot()).toBe(before)
    })
  }

  it('two concurrent calls on one parent create exactly one child; the other fails', async (ctx) => {
    needPg(ctx)
    seed()
    // Two separate connections (two psql processes) racing on the same parent and the same expected updated_at.
    const run = (sql: string) => new Promise<{ code: number | null; err: string }>((resolve) => {
      const c = spawn('docker', ['exec', '-i', name, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-'], { windowsHide: true })
      let err = ''
      c.stderr.on('data', d => { err += d })
      c.on('close', code => resolve({ code, err }))
      c.stdin.end(sql)
    })
    const [a, b] = await Promise.all([run(call()), run(call())])
    expect([a.code, b.code].filter(c => c === 0)).toHaveLength(1)
    expect(psql(`SELECT count(*) FROM mc_requests WHERE fix_of_request_id = '${P}'`)).toBe('1')
    expect(psql(`SELECT status FROM mc_requests WHERE id = '${P}'`)).toBe('cancelled')
  })
})
