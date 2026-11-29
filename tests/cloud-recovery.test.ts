import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => { throw new Error('inject a client') } }))

import { START_NOT_FOUND_REASON, makeDeadline, reconcileCloudBuilds, reconcileOnCron } from '@/lib/cloud-build'
import { ENV, T0, iso, rig, summaryText, uid, type Rig } from './helpers/cloud-rig'

const HOUR = 3_600_000
const MIN = 60_000
const run = (r: Rig, deadline = makeDeadline(r.clock.t)) => reconcileCloudBuilds({ deadline, deps: r.deps() })
const mkSession = (r: Rig, id: string, over: Record<string, unknown> = {}) => {
  r.sessions.set(id, {
    id, status: 'idle', archived_at: null, agent: { model: { id: 'claude-sonnet-5-5' } },
    usage: { input_tokens: 10, output_tokens: 5, list_cost: { amount: '150', currency: 'USD' } }, final: { text: summaryText() }, ...over,
  })
}
// A start whose session id never reached the row: claimed `ago` ms ago, no session, nothing on the ledger.
const seedStart = (r: Rig, k = 1, ago = 20 * MIN) => {
  const { id, sid } = r.seedBuild(k, { cloud_session_id: null, cloud_finish_requested_at: null, cloud_branch: null, cloud_start_claimed_at: iso(T0 - ago) })
  r.tables.cloud_sessions.splice(r.tables.cloud_sessions.findIndex(l => l.session_id === sid), 1)
  r.sessions.delete(sid)
  return id
}
const listTagged = (r: Rig) => () => ({ data: [...r.sessions.values()].filter(s => s.metadata?.mc_request_id), nextPage: null })
const ledger = (r: Rig, sid: string) => r.tables.cloud_sessions.find(l => l.session_id === sid)!

