import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

const state = vi.hoisted(() => {
  process.env.CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32) // made-up test key
  return {
    owner: true,
    tables: {} as Record<string, Row[]>,
    fail: {} as Record<string, { code?: string; message: string }>, // 'table.operation'
    writes: [] as string[],
    selects: [] as string[], // 'table:columns'
    filtered: [] as { columns: string; eq: Record<string, unknown> }[], // what each credentials read asked for
    oldRule: false, // the global UNIQUE (key_name) that stands until migration 042
    seq: 0,
    slow: false, // reads that were given a time limit do not answer in time
    beforeRpc: null as null | (() => void), // another writer getting in between the read and the write
  }
})

// A row version as the database writes it; every change gets a new one (the trigger of migration 041).
const stamp = () => `2026-02-01T00:00:00.${String(++state.seq).padStart(6, '0')}+00:00`

// The unique indexes of migration 040.
function uniqueViolation(rows: Row[]): boolean {
  const seen = new Set<string>()
  for (const r of rows) {
    const env = r.environment ?? ''
    const keys = [
      r.project_id ? `p|${r.project_id}|${r.key_name}|${env}` : null,
      r.tier === 'global' ? `g|${r.key_name}|${env}` : null,
      r.is_default ? `d|${r.key_name}` : null,
      state.oldRule ? `old|${r.key_name}` : null,
    ]
    for (const k of keys) {
      if (k === null) continue
      if (seen.has(k)) return true
      seen.add(k)
    }
  }
  return false
}

const duplicate = { code: '23505', message: 'duplicate key value violates unique constraint' }
const changed = { code: 'MC001', message: 'credential save refused' }

// The three functions of migration 041. Their real behaviour is tested in credentials-migration-pg.
async function rpc(name: string, args: Record<string, never>) {
  if (name === 'latest_credential_categories') {
    const data = new Map<unknown, Row>()
    const newest = [...(state.tables.credentials ?? [])].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
    for (const r of newest) {
      if ((args.p_names as string[]).includes(r.key_name as string) && r.category && !data.has(r.key_name)) data.set(r.key_name, r)
    }
    return { data: [...data.values()], error: state.fail['rpc.' + name] ?? null }
  }
  state.beforeRpc?.()
  if (state.fail['rpc.' + name]) return { data: null, error: state.fail['rpc.' + name] }
  state.writes.push('rpc.' + name)
  let next = state.tables.credentials.map(r => ({ ...r }))
  const current = (v: Row) => next.find(r => r.id === v.id && r.updated_at === v.updated_at)
  if (name === 'make_default_credential') {
    const target = current({ id: args.p_id, updated_at: args.p_updated_at })
    const now = next.find(r => r.key_name === target?.key_name && r.is_default)?.id ?? null
    if (!target || now !== args.p_default_id) return { data: null, error: changed }
    for (const r of next) {
      if (r.key_name === target.key_name && r.is_default !== (r === target)) Object.assign(r, { is_default: r === target, updated_at: stamp() })
    }
    state.tables.credentials = next
    const { id, key_name, project_id, environment } = target
    return { data: { id, key_name, project_id, environment }, error: null }
  } else {
    for (const c of args.p_checks as Row[]) if (!current(c)) return { data: null, error: changed }
    for (const u of args.p_updates as Row[]) {
      const row = current(u)
      if (!row) return { data: null, error: changed }
      Object.assign(row, { value: u.value, category: u.category, notes: u.notes, updated_at: stamp() })
    }
    next = [...next, ...(args.p_inserts as Row[]).map(r => ({ ...r, is_default: false, is_mcp_accessible: false, created_at: stamp(), updated_at: stamp() }))]
  }
  if (uniqueViolation(next)) return { data: null, error: duplicate }
  state.tables.credentials = next
  return { data: null, error: null }
}

