// Credential lookup and capture through BOTH servers' real tool handlers: lib/mcp-tools.ts (in process) and
// mcp-server.mjs (child over stdio). Both talk to one small fake PostgREST on 127.0.0.1. All values are made up.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const throwaway = Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  process.env.CREDENTIAL_ENCRYPTION_KEY = throwaway
  return { throwaway, url: '' }
})

vi.mock('@/lib/supabase', async () => {
  const { createClient } = await import('@supabase/supabase-js')
  return { createAdminSupabaseClient: () => createClient(h.url, 'dummy-key'), createServerSupabaseClient: vi.fn() }
})

import { decrypt, encrypt } from '@/lib/crypto'
import { callTool } from '@/lib/mcp-tools'
import { planSeed } from '../scripts/lib/credential-default.mjs'

type Row = Record<string, unknown>
const db = { credentials: [] as Row[], log: [] as Row[], inserts: 0, fail: false, logFail: false, logDrop: false, hideDefaultOnce: false, oldRule: false }

function conflicts(row: Row) {
  const env = (r: Row) => r.environment ?? ''
  return db.credentials.some(o =>
    (row.project_id && o.project_id === row.project_id && o.key_name === row.key_name && env(o) === env(row)) ||
    (row.tier === 'global' && o.tier === 'global' && o.key_name === row.key_name && env(o) === env(row)) ||
    (row.is_default && o.is_default && o.key_name === row.key_name) ||
    (db.oldRule && o.key_name === row.key_name))
}

let server: Server
let child: ChildProcessWithoutNullStreams
const waiting = new Map<number, (msg: { result: { content: { text: string }[]; isError?: boolean } }) => void>()
let nextId = 0
const pending = new Map<number, (e: Error) => void>()
let childDown = ''

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const url = new URL(req.url!, 'http://fake')
      const table = url.pathname.split('/').pop()
      const send = (status: number, data?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(data === undefined ? '' : JSON.stringify(data))
      }
      const single = String(req.headers.accept).includes('vnd.pgrst.object')
      if (db.fail) return send(500, { code: 'XX000', message: 'raw-internal-detail', details: 'raw-internal-detail' })
      if (table === 'credential_access_log') {
        if (db.logDrop) return void req.socket.destroy()
        if (db.logFail) return send(500, { code: 'XX000', message: 'raw-internal-detail' })
        db.log.push(...[JSON.parse(body)].flat())
        return send(201)
      }
      if (table === 'make_default_credential') {
        const target = db.credentials.find(r => r.id === JSON.parse(body).p_id)!
        for (const r of db.credentials) if (r.key_name === target.key_name) r.is_default = r === target
        return send(204)
      }
      if (req.method === 'POST') {
        db.inserts++
        const row = { id: randomUUID(), ...JSON.parse(body) }
        if (conflicts(row)) return send(409, { code: '23505', message: 'duplicate key value violates unique constraint' })
        db.credentials.push(row)
        return send(201, single ? { id: row.id, name: row.name } : [row])
      }
      const filters = [...url.searchParams].filter(([k]) => k !== 'select')
      // The first question capture asks: is there a default for this name?
      if (db.hideDefaultOnce && url.searchParams.get('select') === 'environment') { db.hideDefaultOnce = false; return send(200, []) }
      const columns = url.searchParams.get('select')!.split(',')
      const matching = db.credentials.filter(r => filters.every(([k, v]) => `eq.${String(r[k])}` === v))
      if (req.method === 'PATCH') for (const r of matching) Object.assign(r, JSON.parse(body))
      send(200, matching
        .slice(0, 1000) // PostgREST's row cap
        .map(r => Object.fromEntries(columns.map(c => [c, r[c]]))))
    })
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  h.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  // Explicit minimal environment: nothing from this shell reaches the child.
  child = spawn(process.execPath, [join(__dirname, '..', 'mcp-server.mjs')], {
    env: {
      SystemRoot: process.env.SystemRoot,
      NEXT_PUBLIC_SUPABASE_URL: h.url,
      SUPABASE_SERVICE_ROLE_KEY: 'dummy-key',
      CREDENTIAL_ENCRYPTION_KEY: h.throwaway,
    } as unknown as NodeJS.ProcessEnv,
    windowsHide: true,
  })
  // A server that cannot start is reported as that, with its cause, not as a timeout.
  let stderr = ''
  child.stderr.on('data', c => { stderr = (stderr + c).slice(-2000) })
  const died = (why: string) => {
    childDown = `mcp-server.mjs ${why}: ${stderr.trim() || 'no output on stderr'}`
    for (const fail of pending.values()) fail(new Error(childDown))
    pending.clear()
  }
  child.on('error', e => died(`could not be started (${e.message})`))
  child.on('exit', code => died(`exited with code ${code}`))
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line)
    waiting.get(msg.id)?.(msg)
  })
}, 30_000)

