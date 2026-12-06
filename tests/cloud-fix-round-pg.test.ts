// "Send fixes back" + hardening: mc_start_fix_round (migrations 037 + 038), run in a real Postgres against the REAL migration
// chain (supabase/ci/bootstrap.sql, then every supabase/migrations/*.sql in filename order), not a hand-copied table.
// Two ways to get a database:
//   MC_TEST_PG_URL set  -> CI: the workflow already applied the chain to its service container. Unreachable means FAIL, never skip.
//                          The behavioural tests run against the definitions the chain produced, with no repair or replay first.
//                          MUST point at a throwaway test database: the tests run DDL/DML and the Docker-mode check re-runs migrations.
//   otherwise           -> a throwaway pgvector Docker container, chain applied here. No Docker means SKIPPED (with the reason).
// Every test inserts its own rows (fresh ids) and deletes them in a finally; no test reads another test's data.
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'

const root = join(__dirname, '..')
const url = process.env.MC_TEST_PG_URL
const name = `mc-fixround-pg-${process.pid}`
const PSQL_FLAGS = ['-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-']
let ready = false
let why = ''

// How to run psql: against the CI database by URL, or inside the throwaway container.
const target = (): { cmd: string; args: string[] } => url
  ? { cmd: 'psql', args: [url, ...PSQL_FLAGS] }
  : { cmd: 'docker', args: ['exec', '-i', name, 'psql', '-U', 'postgres', ...PSQL_FLAGS] }

const docker = (args: string[], input?: string, timeout = 120_000) =>
  spawnSync('docker', args, { input, encoding: 'utf8', timeout, windowsHide: true })

const psql = (sql: string): string => {
  const { cmd, args } = target()
  const r = spawnSync(cmd, args, { input: sql, encoding: 'utf8', timeout: 120_000, windowsHide: true })
  if (r.status !== 0) throw new Error(`psql failed: ${(r.stderr || r.stdout || String(r.error)).slice(0, 400)}`)
  return r.stdout.trim()
}

const chain = () => readdirSync(join(root, 'supabase', 'migrations')).filter(f => f.endsWith('.sql')).sort()
const applyChain = () => {
  psql(readFileSync(join(root, 'supabase', 'ci', 'bootstrap.sql'), 'utf8'))
  for (const f of chain()) {
    try { psql(readFileSync(join(root, 'supabase', 'migrations', f), 'utf8')) } catch (e) { throw new Error(`${f}: ${(e as Error).message}`) }
  }
}

