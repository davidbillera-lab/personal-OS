// Migrations 040, 041 and 042 (per-project credentials) in a real Postgres against the REAL migration chain.
// It builds its own databases: chain up to 039, rows as they exist today, then the new ones. Same two modes as cloud-fix-round-pg:
//   MC_TEST_PG_URL set  -> CI: a server that must be reachable (never skips). The databases are created beside the main one.
//   otherwise           -> a throwaway pgvector Docker container. No Docker means SKIPPED (with the reason).
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'
import { resolveCredential } from '../scripts/lib/credential-lookup.mjs'
import { EBAY_COMPS_KEYS } from '../scripts/lib/credential-rules.mjs'
import { ANON_LOCK_SQL } from '../scripts/lib/sandbox.mjs'

const root = join(__dirname, '..')
const url = process.env.MC_TEST_PG_URL
const name = `mc-cred-pg-${process.pid}`
const BEFORE = `mc_cred_before_${process.pid}` // chain up to 039 plus today's rows; used as a template
const dbs: string[] = [] // every database we try to create, so a failed setup is cleaned up too
const READER_ROLE = `mc_test_reader_${process.pid}_${randomUUID().slice(0, 8)}` // roles are shared by the whole server
let ready = false
let why = ''

const docker = (args: string[], timeout = 120_000) => spawnSync('docker', args, { encoding: 'utf8', timeout, windowsHide: true })

const psqlCommand = (db: string) => {
  const flags = ['-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-qAt', '-f', '-']
  let cmd = 'docker'
  let args = ['exec', '-i', name, 'psql', '-U', 'postgres', '-d', db, ...flags]
  if (url) {
    const u = new URL(url)
    u.pathname = `/${db}`
    cmd = 'psql'
    args = [u.toString(), ...flags]
  }
  return [cmd, args] as const
}

const psql = (db: string, sql: string): string => {
  const [cmd, args] = psqlCommand(db)
  const r = spawnSync(cmd, args, { input: sql, encoding: 'utf8', timeout: 120_000, windowsHide: true })
  if (r.status !== 0) throw new Error(`psql failed: ${(r.stderr || r.stdout || String(r.error)).slice(0, 600)}`)
  return r.stdout.trim()
}

// A second connection that stays open: statements are sent as they come and nothing here blocks the test.
const session = (db: string) => {
  const [cmd, args] = psqlCommand(db)
  const child = spawn(cmd, args, { windowsHide: true })
  let out = ''
  let err = ''
  child.stdout.on('data', c => { out += c })
  child.stderr.on('data', c => { err += c })
  child.stdin.on('error', e => { err += `psql stopped taking input: ${e.message}\n` })
  const closed = new Promise<{ status: number | null; err: string }>(done => {
    child.on('error', e => done({ status: null, err: `${err}psql did not start: ${e.message}` }))
    child.on('close', status => done({ status, err }))
  })
  return {
    send: (sql: string) => { child.stdin.write(`${sql}\n`) },
    end: () => {
      child.stdin.end()
      // A session that never finishes is killed, and says so.
      const timer = setTimeout(() => { err += 'psql did not finish in 30 seconds and was killed\n'; child.kill('SIGKILL') }, 30_000)
      return closed.finally(() => clearTimeout(timer))
    },
    output: () => out,
  }
}

const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (ok()) return
    await new Promise(done => setTimeout(done, 100))
  }
  throw new Error(`timed out waiting for ${what}`)
}
const waitingOnLocks = (db: string) => Number(psql('postgres', `SELECT count(*) FROM pg_stat_activity WHERE datname = '${db}' AND wait_event_type = 'Lock'`))

const read = (...p: string[]) => readFileSync(join(root, 'supabase', ...p), 'utf8')
const MIGRATIONS = ['040_per_project_credentials', '041_save_credentials', '042_allow_duplicate_key_names'].map(f => read('migrations', `${f}.sql`))
// Every migration must survive a second run.
const apply = (db: string, ...which: number[]) => {
  for (const i of which) { psql(db, MIGRATIONS[i]); psql(db, MIGRATIONS[i]) }
}
const migrate = (db: string) => apply(db, 0, 1, 2)

