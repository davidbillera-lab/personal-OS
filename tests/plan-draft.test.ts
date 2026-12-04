import { describe, it, expect, vi } from 'vitest'
import { draftPlanForRequest, type PlanDraftDeps } from '../lib/plan-draft'

const HEAD = 'a'.repeat(40)
const sha = (c: string) => c.repeat(40)

function makeDeps(opts: { pickText: string; planText?: string; planFinish?: string; body?: string }) {
  const paths = ['.env.local', 'config/credentials.json', 'src/a.ts', 'src/b.ts', 'CLAUDE.md', 'node_modules/x/index.js', 'package-lock.json', 'logo.png']
  const blobs = vi.fn(async (_repo: string, _sha: string) => Buffer.from(opts.body ?? 'file body'))
  const route = vi.fn(async (input: { purpose: string }) =>
    input.purpose === 'plan_draft_pick'
      ? { text: opts.pickText, model: 'haiku', cost_usd: 0.01 }
      : { text: opts.planText ?? '## Goal\nDo it', model: 'sonnet', cost_usd: 0.1, finish_reason: opts.planFinish ?? 'stop' })
  const deps: PlanDraftDeps = {
    readBranchHead: async () => HEAD,
    readTree: async () => ({
      truncated: false,
      entries: paths.map((path, i) => ({ path, mode: '100644', type: 'blob', sha: sha(String(i + 1)) })),
    }),
    readBlob: blobs,
    routeTask: route as unknown as PlanDraftDeps['routeTask'],
  }
  return { deps, blobs, route }
}

const input = { repo: 'o/r', title: 't', requestText: 'do the thing' }

describe('draftPlanForRequest', () => {
  it('never shows credential paths to the pick prompt or reads them', async () => {
    const { deps, blobs, route } = makeDeps({ pickText: '[".env.local","config/credentials.json","src/a.ts"]' })
    const res = await draftPlanForRequest(input, deps)
    const pickPrompt = (route.mock.calls[0][0] as unknown as { prompt: string }).prompt
    expect(pickPrompt).not.toContain('.env.local')
    expect(pickPrompt).not.toContain('credentials.json')
    expect(pickPrompt).not.toContain('node_modules')
    expect(pickPrompt).not.toContain('package-lock.json')
    expect(pickPrompt).toContain('src/a.ts')
    expect(blobs).toHaveBeenCalledTimes(1)
    expect(res.ok && res.files_read).toEqual(['src/a.ts'])
  })

  it('drops picked paths that are not in the filtered list', async () => {
    const { deps, blobs } = makeDeps({ pickText: 'sure: ["src/b.ts","../../etc/passwd","src/nope.ts"]' })
    const res = await draftPlanForRequest(input, deps)
    expect(blobs).toHaveBeenCalledTimes(1)
    expect(res.ok && res.files_read).toEqual(['src/b.ts'])
  })

  it('falls back to CLAUDE.md when no pick is valid', async () => {
    const { deps } = makeDeps({ pickText: 'not json' })
    const res = await draftPlanForRequest(input, deps)
    expect(res.ok && res.files_read).toEqual(['CLAUDE.md'])
  })

  it('returns an error and a footer-free result when the plan is cut off', async () => {
    const { deps } = makeDeps({ pickText: '["src/a.ts"]', planFinish: 'length' })
    const res = await draftPlanForRequest(input, deps)
    expect(res).toEqual({ ok: false, error: 'The plan was cut off; nothing was saved. Try again.' })
  })

  it('sends file text to the plan call with 1-based line numbers', async () => {
    const { deps, route } = makeDeps({ pickText: '["src/a.ts"]', body: 'alpha\nbeta\ngamma\n' })
    await draftPlanForRequest(input, deps)
    const planPrompt = (route.mock.calls[1][0] as unknown as { prompt: string }).prompt
    expect(planPrompt).toContain('1: alpha\n2: beta\n3: gamma\n')
    expect(planPrompt).not.toContain('4: ')
  })

  it('cuts an oversized file at a line boundary and says where', async () => {
    const body = Array.from({ length: 20_000 }, (_, i) => `line ${i + 1}`).join('\n')
    const { deps, route } = makeDeps({ pickText: '["src/a.ts"]', body })
    await draftPlanForRequest(input, deps)
    const planPrompt = (route.mock.calls[1][0] as unknown as { prompt: string }).prompt
    const m = planPrompt.match(/(\d+): line \d+\n\[\.\.\. truncated after line (\d+) of 20000 \.\.\.\]/)
    expect(m).not.toBeNull()
    expect(m![1]).toBe(m![2]) // last kept line is the line the marker names, so no half line
    expect(Number(m![2])).toBeGreaterThan(0)
    expect(Number(m![2])).toBeLessThan(20_000)
  })

  it('appends the footer and sums cost on success', async () => {
    const { deps } = makeDeps({ pickText: '["src/a.ts"]' })
    const res = await draftPlanForRequest(input, deps)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.plan).toContain('Drafted by the MC planner (model sonnet) from main@aaaaaaa; files read: src/a.ts.')
      expect(res.cost_usd).toBeCloseTo(0.11)
    }
  })
})