function query(table: string) {
  let op = 'select'
  let payload: Row[] = []
  let patch: Row = {}
  let one = false
  let asked: { columns: string; eq: Record<string, unknown> } | undefined
  let range: [number, number] = [0, 999] // PostgREST returns at most 1000 rows
  let signal: AbortSignal | undefined
  const filters: ((r: Row) => boolean)[] = []
  const orders: [string, boolean][] = []

  function run() {
    if (signal && state.slow) return { data: null, error: { message: 'aborted' } }
    const fail = state.fail[`${table}.${op}`]
    if (fail) return { data: null, error: fail }
    const rows = (state.tables[table] ??= [])
    const matches = rows.filter(r => filters.every(f => f(r)))
    if (op === 'select') {
      const sorted = [...matches].sort((a, b) => {
        for (const [col, ascending] of orders) {
          const x = String(a[col]), y = String(b[col])
          if (x !== y) return (x < y ? -1 : 1) * (ascending ? 1 : -1)
        }
        return 0
      })
      const data = sorted.slice(range[0], range[1] + 1).map(r => ({ ...r }))
      return { data: one ? data[0] ?? null : data, error: null }
    }
    state.writes.push(`${table}.${op}`)
    let next = rows
    if (op === 'insert') next = [...rows, ...payload.map(r => ({ id: `row-${++state.seq}`, ...r }))]
    if (op === 'update') next = rows.map(r => (matches.includes(r) ? { ...r, ...patch, updated_at: stamp() } : r))
    if (op === 'delete') next = rows.filter(r => !matches.includes(r))
    if (table === 'credentials' && uniqueViolation(next)) return { data: null, error: duplicate }
    state.tables[table] = next
    return { data: one ? { id: `row-${state.seq}` } : matches.map(r => ({ ...r })), error: null }
  }

  const q = {
    select: (columns = '*') => { state.selects.push(`${table}:${columns}`); if (table === 'credentials') state.filtered.push(asked = { columns, eq: {} }); return q },
    insert: (r: Row | Row[]) => { op = 'insert'; payload = [r].flat(); return q },
    limit: (n: number) => { range = [0, n - 1]; return q },
    update: (p: Row) => { op = 'update'; patch = p; return q },
    delete: () => { op = 'delete'; return q },
    eq: (c: string, v: unknown) => { if (asked) asked.eq[c] = v; filters.push(r => r[c] === v); return q },
    or: (expr: string) => {
      const any = expr.split(',').map(part => part.split('.eq.'))
      filters.push(r => any.some(([c, v]) => String(r[c]) === v))
      return q
    },
    in: (c: string, v: unknown[]) => { filters.push(r => v.includes(r[c])); return q },
    not: (c: string) => { filters.push(r => r[c] !== null && r[c] !== undefined); return q },
    order: (c: string, o?: { ascending?: boolean }) => { orders.push([c, o?.ascending ?? true]); return q },
    range: (a: number, b: number) => { range = [a, b]; return q },
    single: () => { one = true; return q },
    abortSignal: (s: AbortSignal) => { signal = s; return q },
    maybeSingle: () => { one = true; return q },
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
  }
  return q
}

vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => ({ from: query, rpc }) }))
vi.mock('@/lib/owner', () => ({ requireOwner: async () => { if (!state.owner) throw new Error('Not authorized'); return { actor: 'owner', userId: 'u1' } } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/vault', () => ({ embedVaultItem: vi.fn(async () => null) }))

import { revalidatePath } from 'next/cache'
import { previewEnvImport, saveEnvImport, saveCredential } from '../app/(app)/vault/import-actions'
import { updateCredential, deleteCredential, makeDefaultCredential, revealCredential, createVaultItem, listCredentials } from '../app/(app)/vault/actions'
import { encrypt, decrypt } from '../lib/crypto'
import { MAX_ROWS, MAX_VALUE_BYTES, REQUEST_FAILED, settle } from '../lib/credential-rules'

const PROJECT = '11111111-1111-4111-8111-111111111111'
const PROJECT2 = '33333333-3333-4333-8333-333333333333'
const ROW_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ID = '44444444-4444-4444-8444-444444444444'
const CANARY = 'canary-value-7Q2'
const V0 = '2026-01-01T00:00:00.123456+00:00' // microseconds a JS Date would drop

const stored = (over: Row = {}): Row => ({
  id: ROW_ID, name: 'My API key', key_name: 'API_KEY', value: encrypt('old-value'), tier: 'project', project_id: PROJECT,
  is_default: true, is_mcp_accessible: true, notes: 'keep me', category: 'Other', environment: 'development',
  created_at: V0, updated_at: V0, ...over,
})
// `existing` true: the row the preview showed, at its first version.
const row = (key_name: string, value: unknown = 'v1', existing: boolean | { id: string; updated_at: string } = false) => ({
  key_name, value: value as string, category: 'Other' as const,
  stored: existing === true ? { id: ROW_ID, updated_at: V0 } : existing || null,
})
const V = { id: ROW_ID, updated_at: V0 }
const save = (rows: ReturnType<typeof row>[], project_id: string | null = PROJECT) =>
  saveEnvImport({ project_id, environment: 'development', rows })
const creds = () => state.tables.credentials
// A new project copy of a name with no default and no global row.
const unfoundNew = (key_name: string) => [{ key_name, answer: 'none', noDefault: true }]
const single = (over: Partial<Parameters<typeof saveCredential>[0]> = {}) => saveCredential({
  project_id: PROJECT, environment: 'development', key_name: 'API_KEY', value: 'new-value', category: null, notes: '', replace: null, ...over,
})
const log = () => state.tables.credential_access_log

beforeEach(() => {
  state.owner = true
  state.tables = { projects: [{ id: PROJECT }, { id: PROJECT2 }], credentials: [], credential_access_log: [] }
  state.fail = {}
  state.writes = []
  state.selects = []
  state.filtered = []
  state.oldRule = false
  state.beforeRpc = null
  state.slow = false
})

describe('owner gate', () => {
  it('refuses a non-owner on every credential action', async () => {
    state.owner = false
    const calls = [
      () => previewEnvImport({ project_id: null, environment: 'live', key_names: ['A'] }),
      () => save([row('A')]),
      () => single(),
      () => updateCredential(ROW_ID, V0, { notes: 'x' }),
      () => deleteCredential(ROW_ID, V0),
      () => makeDefaultCredential(ROW_ID, V0, null),
      () => listCredentials(),
      () => revealCredential(ROW_ID, V0),
      () => createVaultItem({ type: 'knowledge', title: 't', content: 'c' }),
    ]
    for (const call of calls) await expect(call()).rejects.toThrow('Not authorized')
    expect(state.writes).toEqual([])
  })
})

describe('validation', () => {
  it.each([
    ['no rows', { rows: [] }],
    ['rows not an array', { rows: 'x' }],
    ['a row that is not an object', { rows: [null] }],
    ['too many rows', { rows: Array.from({ length: MAX_ROWS + 1 }, (_, i) => row(`K${i}`)) }],
    ['a value over 64 KB', { rows: [row('A', 'x'.repeat(MAX_VALUE_BYTES + 1))] }],
    ['a total over the request limit', { rows: Array.from({ length: 20 }, (_, i) => row(`K${i}`, 'x'.repeat(60_000))) }],
    ['a value that is not text', { rows: [row('A', 42)] }],
    ['an empty value', { rows: [row('A', '')] }],
    ['the same name twice', { rows: [row('A'), row('A')] }],
    ['an unknown category', { rows: [{ ...row('A'), category: 'Nope' }] }],
    ['no preview status', { rows: [{ key_name: 'A', value: 'v', category: 'Other' }] }],
    ['a version that is not an id', { rows: [{ ...row('A'), stored: { id: 'x', updated_at: V0 } }] }],
    ['a version that is not a timestamp', { rows: [{ ...row('A'), stored: { id: ROW_ID, updated_at: 'yesterday' } }] }],
    ['no environment', { environment: undefined, rows: [row('A')] }],
    ['no project choice', { project_id: undefined, rows: [row('A')] }],
    ['a project that is not an id', { project_id: 'all', rows: [row('A')] }],
    ['a project that does not exist', { project_id: ROW_ID, rows: [row('A')] }],
  ])('refuses %s', async (_name, over) => {
    const result = await saveEnvImport({ project_id: PROJECT, environment: 'development', ...over } as never)
    expect(result.error).toBeTruthy()
    expect(state.writes).toEqual([])
  })

  it('saves nothing when one row is bad', async () => {
    const result = await save([row('GOOD'), row('BAD', '')])
    expect(result.error).toBe('BAD: the value is empty.')
    expect(creds()).toEqual([])
  })

  it('reports a bad key name by position, not by text', async () => {
    const result = await save([row('GOOD'), row(`${CANARY}/x==`)])
    expect(result.error).toBe('Row 2: the key name is not valid.')
    const preview = await previewEnvImport({ project_id: null, environment: 'live', key_names: [`${CANARY} x`] })
    expect(preview.error).toBe('Row 1: the key name is not valid.')
  })
})

describe('preview', () => {
  it('matches on project, name and environment', async () => {
    creds().push(
      stored(),
      stored({ id: 'a', key_name: 'OTHER_ENV', environment: 'live', is_default: false }),
      stored({ id: 'b', key_name: 'UNLABELED', environment: null, is_default: false }),
      stored({ id: 'c', key_name: 'ORPHAN', project_id: null, is_default: false }),
      stored({ id: 'd', key_name: 'ELSEWHERE', project_id: null, tier: 'global', is_default: false }),
    )
    const result = await previewEnvImport({
      project_id: PROJECT, environment: 'development',
      key_names: ['API_KEY', 'OTHER_ENV', 'UNLABELED', 'ORPHAN', 'ELSEWHERE'],
    })
    expect(result.rows?.map(r => [r.key_name, r.status, r.others])).toEqual([
      ['API_KEY', 'existing', []],
      ['OTHER_ENV', 'new', ['live']],
      ['UNLABELED', 'new', [null]],
      ['ORPHAN', 'new', []],
      ['ELSEWHERE', 'new', []],
    ])
    const global = await previewEnvImport({ project_id: null, environment: 'development', key_names: ['ELSEWHERE', 'API_KEY'] })
    expect(global.rows?.map(r => r.status)).toEqual(['existing', 'new'])
  })

  it('gives the version of an existing row exactly, and reads no value', async () => {
    creds().push(stored())
    const result = await previewEnvImport({ project_id: PROJECT, environment: 'development', key_names: ['API_KEY', 'NEW_ONE'] })
    expect(result.rows?.map(r => r.stored)).toEqual([V, null])
    expect(state.selects.filter(s => s.startsWith('credentials:') && /value|\*/.test(s))).toEqual([])
  })

  it('shows a stored row its own category, and the remembered one only to new rows', async () => {
    creds().push(
      stored({ category: 'Stripe' }),
      stored({ id: OTHER_ID, project_id: PROJECT2, is_default: false, category: 'Database', updated_at: '2026-06-01T00:00:00+00:00' }),
    )
    const category = async (project_id: string | null, environment: 'development' | 'live') =>
      (await previewEnvImport({ project_id, environment, key_names: ['API_KEY'] })).rows?.[0].category
    expect(await category(PROJECT, 'development')).toBe('Stripe')
    expect(await category(PROJECT, 'live')).toBe('Database')
    expect(await category(null, 'development')).toBe('Database')
    // So saving the same value again changes nothing.
    expect(await save([{ ...row('API_KEY', 'old-value', true), category: (await category(PROJECT, 'development'))! as 'Other' }]))
      .toEqual({ added: 0, updated: 0, unchanged: 1 })
  })

  it('suggests the newest saved category for a name', async () => {
    creds().push({ id: 'x0', key_name: 'AAA', category: 'Google', updated_at: '2026-05-01', tier: 'project', project_id: 'p0' })
    creds().push({ id: 'y', key_name: 'STRIPE_KEY', category: 'Database', updated_at: '2026-01-01', tier: 'project', project_id: 'q' })
    const result = await previewEnvImport({ project_id: null, environment: 'live', key_names: ['AAA', 'STRIPE_KEY', 'RESEND_API_KEY'] })
    expect(result.rows?.map(r => r.category)).toEqual(['Google', 'Database', 'Email/SMS'])
  })
})

describe('save', () => {
  it('adds, updates and counts unchanged, keeping the flags of updated rows', async () => {
    creds().push(stored(), stored({ id: OTHER_ID, key_name: 'SAME', value: encrypt('v1'), is_default: false }))
    const before = { ...creds()[1] }
    const result = await save([row('API_KEY', 'v2', true), row('SAME', 'v1', { id: OTHER_ID, updated_at: V0 }), row('NEW_KEY')])
    expect(result).toEqual({ added: 1, updated: 1, unchanged: 1, kept: unfoundNew('NEW_KEY') })

    const updated = creds().find(r => r.key_name === 'API_KEY')!
    expect(updated).toMatchObject({
      id: ROW_ID, name: 'My API key', tier: 'project', project_id: PROJECT, is_default: true, is_mcp_accessible: true,
      notes: 'keep me', environment: 'development', created_at: V0,
    })
    expect(updated.updated_at).not.toBe(V0)
    expect(decrypt(updated.value as string)).toBe('v2')
    expect(creds().find(r => r.key_name === 'SAME')).toEqual(before)

    const added = creds().find(r => r.key_name === 'NEW_KEY')!
    expect(added).toMatchObject({ tier: 'project', project_id: PROJECT, is_default: false, is_mcp_accessible: false, environment: 'development' })
    expect(log().map(l => [l.key_name, l.action, l.accessed_by, l.credential_id, l.project_id, l.environment])).toEqual([
      ['API_KEY', 'replace', 'owner:u1', ROW_ID, PROJECT, 'development'],
      ['NEW_KEY', 'import', 'owner:u1', added.id, PROJECT, 'development'],
    ])
  })

  it('stores a global key with no project', async () => {
    await save([row('G')], null)
    expect(creds()[0]).toMatchObject({ tier: 'global', project_id: null, is_default: false })
  })

  it('fails the whole save when a key appeared or vanished since the preview', async () => {
    creds().push(stored())
    for (const rows of [[row('NEW_KEY'), row('API_KEY')], [row('NEW_KEY'), row('GONE', 'v', true)]]) {
      expect((await save(rows)).error).toMatch(/Refresh the preview/)
    }
    expect(state.writes).toEqual([])
  })

  it('two tabs: a preview taken before another replace cannot overwrite it', async () => {
    creds().push(stored())
    expect(await save([row('API_KEY', 'tab-one', true)])).toMatchObject({ updated: 1 })
    expect((await save([row('API_KEY', 'tab-two', true), row('NEW_KEY')])).error).toMatch(/Refresh the preview/)
    expect(creds().map(r => [r.key_name, decrypt(r.value as string)])).toEqual([['API_KEY', 'tab-one']])
  })

  it('a key deleted after the preview is not brought back', async () => {
    creds().push(stored())
    await deleteCredential(ROW_ID, V0)
    expect((await save([row('API_KEY', 'v2', true)])).error).toMatch(/Refresh the preview/)
    expect(creds()).toEqual([])
  })

  it('refuses the whole batch when a row changes between the read and the write, unchanged rows included', async () => {
    for (const value of ['v2', 'old-value']) {
      state.tables.credentials = [stored()]
      state.beforeRpc = () => { creds()[0].updated_at = '2026-03-03T00:00:00+00:00' }
      expect((await save([row('NEW_KEY'), row('API_KEY', value, true)])).error).toMatch(/Refresh the preview/)
      expect(creds()).toHaveLength(1)
      expect(log()).toEqual([])
    }
  })

  it('reports a row that appeared between the read and the write as a stale preview', async () => {
    state.beforeRpc = () => { creds().push(stored({ key_name: 'A', is_default: false })) }
    expect((await save([row('A'), row('B')])).error).toMatch(/Refresh the preview/)
    expect(creds()).toHaveLength(1)
  })

  describe('while the old unique rule on key_name still stands (040 and 041 only)', () => {
    beforeEach(() => {
      state.oldRule = true
      creds().push(stored())
    })

    it('adds and replaces as usual', async () => {
      expect(await save([row('NEW_KEY'), row('API_KEY', 'v2', true)])).toEqual({ added: 1, updated: 1, unchanged: 0, kept: unfoundNew('NEW_KEY') })
    })

    it('refuses a second copy of a name cleanly, saves nothing and offers no replace', async () => {
      const bulk = await save([row('NEW_KEY'), row('API_KEY')], PROJECT2)
      expect(bulk.error).toMatch(/^API_KEY is already stored under another project or environment/)
      expect(bulk.error).not.toMatch(/Refresh/)
      const one = await single({ project_id: PROJECT2 })
      expect(one).toEqual({ error: bulk.error })
      expect(creds()).toHaveLength(1)
    })
  })

  it('does not claim nothing was saved when the database never answered', async () => {
    state.fail['rpc.save_credentials'] = { message: CANARY }
    expect((await save([row('A')])).error).toMatch(/not confirmed/)
    state.fail['rpc.save_credentials'] = { code: '57014', message: CANARY }
    expect((await save([row('A')])).error).toMatch(/Nothing was changed/)
  })

  it('a page refresh that fails after the write does not turn it into a failure', async () => {
    vi.mocked(revalidatePath).mockImplementation(() => { throw new Error('boom') })
    creds().push(stored())
    expect(await save([row('A')])).toMatchObject({ added: 1 })
    expect(await single({ key_name: 'B' })).toMatchObject({ result: 'added' })
    expect(await updateCredential(ROW_ID, V0, { notes: 'n' })).toEqual({})
    vi.mocked(revalidatePath).mockReset()
  })

  it('replaces a stored value it cannot decrypt', async () => {
    creds().push(stored({ value: 'not-ciphertext' }))
    expect(await save([row('API_KEY', 'v2', true), row('NEW_KEY')])).toEqual({ added: 1, updated: 1, unchanged: 0, kept: unfoundNew('NEW_KEY') })
  })

  it('a failed log entry is said, never a failure, and logged as fixed text', async () => {
    const logs: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => { logs.push(args) })
    state.fail['credential_access_log.insert'] = { message: CANARY }
    expect(await save([row('A')])).toEqual({ added: 1, updated: 0, unchanged: 0, logFailed: true, kept: unfoundNew('A') })
    expect(await single({ key_name: 'B' })).toEqual({ result: 'added', logFailed: true, kept: unfoundNew('B') })
    creds().push(stored())
    const note = (done: string) => ({ warning: `${done}, but the activity log entry could not be confirmed.` })
    expect(await revealCredential(ROW_ID, V0)).toEqual({ value: 'old-value', ...note('Shown') })
    expect(await makeDefaultCredential(ROW_ID, V0, ROW_ID)).toMatchObject(note('Default changed'))
    expect(await updateCredential(ROW_ID, creds().find(r => r.id === ROW_ID)!.updated_at as string, { notes: 'n' })).toEqual(note('Saved'))
    expect(await deleteCredential(ROW_ID, creds().find(r => r.id === ROW_ID)!.updated_at as string)).toMatchObject(note('Deleted'))
    spy.mockRestore()
    expect(new Set(logs.flat())).toEqual(new Set(['[credentials] activity log write failed']))
  })

  it('logs reveal, add, edit, make default and delete against the row', async () => {
    creds().push(stored({ is_default: false }))
    await revealCredential(ROW_ID, V0)
    await single({ key_name: 'B' })
    await updateCredential(ROW_ID, V0, { notes: 'n' })
    const version = () => creds().find(r => r.id === ROW_ID)!.updated_at as string
    await makeDefaultCredential(ROW_ID, version(), null)
    await deleteCredential(ROW_ID, version())
    expect(log().map(l => [l.action, l.accessed_by, l.key_name, l.credential_id === ROW_ID])).toEqual([
      ['reveal', 'owner:u1', 'API_KEY', true], ['add', 'owner:u1', 'B', false], ['edit', 'owner:u1', 'API_KEY', true],
      ['make_default', 'owner:u1', 'API_KEY', true], ['delete', 'owner:u1', 'API_KEY', true],
    ])
  })

  it('never puts a value or ciphertext in an error, a log call or the access log', async () => {
    const logs: unknown[] = []
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m =>
      vi.spyOn(console, m).mockImplementation((...args) => { logs.push(args) }))
    creds().push(stored({ value: encrypt(CANARY) }))
    const ciphertext = creds()[0].value as string
    const results: unknown[] = [
      await save([row('A', CANARY), row('B', '')]),
      await save([row('API_KEY', CANARY)]),
      await save([row('API_KEY', CANARY, true)]),
      await single({ value: CANARY }),
    ]
    state.fail['rpc.save_credentials'] = { code: 'XX000', message: `bad row ${CANARY} ${ciphertext}` }
    results.push(await save([row('A', CANARY)]), await single({ value: CANARY, key_name: 'C' }))
    state.fail = { 'credentials.select': { message: CANARY } }
    results.push(await save([row('A', CANARY)]), await previewEnvImport({ project_id: null, environment: 'live', key_names: ['A'] }))
    state.fail = { 'credentials.update': { message: CANARY }, 'credentials.delete': { message: CANARY } }
    const version = creds()[0].updated_at as string
    results.push(await updateCredential(ROW_ID, version, { value: CANARY }), await deleteCredential(ROW_ID, version))
    expect(results.slice(-2)).toEqual([{ error: expect.stringMatching(/not confirmed/) }, { error: expect.stringMatching(/not confirmed/) }])
    spies.forEach(s => s.mockRestore())

    const seen = JSON.stringify([results, logs, state.tables.credential_access_log])
    expect(seen).not.toContain(CANARY)
    expect(seen).not.toContain(ciphertext)
  })
})

describe('single add', () => {
  it('asks before replacing and only replaces when told to', async () => {
    creds().push(stored())
    expect(await single()).toEqual({ exists: V })
    expect(state.writes).toEqual([])
    expect(await single({ replace: V })).toMatchObject({ result: 'updated' })
    expect(decrypt(creds()[0].value as string)).toBe('new-value')
    expect(creds()[0]).toMatchObject({ notes: 'keep me', category: 'Other', is_mcp_accessible: true, is_default: true })
  })

  it('a confirmation that went stale is refused, and the next save asks again or adds', async () => {
    creds().push(stored({ updated_at: '2026-04-04T00:00:00+00:00' }))
    const stale = await single({ replace: V })
    expect(stale).toMatchObject({ stale: true })
    expect(stale.error).toMatch(/Press Save to check again/)
    expect(await single()).toEqual({ exists: { id: ROW_ID, updated_at: '2026-04-04T00:00:00+00:00' } })

    state.tables.credentials = []
    expect(await single({ replace: V })).toMatchObject({ stale: true })
    expect(creds()).toEqual([])
    expect(await single()).toMatchObject({ result: 'added' })
  })

  it('adds with agent access off and the suggested category', async () => {
    expect(await single({ key_name: 'STRIPE_KEY', notes: ' from Stripe ' })).toMatchObject({ result: 'added' })
    expect(creds()[0]).toMatchObject({ category: 'Stripe', notes: 'from Stripe', is_mcp_accessible: false, is_default: false })
  })

  it('stores exactly the string it is sent, ends included', async () => {
    await single({ value: ' line1\nline2\n' })
    expect(decrypt(creds()[0].value as string)).toBe(' line1\nline2\n')
  })

  it('refuses a value that is only spaces', async () => {
    expect((await single({ value: '  \n' })).error).toBeTruthy()
  })

  it('is the only way in: vault_items refuses new credentials', async () => {
    expect((await createVaultItem({ type: 'credential', title: 't', content: CANARY })).error).toBeTruthy()
    expect(state.writes).toEqual([])
  })
})

describe('editing a stored credential', () => {
  beforeEach(() => { creds().push(stored()) })

  it('stores exactly the string it is sent, and can clear the notes', async () => {
    expect(await updateCredential(ROW_ID, V0, { value: ' padded\nvalue ', notes: null, environment: null })).toEqual({ moved: [{ environment: 'development' }] })
    expect(decrypt(creds()[0].value as string)).toBe(' padded\nvalue ')
    expect(creds()[0]).toMatchObject({ notes: null, environment: null })
    expect(creds()[0].updated_at).not.toBe(V0)
  })

  it('refuses a new value that is only spaces', async () => {
    expect(await updateCredential(ROW_ID, V0, { value: ' \n ' })).toEqual({ error: 'The new value is empty.' })
    expect(decrypt(creds()[0].value as string)).toBe('old-value')
  })

  it('changes only value, notes, environment and agent access', async () => {
    await updateCredential(ROW_ID, V0, { notes: 'n', key_name: 'HIJACK', is_default: false, project_id: null } as never)
    expect(creds()[0]).toMatchObject({ key_name: 'API_KEY', is_default: true, is_mcp_accessible: true, project_id: PROJECT, notes: 'n' })
    await updateCredential(ROW_ID, creds()[0].updated_at as string, { is_mcp_accessible: false })
    expect(creds()[0].is_mcp_accessible).toBe(false)
    expect((await updateCredential(ROW_ID, creds()[0].updated_at as string, { is_mcp_accessible: 'yes' } as never)).error).toBeTruthy()
  })

  it('writes nothing for a key that changed or is gone since the form or row was opened', async () => {
    creds()[0].updated_at = '2026-04-04T00:00:00+00:00'
    expect((await updateCredential(ROW_ID, V0, { value: 'x' })).error).toMatch(/changed or is gone, so nothing was saved/)
    expect((await deleteCredential(ROW_ID, V0)).error).toMatch(/changed or is gone, so nothing was deleted/)
    expect((await makeDefaultCredential(ROW_ID, V0, ROW_ID)).error).toMatch(/changed or is gone/)
    expect(decrypt(creds()[0].value as string)).toBe('old-value')
    expect(log()).toEqual([])
  })

  it('moves the name-only default without touching agent access', async () => {
    creds().push(stored({ id: OTHER_ID, project_id: PROJECT2, is_default: false, is_mcp_accessible: false }))
    expect(await makeDefaultCredential(OTHER_ID, V0, ROW_ID)).toEqual({ now: { key_name: 'API_KEY', answer: 'this', noDefault: false, off: true } })
    expect(creds().map(r => [r.is_default, r.is_mcp_accessible])).toEqual([[false, true], [true, false]])
  })

  it('refuses to move the default when it is not the one the dialog named', async () => {
    creds().push(stored({ id: OTHER_ID, project_id: PROJECT2, is_default: false }))
    for (const named of [null, OTHER_ID]) {
      expect((await makeDefaultCredential(OTHER_ID, V0, named)).error).toMatch(/current default has changed/)
    }
    expect((await makeDefaultCredential(OTHER_ID, V0, 'not-an-id')).error).toBe('That key was not found.')
    expect(creds().map(r => r.is_default)).toEqual([true, false])
    expect(log()).toEqual([])
  })

  it('explains an environment clash in its own words', async () => {
    creds().push(stored({ id: OTHER_ID, environment: 'live', is_default: false }))
    expect(await updateCredential(ROW_ID, V0, { environment: 'live' })).toEqual({ error: 'A key with this name and environment is already stored there.' })
  })

  it('reveals only the version the row on screen shows', async () => {
    creds()[0].updated_at = '2026-04-04T00:00:00+00:00'
    const result = await revealCredential(ROW_ID, V0)
    expect(result).toEqual({ error: expect.stringMatching(/changed or is gone, so nothing was shown\. Reload/), stale: true })
    expect(log()).toEqual([])
  })

  it('logs a failed decryption as reveal_failed, never as a reveal', async () => {
    creds()[0].value = 'not-ciphertext'
    expect((await revealCredential(ROW_ID, V0)).error).toMatch(/Decryption failed/)
    expect(log().map(l => l.action)).toEqual(['reveal_failed'])
  })

  it('a label-only move of a test key to Live is saved only when confirmed', async () => {
    const value = 'sk_' + 'test_' + 'FAKE0000'
    creds()[0].value = encrypt(value)
    const warned = await updateCredential(ROW_ID, V0, { environment: 'live' })
    expect(warned).toEqual({ confirm: 'This is a Stripe test key, being saved as Live' })
    expect(await updateCredential(ROW_ID, V0, { environment: 'live' }, 'both')).toEqual(warned)
    expect(state.writes).toEqual([])
    expect(await updateCredential(ROW_ID, V0, { environment: 'live' }, 'live')).toEqual({ moved: [{ environment: 'development' }] })
    expect(creds()[0].environment).toBe('live')
    // Saving again with the label unchanged asks nothing.
    expect(await updateCredential(ROW_ID, creds()[0].updated_at as string, { environment: 'live', notes: 'n' })).toEqual({})
  })

  it('reads ciphertext only for the slot being saved', async () => {
    creds().push(stored({ id: OTHER_ID, environment: 'live', is_default: false, value: 'other-slot' }))
    await save([row('API_KEY', 'v2', true)])
    expect(state.filtered.filter(f => /value/.test(f.columns)).every(f => f.eq.environment === 'development')).toBe(true)
    expect(state.filtered.some(f => /value/.test(f.columns))).toBe(true)
  })

  it('the preview says who will be asked to choose an environment, only when that is so', async () => {
    creds().push(stored({ key_name: 'GLOBAL_NO_DEFAULT', tier: 'global', project_id: null, is_default: false }),
      stored({ id: OTHER_ID, key_name: 'GLOBAL', tier: 'global', project_id: null }))
    const choose = async (project_id: string | null, key_names: string[]) =>
      (await previewEnvImport({ project_id, environment: 'live', key_names })).rows?.map(r => r.choose)
    expect(await choose(null, ['GLOBAL_NO_DEFAULT', 'GLOBAL', 'BRAND_NEW'])).toEqual(['global_no_default', 'global', undefined])
    creds().push(stored({ id: 'p', key_name: 'MINE', is_default: false }))
    expect(await choose(PROJECT, ['MINE', 'GLOBAL'])).toEqual(['project', undefined])
  })

  const fromGlobal = { key_name: 'API_KEY', answer: 'other', noDefault: false, at: { project_id: null, tier: 'global', environment: null }, off: false }

  it('says where the default stays, before and after adding a copy, for a project target too', async () => {
    creds().splice(0, Infinity, stored({ id: OTHER_ID, tier: 'global', project_id: null, environment: null }))
    const unfound = { key_name: 'BRAND_NEW', answer: 'none', noDefault: true }
    const preview = await previewEnvImport({ project_id: PROJECT, environment: 'development', key_names: ['API_KEY', 'BRAND_NEW'] })
    expect(preview.rows?.map(r => r.standing)).toEqual([fromGlobal, unfound])
    expect(await save([row('API_KEY'), row('BRAND_NEW')])).toEqual({ added: 2, updated: 0, unchanged: 0, kept: [fromGlobal, unfound] })
    expect(await single({ environment: 'live' })).toEqual({ result: 'added', kept: [fromGlobal] })
  })

  it('says so for a changed value on a row that is not the default, however it was saved', async () => {
    const kept = [fromGlobal]
    const reset = () => creds().splice(0, Infinity,
      stored({ id: OTHER_ID, tier: 'global', project_id: null, environment: null }), stored({ is_default: false }))
    reset()
    expect((await previewEnvImport({ project_id: PROJECT, environment: 'development', key_names: ['API_KEY'] })).rows?.[0])
      .toMatchObject({ status: 'existing', standing: fromGlobal })
    expect(await save([row('API_KEY', 'another', true)])).toEqual({ added: 0, updated: 1, unchanged: 0, kept })
    reset()
    expect(await single({ replace: V })).toEqual({ result: 'updated', kept })
    reset()
    expect(await updateCredential(ROW_ID, V0, { value: 'another' })).toEqual({ kept })
    // Not for notes, label or access alone, nor for the default row itself.
    reset()
    expect(await updateCredential(ROW_ID, V0, { notes: 'n', is_mcp_accessible: false })).toEqual({})
    reset()
    expect(await single({ value: 'old-value', notes: 'n', replace: V })).toEqual({ result: 'updated' })
    reset()
    expect(await updateCredential(OTHER_ID, V0, { value: 'another' })).toEqual({})
  })

  it('knows the lone global row and the missing eBay default', async () => {
    const key_name = 'APIFY_API_TOKEN'
    const nothing = { key_name, answer: 'this', noDefault: true }
    const preview = await previewEnvImport({ project_id: null, environment: 'live', key_names: [key_name, 'PLAIN'] })
    expect(preview.rows?.map(r => r.standing)).toEqual([nothing, undefined])
    expect(await save([row(key_name), row('PLAIN')], null)).toMatchObject({ kept: [nothing] })
    const added = creds().find(r => r.key_name === key_name)!
    expect(await updateCredential(added.id as string, added.updated_at as string, { value: 'another' })).toEqual({ kept: [nothing] })
  })

  it('a slow or failed lookup after the save is reported as unchecked, never as a failed save or an old answer', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    creds().splice(0, Infinity, stored({ id: OTHER_ID, tier: 'global', project_id: null, environment: null }), stored({ is_default: false }))
    state.slow = true
    expect(await save([row('API_KEY', 'v2', true)])).toEqual({ added: 0, updated: 1, unchanged: 0, unchecked: true, logFailed: true })
    const version = () => creds().find(r => r.id === ROW_ID)!.updated_at as string
    expect(await updateCredential(ROW_ID, version(), { value: 'v3' })).toEqual({ unchecked: true, warning: 'Saved, but the activity log entry could not be confirmed.' })
    expect(await single({ replace: { id: ROW_ID, updated_at: version() } })).toEqual({ result: 'updated', unchecked: true, logFailed: true })
    expect(timeout).toHaveBeenCalledWith(5000)
    timeout.mockRestore()
  })

  // The edit form used to await the action with no catch: a rejection left "Saving…" and no message.
  it('turns a rejected action into a visible error', async () => {
    state.owner = false
    expect(await settle(() => updateCredential(ROW_ID, V0, { value: 'x' }))).toEqual({ error: REQUEST_FAILED })
  })

  it('lists past the 1000-row cap, with the default flag and no value', async () => {
    for (let i = 0; i < 1001; i++) creds().push(stored({ id: `n${i}`, key_name: `K${i}`, is_default: false }))
    const list = await listCredentials()
    expect(list).toHaveLength(1002)
    expect(list.filter(c => c.is_default)).toHaveLength(1)
    expect(state.selects.filter(s => /[ :]value/.test(s))).toEqual([])
  })
})