const P1 = randomUUID()
const P2 = randomUUID()
const lit = (v: string | boolean | null) => (v === null ? 'NULL' : typeof v === 'boolean' ? String(v) : `'${v.replaceAll("'", "''")}'`)
const insert = (cols: Record<string, string | boolean | null>) => {
  const all = { name: 'n', value: 'ciphertext-placeholder', tier: cols.project_id ? 'project' : 'global', ...cols }
  return `INSERT INTO credentials (${Object.keys(all).join(', ')}) VALUES (${Object.values(all).map(lit).join(', ')});`
}

const create = (db: string, template = '') => {
  dbs.push(db)
  psql('postgres', `CREATE DATABASE ${db}${template && ` TEMPLATE ${template}`};`)
  return db
}
const clone = (label: string) => create(`mc_cred_${label}_${process.pid}`, BEFORE)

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
  create(BEFORE)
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
  for (const db of dbs.reverse()) {
    try { psql('postgres', `DROP DATABASE IF EXISTS ${db} WITH (FORCE);`) } catch (e) { console.error((e as Error).message) }
  }
  // After the databases: nothing it was granted is left.
  try { psql('postgres', `DROP ROLE IF EXISTS ${READER_ROLE};`) } catch (e) { console.error((e as Error).message) }
}, 60_000)

const needPg = (ctx: TestContext) => { if (!ready) ctx.skip(`credentials Postgres test: ${why}; migrations 040-042 are untested in this run`) }
const rows = (db: string) => psql(db, `SELECT key_name, is_default, coalesce(environment, '-') FROM credentials ORDER BY key_name, is_default DESC`)

const json = (v: unknown) => `${lit(JSON.stringify(v))}::jsonb`
const save = (db: string, inserts: object[] = [], updates: object[] = [], checks: object[] = []) =>
  psql(db, `SELECT save_credentials(${json(inserts)}, ${json(updates)}, ${json(checks)});`)
const added = (key_name: string, over: object = {}) =>
  ({ id: randomUUID(), name: key_name, key_name, value: 'cipher-new', tier: 'global', project_id: null, environment: 'live', category: 'Other', notes: null, ...over })
// The version exactly as PostgREST would hand it to the app.
const version = (db: string, key_name: string) =>
  JSON.parse(psql(db, `SELECT json_build_object('id', id, 'updated_at', updated_at) FROM credentials WHERE key_name = '${key_name}' ORDER BY is_default DESC LIMIT 1`)) as { id: string; updated_at: string }
const defaultId = (db: string, key_name: string) => psql(db, `SELECT id FROM credentials WHERE key_name = '${key_name}' AND is_default`) || null
const moveSql = (v: { id: string; updated_at: string }, current: string | null) =>
  `SELECT make_default_credential('${v.id}', '${v.updated_at}', ${lit(current)});`
const replacing = (v: object) => ({ ...v, value: 'cipher-replaced', category: 'Other', notes: null })
const values = (db: string) => psql(db, `SELECT string_agg(key_name || '=' || value, ',' ORDER BY key_name, value) FROM credentials`)

