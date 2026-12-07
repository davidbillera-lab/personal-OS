import { describe, expect, it, vi } from 'vitest'

const { route, st } = vi.hoisted(() => ({ route: vi.fn(), st: { db: undefined as unknown } }))
vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => st.db }))
vi.mock('@/lib/owner', () => ({ requireOwner: async () => ({ actor: 'owner', userId: 'o' }) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/models/router', () => ({ routeTask: route }))
vi.mock('@/lib/classify', () => ({ classifyBrainDump: vi.fn() }))
vi.mock('@/lib/vault', () => ({ captureToVault: vi.fn() }))

import { appendOverride, canOverride, effectiveVerdict, combineBoardRuns, overrideInfo, parseBoardJson, parseChatRecommendation } from '../lib/ab-verdict'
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
  it.each([
    ['**Agreed Recommendation:** Defer until the Q1 numbers are in.', 'pending'],
    ['**Agreed Recommendation:** Keep it; don\'t kill it.', 'keep'],
    ['**Agreed Recommendation:** **KILL** - no path to revenue', 'kill'],
    ['**Agreed Recommendation:** Conditional keep, if X.', 'pending'],
    ['**Agreed Recommendation:** KEEP, but only if X.', 'keep'],
    ['**Agreed Recommendation:** Keep-alive caching is the plan.', 'pending'],
    ['**Agreed Recommendation:**\nKILL', 'pending'],
    ['**Agreed Recommendation:**   \n', 'pending'],
    ['Earlier, **Agreed Recommendation:** KEEP was provisional.\n\n**Agreed Recommendation:** KILL. No buyer demand.', 'kill'],
    ['**Agreed Recommendation:** KEEP.\n\n**Agreed Recommendation:** KILL.', 'pending'],
    ['Earlier, **Agreed Recommendation:** KEEP was provisional.', 'pending'],
  ])('chat recommendation %j', (text, want) => expect(parseChatRecommendation(text).verdict).toBe(want))

  it('a keep marker on a plain KEEP is not an override', () => {
    const keepWithMarker = { ab_verdict: 'keep', ab_reasoning: appendOverride('fine') }
    expect(overrideInfo(keepWithMarker)).toBeNull()
    expect(canOverride(keepWithMarker)).toBe(false)
  })

  function boardDb(row: Record<string, unknown>, failSave = false) {
    const updates: Record<string, unknown>[] = []
    const preds: [string, unknown][] = []
    let op = 'select'
    const b: Record<string, unknown> = {
      select: () => b, eq: (c: string, v: unknown) => { preds.push([c, v]); return b },
      single: async () => ({ data: { ...row } }),
      update: (p: Record<string, unknown>) => { op = 'update'; preds.length = 0; updates.push(p); return b },
      maybeSingle: async () => {
        if (failSave) return { data: null, error: { message: 'boom' } }
        if (op === 'update' && preds.every(([c, v]) => row[c] === v)) { Object.assign(row, updates[updates.length - 1]); row.updated_at = 'v2'; return { data: { updated_at: 'v2' }, error: null } }
        return { data: null, error: null }
      },
    }
    st.db = { from: () => b }
    return { updates }
  }
  const mkRow = (): Record<string, unknown> => ({ id: 'd', raw_text: 't', classified_type: null, ai_summary: null, name: 'P', stage: 's', project_id: null, updated_at: 'v1', ab_verdict: null, ab_reasoning: null })

  it('runAdvisoryBoard runs the board twice and stores a disagreement as unclear, never keep', async () => {
    const row = mkRow(); const { updates } = boardDb(row)
    route.mockReset()
    route.mockResolvedValueOnce({ text: '{"verdict":"kill","reasoning":"no"}' }).mockResolvedValueOnce({ text: '{"verdict":"keep","reasoning":"yes"}' })
    const res = await runAdvisoryBoard('d', 'p')
    expect(route).toHaveBeenCalledTimes(2)
    expect(updates[0]).toMatchObject({ ab_verdict: 'pending' })
    expect(String(updates[0].ab_reasoning)).toMatch(/^BOARD UNCLEAR: two runs/)
    expect(res).toMatchObject({ verdict: 'pending', updated_at: 'v2' })
  })
  it('a decision saved while the board ran is not overwritten', async () => {
    const row = mkRow() as Record<string, unknown>; boardDb(row)
    route.mockReset()
    route.mockImplementation(async () => { row.updated_at = 'v-override'; row.ab_verdict = 'kill'; row.ab_reasoning = appendOverride('x'); return { text: '{"verdict":"kill","reasoning":"no"}' } })
    const res = await runAdvisoryBoard('d', 'p')
    expect(res).toMatchObject({ error: expect.stringContaining('card changed') })
    expect(row.ab_reasoning).toContain('[OVERRIDE')
  })
  it('a failed save is an error, not a shown verdict', async () => {
    boardDb(mkRow(), true)
    route.mockReset(); route.mockResolvedValue({ text: '{"verdict":"kill","reasoning":"no"}' })
    const res = await runAdvisoryBoard('d', 'p')
    expect(res).toMatchObject({ error: expect.stringContaining('not saved') })
    expect(res).not.toHaveProperty('verdict')
  })
  it('refuses a dump that belongs to another project', async () => {
    boardDb({ ...mkRow(), project_id: 'other' })
    route.mockReset()
    expect(await runAdvisoryBoard('d', 'p')).toMatchObject({ error: expect.stringContaining('different project') })
    expect(route).not.toHaveBeenCalled()
  })
  it('two agreeing readable runs keep their verdict; any split or unreadable run is unclear', () => {
    const k = { verdict: 'kill' as const, reasoning: 'r' }
    expect(combineBoardRuns(k, k)).toBe(k)
    expect(combineBoardRuns(k, { verdict: 'keep', reasoning: 'r' }).verdict).toBe('pending')
    const u = parseBoardJson('garbage')
    expect(combineBoardRuns(u, u).verdict).toBe('pending')
  })
})