describe('start recovery', () => {
  it('two matching sessions: crash after the ledger insert, then after adoption: both end up ended and costed once', async () => {
    const r = rig()
    const id = seedStart(r)
    mkSession(r, 's_old', { status: 'running', created_at: iso(T0 - 15 * MIN), metadata: { mc_request_id: id } })
    mkSession(r, 's_new', { created_at: iso(T0 - 10 * MIN), metadata: { mc_request_id: id } })
    r.setList(listTagged(r))
    r.fault = (t, m, p) => { if (t === 'mc_requests' && m === 'update' && p?.cloud_session_id) { r.fault = null; return 'crash before adoption' } return null }

    const run1 = await run(r) // crash after the ledger insert, before adoption
    expect(run1.adopted).toEqual([])
    expect(run1.findings.join('\n')).toContain('start recovery failed')
    expect(r.tables.cloud_sessions.map(l => l.session_id).sort()).toEqual(['s_new', 's_old'])
    expect(r.row(id).cloud_session_id).toBeNull()

    r.setList(() => ({ data: [], nextPage: null })) // the next run needs no listing: the ledger already has both
    const run2 = await run(r)
    expect(run2.adopted).toEqual([id])
    expect(r.row(id).cloud_session_id).toBe('s_old') // the oldest wins
    expect(r.calls.archive).toEqual([]) // nothing ended yet: before adoption neither session was eligible

    const run3 = await run(r) // crash after adoption changes nothing; the sweep ends the extra, never the adopted session
    expect(run3.swept).toBe(1)
    expect(r.calls.archive).toEqual(['s_new'])
    expect(r.calls.interrupt).toEqual([])
    expect(r.costRows()).toHaveLength(1)

    r.sessions.get('s_old').status = 'idle'
    await run(r) // finish recovery: idle, no marker -> marker -> finish
    expect(r.row(id).status).toBe('awaiting_approval')
    expect(r.costRows()).toHaveLength(2) // one per session, never a duplicate
    expect(new Set(r.costRows().map(c => c.id)).size).toBe(2)
    expect(ledger(r, 's_old').ended_at && ledger(r, 's_old').cost_recorded_at).toBeTruthy()
    expect(ledger(r, 's_new').ended_at && ledger(r, 's_new').cost_recorded_at).toBeTruthy()
    expect(r.row(id).result_summary).toContain('Extra sessions (ended by the sweep): s_new.')
  })

  it('two recovery runs preferring different sessions: exactly one adoption wins, the other session is swept as an extra while the request builds', async () => {
    const r = rig()
    const id = seedStart(r)
    mkSession(r, 's_old', { status: 'running', created_at: iso(T0 - 15 * MIN), metadata: { mc_request_id: id } })
    mkSession(r, 's_new', { status: 'running', created_at: iso(T0 - 10 * MIN), metadata: { mc_request_id: id } })
    r.setList(listTagged(r))
    // the other run gets there first and adopts the NEWER session, right before our conditional update
    r.fault = (t, m, p) => { if (t === 'mc_requests' && m === 'update' && p?.cloud_session_id === 's_old') { r.fault = null; r.row(id).cloud_session_id = 's_new' } return null }
    const out = await run(r)
    expect(out.adopted).toEqual([]) // our update matched no row
    expect(r.row(id).cloud_session_id).toBe('s_new')
    await run(r)
    expect(r.calls.interrupt).toEqual(['s_old']) // the extra is ended while the request is still building
    expect(r.calls.archive).toEqual(['s_old'])
    expect(r.row(id).status).toBe('in_progress')
    expect(ledger(r, 's_new').ended_at).toBeFalsy() // the adopted session of a building request is never ended by the sweep
  })

  it('a listing that times out (never reaches its last page) is unknown, never not-found, even past 30 minutes', async () => {
    const r = rig({ callMs: 10_000 })
    const id = seedStart(r, 1, 31 * MIN)
    r.setList(() => ({ data: [], nextPage: 'more' }))
    const out = await run(r)
    expect(out.startBlocked).toEqual([])
    expect(r.row(id)).toMatchObject({ status: 'in_progress', cloud_outcome: null })
    expect(r.sent.filter(t => t.includes('Cloud build blocked'))).toEqual([])
  })

  it('a start claim older than 24 h with an incomplete search is reported, not blocked', async () => {
    const r = rig()
    const id = seedStart(r, 1, 25 * HOUR)
    r.setList(() => { throw new Error('anthropic down') })
    const out = await run(r)
    expect(out.findings.join('\n')).toContain(`request ${id} has no session 25 h after its start claim`)
    expect(r.row(id).status).toBe('in_progress')
  })

  it('not found goes through the terminal tail with the exact message and a ping, then a late session is caught by the orphan scan, ended and costed', async () => {
    const r = rig()
    const id = seedStart(r, 1, 31 * MIN)
    const first = await run(r)
    expect(first.startBlocked).toEqual([id])
    expect(r.row(id)).toMatchObject({ status: 'blocked' })
    expect(r.row(id).cloud_outcome.reason).toBe(START_NOT_FOUND_REASON)
    expect(r.sent.some(t => t.includes('Cloud build blocked'))).toBe(true)

    mkSession(r, 's_late', { status: 'running', created_at: iso(T0 + 5 * MIN), metadata: { mc_request_id: id } }) // the create landed late
    r.setList(listTagged(r))
    r.clock.t += 12 * HOUR
    const second = await run(r)
    expect(second.orphansAdded).toBe(1)
    expect(r.row(id).status).toBe('blocked') // never reopened
    await run(r)
    expect(r.calls.interrupt).toEqual(['s_late'])
    expect(ledger(r, 's_late').ended_at && ledger(r, 's_late').cost_recorded_at).toBeTruthy()
    expect(r.costRows()).toHaveLength(1)
  })

  it('the orphan scan ignores untagged sessions, reports one that names no request, and never re-adds a known one', async () => {
    const r = rig()
    const { id, sid } = r.seedBuild()
    mkSession(r, 'untagged', { created_at: iso(T0) })
    mkSession(r, 'ghost', { created_at: iso(T0), metadata: { mc_request_id: uid(999) } })
    r.setList(() => ({ data: [...r.sessions.values()].map(s => ({ ...s, ...(s.id === sid ? { metadata: { mc_request_id: id } } : {}) })), nextPage: null }))
    const out = await run(r)
    expect(out.orphansAdded).toBe(0)
    expect(out.findings.join('\n')).toContain('names a request that does not exist')
    expect(r.tables.cloud_sessions.map(l => l.session_id)).toEqual([sid])
  })
})