afterAll(async () => {
  child?.kill()
  server?.closeAllConnections()
  await new Promise(done => server.close(done))
})

beforeEach(() => { Object.assign(db, { credentials: [], log: [], inserts: 0, fail: false, logFail: false, logDrop: false, hideDefaultOnce: false, oldRule: false }) })

type Args = Record<string, string | undefined>
type Call = (tool: string, args: Args) => Promise<string>

const viaStdio: Call = (tool, args) => new Promise((resolve, reject) => {
  if (childDown) return reject(new Error(childDown))
  const id = ++nextId
  pending.set(id, reject)
  waiting.set(id, ({ result }) => {
    waiting.delete(id)
    pending.delete(id)
    const text = result.content[0].text
    if (result.isError) reject(new Error(text.replace(/^Error: /, '')))
    else resolve(text)
  })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } }) + '\n')
})

const A = randomUUID()
const B = randomUUID()

function add(value: string, over: Row = {}) {
  const pid = (over.project_id ?? null) as string | null
  const row: Row = {
    id: randomUUID(), name: 'K', key_name: 'MY_KEY', value: encrypt(value), tier: pid ? 'project' : 'global',
    project_id: pid, environment: null, is_default: false, is_mcp_accessible: true, ...over,
  }
  db.credentials.push(row)
  return row
}

const servers: [string, Call, string][] = [
  ['lib/mcp-tools.ts', (t, a) => callTool(t, a, 'key:test-client'), 'key:test-client'],
  ['mcp-server.mjs', viaStdio, 'mcp-stdio'],
]

