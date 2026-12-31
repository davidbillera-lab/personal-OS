// Credential lookup and capture through BOTH servers' real tool handlers: lib/mcp-tools.ts (in process) and
// mcp-server.mjs (child over stdio). Both talk to one small fake PostgREST on 127.0.0.1. All values are made up.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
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

type Row = Record<string, unknown>
const db = { credentials: [] as Row[], log: [] as Row[], inserts: 0, fail: false, logFail: false, logHang: false, oldRule: false, beforeValue: null as null | (() => void), valuesSent: 0, lookups: 0, noAnswer: false }
const WARNING = 'The activity log entry for this could not be confirmed as written.'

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
type Reply = { result: { content: { text: string }[]; isError?: boolean } }
const waiting = new Map<number, { done: (msg: Reply) => void; fail: (e: Error) => void }>()
let nextId = 0
let childDown = ''
let childErr = ''
const RPC_TIMEOUT_MS = 20_000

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
      if (db.fail) return send(500, { code: 'XX000', message: 'raw-internal-detail', details: 'raw-internal-detail' })
      if (table === 'credential_access_log') {
        if (db.logHang) return // never answers
        if (db.logFail) return send(500, { code: 'XX000', message: 'raw-internal-detail' })
        db.log.push(...[JSON.parse(body)].flat())
        return send(201)
      }
      if (table === 'make_default_credential') {
        const target = db.credentials.find(r => r.id === JSON.parse(body).p_id)!
        for (const r of db.credentials) if (r.key_name === target.key_name) r.is_default = r === target
        return send(204)
      }
      // capture_credential (migration 041); the real one is tested in credentials-migration-pg.
      if (table === 'capture_credential') {
        db.inserts++
        const { p_row, p_may_default } = JSON.parse(body)
        const named = db.credentials.filter(r => r.key_name === p_row.key_name)
        const is_default = p_may_default && !named.some(r => r.is_default) && !named.some(r => r.tier === 'global')
        const row = { id: randomUUID(), ...p_row, is_default, is_mcp_accessible: false }
        if (conflicts(row)) return send(409, { code: '23505', message: 'duplicate key value violates unique constraint' })
        db.credentials.push(row)
        if (db.noAnswer) return void req.socket.destroy() // committed, and the answer is lost
        const all = [...named, row] as Row[]
        const chosen = all.find(r => r.is_default)
        const global = all.filter(r => r.tier === 'global')
        const answer = chosen ? (chosen === row ? 'this' : 'default')
          : global.length > 1 ? 'ambiguous' : global.length ? (global[0] === row ? 'this' : 'global') : 'none'
        return send(200, { id: row.id, name: row.name, answer })
      }
      const filters = [...url.searchParams].filter(([k]) => k !== 'select' && k !== 'or')
      const either = url.searchParams.get('or')?.slice(1, -1).split(',').map(c => c.split('.eq.')) // (a.eq.x,b.eq.y)
      const columns = url.searchParams.get('select')!.split(',')
      const wantsValue = columns.includes('value')
      if (wantsValue) db.beforeValue?.()
      const matching = db.credentials.filter(r => filters.every(([k, v]) => `eq.${String(r[k])}` === v)
        && (!either || either.some(([k, v]) => String(r[k]) === v)))
      if (wantsValue) db.valuesSent += matching.length
      else db.lookups++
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
  child.stderr.on('data', c => { childErr = (childErr + c).slice(-2000) })
  const died = (why: string) => {
    childDown = `mcp-server.mjs ${why}: ${childErr.trim() || 'no output on stderr'}`
    for (const { fail } of waiting.values()) fail(new Error(childDown))
    waiting.clear()
  }
  child.stdin.on('error', e => died(`stopped taking input (${e.message})`))
  child.on('error', e => died(`could not be started (${e.message})`))
  child.on('exit', code => died(`exited with code ${code}`))
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line)
    waiting.get(msg.id)?.done(msg)
  })
}, 30_000)

afterAll(async () => {
  child?.kill()
  server?.closeAllConnections()
  await new Promise(done => server.close(done))
})

beforeEach(() => { Object.assign(db, { credentials: [], log: [], inserts: 0, fail: false, logFail: false, logHang: false, oldRule: false, beforeValue: null, valuesSent: 0, lookups: 0, noAnswer: false }) })

type Args = Record<string, string | undefined>
type Call = (tool: string, args: Args) => Promise<string>

const viaStdio: Call = (tool, args) => new Promise((resolve, reject) => {
  if (childDown) return reject(new Error(childDown))
  const id = ++nextId
  const timer = setTimeout(() => {
    waiting.delete(id)
    reject(new Error(`mcp-server.mjs did not answer ${tool}: ${childErr.trim() || 'no output on stderr'}`))
  }, RPC_TIMEOUT_MS)
  const settle = () => { clearTimeout(timer); waiting.delete(id) }
  waiting.set(id, {
    fail: (e) => { settle(); reject(e) },
    done: ({ result }) => {
      settle()
      const text = result.content[0].text
      if (result.isError) reject(new Error(text.replace(/^Error: /, '')))
      else resolve(text)
    },
  })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } }) + '\n')
})