describe('the stall rule goes through the terminal tail', () => {
  const stalledRow = (r: Rig, over: Record<string, unknown> = {}) =>
    r.seedBuild(1, { cloud_finish_requested_at: null, cloud_start_claimed_at: iso(T0 - 3 * HOUR), ...over }, { status: 'running' })

  it('a session still running 2 hours after the claim: ended, costed, blocked, pinged', async () => {
    const r = rig()
    const { id, sid } = stalledRow(r)
    const out = await run(r)
    expect(out.stalled).toEqual([id])
    expect(r.row(id).status).toBe('blocked')
    expect(r.row(id).cloud_outcome.reason).toBe('cloud build stalled')
    expect(r.calls.interrupt).toEqual([sid])
    expect(r.calls.archive).toEqual([sid])
    expect(r.costRows()).toHaveLength(1)
    expect(r.sent.some(t => t.includes('Cloud build blocked') && t.includes('cloud build stalled'))).toBe(true)
    expect(r.g.prs).toEqual([])
  })

  it('the same when a stale marker sends it through finishing first', async () => {
    const r = rig()
    const { id } = stalledRow(r, { cloud_finish_requested_at: iso(T0 - HOUR) })
    const out = await run(r)
    expect(out.stalled).toEqual([id])
    expect(r.row(id).status).toBe('blocked')
  })

  it('under 2 hours it is left alone', async () => {
    const r = rig()
    const { id } = stalledRow(r, { cloud_start_claimed_at: iso(T0 - HOUR) })
    const out = await run(r)
    expect(out.stalled).toEqual([])
    expect(r.row(id)).toMatchObject({ status: 'in_progress', cloud_finish_requested_at: null })
    expect(r.calls.interrupt).toEqual([])
  })
})

describe('finish recovery selection', () => {
  it('picks stale markers, expired leases and idle sessions with no marker; skips live leases and running sessions', async () => {
    const r = rig()
    r.seedBuild(1) // stale marker, no lease
    r.seedBuild(2, { cloud_finish_lease_id: 'held', cloud_finish_lease_at: iso(T0 - MIN) }) // live lease
    r.seedBuild(3, { cloud_finish_lease_id: 'dead', cloud_finish_lease_at: iso(T0 - 7 * MIN) }) // expired lease
    r.seedBuild(4, { cloud_finish_requested_at: null }) // idle session, no marker
    r.seedBuild(5, { cloud_finish_requested_at: null }, { status: 'running' }) // still building
    const out = await run(r)
    expect(out.finishes.map(f => f.id).sort()).toEqual([uid(1), uid(3), uid(4)])
    for (const k of [1, 3, 4]) expect(r.row(uid(k)).status).toBe('awaiting_approval')
    expect(r.row(uid(2))).toMatchObject({ status: 'in_progress', cloud_outcome: null })
    expect(r.row(uid(5))).toMatchObject({ status: 'in_progress', cloud_finish_requested_at: null })
  })

  it('stops picking up rows once under 60 s remain', async () => {
    const r = rig()
    r.seedBuild(1)
    const out = await run(r, makeDeadline(r.clock.t - 230_000)) // 50 s left
    expect(out.finishes).toEqual([])
    expect(r.row(uid(1))).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_finish_lease_id: null })
    expect(r.row(uid(1)).cloud_finish_requested_at).toBeTruthy()
    expect(r.qc.calls).toEqual([])
  })

  it('finishes at most three per run, the rest wait for the next', async () => {
    const r = rig()
    for (const k of [1, 2, 3, 4]) r.seedBuild(k)
    expect((await run(r)).finishes).toHaveLength(3)
    expect((await run(r)).finishes).toHaveLength(1)
  })
})

