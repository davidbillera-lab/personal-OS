import { describe, expect, it, vi } from 'vitest'

const { route, st } = vi.hoisted(() => ({ route: vi.fn(), st: { db: undefined as unknown } }))
vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => st.db }))
vi.mock('@/lib/owner', () => ({ requireOwner: async () => ({ actor: 'owner', userId: 'o' }) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/models/router', () => ({ routeTask: route }))
vi.mock('@/lib/classify', () => ({ classifyBrainDump: vi.fn() }))
vi.mock('@/lib/vault', () => ({ captureToVault: vi.fn() }))

import { effectiveVerdict, combineBoardRuns, parseBoardJson, parseChatRecommendation } from '../lib/ab-verdict'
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
  it('runAdvisoryBoard runs the board twice and stores a disagreement as unclear, never keep', async () => {
    const written: Record<string, unknown>[] = []
    const row = { raw_text: 't', classified_type: null, ai_summary: null, name: 'P', stage: 's' }
    const b: Record<string, unknown> = {
      select: () => b, eq: () => b, single: async () => ({ data: row }),
      update: (p: Record<string, unknown>) => { written.push(p); return b },
      maybeSingle: async () => ({ data: { updated_at: 'v' } }),
    }
    st.db = { from: () => b }
    route.mockReset()
    route.mockResolvedValueOnce({ text: '{"verdict":"kill","reasoning":"no"}' }).mockResolvedValueOnce({ text: '{"verdict":"keep","reasoning":"yes"}' })
    const res = await runAdvisoryBoard('d', 'p')
    expect(route).toHaveBeenCalledTimes(2)
    expect(written[0]).toMatchObject({ ab_verdict: 'pending' })
    expect(String(written[0].ab_reasoning)).toMatch(/^BOARD UNCLEAR: two runs/)
    expect(res).toMatchObject({ verdict: 'pending' })
    route.mockResolvedValue({ text: '{"verdict":"kill","reasoning":"no"}' })
    expect(await runAdvisoryBoard('d', 'p')).toMatchObject({ verdict: 'kill' })
  })
  it('two agreeing readable runs keep their verdict; any split or unreadable run is unclear', () => {
    const k = { verdict: 'kill' as const, reasoning: 'r' }
    expect(combineBoardRuns(k, k)).toBe(k)
    expect(combineBoardRuns(k, { verdict: 'keep', reasoning: 'r' }).verdict).toBe('pending')
    const u = parseBoardJson('garbage')
    expect(combineBoardRuns(u, u).verdict).toBe('pending')
  })
})
