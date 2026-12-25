// Migration 040 (per-project credentials) in a real Postgres against the REAL migration chain.
// It builds its own databases: chain up to 039, rows as they exist today, then 040. Same two modes as cloud-fix-round-pg:
//   MC_TEST_PG_URL set  -> CI: a server that must be reachable (never skips). The databases are created beside the main one.
//   otherwise           -> a throwaway pgvector Docker container. No Docker means SKIPPED (with the reason).
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'

const root = join(__dirname, '..')
const url = process.env.MC_TEST_PG_URL
const name = `mc-cred-pg-${process.pid}`
const BEFORE = `mc_cred_before_${process.pid}` // chain up to 039 plus today's rows; used as a template
const dbs = [BEFORE]
let ready = false
let why = ''

const docker = (args: string[], timeout = 120_000) => spawnSync('docker', args, { encoding: 'utf8', timeout, windowsHide: true })

const psql = (db: string, sql: string): string => {
  const flags = ['-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-']
  let cmd = 'docker'
  let args = ['exec', '-i', name, 'psql', '-U', 'postgres', '-d', db, ...flags]
  if (url) {
    const u = new URL(url)
    u.pathname = `/${db}`
    cmd = 'psql'
    args = [u.toString(), ...flags]
  }
  const r = spawnSync(cmd, args, { input: sql, encoding: 'utf8', timeout: 120_000, windowsHide: true })
  if (r.status !== 0) throw new Error(`psql failed: ${(r.stderr || r.stdout || String(r.error)).slice(0, 600)}`)
  return r.stdout.trim()
}

const read = (...p: string[]) => readFileSync(join(root, 'supabase', ...p), 'utf8')
const MIGRATION = read('migrations', '040_per_project_credentials.sql')
const migrate = (db: string) => psql(db, MIGRATION)

const P1 = randomUUID()
const P2 = randomUUID()
const insert = (cols: Record<string, string | boolean | null>) => {
  const all = { name: 'n', value: 'ciphertext-placeholder', tier: cols.project_id ? 'project' : 'global', ...cols }
  const lit = (v: string | boolean | null) => (v === null ? 'NULL' : typeof v === 'boolean' ? String(v) : `'${v}'`)
  return `INSERT INTO credentials (${Object.keys(all).join(', ')}) VALUES (${Object.values(all).map(lit).join(', ')});`
}

const clone = (label: string) => {
  const db = `mc_cred_${label}_${process.pid}`
  psql('postgres', `CREATE DATABASE ${db} TEMPLATE ${BEFORE};`)
  dbs.push(db)
  return db
}