describe('the ledger sweep', () => {
  const finished = (r: Rig, k = 1, session: Record<string, unknown> = {}) =>
    r.seedBuild(k, { status: 'blocked', cloud_finish_requested_at: null }, { status: 'running', ...session })

  it('sets ended_at only after confirmation and records cost only after ended_at; retries when the end call fails', async () => {
    const r = rig()
    const { sid } = finished(r)
    r.hooks.archiveNoop = true // the archive call "succeeds" but the re-fetch does not show it ended
    await run(r)
    expect(ledger(r, sid)).toMatchObject({ ended_at: null, cost_recorded_at: null })
    expect(r.costRows()).toEqual([])
    r.hooks.archiveNoop = false
    r.hooks.failArchive.add(sid) // the end call itself fails
    await run(r)
    expect(ledger(r, sid)).toMatchObject({ ended_at: null, cost_recorded_at: null })
    expect(r.costRows()).toEqual([])
    r.hooks.failArchive.clear()
    const out = await run(r)
    expect(out.swept).toBe(1)
    expect(ledger(r, sid).ended_at && ledger(r, sid).cost_recorded_at).toBeTruthy()
    expect(r.costRows()).toHaveLength(1)
  })

  it('an ended session with no price yet keeps its cost pending and is retried, never guessed', async () => {
    const r = rig()
    const { sid } = finished(r, 1, { status: 'idle', usage: { input_tokens: 1 } })
    await run(r)
    expect(ledger(r, sid).ended_at).toBeTruthy()
    expect(ledger(r, sid).cost_recorded_at).toBeNull()
    expect(r.costRows()).toEqual([])
    r.sessions.get(sid).usage.list_cost = { amount: '75', currency: 'USD' }
    await run(r)
    expect(ledger(r, sid)).toMatchObject({ cost_cents: 75 })
    expect(r.costRows()).toHaveLength(1)
  })

  it('fairness: rows that fail every time go to the back, so a healthy row behind them is closed by the next run', async () => {
    const r = rig({ callMs: 5000 })
    const failing: string[] = []
    for (let k = 1; k <= 10; k++) {
      const { sid } = finished(r, k)
      r.hooks.failGet.add(sid)
      failing.push(sid)
    }
    const { sid: healthy } = finished(r, 11)
    const out1 = await run(r)
    expect(out1.swept).toBe(0)
    expect(ledger(r, healthy).ended_at).toBeNull() // the sweep ran out of its window on the failing rows
    const tried = () => failing.filter(s => ledger(r, s).last_attempt_at).length
    expect(tried()).toBeLessThan(10)
    // Each run starts with the rows never tried, so the failing ones rotate to the back and the healthy row is reached.
    let swept = 0
    for (let i = 0; i < 12 && !swept; i++) {
      r.clock.t += 12 * HOUR
      swept = (await run(r)).swept
    }
    expect(swept).toBe(1)
    expect(ledger(r, healthy).ended_at && ledger(r, healthy).cost_recorded_at).toBeTruthy()
  })

  it('a ledger row open for 24 hours is reported with its session id in the findings message', async () => {
    const r = rig()
    const { sid } = finished(r)
    ledger(r, sid).discovered_at = iso(T0 - 25 * HOUR)
    r.hooks.failGet.add(sid)
    const out = await run(r)
    expect(out.findings.join('\n')).toContain(sid)
    expect(out.findingsSent).toBe(true)
    expect(r.sent.find(t => t.startsWith('Cloud builds: '))).toMatch(new RegExp(`^Cloud builds: 1 issue\\n- ledger session ${sid}`))
  })
})

describe('reconcile findings and the orphan scan budget', () => {
  it('nothing is sent when there are no findings', async () => {
    const r = rig()
    r.seedBuild(1, { status: 'blocked', cloud_finish_requested_at: null }, { status: 'idle' })
    const out = await run(r)
    expect(out.findings).toEqual([])
    expect(r.sent).toEqual([])
  })

  it('an orphan scan that never completes raises the alert and still lets the sweep finish its known rows', async () => {
    const r = rig({ callMs: 2000 })
    const { sid } = r.seedBuild(1, { status: 'blocked', cloud_finish_requested_at: null }, { status: 'running' })
    r.setList(() => ({ data: [], nextPage: 'more' }))
    const out = await run(r)
    expect(out.swept).toBe(1)
    expect(ledger(r, sid).ended_at && ledger(r, sid).cost_recorded_at).toBeTruthy()
    expect(r.sent.find(t => t.startsWith('Cloud builds: '))).toContain('orphan scan overflow')
  })

  it('a missing start credential (the builder GitHub token) no longer stops Anthropic cleanup', async () => {
    // Archiving sessions and recording cost need the Anthropic key, not the token the build session clones with.
    const r = rig({ env: { ...ENV, CLOUD_BUILD_GITHUB_TOKEN: undefined } })
    const { sid } = r.seedBuild(1, { status: 'blocked', cloud_finish_requested_at: null }, { status: 'running' })
    const out = await run(r)
    expect(out.findings).toEqual([]) // nothing skipped: no phase needs that token
    expect(out.swept).toBe(1)
    expect(ledger(r, sid).ended_at && ledger(r, sid).cost_recorded_at).toBeTruthy()
    expect(r.calls.list).not.toEqual([]) // the orphan scan ran too
  })

  it('with CLOUD_BUILD_ENABLED off, reconcile still runs', async () => {
    const r = rig({ env: { ...ENV, CLOUD_BUILD_ENABLED: 'false' } })
    r.seedBuild()
    const out = await run(r)
    expect(out.finishes).toHaveLength(1)
    expect(r.row(uid(1)).status).toBe('awaiting_approval')
  })

  it('reconcileOnCron never throws: a failure becomes one finding message', async () => {
    const sent: string[] = []
    const out = await reconcileOnCron(T0, { env: ENV, telegram: async t => { sent.push(t); return true } }) // no client injected: building one throws
    expect(out).toBeNull()
    expect(sent).toEqual(['Cloud builds: 1 issue\n- reconcile failed: inject a client'])
  })
})
