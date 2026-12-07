import { describe, expect, it, vi } from 'vitest'

const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('../lib/models/anthropic', () => ({ callAnthropic: call }))
vi.mock('../lib/models/openai', () => ({ callOpenAI: vi.fn() }))
vi.mock('../lib/models/gemini', () => ({ callGemini: vi.fn() }))

import { routeTask } from '../lib/models/router'
import { buildModelFailureSection, combineDigest } from '../lib/model-failure'
import { buildProjectDigest } from '../lib/alerts/digest'

function db() {
  const audit: Record<string, unknown>[] = []
  return { audit, client: { from: (t: string) => ({ insert: async (r: Record<string, unknown>) => { if (t === 'mcp_audit_log') audit.push(r); return { error: null } } }) } as never }
}

describe('model-call failures', () => {
  it('a throw out of routeTask is recorded once, with purpose and ids, and still thrown', async () => {
    call.mockRejectedValue(new Error('401 invalid key'))
    const d = db()
    await expect(routeTask({ prompt: 'p', complexity_tier: 1, purpose: 'advisory_board', brain_dump_id: 'bd', supabase: d.client })).rejects.toThrow('401')
    expect(d.audit).toEqual([expect.objectContaining({ actor: 'system', tool: 'model_call_failed', ok: false, error: '401 invalid key', detail: expect.objectContaining({ purpose: 'advisory_board', brain_dump_id: 'bd' }) })])
  })

  it('a primary failure rescued by the fallback is recorded once as fallback used, the call still succeeds, and the digest lists it', async () => {
    call.mockReset()
    call.mockRejectedValueOnce(new Error('primary down')).mockResolvedValueOnce({ text: 'ok', tokens_in: 1, tokens_out: 1 })
    const d = db()
    const res = await routeTask({ prompt: 'p', complexity_tier: 2, purpose: 'spec_generation', supabase: d.client })
    expect(res.text).toBe('ok')
    expect(d.audit).toEqual([expect.objectContaining({ tool: 'model_fallback_used', error: 'primary down', detail: expect.objectContaining({ purpose: 'spec_generation' }) })])
    const section = buildModelFailureSection([{ tool: 'model_fallback_used', error: 'primary down', created_at: 'n', detail: { purpose: 'spec_generation' } }])
    expect(section).toContain('1 fallback used')
    expect(section).not.toContain('1 failed')
  })

  it('a caller-initiated abort is not recorded', async () => {
    call.mockRejectedValue(new Error('aborted'))
    const d = db()
    const ac = new AbortController(); ac.abort()
    await expect(routeTask({ prompt: 'p', complexity_tier: 1, purpose: 'x', signal: ac.signal, supabase: d.client })).rejects.toThrow()
    expect(d.audit).toEqual([])
  })

  it('a failure makes the digest worth sending; none keeps it silent', () => {
    const rows = [{ error: '401 invalid key', created_at: 'now', detail: { purpose: 'advisory_board' } }, { error: 'old', created_at: 'then', detail: { purpose: 'advisory_board' } }]
    const section = buildModelFailureSection(rows)
    expect(section).toContain('2 failed: advisory_board x2')
    expect(section).toContain('401 invalid key')
    expect(buildModelFailureSection([])).toBeNull()
    expect(buildProjectDigest([])).toBeNull()
    expect(combineDigest(null, section)).toBe(section)
    expect(combineDigest('P', section)).toBe(`P

${section}`)
    expect(combineDigest(null, null)).toBeNull()
  })
})
