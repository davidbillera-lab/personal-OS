import { describe, expect, it, vi } from 'vitest'

const { anth, oai } = vi.hoisted(() => ({ anth: vi.fn(), oai: vi.fn() }))
vi.mock('../lib/models/anthropic', () => ({ callAnthropic: anth }))
vi.mock('../lib/models/openai', () => ({ callOpenAI: oai }))
vi.mock('../lib/models/gemini', () => ({ callGemini: vi.fn() }))

import { routeTask } from '../lib/models/router'
import { buildModelFailureSection, combineDigest, errorCategory, MODEL_CHECK_FAILED_TEXT, readModelFailures } from '../lib/model-failure'
import { buildProjectDigest } from '../lib/alerts/digest'

type Row = Record<string, unknown>
function db() {
  const audit: Row[] = []
  return { audit, client: { from: (t: string) => ({ insert: async (r: Row | Row[]) => { if (t === 'mcp_audit_log') audit.push(...(Array.isArray(r) ? r : [r])); return { error: null } } }) } as never }
}
const apiErr = (status: number, msg = 'SECRET-PROVIDER-BODY') => Object.assign(new Error(msg), { status })
const ok = { text: 'ok', tokens_in: 1, tokens_out: 1 }
const detail = (r: Row) => r.detail as Row

describe('model-call failures, per attempt', () => {
  it('a final throw records the model that failed and a category, never the raw error text', async () => {
    anth.mockReset(); anth.mockRejectedValue(apiErr(429))
    const d = db()
    await expect(routeTask({ prompt: 'p', complexity_tier: 1, purpose: 'advisory_board', brain_dump_id: 'bd', supabase: d.client })).rejects.toThrow()
    expect(d.audit).toEqual([expect.objectContaining({ actor: 'system', tool: 'model_call_failed', ok: false, error: 'rate_limit' })])
    expect(detail(d.audit[0])).toMatchObject({ purpose: 'advisory_board', model: 'claude-haiku-4-5-20251001', category: 'rate_limit', brain_dump_id: 'bd' })
    expect(JSON.stringify(d.audit)).not.toContain('SECRET-PROVIDER-BODY')
  })

  it('primary fails, fallback answers: one fallback row naming the primary, call still succeeds', async () => {
    anth.mockReset(); anth.mockRejectedValueOnce(apiErr(500)).mockResolvedValueOnce(ok)
    const d = db()
    const res = await routeTask({ prompt: 'p', complexity_tier: 2, purpose: 'spec_generation', supabase: d.client })
    expect(res.text).toBe('ok')
    expect(d.audit).toEqual([expect.objectContaining({ tool: 'model_fallback_used', ok: true, error: 'http_5xx' })])
    expect(detail(d.audit[0])).toMatchObject({ model: 'claude-sonnet-4-6', category: 'http_5xx' })
  })

  it('tier 3 attributes the failure to the model that actually failed, in both directions', async () => {
    anth.mockReset(); oai.mockReset()
    anth.mockRejectedValue(apiErr(401)); oai.mockResolvedValue(ok)
    let d = db()
    await routeTask({ prompt: 'p', complexity_tier: 3, purpose: 'x', supabase: d.client })
    expect(d.audit.map(r => [r.tool, detail(r).model, detail(r).category])).toEqual([['model_fallback_used', 'claude-opus-4-7', 'auth']])
    anth.mockReset(); anth.mockResolvedValue(ok); oai.mockReset(); oai.mockRejectedValue(apiErr(503))
    d = db()
    await routeTask({ prompt: 'p', complexity_tier: 3, purpose: 'x', supabase: d.client })
    expect(d.audit.map(r => [r.tool, detail(r).model, detail(r).category])).toEqual([['model_fallback_used', 'gpt-4o', 'http_5xx']])
    anth.mockReset(); anth.mockRejectedValue(apiErr(500)); oai.mockReset(); oai.mockRejectedValue(apiErr(500))
    d = db()
    await expect(routeTask({ prompt: 'p', complexity_tier: 3, purpose: 'x', supabase: d.client })).rejects.toThrow()
    expect(d.audit.map(r => [r.tool, detail(r).model]).sort()).toEqual([['model_call_failed', 'claude-opus-4-7'], ['model_call_failed', 'gpt-4o']])
  })

  it('a caller-initiated abort is not recorded, on the failed or the rescued path', async () => {
    const ac = new AbortController(); ac.abort()
    anth.mockReset(); anth.mockRejectedValue(new Error('aborted'))
    let d = db()
    await expect(routeTask({ prompt: 'p', complexity_tier: 1, purpose: 'x', signal: ac.signal, supabase: d.client })).rejects.toThrow()
    anth.mockReset(); anth.mockRejectedValueOnce(apiErr(500)).mockResolvedValueOnce(ok)
    const d2 = db()
    await routeTask({ prompt: 'p', complexity_tier: 2, purpose: 'x', signal: ac.signal, supabase: d2.client })
    expect(d.audit).toEqual([])
    expect(d2.audit).toEqual([])
  })

  it('a real failure before the caller cancels is still recorded; the cancelled attempt is not', async () => {
    const ac = new AbortController()
    anth.mockReset()
    anth.mockRejectedValueOnce(apiErr(429)).mockImplementationOnce(async () => { ac.abort(); throw new Error('aborted') })
    const d = db()
    await expect(routeTask({ prompt: 'p', complexity_tier: 2, purpose: 'x', signal: ac.signal, supabase: d.client })).rejects.toThrow()
    expect(d.audit.map(r => [r.tool, detail(r).model, detail(r).category])).toEqual([['model_call_failed', 'claude-sonnet-4-6', 'rate_limit']])
  })

  it('a hung audit write does not hold up a rescued answer', async () => {
    anth.mockReset(); anth.mockRejectedValueOnce(apiErr(500)).mockResolvedValueOnce(ok)
    const hung = { from: () => ({ insert: () => new Promise(() => {}) }) } as never
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t0 = Date.now()
    const res = await routeTask({ prompt: 'p', complexity_tier: 2, purpose: 'x', supabase: hung })
    expect(res.text).toBe('ok')
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('took over 1.5s'))
    warn.mockRestore()
  })

  it('a cost-row write that throws synchronously never triggers a second paid call', async () => {
    anth.mockReset(); anth.mockResolvedValue(ok)
    const throwing = { from: () => { throw new Error('from() blew up') } } as never
    const res = await routeTask({ prompt: 'p', complexity_tier: 2, purpose: 'x', supabase: throwing })
    expect(res.text).toBe('ok')
    expect(anth).toHaveBeenCalledTimes(1)
  })

  it('classifies errors', () => {
    expect([401, 403, 429, 408, 500, 404].map(s => errorCategory(apiErr(s)))).toEqual(['auth', 'auth', 'rate_limit', 'timeout', 'http_5xx', 'http_4xx'])
    expect(errorCategory(new Error('request timed out'))).toBe('timeout')
    expect(errorCategory('weird')).toBe('unknown')
  })
})

