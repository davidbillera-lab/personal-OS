import { describe, expect, it, vi } from 'vitest'
import { loadLinkedRequests, REQUEST_ROW_LIMIT, LOAD_NOTE, DONE_CARD_LIMIT } from '@/lib/cloud-card-data'
import { cloudCardView } from '@/lib/cloud-card'

type Row = Record<string, unknown>
// Minimal fake of from().select().in().order().limit(): honors the limit like PostgREST's row cap.
function fake(tables: Record<string, { rows?: Row[]; error?: string }>, calls: { table: string; cols: string; limit: number }[] = []) {
  return {
    from(table: string) {
      const t = tables[table]
      const q: Record<string, unknown> = {}
      let cols = ''
      const filters: ((r: Row) => boolean)[] = [] // eq/is/not narrow rows; in() stays unfiltered (as before)
      q.select = (c: string) => { cols = c; return q }
      q.in = () => q
      q.eq = (col: string, v: unknown) => { filters.push(r => r[col] === v); return q }
      q.is = (col: string, v: unknown) => { filters.push(r => (r[col] ?? null) === v); return q }
      q.not = (col: string, _op: string, list: string) => { const out = list.replace(/[()]/g, '').split(','); filters.push(r => !out.includes(r[col] as string)); return q }
      q.order = () => q
      q.limit = (n: number) => {
        calls.push({ table, cols, limit: n })
        return Promise.resolve(t.error ? { data: null, error: { message: t.error } } : { data: (t.rows ?? []).filter(r => filters.every(f => f(r))).slice(0, n), error: null })
      }
      return q
    },
  }
}
const req = (i: number, extra: Row = {}) => ({ id: `r${i}`, task_id: `t${i}`, status: 'awaiting_approval', updated_at: 'x', cloud_start_claimed_at: 'c', cloud_pr_url: `https://github.com/o/r/pull/${i}`, ...extra })

describe('loadLinkedRequests', () => {
  it('a history at the row limit shows the note and keeps the newest tasks\' PR links', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const rows = Array.from({ length: REQUEST_ROW_LIMIT + 40 }, (_, i) => req(i)) // index 0 = newest
    const ids = rows.map(r => r.task_id as string)
    const { linked, note } = await loadLinkedRequests(fake({ mc_requests: { rows }, cloud_sessions: { rows: [] } }), 'p1', ids, [])
    expect(note).toBe(LOAD_NOTE)
    expect(linked.t0.cloud_pr_url).toBe('https://github.com/o/r/pull/0')
    expect(linked[`t${REQUEST_ROW_LIMIT - 1}`]).toBeDefined()
    expect(linked[`t${REQUEST_ROW_LIMIT + 1}`]).toBeUndefined()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[project p1]'), expect.anything())
  })

  it('under the limit: no note; every read has an explicit limit; done cards use the narrow projection and the done cap', async () => {
    const calls: { table: string; cols: string; limit: number }[] = []
    const doneIds = Array.from({ length: DONE_CARD_LIMIT + 10 }, (_, i) => `d${i}`)
    const { note } = await loadLinkedRequests(fake({ mc_requests: { rows: [req(1)] }, cloud_sessions: { rows: [] } }, calls), 'p1', ['t1'], doneIds)
    expect(note).toBeNull()
    expect(calls.every(c => c.limit > 0)).toBe(true)
    const done = calls.find(c => !c.cols.includes('plan,'))!
    expect(done.cols).not.toMatch(/\bplan\b|artifact_refs/)
    expect(done.cols).toContain('cloud_pr_url')
  })

  it('aggregates ledger rows per request in one pass', async () => {
    const rows = [req(1), req(2), req(3)]
    const sessions = [
      { request_id: 'r1', cost_cents: 100, cost_recorded_at: 't' }, { request_id: 'r1', cost_cents: 25, cost_recorded_at: 't' },
      { request_id: 'r2', cost_cents: 40, cost_recorded_at: 't' }, { request_id: 'r2', cost_cents: null, cost_recorded_at: null },
    ]
    const { linked } = await loadLinkedRequests(fake({ mc_requests: { rows }, cloud_sessions: { rows: sessions } }), 'p1', ['t1', 't2', 't3'], [])
    expect(linked.t1.cloud_cost_cents).toBe(125)
    expect(linked.t1.cloud_cost_open).toBe(false)
    expect(linked.t2.cloud_cost_cents).toBe(40)
    expect(linked.t2.cloud_cost_open).toBe(true)
    expect(linked.t3.cloud_cost_cents).toBeUndefined()
  })

  it('request read error: note + log, not an empty card that looks like no builds', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { linked, note } = await loadLinkedRequests(fake({ mc_requests: { error: 'boom' } }), 'p9', ['t1'], [])
    expect(note).toBe(LOAD_NOTE)
    expect(linked).toEqual({})
    expect(console.error).toHaveBeenCalledWith('[project p9] mc_requests read failed', 'boom')
  })

  it('ledger read error: cost is unavailable (not absent), card says so', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { linked, note } = await loadLinkedRequests(fake({ mc_requests: { rows: [req(1)] }, cloud_sessions: { error: 'down' } }), 'p2', ['t1'], [])
    expect(note).toBe(LOAD_NOTE)
    expect(linked.t1.cloud_cost_unavailable).toBe(true)
    expect(cloudCardView(linked.t1 as never)!.cost).toMatch(/^unavailable/)
    expect(console.error).toHaveBeenCalledWith('[project p2] cloud_sessions read failed', 'down')
  })

  it('returns open task-less requests for this project only (no finished ones, no other project)', async () => {
    const o = (id: string, extra: Row = {}) => ({ id, task_id: null, project_id: 'p1', status: 'submitted', assigned_to: 'hermes', updated_at: 'x', ...extra })
    const rows = [o('open'), o('done', { status: 'completed' }), o('other', { project_id: 'p2' }), req(7, { project_id: 'p1' })]
    const { orphans, linked } = await loadLinkedRequests(fake({ mc_requests: { rows }, cloud_sessions: { rows: [] } }), 'p1', ['t7'], [])
    expect(orphans.map(r => r.id)).toEqual(['open'])
    expect(Object.keys(linked)).toEqual(['t7'])
  })
})