beforeAll(() => {
  if (url) {
    // CI: a database that was promised but is not there is a failure, not a skip.
    try { if (psql('select 1') !== '1') throw new Error('unexpected answer') } catch (e) {
      throw new Error(`MC_TEST_PG_URL is set but the database is unreachable: ${(e as Error).message}`)
    }
    ready = true
    return
  }
  const info = docker(['info', '--format', '{{.ServerVersion}}'], undefined, 60_000)
  if (info.status !== 0) { why = 'Docker is not available'; return }
  // throwaway local container, trust auth, never exposed on a port
  const run = docker(['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'pgvector/pgvector:pg16'], undefined, 300_000)
  if (run.status !== 0) { why = `could not start pgvector/pgvector:pg16 (${(run.stderr || '').slice(0, 120).trim()})`; return }
  for (let i = 0; i < 60; i++) {
    // the image first runs a temporary init server on the Unix socket only; ask over TCP so only the final server answers
    const q = docker(['exec', name, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-At', '-c', 'select 1'], undefined, 10_000)
    if (q.status === 0 && q.stdout.trim() === '1') { ready = true; break }
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1000)'])
  }
  if (!ready) { why = 'postgres did not become ready'; return }
  applyChain()
}, 600_000)

afterAll(() => { if (!url) docker(['rm', '-f', name], undefined, 30_000) })

const needPg = (ctx: TestContext) => { if (!ready) ctx.skip(`fix-round Postgres test: ${why}; the function is untested in this run`) }
const lit = (s: string | null) => (s === null ? 'NULL' : `'${s.replace(/'/g, "''")}'`)

// One test's private fixture: a FIX-FIRST parent with its own ids. `over` overrides parent columns (SQL literals).
function fixture(over: Record<string, string> = {}) {
  const P = randomUUID()
  const T = randomUUID()
  const col: Record<string, string> = {
    title: lit('Add widget'), request_text: lit('Build a widget'), plan: lit('the plan'), status: lit('awaiting_approval'),
    priority: lit('high'), task_id: lit(T), cloud_head_sha: lit('abc123'), cloud_repo: lit('o/r'),
    cloud_qc: lit('{"verdict":"FIX-FIRST","head_sha":"abc123"}'), cloud_pr_url: lit('https://github.com/o/r/pull/1'),
    result_summary: lit('PR https://github.com/o/r/pull/1'), phase: lit('qc'), blocker: lit('x'), approval_required: 'true',
    ...over,
  }
  const stamp = (id: string = P) => `(SELECT updated_at FROM mc_requests WHERE id = '${id}')`
  return {
    P, T, stamp,
    seed: () => psql(`INSERT INTO tasks (id, title) VALUES ('${T}', 'fix-round test task'); INSERT INTO mc_requests (id, ${Object.keys(col).join(', ')}) VALUES ('${P}', ${Object.values(col).join(', ')});`),
    call: (id: string = P, at = stamp(id), note = 'NULL') => `SET ROLE service_role; SELECT mc_start_fix_round('${id}', ${at}, ${note});`,
    snapshot: () => psql(`SELECT to_jsonb(m) FROM mc_requests m WHERE id = '${P}' OR fix_of_request_id = '${P}' ORDER BY id;`), // the whole row, every column
    cleanup: () => psql(`DELETE FROM mc_requests WHERE fix_of_request_id = '${P}'; DELETE FROM mc_requests WHERE id = '${P}'; DELETE FROM tasks WHERE id = '${T}';`),
  }
}

async function withFixture(over: Record<string, string>, body: (f: ReturnType<typeof fixture>) => void | Promise<void>) {
  const f = fixture(over)
  // seeding is inside the try: a half-seeded fixture (task inserted, request failed) is still cleaned up
  try { f.seed(); await body(f) } finally { f.cleanup() }
}

describe('mc_start_fix_round (migrations 037 + 038) against the real chain', { timeout: 90_000 }, () => {
  it('happy path: parent cancelled and child live with the link; grants; (Docker mode, last) both migrations idempotent', async (ctx) => {
    needPg(ctx)
    await withFixture({}, (f) => {
      const child = psql(f.call(f.P, f.stamp(), `'  tighten the loop  '`)).split('\n').pop()!
      expect(child).toMatch(/^[0-9a-f-]{36}$/)
      expect(psql(`SELECT status, phase IS NULL, blocker IS NULL, approval_required, cloud_pr_url, cloud_qc->>'verdict', result_summary FROM mc_requests WHERE id = '${f.P}'`))
        .toBe(`cancelled|t|t|f|https://github.com/o/r/pull/1|FIX-FIRST|Replaced by fix round ${child}. PR https://github.com/o/r/pull/1`)
      expect(psql(`SELECT title, status, phase, plan, plan_by, assigned_to, preferred_worker, source, created_by, priority, task_id = '${f.T}', fix_of_request_id = '${f.P}' FROM mc_requests WHERE id = '${child}'`))
        .toBe('Add widget (fix round)|submitted|planned|the plan|mc-fix-round|hermes|hermes|dashboard|owner|high|t|t')
      expect(psql(`SELECT request_text FROM mc_requests WHERE id = '${child}'`)).toContain('Owner note for the fix round:\n  tighten the loop')
      for (const role of ['anon', 'authenticated']) {
        expect(() => psql(`SET ROLE ${role}; SELECT mc_start_fix_round('${f.P}', now(), NULL);`)).toThrow(/permission denied for function/)
      }
      // Idempotency, LAST and only on the throwaway container: in CI the chain's own definitions must be what was tested above.
      if (!url) {
        psql(readFileSync(join(root, 'supabase', 'migrations', '037_cloud_fix_round.sql'), 'utf8'))
        psql(readFileSync(join(root, 'supabase', 'migrations', '038_fix_round_rpc_checks.sql'), 'utf8'))
      }
    })
  })

  it('a second call is refused', async (ctx) => {
    needPg(ctx)
    await withFixture({}, (f) => {
      psql(f.call())
      expect(() => psql(f.call())).toThrow(/not waiting for review/)
    })
  })

  it('a call on a child is refused', async (ctx) => {
    needPg(ctx)
    await withFixture({}, (f) => {
      const child = psql(f.call()).split('\n').pop()!
      // make the child look like a FIX-FIRST build: it still gets no further round
      psql(`UPDATE mc_requests SET status = 'awaiting_approval', cloud_head_sha = 'def', cloud_repo = 'o/r', cloud_qc = '{"verdict":"FIX-FIRST","head_sha":"def"}' WHERE id = '${child}'`)
      expect(() => psql(f.call(child))).toThrow(/no further round/)
    })
  })

  // A plain loop, not it.each: it.each passes no TestContext, so the no-Docker skip would call skip on undefined.
  for (const [label, over, mutate, msg, at] of [
    ['wrong status', {}, `UPDATE mc_requests SET status = 'completed' WHERE id = '$P'`, /not waiting for review/, undefined],
    ['stale updated_at', {}, '', /changed since the page loaded/, `'2001-01-01'`],
    ['verdict not FIX-FIRST', {}, `UPDATE mc_requests SET cloud_qc = '{"verdict":"SHIP","head_sha":"abc123"}' WHERE id = '$P'`, /Only a FIX-FIRST/, undefined],
    ['no head sha', {}, `UPDATE mc_requests SET cloud_head_sha = NULL WHERE id = '$P'`, /missing its reviewed commit/, undefined],
    ['no repo', {}, `UPDATE mc_requests SET cloud_repo = NULL WHERE id = '$P'`, /missing its reviewed commit/, undefined],
    ['no task', {}, `UPDATE mc_requests SET task_id = NULL WHERE id = '$P'`, /missing its reviewed commit/, undefined],
    ['qc head differs from cloud head', {}, `UPDATE mc_requests SET cloud_qc = '{"verdict":"FIX-FIRST","head_sha":"zzz999"}' WHERE id = '$P'`, /review does not match/, undefined],
    ['qc head missing', {}, `UPDATE mc_requests SET cloud_qc = '{"verdict":"FIX-FIRST"}' WHERE id = '$P'`, /review does not match/, undefined],
    ['null plan', {}, `UPDATE mc_requests SET plan = NULL WHERE id = '$P'`, /no plan to carry/, undefined],
    ['empty plan', {}, `UPDATE mc_requests SET plan = '' WHERE id = '$P'`, /no plan to carry/, undefined],
    ['blank plan', {}, `UPDATE mc_requests SET plan = E' \\n\\t ' WHERE id = '$P'`, /no plan to carry/, undefined],
    ['unknown id', {}, '', /Request not found/, undefined],
  ] as Array<[string, Record<string, string>, string, RegExp, string | undefined]>) {
    it(`refusal (${label}) rolls back: the parent and child rows are identical, column for column`, async (ctx) => {
      needPg(ctx)
      await withFixture(over, (f) => {
        if (mutate) psql(mutate.replace('$P', f.P))
        const before = f.snapshot()
        const id = label === 'unknown id' ? randomUUID() : f.P
        expect(() => psql(f.call(id, at ?? (label === 'unknown id' ? 'now()' : f.stamp(id))))).toThrow(msg)
        expect(f.snapshot()).toBe(before)
      })
    })
  }

  it('two near-simultaneous calls on one parent create exactly one child; the loser gets a database refusal', async (ctx) => {
    needPg(ctx)
    await withFixture({}, async (f) => {
      // ONE expected updated_at, read before either caller starts, passed to both. Proves two near-simultaneous callers yield exactly one
      // child and the loser a database refusal; it does not guarantee true contention (no locking machinery to force an interleave).
      const at = `'${psql(`SELECT updated_at FROM mc_requests WHERE id = '${f.P}'`)}'`
      // Two separate connections (two psql processes). A spawn error or a hang fails the test clearly instead of hanging it.
      const run = (sql: string) => new Promise<{ code: number | null; err: string }>((resolve, reject) => {
        const { cmd, args } = target()
        const c = spawn(cmd, args, { windowsHide: true })
        let err = ''
        const timer = setTimeout(() => { c.kill(); reject(new Error('psql did not finish within 60s')) }, 60_000)
        c.stderr.on('data', d => { err += String(d) })
        c.on('error', e => { clearTimeout(timer); reject(e) })
        c.on('close', code => { clearTimeout(timer); resolve({ code, err }) })
        c.stdin.end(sql)
      })
      const results = await Promise.all([run(f.call(f.P, at)), run(f.call(f.P, at))])
      expect(results.filter(x => x.code === 0)).toHaveLength(1)
      const loser = results.find(x => x.code !== 0)!
      expect(loser.err).toMatch(/not waiting for review|changed since the page loaded|duplicate key/)
      expect(psql(`SELECT count(*) FROM mc_requests WHERE fix_of_request_id = '${f.P}'`)).toBe('1')
      expect(psql(`SELECT status FROM mc_requests WHERE id = '${f.P}'`)).toBe('cancelled')
    })
  })
})