describe.each(servers)('%s', (_label, call, actor) => {
  const get = async (args: Args = {}) => JSON.parse(await call('mc_get_credential', { key_name: 'MY_KEY', ...args }))
  const fails = async (args: Args = {}) => {
    try { await get(args) } catch (e) { return (e as Error).message }
    throw new Error('expected the lookup to fail')
  }

  it('name only returns the default row, unchanged after other projects add the same name', async () => {
    add('original', { is_default: true })
    const before = await get()
    expect(before).toEqual({ key_name: 'MY_KEY', value: 'original', environment: null })
    add('a-dev', { project_id: A, environment: 'development' })
    add('b-live', { project_id: B, environment: 'live' })
    add('global-live', { environment: 'live' })
    expect(await get()).toEqual(before)
    expect(await get({ project_id: '', environment: '' })).toEqual(before)
    expect(db.log.map(l => [l.key_name, l.action, l.accessed_by, l.claimed_name])).toEqual(Array(3).fill(['MY_KEY', 'read', actor, null]))
  })

  it('name only takes the default whatever its tier, else the global rows', async () => {
    const project = add('project-default', { project_id: A, is_default: true })
    expect((await get()).value).toBe('project-default')
    project.is_default = false
    expect(await fails()).toMatch(/^Credential not found: MY_KEY/)
    add('global')
    expect((await get()).value).toBe('global')
  })

  it('project_id: that project, else global, else not found; never another project or an orphan', async () => {
    add('b-only', { project_id: B, is_default: true })
    add('orphan', { tier: 'project', environment: 'both' })
    const message = await fails({ project_id: A })
    expect(message).toMatch(/^Credential not found: MY_KEY/)
    expect(message).not.toContain(B)
    add('global')
    expect((await get({ project_id: A })).value).toBe('global')
    add('a-own', { project_id: A })
    expect((await get({ project_id: A })).value).toBe('a-own')
    expect((await get({ project_id: A.toUpperCase() })).value).toBe('a-own')
  })

  it('several project rows and no environment is an error, not a guess or a global fallback', async () => {
    add('global')
    add('a-dev', { project_id: A, environment: 'development' })
    add('a-live', { project_id: A, environment: 'live' })
    expect(await fails({ project_id: A })).toContain('(development, live)')
    expect(db.log).toHaveLength(0)
  })

  it.each([['live', 'development'], ['development', 'live']])('asking for %s never returns %s or an unlabeled row', async (wanted, other) => {
    add('default', { is_default: true })
    add('a-other', { project_id: A, environment: other })
    const message = await fails({ project_id: A, environment: wanted })
    expect(message).toContain(`No ${wanted} value for MY_KEY`)
    expect(message).toContain(`Stored there: ${[other, 'unlabeled'].sort().join(', ')}`)
  })

  it('asking for an environment when only unlabeled exists fails and says unlabeled', async () => {
    add('default', { is_default: true })
    expect(await fails({ environment: 'live' })).toContain('Stored there: unlabeled')
  })

  it('both satisfies either environment, and the exact row wins over it', async () => {
    add('a-both', { project_id: A, environment: 'both' })
    expect(await get({ project_id: A, environment: 'live' })).toMatchObject({ value: 'a-both', environment: 'both' })
    expect(await get({ project_id: A, environment: 'development' })).toMatchObject({ value: 'a-both' })
    add('a-live', { project_id: A, environment: 'live' })
    expect((await get({ project_id: A, environment: 'live' })).value).toBe('a-live')
    add('global-both', { environment: 'both' })
    expect((await get({ environment: 'development' })).value).toBe('global-both')
  })

  it('moves to the global rows only when the project has no exact or both row; environment alone is global only', async () => {
    add('a-dev', { project_id: A, environment: 'development', is_default: true })
    add('global-live', { environment: 'live' })
    expect((await get({ project_id: A, environment: 'live' })).value).toBe('global-live')
    expect((await get({ environment: 'live' })).value).toBe('global-live')
    expect(await fails({ environment: 'development' })).toContain('No development value for MY_KEY in global')
  })

  it('refuses a blocked or null-access row without trying another', async () => {
    add('global-open')
    const row = add('a-blocked', { project_id: A, is_mcp_accessible: false })
    expect(await fails({ project_id: A })).toBe('Credential MY_KEY is not MCP-accessible')
    row.is_mcp_accessible = null
    expect(await fails({ project_id: A })).toBe('Credential MY_KEY is not MCP-accessible')
    expect(db.log).toHaveLength(0)
  })

  it('a database failure is not "not found" and leaks no database text', async () => {
    db.fail = true
    const message = await fails()
    expect(message).toBe('Credential lookup failed for MY_KEY: database error')
  })

  it('rejects a bad environment or project_id cleanly', async () => {
    add('default', { is_default: true })
    expect(await fails({ environment: 'both' })).toBe('environment must be one of: development, live')
    expect(await fails({ environment: 'preview' })).toBe('environment must be one of: development, live')
    expect(await fails({ project_id: 'nope' })).toBe('project_id must be a project UUID')
  })

  it('logs which row was read, the authenticated actor apart from the claimed name, and no value', async () => {
    const row = add('canary-secret', { project_id: A, environment: 'live' })
    await get({ project_id: A, environment: 'live', agent_name: 'i-am-the-owner' })
    expect(db.log).toEqual([{
      key_name: 'MY_KEY', action: 'read', accessed_by: actor, claimed_name: 'i-am-the-owner',
      credential_id: row.id, project_id: A, environment: 'live',
    }])
    expect(JSON.stringify(db.log)).not.toContain('canary-secret')
    expect(JSON.stringify(db.log)).not.toContain(row.value as string)
  })

  it('a failed log entry does not fail the read or the capture, and is logged as fixed text', async () => {
    add('v', { is_default: true })
    db.logFail = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await get()).value).toBe('v')
    await capture({ project_id: A })
    expect(db.credentials).toHaveLength(2)
    expect(spy.mock.calls.flat().every(m => m === '[credentials] activity log write failed')).toBe(true)
    spy.mockRestore()
  })

  it('answers with more than 1000 rows of one name, past the row cap', async () => {
    for (let i = 0; i < 1100; i++) add('other', { project_id: randomUUID() })
    add('the-default', { project_id: B, is_default: true })
    add('a-own', { project_id: A, environment: 'live' })
    add('global', { environment: 'development' })
    expect((await get()).value).toBe('the-default')
    expect((await get({ project_id: A })).value).toBe('a-own')
    expect((await get({ project_id: A, environment: 'development' })).value).toBe('global')
    expect((await get({ environment: 'development' })).value).toBe('global')
    await call('mc_capture_credential', { name: 'my key', value: 'x', project_id: randomUUID() })
    expect(db.credentials.at(-1)!.is_default).toBe(false)
    expect(db.inserts).toBe(1)
  }, 60_000)

  it('capture while the old unique rule stands: a second copy is refused in plain words', async () => {
    db.oldRule = true
    await call('mc_capture_credential', { name: 'my key', value: 'x', project_id: A })
    await expect(call('mc_capture_credential', { name: 'my key', value: 'y', project_id: B })).rejects.toThrow('MY_KEY is already stored under another project or environment')
    await expect(call('mc_capture_credential', { name: 'my key', value: 'y', project_id: A })).rejects.toThrow('already stored for this project and environment (unlabeled)')
    expect(db.credentials).toHaveLength(1)
  })

  const capture = (args: Args = {}) => call('mc_capture_credential', { name: 'my key', value: 'captured', ...args })

  it('capture: first of a name is the default, later ones are not, all with agent access off', async () => {
    await capture({ project_id: A, environment: 'live' })
    await capture({ project_id: B })
    expect(db.credentials.map(r => [r.key_name, r.tier, r.environment, r.is_default, r.is_mcp_accessible])).toEqual([
      ['MY_KEY', 'project', 'live', true, false],
      ['MY_KEY', 'project', null, false, false],
    ])
    expect(decrypt(db.credentials[0].value as string)).toBe('captured')
    expect(db.log.map(l => [l.action, l.accessed_by, l.credential_id, l.project_id, l.environment])).toEqual(
      db.credentials.map(r => ['capture', actor, r.id, r.project_id, r.environment]),
    )
  })

  it('capture: does not take over a name that a global row already answers', async () => {
    add('imported global')
    await capture({ project_id: A })
    expect(db.credentials[1].is_default).toBe(false)
    expect(await get()).toMatchObject({ value: 'imported global' })
  })

  it('capture: losing the race for the default retries once as non-default', async () => {
    add('default', { is_default: true, project_id: B })
    db.hideDefaultOnce = true
    await capture({ project_id: A })
    expect(db.inserts).toBe(2)
    expect(db.credentials[1].is_default).toBe(false)
  })

  it('capture: the same project, name and environment twice says it is already stored', async () => {
    await capture({ project_id: A, environment: 'both' })
    await expect(capture({ project_id: A, environment: 'both' })).rejects.toThrow('MY_KEY is already stored for this project and environment (both)')
    await capture()
    await expect(capture()).rejects.toThrow('already stored for this global scope and environment (unlabeled)')
    expect(db.credentials).toHaveLength(2)
  })

  it('capture: a name or size the vault page would refuse writes nothing and is not quoted back', async () => {
    for (const bad of ['my-key', '1KEY', 'Key (prod)', 'Qk9'.repeat(14)]) {
      const message = await call('mc_capture_credential', { name: bad, value: 'v' }).then(() => '', (e: Error) => e.message)
      expect(message).toMatch(/^name may use only letters, numbers, underscores and spaces/)
      expect(message).not.toContain(bad)
    }
    await expect(capture({ value: 'x'.repeat(64 * 1024 + 1) })).rejects.toThrow('Could not store MY_KEY: the value is larger than 64 KB')
    expect(db.inserts).toBe(0)
  })

  it('capture: bad input writes nothing, and a database failure shows our own text', async () => {
    await expect(capture({ environment: 'preview' })).rejects.toThrow('environment must be one of: development, live, both')
    await expect(capture({ project_id: 'nope' })).rejects.toThrow('project_id must be a project UUID')
    expect(db.inserts).toBe(0)
    db.fail = true
    await expect(capture()).rejects.toThrow(/^Could not store MY_KEY: database error$/)
  })
})