describe('migrations 040 to 042 against the real chain', { timeout: 120_000 }, () => {
  it('rolls out in two stages: names stay unique until 042, each step safe to repeat', (ctx) => {
    needPg(ctx)
    const db = clone('stages')
    apply(db, 0)
    expect(rows(db)).toBe('OLD_GLOBAL|t|-\nOLD_PROJECT|t|-')
    apply(db, 1)
    // The new code's ordinary writes work before 042; a second copy of a name is refused and nothing else is saved.
    save(db, [added('FRESH')], [replacing(version(db, 'OLD_GLOBAL'))])
    expect(() => save(db, [added('OTHER'), added('OLD_PROJECT', { tier: 'project', project_id: P2 })])).toThrow('23505')
    expect(values(db)).toBe('FRESH=cipher-new,OLD_GLOBAL=cipher-replaced,OLD_PROJECT=ciphertext-placeholder')
    apply(db, 0) // 040 again must not bring anything forward or drop the old rule
    expect(() => psql(db, insert({ key_name: 'OLD_PROJECT', project_id: P2 }))).toThrow('credentials_key_name_key')
    apply(db, 2)
    save(db, [added('OLD_PROJECT', { tier: 'project', project_id: P2 })])
    expect(psql(db, `SELECT count(*) FROM credentials WHERE key_name = 'OLD_PROJECT'`)).toBe('2')
    apply(db, 0, 1)
    expect(psql(db, `SELECT count(*) FROM credentials WHERE is_default`)).toBe('2')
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

  it('a save applies only to the approved versions, all or nothing, and quotes no row in its error', (ctx) => {
    needPg(ctx)
    const db = clone('save')
    migrate(db)
    const old = version(db, 'OLD_GLOBAL')
    const project = version(db, 'OLD_PROJECT')
    psql(db, `UPDATE credentials SET notes = 'someone else' WHERE key_name = 'OLD_GLOBAL'`)
    const before = values(db)
    expect(() => save(db, [added('A')], [replacing(project), replacing(old)])).toThrow('MC001')
    expect(() => save(db, [added('A')], [replacing(project)], [old])).toThrow('MC001')
    let message = ''
    try { save(db, [added('A', { environment: 'preview', value: 'cipher-canary' })]) } catch (e) { message = (e as Error).message }
    expect(message).toContain('credential save refused')
    expect(message).not.toMatch(/cipher-canary|Failing row/)
    // Deleted since the preview: never brought back.
    psql(db, `DELETE FROM credentials WHERE key_name = 'OLD_GLOBAL'`)
    expect(() => save(db, [], [replacing(old)])).toThrow('MC001')
    expect(values(db)).toBe(before.replace('OLD_GLOBAL=ciphertext-placeholder,', ''))

    save(db, [added('A')], [replacing(project)])
    expect(psql(db, `SELECT is_default, is_mcp_accessible, value FROM credentials WHERE key_name = 'A'`)).toBe('f|f|cipher-new')
    expect(psql(db, `SELECT is_default, is_mcp_accessible, value, tier FROM credentials WHERE key_name = 'OLD_PROJECT'`)).toBe('t|t|cipher-replaced|project')
  })

  it('every update gets a new version, even two in one millisecond', (ctx) => {
    needPg(ctx)
    const db = clone('version')
    migrate(db)
    const seen = psql(db, `BEGIN;
      UPDATE credentials SET notes = 'a', updated_at = '2000-01-01' WHERE key_name = 'OLD_GLOBAL' RETURNING updated_at;
      UPDATE credentials SET notes = 'b' WHERE key_name = 'OLD_GLOBAL' RETURNING updated_at;
      COMMIT;`).split('\n')
    expect(new Set(seen).size).toBe(2)
    expect(seen.every(v => v > '2001')).toBe(true)
  })

  it('moves the default atomically, only for the version shown', (ctx) => {
    needPg(ctx)
    const db = clone('default')
    migrate(db)
    psql(db, insert({ key_name: 'OLD_PROJECT', project_id: P2 }))
    const target = JSON.parse(psql(db, `SELECT json_build_object('id', id, 'updated_at', updated_at) FROM credentials WHERE project_id = '${P2}'`))
    const current = defaultId(db, 'OLD_PROJECT')
    const move = (v: { id: string; updated_at: string }, named = current) => psql(db, moveSql(v, named))
    const defaults = () => psql(db, `SELECT project_id, is_mcp_accessible FROM credentials WHERE key_name = 'OLD_PROJECT' AND is_default`)
    expect(() => move({ ...target, updated_at: '2000-01-01T00:00:00+00:00' })).toThrow('MC001')
    expect(() => move({ ...target, id: randomUUID() })).toThrow('MC001')
    // The dialog named no default, or a different one.
    expect(() => move(target, null)).toThrow('MC001')
    expect(() => move(target, target.id)).toThrow('MC001')
    expect(defaults()).toBe(`${P1}|t`)
    // It answers with the row it committed.
    expect(JSON.parse(move(target))).toEqual({ id: target.id, key_name: 'OLD_PROJECT', project_id: P2, environment: null })
    expect(defaults()).toBe(`${P2}|t`)
    expect(() => move(target)).toThrow('MC001')
  })

  it('newest category per name, and the audit columns are optional', (ctx) => {
    needPg(ctx)
    const db = clone('extras')
    migrate(db)
    psql(db, insert({ key_name: 'C', category: 'Google' }) + insert({ key_name: 'C', project_id: P1, category: 'Database' }) + insert({ key_name: 'C', project_id: P2 }))
    expect(psql(db, `SELECT * FROM latest_credential_categories(ARRAY['C', 'NONE'])`)).toBe('C|Database')
    psql(db, `INSERT INTO credential_access_log (key_name, accessed_by) VALUES ('K', 'old code');
      INSERT INTO credential_access_log (key_name, accessed_by, credential_id, project_id, environment, action, claimed_name)
      VALUES ('K', 'owner:x', gen_random_uuid(), gen_random_uuid(), 'live', 'delete', NULL);`)
    expect(psql(db, `SELECT count(*) FROM credential_access_log`)).toBe('2')
  })

  it('a row written by old code before 042 answers its name; after 042 a row that does not say is not the default', async (ctx) => {
    needPg(ctx)
    const db = clone('oldcode')
    apply(db, 0, 1)
    // The shape old code inserts: no is_default.
    const oldInsert = (key_name: string) => insert({ key_name, project_id: P1, is_mcp_accessible: true })
    psql(db, oldInsert('CAPTURED_BY_OLD'))
    const client = {
      from: () => {
        const where: string[] = []
        const query = {
          select: () => query,
          eq: (column: string, value: string | boolean) => { where.push(`${column} = ${lit(value)}`); return query },
          or: (filter: string) => { where.push(`(${filter.split(',').map(c => c.split('.eq.')).map(([k, v]) => `${k} = ${lit(v)}`).join(' OR ')})`); return query },
          then: (done: (r: unknown) => unknown) =>
            done({ data: JSON.parse(psql(db, `SELECT coalesce(json_agg(c), '[]') FROM credentials c WHERE ${where.join(' AND ')}`)), error: null }),
        }
        return query
      },
    }
    expect(await resolveCredential(client, { key_name: 'CAPTURED_BY_OLD', project_id: undefined, environment: undefined })).toMatchObject({ is_default: true, project_id: P1 })
    apply(db, 2)
    apply(db, 0) // running 040 again must not turn the column default back on
    psql(db, oldInsert('AFTER_042'))
    expect(defaultId(db, 'AFTER_042')).toBeNull()
  })

  // A third session holds a share lock, so both callers are provably inside their functions before either can finish.
  const race = async (db: string, holdId: string, first: string, second: string) => {
    const open: ReturnType<typeof session>[] = []
    const connect = (sql: string) => {
      const s = session(db)
      open.push(s)
      s.send(sql)
      return s
    }
    try {
      const gate = connect(`BEGIN; SELECT 1 FROM credentials WHERE id = '${holdId}' FOR SHARE; SELECT 'held';`)
      await until('the gate lock', () => gate.output().includes('held'))
      const doneA = connect(first).end()
      await until('the first caller to wait', () => waitingOnLocks(db) === 1)
      const doneB = connect(second).end()
      await until('the second caller to wait', () => waitingOnLocks(db) === 2)
      gate.send('COMMIT;')
      await gate.end()
      return await Promise.all([doneA, doneB])
    } finally {
      // The gate first: closing it releases the lock the others wait on. Also after a timed-out wait.
      for (const s of open) await s.end()
    }
  }

  const oneWinnerOneStale = (results: { status: number | null; err: string }[]) => {
    expect(results.map(r => r.status === 0).sort()).toEqual([false, true])
    const lost = results.find(r => r.status !== 0)!.err
    expect(lost).toContain('MC001')
  }

  const pair = (db: string) => {
    migrate(db)
    psql(db, insert({ key_name: 'PAIR', project_id: P1, is_default: true }) + insert({ key_name: 'PAIR', project_id: P2 }))
    return JSON.parse(psql(db, `SELECT json_agg(json_build_object('id', id, 'updated_at', updated_at) ORDER BY id) FROM credentials WHERE key_name = 'PAIR'`)) as { id: string; updated_at: string }[]
  }

  it('two saves over the same rows in opposite order: no deadlock, one winner, a stale answer for the other', async (ctx) => {
    needPg(ctx)
    const db = clone('race_saves')
    const [low, high] = pair(db)
    const call = (check: object, update: object) => `SELECT save_credentials('[]', ${json([replacing(update)])}, ${json([check])});`
    // The gate sits on the lower id. One checks the higher row and updates the lower, the other the reverse.
    oneWinnerOneStale(await race(db, low.id, call(high, low), call(low, high)))
  })

  it('a save against a make-default: no deadlock, one winner, a stale answer for the other', async (ctx) => {
    needPg(ctx)
    const db = clone('race_default')
    const [low, high] = pair(db)
    const current = defaultId(db, 'PAIR')
    const target = low.id === current ? high : low
    const other = target === low ? high : low
    oneWinnerOneStale(await race(db, low.id,
      `SELECT save_credentials('[]', ${json([replacing(target)])}, ${json([other])});`, moveSql(target, current)))
  })

  const captureSql = (over: object, mayDefault = true) => `SELECT capture_credential(${json(
    { name: 'PAIR', key_name: 'PAIR', value: 'cipher-captured', tier: 'project', project_id: P1, environment: null, notes: null, ...over })}, ${mayDefault});`
  const saveSql = (...inserts: object[]) => `SELECT save_credentials(${json(inserts)}, '[]', '[]');`
  const pairRows = (db: string) => psql(db, `SELECT tier, is_default, is_mcp_accessible FROM credentials WHERE key_name = 'PAIR' ORDER BY tier`)

  // `first` runs in a transaction that stays open until `second` is seen waiting for it (or has already finished).
  const overlap = async (db: string, first: string, second: string) => {
    const a = session(db)
    const b = session(db)
    try {
      a.send(`BEGIN; ${first} SELECT 'held';`)
      await until('the first call', () => a.output().includes('held'))
      b.send(`${second} SELECT 'finished';`)
      const doneB = b.end()
      await until('the second call to wait or finish', () => b.output().includes('finished') || waitingOnLocks(db) === 1)
      a.send('COMMIT;')
      return { a: await a.end(), b: await doneB }
    } finally {
      await a.end()
      await b.end()
    }
  }

  it('capture: the default goes only to a name nothing answers, and only when allowed', (ctx) => {
    needPg(ctx)
    const db = clone('capture')
    migrate(db)
    const captured = (over: object, mayDefault?: boolean) => JSON.parse(psql(db, `SET ROLE service_role; ${captureSql(over, mayDefault)}`))
    expect(captured({ key_name: 'NO' }, false)).toMatchObject({ name: 'PAIR', answer: 'none' })
    expect(defaultId(db, 'NO')).toBeNull()
    expect(captured({}).answer).toBe('this')
    expect(captured({ project_id: P2 }).answer).toBe('default')
    expect(pairRows(db)).toBe('project|t|f\nproject|f|f')
    expect(() => captured({})).toThrow('23505')
    expect(() => captured({ key_name: 'GONE', project_id: randomUUID() })).toThrow('23503')
  })

  it('capture answers who a name-only request gets once the row is in', (ctx) => {
    needPg(ctx)
    const db = clone('capture_answer')
    migrate(db)
    const answer = (over: object, mayDefault = true) => JSON.parse(psql(db, captureSql(over, mayDefault))).answer
    // Not allowed to default: a lone global row still answers by name, itself or another.
    expect(answer({ tier: 'global', project_id: null, environment: 'development' }, false)).toBe('this')
    expect(answer({}, false)).toBe('global')
    expect(answer({ tier: 'global', project_id: null, environment: 'live' }, false)).toBe('ambiguous')
    expect(answer({ project_id: P2 }, false)).toBe('ambiguous')
  })

  it('the eBay comps names are the same list in SQL and JS', () => {
    const list = /NEW\.key_name IN \(([^)]*)\)/.exec(MIGRATIONS[0])![1]
    expect(list.split(',').map(s => s.trim().replace(/'/g, ''))).toEqual(EBAY_COMPS_KEYS)
  })

  it('an eBay comps name gets its default only from the backfill or Make default, never from a written row', (ctx) => {
    needPg(ctx)
    const db = clone('ebay')
    const [first] = EBAY_COMPS_KEYS
    psql(db, insert({ key_name: first }))
    apply(db, 0, 1)
    const kept = defaultId(db, first)
    expect(kept).not.toBeNull()
    // Old code replacing the value, by upsert and by an edit that names the same key: the default stays.
    psql(db, insert({ key_name: first, value: 'cipher-upserted' }).replace(/;$/, ' ON CONFLICT (key_name) DO UPDATE SET key_name = EXCLUDED.key_name, value = EXCLUDED.value;'))
    psql(db, `UPDATE credentials SET key_name = '${first}', name = 'edited' WHERE id = '${kept}'`)
    expect(defaultId(db, first)).toBe(kept)
    expect(values(db)).toContain(`${first}=cipher-upserted`)

    // One row per name in each stage; `oldDefault` is what an ordinary name gets when the writer does not say.
    const stage = (oldDefault: string) => {
      const only = (key_name: string) => psql(db, `SELECT is_default FROM credentials WHERE key_name = '${key_name}'`)
      const clear = (key_name: string) => psql(db, `DELETE FROM credentials WHERE key_name IN ('${key_name}', 'ORDINARY', 'RENAMED')`)
      for (const key_name of EBAY_COMPS_KEYS) {
        clear(key_name)
        psql(db, insert({ key_name, project_id: P1 }) + insert({ key_name: 'ORDINARY' }))
        expect([only(key_name), only('ORDINARY')]).toEqual(['f', oldDefault])
        clear(key_name)
        psql(db, insert({ key_name, is_default: true }))
        expect(only(key_name)).toBe('f')
        clear(key_name)
        psql(db, insert({ key_name: 'ORDINARY', is_default: true }) + `UPDATE credentials SET key_name = 'RENAMED' WHERE key_name = 'ORDINARY';`)
        expect(only('RENAMED')).toBe('t')
        psql(db, `UPDATE credentials SET key_name = '${key_name}' WHERE key_name = 'RENAMED'`)
        expect(only(key_name)).toBe('f')
        psql(db, moveSql(version(db, key_name), null))
        expect(only(key_name)).toBe('t')
      }
    }
    stage('t')
    apply(db, 2)
    stage('f')
    // A second copy, possible from here on, does not take over.
    const chosen = defaultId(db, first)
    psql(db, insert({ key_name: first, project_id: P2 }))
    expect(defaultId(db, first)).toBe(chosen)
    psql(db, `DELETE FROM credentials WHERE key_name = '${first}' AND NOT is_default`)
    // The spec's rollback SQL: old code's ordinary rows answer their name again, eBay rows still do not.
    psql(db, `BEGIN; CREATE UNIQUE INDEX IF NOT EXISTS credentials_key_name_key ON public.credentials (key_name);
      ALTER TABLE public.credentials ALTER COLUMN is_default SET DEFAULT true; COMMIT;`)
    stage('t')
  })

  it('capture waits for a global row being saved, and does not take the name over', async (ctx) => {
    needPg(ctx)
    const db = clone('race_capture_after')
    migrate(db)
    const r = await overlap(db, saveSql(added('PAIR', { environment: null })), captureSql({}))
    expect([r.a.status, r.b.status]).toEqual([0, 0])
    expect(pairRows(db)).toBe('global|f|f\nproject|f|f')
  })

  it('a global row saved during a capture waits for it, so the capture was first', async (ctx) => {
    needPg(ctx)
    const db = clone('race_capture_first')
    migrate(db)
    const r = await overlap(db, captureSql({}), saveSql(added('PAIR', { environment: null })))
    expect([r.a.status, r.b.status]).toEqual([0, 0])
    expect(pairRows(db)).toBe('global|f|f\nproject|t|f')
  })

  it('make-default during a capture that takes the default is refused as stale', async (ctx) => {
    needPg(ctx)
    const db = clone('race_capture_default')
    migrate(db)
    psql(db, insert({ key_name: 'PAIR', project_id: P2 }))
    const r = await overlap(db, captureSql({}), moveSql(version(db, 'PAIR'), null))
    expect(r.a.status).toBe(0)
    expect(r.b.err).toContain('MC001')
  })

  it('only the server role may call the functions', (ctx) => {
    needPg(ctx)
    const db = clone('grants')
    migrate(db)
    const who = psql(db, `SELECT r.rolname, count(*) FILTER (WHERE has_function_privilege(r.rolname, p.oid, 'EXECUTE'))
      FROM pg_roles r CROSS JOIN pg_proc p
      WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
        AND p.proname IN ('save_credentials', 'make_default_credential', 'latest_credential_categories', 'capture_credential')
      GROUP BY r.rolname ORDER BY r.rolname`)
    expect(who).toBe('anon|0\nauthenticated|0\nservice_role|4')
    expect(psql(db, `SET ROLE service_role; SELECT save_credentials(${json([added('S')])}, '[]', '[]'); SELECT count(*) FROM credentials WHERE key_name = 'S';`)).toBe('1')
  })

  it('a deleted project keeps its keys, a default stays the default, and shared names do not block it', (ctx) => {
    needPg(ctx)
    const db = clone('delete')
    migrate(db)
    psql(db, insert({ key_name: 'SAME', project_id: P1, is_default: true }) + insert({ key_name: 'SAME', project_id: P2 }))
    psql(db, `DELETE FROM projects WHERE id = '${P1}'; DELETE FROM projects WHERE id = '${P2}';`)
    expect(psql(db, `SELECT count(*), count(*) FILTER (WHERE is_default) FROM credentials WHERE key_name = 'SAME' AND tier = 'project' AND project_id IS NULL`)).toBe('2|1')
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

  it('042 drops the old uniqueness whatever it is called, and is a no-op where it is already gone', (ctx) => {
    needPg(ctx)
    const db = clone('drift')
    psql(db, `ALTER TABLE credentials RENAME CONSTRAINT credentials_key_name_key TO drifted_name;
      CREATE UNIQUE INDEX "Drifted Index" ON credentials (key_name);
      CREATE UNIQUE INDEX someones_partial ON credentials (key_name) WHERE notes = 'theirs';`)
    migrate(db)
    migrate(db)
    expect(psql(db, `SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes WHERE tablename = 'credentials' AND indexname IN ('drifted_name', 'Drifted Index', 'someones_partial')`)).toBe('someones_partial')
    psql(db, insert({ key_name: 'OLD_GLOBAL', project_id: P1 }))
    expect(psql(db, `SELECT count(*) FROM credentials WHERE key_name = 'OLD_GLOBAL'`)).toBe('2')
    expect(() => psql(db, insert({ key_name: 'OLD_GLOBAL', project_id: P2, is_default: true }))).toThrow('credentials_default_key_name_uidx')
  })

  it('the sandbox-only step leaves anon nothing, the server role everything, and is safe to repeat', (ctx) => {
    needPg(ctx)
    const db = clone('anon')
    migrate(db)
    // What Supabase grants beyond the tables the bootstrap covers, and a function open only through PUBLIC.
    psql(db, `GRANT ALL ON ALL ROUTINES IN SCHEMA public TO anon;
      CREATE FUNCTION public_only() RETURNS int LANGUAGE sql AS 'SELECT 1';`)
    const as = (role: string, sql: string) => psql(db, `SET ROLE ${role}; ${sql}`)
    expect(() => as('anon', 'SELECT count(*) FROM projects')).not.toThrow() // open before (only row security in the way)
    psql(db, ANON_LOCK_SQL)
    psql(db, ANON_LOCK_SQL)
    psql(db, `CREATE TABLE later (id serial); CREATE FUNCTION later_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';`)
    for (const sql of ['SELECT count(*) FROM projects', 'INSERT INTO later DEFAULT VALUES', 'SELECT later_fn()', 'SELECT public_only()']) {
      // Refused outright, or (with no use of the schema) not even found.
      expect(() => as('anon', sql)).toThrow(/42501|42P01|42883/)
    }
    expect(as('service_role', 'SELECT count(*) FROM projects')).toBe(psql(db, 'SELECT count(*) FROM projects'))
    expect(as('service_role', 'SELECT public_only() + later_fn()')).toBe('2')
    expect(as('service_role', `INSERT INTO later DEFAULT VALUES; SELECT count(*) FROM latest_credential_categories(ARRAY['OLD_GLOBAL'])`)).toBe('0')
    // A grant the step cannot see coming back must stop it: here through a role anon belongs to.
    try {
      psql(db, `CREATE ROLE ${READER_ROLE} NOLOGIN; GRANT ${READER_ROLE} TO anon; GRANT SELECT ON projects TO ${READER_ROLE};`)
      expect(() => psql(db, ANON_LOCK_SQL)).toThrow('anon can still reach')
    } finally {
      psql(db, `DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${READER_ROLE}') THEN
        DROP OWNED BY ${READER_ROLE}; DROP ROLE ${READER_ROLE}; END IF; END $$;`)
    }
  })
})
