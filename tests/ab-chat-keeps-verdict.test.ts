import { describe, expect, it, vi } from 'vitest'

const { create, st } = vi.hoisted(() => ({ create: vi.fn(), st: { db: undefined as unknown } }))
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create } } }))
vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => st.db }))
vi.mock('@/lib/api-auth', () => ({ requireUser: async () => null }))
vi.mock('@/lib/vault', () => ({ captureToVault: vi.fn() }))

import { POST } from '../app/api/advisory-board/route'
import { appendOverride } from '../lib/ab-verdict'

function run(existing: { ab_verdict: string; ab_reasoning: string }, reply: string) {
  const updates: Record<string, unknown>[] = []
  const b: Record<string, unknown> = {
    select: () => b, eq: () => b, order: () => b,
    single: async () => ({ data: { raw_text: 't', ai_summary: null, classified_type: null, project_id: null, ...existing } }),
    update: (p: Record<string, unknown>) => { if ('ab_verdict' in p) updates.push(p); return b },
    insert: () => b,
    then: (res: (v: unknown) => void) => res({ data: [], error: null }),
  }
  st.db = { from: () => b }
  create.mockResolvedValue({ content: [{ type: 'text', text: reply }], usage: { input_tokens: 1, output_tokens: 1 } })
  const req = new Request('http://x', { method: 'POST', body: JSON.stringify({ brain_dump_id: 'd', user_message: 'what about X?' }) })
  return POST(req as never).then(() => updates)
}

describe('chat follow-up and the stored verdict', () => {
  it('(a) a follow-up on an overridden dump leaves the override alone', async () => {
    const existing = { ab_verdict: 'kill', ab_reasoning: appendOverride('Will not scale.') }
    expect(await run(existing, '**Agreed Recommendation:** Kill it.')).toEqual([])
  })
  it('(b) an unclear chat reply never overwrites a readable keep/kill', async () => {
    expect(await run({ ab_verdict: 'keep', ab_reasoning: 'ok' }, '**Partner**\nno recommendation line')).toEqual([])
  })
  it('a clear chat reply still updates a normal dump, and an unclear one may fill an unrun dump', async () => {
    expect(await run({ ab_verdict: 'keep', ab_reasoning: 'ok' }, '**Agreed Recommendation:** Kill it.')).toEqual([{ ab_verdict: 'kill', ab_reasoning: 'Kill it.' }])
    expect((await run({ ab_verdict: 'pending', ab_reasoning: '' }, 'no line'))[0]).toMatchObject({ ab_verdict: 'pending' })
  })
})