describe('the digest', () => {
  function readDb(rowsByTool: Record<string, Row[] | 'error'>, counts: Record<string, number> = {}) {
    return { from: () => {
      let tool = ''
      const b: Record<string, unknown> = {
        select: () => b, gte: () => b, order: () => b,
        eq: (_c: string, v: string) => { tool = v; return b },
        limit: async () => { const r = rowsByTool[tool]; return r === 'error' ? { data: null, count: null, error: { message: 'down' } } : { data: r, count: counts[tool] ?? r.length, error: null } },
      }
      return b
    } } as never
  }
  const r = (model: string, category: string): Row => ({ error: category, detail: { model, category } })

  it('lists failures and rescued failures separately, with model, category and exact counts', async () => {
    const s = await readModelFailures(readDb({ model_call_failed: [r('m1', 'auth')], model_fallback_used: [r('m2', 'rate_limit'), r('m2', 'rate_limit')] }, { model_fallback_used: 450 }))
    const text = buildModelFailureSection(s!)!
    expect(text).toContain('1 failed: m1 auth x1')
    expect(text).toContain('450 failed, but another model answered: m2 rate_limit x2 (breakdown from the latest 2)')
    expect(text).not.toContain('1 failed: m1 auth x1 (breakdown')
    expect(buildModelFailureSection({ failed: [], failedCount: 0, rescued: [], rescuedCount: 0 })).toBeNull()
    expect(buildProjectDigest([])).toBeNull()
  })

  it('an audit read failure is a degraded status that is sent, never all clear', async () => {
    expect(await readModelFailures(readDb({ model_call_failed: [], model_fallback_used: 'error' }))).toBeNull()
    expect(combineDigest(null, MODEL_CHECK_FAILED_TEXT)).toContain('Could not check model failures')
    expect(combineDigest('P', MODEL_CHECK_FAILED_TEXT)).toBe(`P\n\n${MODEL_CHECK_FAILED_TEXT}`)
    expect(combineDigest(null, null)).toBeNull()
  })

  it('keeps the whole message under the Telegram limit', () => {
    const project = 'p'.repeat(3900)
    const section = 's'.repeat(3000)
    expect(combineDigest(project, section)!.length).toBeLessThanOrEqual(4096)
    expect(combineDigest(null, section)!.length).toBeLessThanOrEqual(4096)
    expect(combineDigest('p'.repeat(9000), null)!.length).toBeLessThanOrEqual(4096)
  })

  it('never cuts an emoji in half at the trim point', () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/
    const project = `${'a'.repeat(4085)}😀${'b'.repeat(100)}` // the cut at 4086 lands between the emoji's two halves
    const out = combineDigest(project, null)!
    expect(out).toBe(`${'a'.repeat(4085)}…(trimmed)`)
    expect(lone.test(out)).toBe(false)
    const sec = combineDigest(null, `${'s'.repeat(4085)}😀${'x'.repeat(50)}`)!
    expect(sec).toBe(`${'s'.repeat(4085)}…(trimmed)`)
    expect(lone.test(sec)).toBe(false)
  })

  it('says so when the model section leaves no room for project text, and caps an oversize section', () => {
    for (const section of ['s'.repeat(4090), 's'.repeat(5000)]) {
      const out = combineDigest('P'.repeat(500), section)!
      expect(out.length).toBeLessThanOrEqual(4096)
      expect(out.endsWith('…(project list omitted)')).toBe(true)
      expect(out).not.toContain('P')
    }
  })

  it('a huge project section never cuts the model section or the could-not-check warning', () => {
    const project = 'p'.repeat(9000)
    for (const section of [MODEL_CHECK_FAILED_TEXT, `🤖 MODEL CALLS (last 24h, best effort)
• 3 failed: m1 auth x3`]) {
      const out = combineDigest(project, section)!
      expect(out.length).toBeLessThanOrEqual(4096)
      expect(out.endsWith(`

${section}`)).toBe(true)
      expect(out).toContain('…(trimmed)')
    }
  })
})