describe('what a seed entry does', () => {
  const X = randomUUID()
  const Y = randomUUID()
  const at = (id: string, project_id: string | null, is_default = false, tier = project_id ? 'project' : 'global') => ({ id, tier, project_id, is_default })
  const forX = { tier: 'project', project_id: X }
  const forY = { tier: 'project', project_id: Y }
  const global = { tier: 'global', project_id: null }
  const unowned = { tier: 'project', project_id: null }
  const update = (row: object, makeDefault = false) => ({ action: 'update', row, makeDefault })
  const added = (makeDefault: boolean) => ({ action: 'add', makeDefault })
  const x = at('x', X, true)
  const y = at('y', Y)
  const g = at('g', null)
  const o = at('o', null, true, 'project')

  it.each([
    ['a new name', [], forX, added(true)],
    ['a new global name', [], global, added(true)],
    ['its own default', [x, y], forX, update(x)],
    ['its own default, project id in capitals', [x], { ...forX, project_id: X.toUpperCase() }, update(x)],
    ["Y's row while X holds the default", [x, y], forY, update(y)],
    ['Y with no row while X holds the default', [x], forY, added(false)],
    ['global with no row while X holds the default', [x], global, added(false)],
    ['X with no row while global holds the default', [at('g', null, true)], forX, added(false)],
    ['its only row, no default anywhere', [y], forY, update(y, true)],
    ['its row while a global one answers the name', [g, y], forY, update(y)],
    ['the global row, which already answers', [g, y], global, update(g, true)],
    ['no own row, others without a default', [y], forX, added(true)],
    ['no own row while a global one answers', [g], forX, added(false)],
    ['two own rows, neither the default', [at('a', X), at('b', X)], forX, { action: 'ambiguous' }],
    ['two own rows while another holds the default', [at('g', null, true), at('a', X), at('b', X)], forX, { action: 'ambiguous' }],
    ['an unowned entry when the key now belongs to a project', [x], unowned, { action: 'ambiguous' }],
    ['an unowned entry and its unowned row', [o], unowned, update(o)],
  ])('%s', (_name, rows, cred, expected) => {
    expect(planSeed(rows, cred)).toEqual(expected)
  })
})