const A = randomUUID()
const B = randomUUID()

function add(value: string, over: Row = {}) {
  const pid = (over.project_id ?? null) as string | null
  const row: Row = {
    id: randomUUID(), name: 'K', key_name: 'MY_KEY', value: encrypt(value), tier: pid ? 'project' : 'global',
    project_id: pid, environment: null, is_default: false, is_mcp_accessible: true, updated_at: '2026-01-01T00:00:00.000001+00:00', ...over,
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
    expect(await get()).toEqual({ key_name: 'MY_KEY', value: 'v', environment: null, warning: WARNING })
    expect(JSON.parse(await capture({ project_id: A })).warning).toBe(WARNING)
    expect(db.credentials).toHaveLength(2)
    expect(spy.mock.calls.flat().every(m => m === '[credentials] activity log write failed')).toBe(true)
    spy.mockRestore()
  })

  it('a value that cannot be decrypted is logged as a failed read, never as a read', async () => {
    add('v', { is_default: true, value: 'not-ciphertext' })
    expect(await fails()).toBe('Could not decrypt MY_KEY. Check the encryption key.')
    expect(db.log.map(l => l.action)).toEqual(['read_failed'])
  })

  it('a row changed between the choice and the value is chosen again, and a refused one never gives a value', async () => {
    const row = add('old', { is_default: true })
    let changes = 0
    db.beforeValue = () => {
      db.beforeValue = null
      Object.assign(row, { value: encrypt('new'), updated_at: `2026-01-02T00:00:00.00000${++changes}+00:00` })
    }
    expect((await get()).value).toBe('new')

    db.valuesSent = 0
    db.beforeValue = () => Object.assign(row, { is_mcp_accessible: false, updated_at: '2026-01-03T00:00:00+00:00' })
    expect(await fails()).toBe('Credential MY_KEY is not MCP-accessible')

    row.is_mcp_accessible = true
    db.beforeValue = () => { row.updated_at = `2026-01-04T00:00:00.${String(++changes).padStart(6, '0')}+00:00` }
    expect(await fails()).toBe('Credential MY_KEY changed while it was being read. Try again.')
    expect(db.valuesSent).toBe(0)
  })

  it('capture never makes an eBay comps name the default, and says the owner must choose', async () => {
    for (const name of ['apify api token', 'EBAY_COMPS_SERVICE_TOKEN']) {
      const answer = JSON.parse(await call('mc_capture_credential', { name, value: 'x', project_id: A }))
      expect(answer.note).toMatch(/not made the default\. eBay comps will not use it until the owner chooses Make default/)
    }
    expect(db.credentials.map(r => r.is_default)).toEqual([false, false])
  })

  it('capture says when name-only requests keep the stored default, and only then', async () => {
    const capture = async (name: string, project_id: string) => JSON.parse(await call('mc_capture_credential', { name, value: 'x', project_id })).note
    expect(await capture('NEW_KEY', A)).toBeUndefined()
    db.credentials.push({ ...db.credentials[0], id: 'other', project_id: 'elsewhere', is_default: true })
    expect(await capture('NEW_KEY', B)).toMatch(/requests by key name only still go to the stored default, not this copy/)
  })

  it('chooses from one query, which never returns another project\'s non-default row', async () => {
    add('b-only', { project_id: B })
    add('global', { environment: 'live' })
    add('default', { project_id: B, environment: 'development', is_default: true })
    for (const [args, value] of [[{}, 'default'], [{ project_id: A }, 'global'], [{ environment: 'live' }, 'global']] as const) {
      db.lookups = 0
      expect((await get(args)).value).toBe(value)
      expect(db.lookups).toBe(1)
    }
  })

  it('capture says when name-only requests go to a global copy, or are refused', async () => {
    const note = async (args: Args) => JSON.parse(await call('mc_capture_credential', { name: 'my key', value: 'x', ...args })).note
    add('global-dev', { environment: 'development' })
    expect(await note({ project_id: A })).toMatch(/still go to the stored global copy, not this one\. Pass project_id/)
    expect(await note({ environment: 'live' })).toMatch(/refused: there are several global copies\. Pass environment/)
    expect(await note({ project_id: B })).toMatch(/several global copies/)
  })

  it('a capture that got no answer is said to be possibly stored, not refused', async () => {
    db.noAnswer = true
    await expect(call('mc_capture_credential', { name: 'my key', value: 'x' })).rejects.toThrow(
      'No answer from the database for MY_KEY: it might have been stored. Check the Vault before trying again.')
    expect(db.log).toHaveLength(0)
  })

  it('vault writes refuse the credential type', async () => {
    await expect(call('mc_write_vault', { title: 't', content: 'c', type: 'credential' })).rejects.toThrow('Store credentials with mc_capture_credential.')
    expect(db.inserts).toBe(0)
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

  it('a log write that never answers is given up on after 5 seconds, and said to be unconfirmed', async () => {
    add('v', { is_default: true })
    db.logHang = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await get()).toEqual({ key_name: 'MY_KEY', value: 'v', environment: null, warning: WARNING })
    spy.mockRestore()
  }, 15_000)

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