describe('what is said after a change, as the database has it', () => {
  const fallback = { project_id: null, tier: 'global', environment: 'development' }
  const global = (over: Row = {}) => stored({ id: OTHER_ID, tier: 'global', project_id: null, is_default: false, ...over })

  it('answers a delete with who has the name now, a row added since the page loaded included', async () => {
    creds().push(stored(), global({ is_mcp_accessible: false }))
    expect((await deleteCredential(ROW_ID, V0)).now).toEqual({ key_name: 'API_KEY', answer: 'other', noDefault: true, at: fallback, off: true })
    creds().splice(0, Infinity, stored())
    expect((await deleteCredential(ROW_ID, V0)).now).toEqual({ key_name: 'API_KEY', answer: 'none', noDefault: true })
  })

  it('says so when that cannot be asked, and the change still stands', async () => {
    creds().push(stored(), global({ is_default: false }))
    state.slow = true
    expect(await deleteCredential(ROW_ID, V0)).toMatchObject({ unchecked: true })
    expect(creds()).toHaveLength(1)
    expect(await makeDefaultCredential(OTHER_ID, V0, null)).toMatchObject({ unchecked: true })
    expect(creds()[0].is_default).toBe(true)
  })

  it('says where scoped requests go when a new label takes a row out of their way', async () => {
    creds().push(stored({ is_default: false }), global({ environment: 'both' }))
    expect(await updateCredential(ROW_ID, V0, { environment: 'live' })).toEqual({
      moved: [{ environment: 'development', at: { ...fallback, environment: 'both' }, off: false }],
    })
    // The label left as it is: nothing to say.
    expect(await updateCredential(ROW_ID, creds()[0].updated_at as string, { environment: 'live', notes: 'n' })).toEqual({})
  })

  it('asks before relabelling a value it cannot read', async () => {
    creds().push(stored({ value: 'not-ciphertext' }))
    expect(await updateCredential(ROW_ID, V0, { environment: 'live' })).toEqual({ confirm: 'Could not check the stored value' })
    expect(state.writes).toEqual([])
    expect(await updateCredential(ROW_ID, V0, { environment: 'live' }, 'live')).toMatchObject({ moved: [{ environment: 'development' }] })
  })

  it('reads the default and the global rows in one query', async () => {
    creds().push(stored())
    await previewEnvImport({ project_id: PROJECT, environment: 'development', key_names: ['API_KEY'] })
    expect(state.filtered.filter(f => /is_default/.test(f.columns))).toHaveLength(1)
  })

  it('has the database check the versions of a batch that changes nothing', async () => {
    creds().push(stored())
    state.beforeRpc = () => { creds()[0].updated_at = '2026-03-03T00:00:00+00:00' }
    expect((await save([row('API_KEY', 'old-value', true)])).error).toMatch(/Refresh the preview/)
    state.beforeRpc = null
    creds()[0].updated_at = V0
    expect(await save([row('API_KEY', 'old-value', true)])).toEqual({ added: 0, updated: 0, unchanged: 1 })
    expect(log()).toEqual([])
  })
})