describe('the seed script', () => {
  const X = randomUUID()
  const Y = randomUUID()
  const entry = (over: Row) => ({ name: 'K', key_name: 'MY_KEY', value: 'seeded', tier: 'project', is_mcp_accessible: false, ...over })

  // Runs the real script against the fake server, with made-up entries in a temporary file.
  async function seed(credentials: Row[]) {
    const dir = mkdtempSync(join(tmpdir(), 'mc-seed-'))
    const file = join(dir, 'made-up-entries.json')
    writeFileSync(file, JSON.stringify({ ENCRYPTION_KEY: h.throwaway, SUPABASE_URL: h.url, SERVICE_ROLE_KEY: 'dummy-key', credentials }))
    const run = spawn(process.execPath, [join(__dirname, '..', 'scripts', 'seed-vault.mjs')], {
      env: { SystemRoot: process.env.SystemRoot, SEED_VAULT_SECRETS_FILE: file } as unknown as NodeJS.ProcessEnv,
      windowsHide: true,
    })
    let out = ''
    run.stdout.on('data', c => { out += c })
    run.stderr.on('data', c => { out += c })
    const code = await new Promise(done => run.on('close', done))
    rmSync(dir, { recursive: true, force: true })
    return { code, out }
  }

  it('adds for Y beside X, then replaces Y only; X is never changed or moved', async () => {
    const x = add('x-value', { project_id: X, is_default: true })
    const before = { ...x }
    for (const value of ['y-first', 'y-second']) expect((await seed([entry({ project_id: Y, value })])).code).toBe(0)
    expect(db.credentials[0]).toEqual(before)
    expect(db.credentials.map(r => [r.project_id, r.is_default, decrypt(r.value as string)])).toEqual([[X, true, 'x-value'], [Y, false, 'y-second']])
  })

  it('a dropped connection on the log neither stops the run nor counts as a failed save', async () => {
    db.logDrop = true
    const { code, out } = await seed([entry({ project_id: X }), entry({ project_id: X, key_name: 'SECOND' })])
    expect(code).toBe(0)
    expect(out).toContain('activity log write failed')
    expect(out).toContain('2 inserted/updated, 0 failed')
    expect(db.credentials).toHaveLength(2)
  })

  it('a failed entry makes it exit non-zero, after the rest, naming no value', async () => {
    const { code, out } = await seed([
      entry({ project_id: X, key_name: 'bad-name' }),
      entry({ project_id: X, key_name: 'TOO_BIG', value: 'canary'.repeat(12_000) }),
      entry({ project_id: X, key_name: 'NOT_TEXT', value: 7 }),
      entry({ project_id: X }),
    ])
    expect(code).toBe(1)
    expect(out).toContain('1 inserted/updated, 3 failed')
    expect(out).not.toContain('canary')
    expect(db.credentials.map(r => r.key_name)).toEqual(['MY_KEY'])
  })
})
