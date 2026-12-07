import { describe, expect, it, vi } from 'vitest'

const { create, st } = vi.hoisted(() => ({ create: vi.fn(), st: { db: undefined as unknown, owner: true } }))
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create } } }))
vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => st.db }))
vi.mock('@/lib/api-auth', () => ({ requireUser: async () => null }))
vi.mock('@/lib/owner', () => ({ requireOwner: async () => { if (!st.owner) throw new Error('Not authorized'); return { actor: 'owner', userId: 'o' } } }))
vi.mock('@/lib/vault', () => ({ captureToVault: vi.fn() }))

import { POST } from '../app/api/advisory-board/route'
import { appendOverride } from '../lib/ab-verdict'

type Row = Record<string, unknown>
// In-memory dump with compare-and-set semantics. `duringModel` runs between the dump read and the final write.
async function run(existing: Row, reply: string, opts: { owner?: boolean; duringModel?: (row: Row) => void; failSave?: boolean } = {}) {
  st.owner = opts.owner ?? true
  const row: Row = { id: 'd', raw_text: 't', ai_summary: null, classified_type: null, project_id: null, updated_at: 'v1', ...existing }
  const updates: Row[] = []
  const preds: [string, unknown][] = []
  let op = 'select'
  const b: Record<string, unknown> = {
    select: () => b, order: () => b, insert: () => b,
    eq: (c: string, v: unknown) => { preds.push([c, v]); return b },
    single: async () => ({ data: { ...row } }),
    update: (p: Row) => { op = 'update'; preds.length = 0; if ('ab_verdict' in p) updates.push(p); return b },
    maybeSingle: async () => {
      if (op !== 'update') return { data: null, error: null }
      if (opts.failSave) return { data: null, error: { message: 'boom' } }
      if (!preds.every(([c, v]) => row[c] === v)) return { data: null, error: null }
      Object.assign(row, updates[updates.length - 1]); return { data: { id: 'd' }, error: null }
    },
    then: (res: (v: unknown) => void) => res({ data: [], error: null }),
  }
  st.db = { from: vi.fn(() => b) }
  create.mockImplementation(async () => { opts.duringModel?.(row); return { content: [{ type: 'text', text: reply }], usage: { input_tokens: 1, output_tokens: 1 } } })
  const req = new Request('http://x', { method: 'POST', body: JSON.stringify({ brain_dump_id: 'd', user_message: 'what about X?' }) })
  const res = await POST(req as never)
  return { res, body: await res.json() as Record<string, unknown>, updates, row }
}

describe('chat follow-up and the stored verdict', () => {
  it('(a) a follow-up on an overridden dump leaves the override alone', async () => {
    const r = await run({ ab_verdict: 'kill', ab_reasoning: appendOverride('Will not scale.') }, '**Agreed Recommendation:** Kill it.')
    expect(r.res.status).toBe(200)
    expect(r.updates).toEqual([])
    expect(r.body.verdict_status).toBe('kept_override')
  })
  it('(b) an unclear chat reply never overwrites a readable keep/kill', async () => {
    const r = await run({ ab_verdict: 'keep', ab_reasoning: 'ok' }, '**Agreed Recommendation:** Defer until later.')
    expect(r.updates).toEqual([])
    expect(r.body.verdict_status).toBe('kept_unclear')
  })
  it('a clear reply still saves, and an unclear one may fill an unrun dump', async () => {
    const a = await run({ ab_verdict: 'keep', ab_reasoning: 'ok' }, '**Agreed Recommendation:** Kill it.')
    expect(a.res.status).toBe(200)
    expect(a.updates).toEqual([{ ab_verdict: 'kill', ab_reasoning: 'Kill it.' }])
    expect(a.body.verdict_status).toBe('saved')
    const b = await run({ ab_verdict: 'pending', ab_reasoning: '' }, 'no line')
    expect(b.updates[0]).toMatchObject({ ab_verdict: 'pending' })
  })
  it('B1: an override saved during the chat call is not overwritten, and the reply still comes back', async () => {
    const r = await run({ ab_verdict: 'kill', ab_reasoning: 'Will not scale.' }, '**Agreed Recommendation:** Keep.', {
      duringModel: row => { row.ab_reasoning = appendOverride('Will not scale.'); row.updated_at = 'v-override' },
    })
    expect(r.res.status).toBe(200)
    expect(r.body.content).toContain('Keep.')
    expect(r.body.verdict_status).toBe('changed')
    expect(String(r.row.ab_reasoning)).toContain('[OVERRIDE')
  })
  it('B3: a failed verdict write still returns the reply but says it was not saved', async () => {
    const r = await run({ ab_verdict: 'keep', ab_reasoning: 'ok' }, '**Agreed Recommendation:** Kill it.', { failSave: true })
    expect(r.res.status).toBe(200)
    expect(r.body.content).toContain('Kill it.')
    expect(r.body.verdict_status).toBe('not_saved')
  })
  it('B4: a non-owner gets 403 before any read, model call or write', async () => {
    create.mockClear()
    const r = await run({ ab_verdict: 'keep', ab_reasoning: 'ok' }, '**Agreed Recommendation:** Kill it.', { owner: false })
    expect(r.res.status).toBe(403)
    expect(r.body).toEqual({ error: 'Owner only' })
    expect(create).not.toHaveBeenCalled()
    expect(r.updates).toEqual([])
    expect((st.db as { from: ReturnType<typeof vi.fn> }).from).not.toHaveBeenCalled()
  })
})