beforeAll(() => {
  if (url) {
    try { psql('postgres', 'select 1') } catch (e) { throw new Error(`MC_TEST_PG_URL is set but the database is unreachable: ${(e as Error).message}`) }
  } else {
    if (docker(['info', '--format', '{{.ServerVersion}}'], 60_000).status !== 0) { why = 'Docker is not available'; return }
    // throwaway local container, trust auth, never exposed on a port
    const run = docker(['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'pgvector/pgvector:pg16'], 300_000)
    if (run.status !== 0) { why = `could not start pgvector/pgvector:pg16 (${(run.stderr || '').slice(0, 120).trim()})`; return }
    let up = false
    for (let i = 0; i < 60 && !up; i++) {
      up = docker(['exec', name, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-At', '-c', 'select 1'], 10_000).stdout?.trim() === '1'
      if (!up) spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1000)'])
    }
    if (!up) { why = 'postgres did not become ready'; return }
  }
  psql('postgres', `CREATE DATABASE ${BEFORE};`)
  psql(BEFORE, read('ci', 'bootstrap.sql'))
  for (const f of readdirSync(join(root, 'supabase', 'migrations')).filter(f => f.endsWith('.sql') && f < '040').sort()) {
    try { psql(BEFORE, read('migrations', f)) } catch (e) { throw new Error(`${f}: ${(e as Error).message}`) }
  }
  psql(BEFORE, `INSERT INTO projects (id, name, slug, tier, stage) VALUES ('${P1}', 'fixture one', 'fixture-one', 2, 'idea'), ('${P2}', 'fixture two', 'fixture-two', 2, 'idea');`
    + insert({ key_name: 'OLD_GLOBAL' }) + insert({ key_name: 'OLD_PROJECT', project_id: P1 }))
  ready = true
}, 600_000)

afterAll(() => {
  if (!url) { docker(['rm', '-f', name], 30_000); return }
  if (ready) for (const db of dbs.reverse()) psql('postgres', `DROP DATABASE IF EXISTS ${db};`)
}, 60_000)

const needPg = (ctx: TestContext) => { if (!ready) ctx.skip(`credentials Postgres test: ${why}; migration 040 is untested in this run`) }
const rows = (db: string) => psql(db, `SELECT key_name, is_default, coalesce(environment, '-') FROM credentials ORDER BY key_name, is_default DESC`)

describe('migration 040 against the real chain', { timeout: 90_000 }, () => {
  it('marks existing rows default once; a second run leaves a row added in between alone', (ctx) => {
    needPg(ctx)
    const db = clone('twice')
    migrate(db)
    expect(rows(db)).toBe('OLD_GLOBAL|t|-\nOLD_PROJECT|t|-')
    psql(db, insert({ key_name: 'OLD_PROJECT', project_id: P2 }))
    migrate(db)
    expect(rows(db)).toBe('OLD_GLOBAL|t|-\nOLD_PROJECT|t|-\nOLD_PROJECT|f|-')
    expect(psql(db, `SELECT count(*) FROM pg_indexes WHERE tablename = 'credentials' AND indexname LIKE '%_uidx'`)).toBe('3')
  })

  it('indexes: one row per project or global slot and environment (null is a slot), one default per name', (ctx) => {
    needPg(ctx)
    const db = clone('indexes')
    migrate(db)
    const ok = (cols: Parameters<typeof insert>[0]) => psql(db, insert(cols))
    const no = (cols: Parameters<typeof insert>[0], index: string) => expect(() => ok(cols)).toThrow(index)

    ok({ key_name: 'K' })
    ok({ key_name: 'K', project_id: P1 })
    ok({ key_name: 'K', project_id: P2 })
    ok({ key_name: 'K', project_id: P1, environment: 'development' })
    ok({ key_name: 'K', project_id: P1, environment: 'live' })
    ok({ key_name: 'K', environment: 'live' })
    no({ key_name: 'K' }, 'credentials_global_key_env_uidx')
    no({ key_name: 'K', environment: 'live' }, 'credentials_global_key_env_uidx')
    no({ key_name: 'K', project_id: P1 }, 'credentials_project_key_env_uidx')
    no({ key_name: 'K', project_id: P1, environment: 'live' }, 'credentials_project_key_env_uidx')
    ok({ key_name: 'D', is_default: true })
    no({ key_name: 'D', project_id: P1, is_default: true }, 'credentials_default_key_name_uidx')
    no({ key_name: 'E', environment: 'preview' }, 'credentials_environment_check')
  })

  it('two projects holding the same key name can both be deleted', (ctx) => {
    needPg(ctx)
    const db = clone('delete')
    migrate(db)
    psql(db, insert({ key_name: 'SAME', project_id: P1, is_default: true }) + insert({ key_name: 'SAME', project_id: P2 }))
    psql(db, `DELETE FROM projects WHERE id = '${P1}'; DELETE FROM projects WHERE id = '${P2}';`)
    expect(psql(db, `SELECT count(*) FROM credentials WHERE key_name = 'SAME' AND tier = 'project' AND project_id IS NULL`)).toBe('2')
  })

  it('drops the signed-in-user policies and keeps RLS on', (ctx) => {
    needPg(ctx)
    const db = clone('rls')
    const policies = `SELECT count(*) FROM pg_policies WHERE tablename IN ('credentials', 'credential_access_log')`
    psql(db, `ALTER POLICY "authenticated_full_access" ON credentials RENAME TO "Drifted policy";`)
    expect(psql(db, policies)).toBe('2')
    migrate(db)
    expect(psql(db, policies)).toBe('0')
    expect(psql(db, `SELECT bool_and(relrowsecurity) FROM pg_class WHERE relname IN ('credentials', 'credential_access_log')`)).toBe('t')
    expect(psql(db, `SET ROLE authenticated; SELECT count(*) FROM credentials;`)).toBe('0')
  })

  it('drops the old uniqueness whatever it is called, constraint or bare index', (ctx) => {
    needPg(ctx)
    const db = clone('drift')
    psql(db, `ALTER TABLE credentials RENAME CONSTRAINT credentials_key_name_key TO drifted_name;
      CREATE UNIQUE INDEX "Drifted Index" ON credentials (key_name);`)
    migrate(db)
    migrate(db)
    psql(db, insert({ key_name: 'OLD_GLOBAL', project_id: P1 }))
    expect(psql(db, `SELECT count(*) FROM credentials WHERE key_name = 'OLD_GLOBAL'`)).toBe('2')
    expect(() => psql(db, insert({ key_name: 'OLD_GLOBAL', project_id: P2, is_default: true }))).toThrow('credentials_default_key_name_uidx')
  })
})
