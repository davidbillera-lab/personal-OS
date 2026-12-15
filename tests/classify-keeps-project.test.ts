import { describe, it, expect, vi } from 'vitest'

vi.mock('../lib/models/router', () => ({
  routeTask: vi.fn(async () => ({
    text: '{"type":"task","confidence":0.95,"project_slug":null,"summary":"market it"}',
  })),
}))
vi.mock('../lib/models/openai', () => ({ callOpenAI: vi.fn() }))

import { classifyBrainDump } from '../lib/classify'

describe('classifyBrainDump', () => {
  it('keeps an existing project_id when the classifier returns project_slug null', async () => {
    const updates: Record<string, unknown>[] = []
    const supabase = {
      from: (table: string) => ({
        select: async () => ({ data: [{ id: 'p1', name: 'P', slug: 'p' }] }),
        insert: async () => ({}),
        update: (vals: Record<string, unknown>) => {
          if (table === 'brain_dumps') updates.push(vals)
          const chain = { eq: () => chain, is: () => chain, then: (r: (v: unknown) => void) => r({}) }
          return chain
        },
      }),
    }
    await classifyBrainDump('d1', 'we need to market this product.', supabase as never)
    expect(updates.length).toBeGreaterThan(0)
    for (const u of updates) expect(u).not.toHaveProperty('project_id')
  })
})
