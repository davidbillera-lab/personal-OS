import { describe, expect, it, vi } from 'vitest'

const { create, route, st } = vi.hoisted(() => ({ create: vi.fn(), route: vi.fn(), st: { db: undefined as unknown } }))
vi.mock('@anthropic-ai/sdk', () => ({ default: class { messages = { create } } }))
vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => st.db }))
vi.mock('@/lib/owner', () => ({ requireOwner: async () => ({ actor: 'owner', userId: 'o' }) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/models/router', () => ({ routeTask: route }))
vi.mock('@/lib/classify', () => ({ classifyBrainDump: vi.fn() }))
vi.mock('@/lib/vault', () => ({ captureToVault: vi.fn() }))

import { callAnthropic } from '../lib/models/anthropic'
import { effectiveVerdict, parseBoardJson, parseChatRecommendation } from '../lib/ab-verdict'
import { runAdvisoryBoard } from '../app/(app)/projects/[id]/actions'

describe('unreadable board replies are unclear, never keep', () => {
  it.each(['not json at all', '{"verdict":"maybe","reasoning":"x"}', '{"reasoning":"no verdict"}'])('JSON reply %s', text => {
    const p = parseBoardJson(text)
    expect(p.verdict).toBe('pending')
    expect(effectiveVerdict({ ab_verdict: p.verdict, ab_reasoning: p.reasoning })).toBe('unclear')
  })
  it('chat reply with no Agreed Recommendation line', () => {
    expect(parseChatRecommendation('**Partner**\nhmm').verdict).toBe('pending')
    expect(parseChatRecommendation('**Agreed Recommendation:** Kill it.').verdict).toBe('kill')
    expect(parseChatRecommendation('**Agreed Recommendation:** Keep.').verdict).toBe('keep')
  })
  it('runAdvisoryBoard asks for temperature 0 and stores an unreadable reply as unclear', async () => {
    const written: Record<string, unknown>[] = []
    const row = { raw_text: 't', classified_type: null, ai_summary: null, name: 'P', stage: 's' }
    const b: Record<string, unknown> = {
      select: () => b, eq: () => b, single: async () => ({ data: row }),
      update: (p: Record<string, unknown>) => { written.push(p); return b },
      maybeSingle: async () => ({ data: { updated_at: 'v' } }),
    }
    st.db = { from: () => b }
    route.mockResolvedValue({ text: 'sure, looks fine', model: 'm', cost_usd: 0 })
    const res = await runAdvisoryBoard('d', 'p')
    expect(route).toHaveBeenCalledWith(expect.objectContaining({ temperature: 0, purpose: 'advisory_board' }))
    expect(written[0]).toMatchObject({ ab_verdict: 'pending' })
    expect(String(written[0].ab_reasoning)).toMatch(/^BOARD UNCLEAR:/)
    expect(res).toMatchObject({ verdict: 'pending' })
  })
})

describe('temperature', () => {
  const ok = { content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn' }
  it('is sent to a model that accepts it and omitted for one not on the list', async () => {
    create.mockResolvedValue(ok)
    await callAnthropic('p', 'claude-haiku-4-5-20251001', { temperature: 0 })
    expect(create.mock.calls[0][0]).toMatchObject({ temperature: 0 })
    await callAnthropic('p', 'claude-opus-4-7', { temperature: 0 })
    expect(create.mock.calls[1][0]).not.toHaveProperty('temperature')
    await callAnthropic('p', 'claude-haiku-4-5-20251001')
    expect(create.mock.calls[2][0]).not.toHaveProperty('temperature')
  })
})
