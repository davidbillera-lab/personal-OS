import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

const state = vi.hoisted(() => {
  process.env.CREDENTIAL_ENCRYPTION_KEY = 'ab'.repeat(32) // made-up test key
  return {
    owner: true,
    tables: {} as Record<string, Row[]>,
    fail: {} as Record<string, { code?: string; message: string }>, // 'table.operation'
    writes: [] as string[],
    seq: 0,
  }
})

// The unique indexes of migration 040.
function uniqueViolation(rows: Row[]): boolean {
  const seen = new Set<string>()
  for (const r of rows) {
    const env = r.environment ?? ''
    const keys = [
      r.project_id ? `p|${r.project_id}|${r.key_name}|${env}` : null,
      r.tier === 'global' ? `g|${r.key_name}|${env}` : null,
      r.is_default ? `d|${r.key_name}` : null,
    ]
    for (const k of keys) {
      if (k === null) continue
      if (seen.has(k)) return true
      seen.add(k)
    }
  }
  return false
}

function query(table: string) {
  let op = 'select'
  let payload: Row[] = []
  let patch: Row = {}
  let one = false
  let range: [number, number] = [0, 999] // PostgREST returns at most 1000 rows
  const filters: ((r: Row) => boolean)[] = []
  const orders: [string, boolean][] = []

  function run() {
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
    if (op === 'upsert') {
      const byId = new Map(rows.map(r => [r.id, r]))
      for (const r of payload) byId.set(r.id, { ...byId.get(r.id), ...r })
      next = [...byId.values()]
    }
    if (op === 'update') next = rows.map(r => (matches.includes(r) ? { ...r, ...patch } : r))
    if (op === 'delete') next = rows.filter(r => !matches.includes(r))
    if (table === 'credentials' && uniqueViolation(next)) {
      return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } }
    }
    state.tables[table] = next
    return { data: one ? { id: `row-${state.seq}` } : matches.map(r => ({ id: r.id })), error: null }
  }

  const q = {
    select: () => q,
    insert: (r: Row | Row[]) => { op = 'insert'; payload = [r].flat(); return q },
    upsert: (r: Row[]) => { op = 'upsert'; payload = r; return q },
    update: (p: Row) => { op = 'update'; patch = p; return q },
    delete: () => { op = 'delete'; return q },
    eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return q },
    in: (c: string, v: unknown[]) => { filters.push(r => v.includes(r[c])); return q },
    not: (c: string) => { filters.push(r => r[c] !== null && r[c] !== undefined); return q },
    order: (c: string, o?: { ascending?: boolean }) => { orders.push([c, o?.ascending ?? true]); return q },
    range: (a: number, b: number) => { range = [a, b]; return q },
    single: () => { one = true; return q },
    maybeSingle: () => { one = true; return q },
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
  }
  return q
}

vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => ({ from: query }) }))
vi.mock('@/lib/owner', () => ({ requireOwner: async () => { if (!state.owner) throw new Error('Not authorized') } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/vault', () => ({ embedVaultItem: vi.fn(async () => null) }))

import { previewEnvImport, saveEnvImport, saveCredential } from '../app/(app)/vault/import-actions'
import { updateCredential, deleteCredential, revealCredential, createVaultItem } from '../app/(app)/vault/actions'
import { encrypt, decrypt } from '../lib/crypto'
import { MAX_ROWS, MAX_VALUE_BYTES, REQUEST_FAILED, settle } from '../lib/credential-rules'

const PROJECT = '11111111-1111-4111-8111-111111111111'
const ROW_ID = '22222222-2222-4222-8222-222222222222'
const CANARY = 'canary-value-7Q2'

const stored = (over: Row = {}): Row => ({
  id: ROW_ID, name: 'My API key', key_name: 'API_KEY', value: encrypt('old-value'), tier: 'project', project_id: PROJECT,
  is_default: true, is_mcp_accessible: true, notes: 'keep me', category: 'Other', environment: 'development',
  created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', ...over,
})
const row = (key_name: string, value: unknown = 'v1', existing = false) => ({ key_name, value: value as string, category: 'Other' as const, existing })
const save = (rows: ReturnType<typeof row>[], project_id: string | null = PROJECT) =>
  saveEnvImport({ project_id, environment: 'development', rows })
const creds = () => state.tables.credentials
const single = (over: Partial<Parameters<typeof saveCredential>[0]> = {}) => saveCredential({
  project_id: PROJECT, environment: 'development', key_name: 'API_KEY', value: 'new-value', category: null, notes: '', replace: false, ...over,
})

beforeEach(() => {
  state.owner = true
  state.tables = { projects: [{ id: PROJECT }], credentials: [], credential_access_log: [] }
  state.fail = {}
  state.writes = []
})

describe('owner gate', () => {
  it('refuses a non-owner on every credential action', async () => {
    state.owner = false
    const calls = [
      () => previewEnvImport({ project_id: null, environment: 'live', key_names: ['A'] }),
      () => save([row('A')]),
      () => single(),
      () => updateCredential(ROW_ID, { notes: 'x' }),
      () => deleteCredential(ROW_ID),
      () => revealCredential(ROW_ID),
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

  it('suggests the newest saved category for a name, past the first 1000 rows', async () => {
    for (let i = 0; i < 1001; i++) {
      creds().push({ id: `x${i}`, key_name: 'AAA', category: 'Google', updated_at: '2026-05-01', tier: 'project', project_id: `p${i}` })
    }
    creds().push({ id: 'y', key_name: 'STRIPE_KEY', category: 'Database', updated_at: '2026-01-01', tier: 'project', project_id: 'q' })
    const result = await previewEnvImport({ project_id: null, environment: 'live', key_names: ['AAA', 'STRIPE_KEY', 'RESEND_API_KEY'] })
    expect(result.rows?.map(r => r.category)).toEqual(['Google', 'Database', 'Email/SMS'])
  })
})

describe('save', () => {
  it('adds, updates and counts unchanged, keeping the flags of updated rows', async () => {
    creds().push(stored(), stored({ id: 'same', key_name: 'SAME', value: encrypt('v1'), is_default: false }))
    const before = creds()[1]
    const result = await save([row('API_KEY', 'v2', true), row('SAME', 'v1', true), row('NEW_KEY')])
    expect(result).toEqual({ added: 1, updated: 1, unchanged: 1 })

    const updated = creds().find(r => r.key_name === 'API_KEY')!
    expect(updated).toMatchObject({
      id: ROW_ID, name: 'My API key', tier: 'project', project_id: PROJECT, is_default: true, is_mcp_accessible: true,
      notes: 'keep me', environment: 'development', created_at: '2026-01-01T00:00:00.000Z',
    })
    expect(decrypt(updated.value as string)).toBe('v2')
    expect(creds().find(r => r.key_name === 'SAME')).toEqual(before)

    const added = creds().find(r => r.key_name === 'NEW_KEY')!
    expect(added).toMatchObject({ tier: 'project', project_id: PROJECT, is_default: false, is_mcp_accessible: false, environment: 'development' })
    expect(Object.keys(added).sort()).toEqual(Object.keys(updated).sort())
    expect(state.tables.credential_access_log.map(l => [l.key_name, l.accessed_by])).toEqual([
      ['API_KEY', 'ui-import'], ['NEW_KEY', 'ui-import'],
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

  it('reports a unique violation on write as a stale preview', async () => {
    state.fail['credentials.upsert'] = { code: '23505', message: CANARY }
    expect((await save([row('A')])).error).toMatch(/Refresh the preview/)
  })

  it('does not claim nothing was saved when the database never answered', async () => {
    state.fail['credentials.upsert'] = { message: CANARY }
    expect((await save([row('A')])).error).toMatch(/not confirmed/)
    state.fail['credentials.upsert'] = { code: '57014', message: CANARY }
    expect((await save([row('A')])).error).toMatch(/Nothing was changed/)
  })

  it('replaces a stored value it cannot decrypt', async () => {
    creds().push(stored({ value: 'not-ciphertext' }))
    expect(await save([row('API_KEY', 'v2', true), row('NEW_KEY')])).toEqual({ added: 1, updated: 1, unchanged: 0 })
  })

  it('still reports success when the access log fails', async () => {
    state.fail['credential_access_log.insert'] = { message: CANARY }
    expect(await save([row('A')])).toEqual({ added: 1, updated: 0, unchanged: 0 })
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
    state.fail['credentials.upsert'] = { code: 'XX000', message: `bad row ${CANARY} ${ciphertext}` }
    results.push(await save([row('A', CANARY)]), await single({ value: CANARY, key_name: 'C' }))
    state.fail = { 'credentials.select': { message: CANARY } }
    results.push(await save([row('A', CANARY)]), await previewEnvImport({ project_id: null, environment: 'live', key_names: ['A'] }))
    state.fail = { 'credentials.update': { message: CANARY }, 'credentials.delete': { message: CANARY } }
    results.push(await updateCredential(ROW_ID, { value: CANARY }), await deleteCredential(ROW_ID))
    spies.forEach(s => s.mockRestore())

    const seen = JSON.stringify([results, logs, state.tables.credential_access_log])
    expect(seen).not.toContain(CANARY)
    expect(seen).not.toContain(ciphertext)
  })
})

describe('single add', () => {
  it('asks before replacing and only replaces when told to', async () => {
    creds().push(stored())
    expect(await single()).toEqual({ exists: true })
    expect(state.writes).toEqual([])
    expect(await single({ replace: true })).toEqual({ result: 'updated' })
    expect(decrypt(creds()[0].value as string)).toBe('new-value')
    expect(creds()[0]).toMatchObject({ notes: 'keep me', category: 'Other', is_mcp_accessible: true, is_default: true })
  })

  it('adds with agent access off and the suggested category', async () => {
    expect(await single({ key_name: 'STRIPE_KEY', notes: ' from Stripe ' })).toEqual({ result: 'added' })
    expect(creds()[0]).toMatchObject({ category: 'Stripe', notes: 'from Stripe', is_mcp_accessible: false, is_default: false })
  })

  it('trims the ends of a pasted value and keeps inner line breaks', async () => {
    await single({ value: ' line1\nline2\n' })
    expect(decrypt(creds()[0].value as string)).toBe('line1\nline2')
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

  it('trims the ends of a pasted value, keeps inner line breaks, and can clear the notes', async () => {
    expect(await updateCredential(ROW_ID, { value: ' padded\nvalue ', notes: null, environment: null })).toEqual({})
    expect(decrypt(creds()[0].value as string)).toBe('padded\nvalue')
    expect(creds()[0]).toMatchObject({ notes: null, environment: null })
    expect(creds()[0].updated_at).not.toBe('2026-01-01T00:00:00.000Z')
  })

  it('changes only value, notes and environment', async () => {
    await updateCredential(ROW_ID, { notes: 'n', key_name: 'HIJACK', is_mcp_accessible: false, project_id: null } as never)
    expect(creds()[0]).toMatchObject({ key_name: 'API_KEY', is_mcp_accessible: true, project_id: PROJECT, notes: 'n' })
  })

  it('says so when no row was changed', async () => {
    expect((await updateCredential(PROJECT, { value: 'x' })).error).toMatch(/nothing was saved/)
  })

  it('explains an environment clash in its own words', async () => {
    creds().push(stored({ id: 'other', environment: 'live', is_default: false }))
    expect(await updateCredential(ROW_ID, { environment: 'live' })).toEqual({ error: 'A key with this name and environment is already stored there.' })
  })

  // The edit form used to await the action with no catch: a rejection left "Saving…" and no message.
  it('turns a rejected action into a visible error', async () => {
    state.owner = false
    expect(await settle(() => updateCredential(ROW_ID, { value: 'x' }))).toEqual({ error: REQUEST_FAILED })
  })
})
