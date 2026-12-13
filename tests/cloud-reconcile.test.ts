/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => { throw new Error('inject a client') } }))

import { alertBucket } from '@/lib/alerts/stuck-jobs'
import { A1, A2, memDb, type Row } from './helpers/cloud-rig'
import {
  makeDeadline, reconcileCloudBuilds, sdkCloudApi, START_NOT_FOUND_REASON,
  type CloudApi, type FinishDeps, type SessionLite,
} from '@/lib/cloud-build'

const T0 = Date.parse('2026-11-28T12:00:00Z')
const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const AGENT = 'agent_1'
const ENV = {
  CLOUD_BUILD_ANTHROPIC_API_KEY: 'k1', CLOUD_BUILD_GITHUB_TOKEN: 'k2', CLOUD_BUILD_REVIEW_TOKEN: 'k3', CLOUD_BUILD_AGENT_ID: AGENT,
  CLOUD_BUILD_ENVIRONMENT_ID: 'env_1', CLOUD_BUILD_WEBHOOK_SECRET: 'k4', CLOUD_BUILD_REPOS: 'davidbillera-lab/personal-OS', GITHUB_PAT: 'k5',
}
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const iso = (t: number) => new Date(t).toISOString()

// ---- fakes for the Anthropic and GitHub sides, on a fake clock ------------------------------------

function world(opts: { callMs?: number } = {}) {
  const clock = { t: T0 }
  const callMs = opts.callMs ?? 10_000
  const tick = (ms: number) => { clock.t += ms }
  const sessions = new Map<string, SessionLite & { final?: string }>()
  const calls = { list: [] as any[], archive: [] as string[], interrupt: [] as string[], get: [] as string[] }
  let listImpl: (q: any, t: number) => { data: SessionLite[]; nextPage: string | null } = () => ({ data: [], nextPage: null })
  const api: CloudApi = {
    getSession: async (id, t) => { calls.get.push(id); tick(Math.min(callMs, t)); return { ...sessions.get(id)! } },
    archiveSession: async (id, t) => { calls.archive.push(id); tick(Math.min(callMs, t)); const s = sessions.get(id)!; s.archived_at = iso(clock.t); return { ...s } },
    interrupt: async (id, t) => { calls.interrupt.push(id); tick(Math.min(callMs, t)); sessions.get(id)!.status = 'idle' },
    readFinal: async (id, t) => { tick(Math.min(callMs, t)); return { stopReason: 'end_turn', errored: false, lastAgentText: sessions.get(id)!.final ?? null } },
    listSessions: async (q, t) => { calls.list.push(q); tick(Math.min(callMs, t)); return listImpl(q, t) },
  }
  const sent: string[] = []
  const made = new Set<string>()
  let n = 0
  const deps = (db: any): FinishDeps => ({
    api, supabase: db, env: ENV, now: () => clock.t, uuid: () => `lease-${++n}`,
    telegram: async text => { tick(callMs); sent.push(text); return true },
    qc: async () => { tick(40_000); return { verdict: 'SHIP', notes: 'n' } },
    completeTask: async () => ({ completed: true }),
    github: {
      branchHead: async (_r, branch) => { tick(callMs); return branch.startsWith('mc-review-') && made.has(branch) ? HEAD : null },
      mergeBase: async () => { throw new Error('not expected') },
      blob: async (_r, sha) => { tick(callMs); return Buffer.from(sha === A1 ? 'a\n' : 'b\n') },
      tree: async () => { throw new Error('not expected') },
      compareDiff: async () => { tick(callMs); return 'diff --git a/lib/a.ts b/lib/a.ts\nindex 1..2 100644\n--- a/lib/a.ts\n+++ b/lib/a.ts\n@@ -1 +1 @@\n-a\n+b\n' },
      pulls: async () => { tick(callMs); return [] },
      write: async (op: any, ctx: any) => {
        tick(callMs)
        if (op.kind === 'create_ref') made.add(`mc-review-${ctx.requestId}`)
        return op.kind === 'open_draft_pr' ? { status: 201, url: `https://github.com/davidbillera-lab/personal-OS/pull/${ctx.requestId.slice(-3)}` } : { status: 201 }
      },
    },
  })
  return { clock, tick, sessions, calls, sent, api, deps, setList: (f: typeof listImpl) => { listImpl = f } }
}

const summary = `Done.\n## MC-BUILD-SUMMARY\nHEAD_SHA: ${HEAD}\nCHANGED: lib/a.ts\nTESTS_COMMAND: npx vitest run\nTESTS_RESULT: passed\nNOTES: ok\n## END\n`

describe('sdkCloudApi.listSessions', () => {
  it('always asks for archived sessions, filters by agent and date, pages, and never retries', async () => {
    const list = vi.fn(async () => ({ data: [{ id: 's1', metadata: { mc_request_id: 'r1' } }], next_page: 'cursor-2' }))
    const api = sdkCloudApi(() => ({ beta: { sessions: { list } } }) as never)
    const out = await api.listSessions({ agentId: AGENT, createdAtGte: '2026-11-26T00:00:00.000Z', page: 'cursor-1', limit: 100 }, 15_000)
    expect(list).toHaveBeenCalledWith(
      { agent_id: AGENT, 'created_at[gte]': '2026-11-26T00:00:00.000Z', include_archived: true, limit: 100, page: 'cursor-1' },
      { maxRetries: 0, timeout: 15_000 })
    expect(out).toEqual({ data: [{ id: 's1', metadata: { mc_request_id: 'r1' } }], nextPage: 'cursor-2' })
    await api.listSessions({ agentId: AGENT, createdAtGte: 'x', page: null, limit: 100 }, 1000)
    expect((list.mock.calls[1] as unknown as [any])[0]).not.toHaveProperty('page')
  })
})

describe('start recovery: "unknown" is not "not found"', () => {
  const startRow = (claimedAgoMs: number) => ({
    id: uid(1), title: 'T', project_id: 'p1', task_id: 't1', status: 'in_progress', cloud_start_claimed_at: iso(T0 - claimedAgoMs),
    cloud_session_id: null, cloud_finish_requested_at: null, cloud_finish_lease_id: null, cloud_finish_lease_at: null, cloud_outcome: null, cloud_notified_at: null,
  })
  const run = async (w: ReturnType<typeof world>, db: any) => reconcileCloudBuilds({ deadline: makeDeadline(T0), deps: w.deps(db) })

  it('complete listing, nothing found, over 30 min: blocked with the exact message', async () => {
    const w = world()
    const db = memDb({ mc_requests: [startRow(31 * 60_000)], cloud_sessions: [] })
    await run(w, db)
    const row = db.from('mc_requests')
    const { data } = await row.select().eq('id', uid(1)).maybeSingle()
    expect(data.status).toBe('blocked')
    expect(data.cloud_outcome.reason).toBe(START_NOT_FOUND_REASON)
    expect(w.sent.some(t => t.includes('Cloud build blocked'))).toBe(true)
    expect(w.calls.list.every(q => q.agentId === AGENT)).toBe(true)
  })

  it('incomplete listing (error on a later page): unknown, the row is left alone', async () => {
    const w = world()
    let page = 0
    w.setList(() => { if (page++ === 0) return { data: [], nextPage: 'p2' }; throw new Error('boom') })
    const db = memDb({ mc_requests: [startRow(31 * 60_000)], cloud_sessions: [] })
    const res = await run(w, db)
    const { data } = await db.from('mc_requests').select().eq('id', uid(1)).maybeSingle()
    expect(data.status).toBe('in_progress')
    expect(data.cloud_outcome).toBeNull()
    expect(res.startBlocked).toEqual([])
    expect(res.findings.join('\n')).toContain('start recovery listing failed')
  })

  it('complete listing, nothing found, under 30 min: left as it is', async () => {
    const w = world()
    const db = memDb({ mc_requests: [startRow(10 * 60_000)], cloud_sessions: [] })
    await run(w, db)
    const { data } = await db.from('mc_requests').select().eq('id', uid(1)).maybeSingle()
    expect(data.status).toBe('in_progress')
  })

  it('a listed session tagged with the request is recorded and adopted', async () => {
    const w = world()
    w.setList(() => ({ data: [{ id: 'sess_late', status: 'running', archived_at: null, created_at: iso(T0 - 60_000), metadata: { mc_request_id: uid(1) } }], nextPage: null }))
    const db = memDb({ mc_requests: [startRow(20 * 60_000)], cloud_sessions: [] })
    const res = await run(w, db)
    expect(res.adopted).toEqual([uid(1)])
    const { data } = await db.from('mc_requests').select().eq('id', uid(1)).maybeSingle()
    expect(data.cloud_session_id).toBe('sess_late')
    expect((await db.from('cloud_sessions').select().eq('session_id', 'sess_late').maybeSingle()).data).toMatchObject({ request_id: uid(1) })
  })
})

describe('ledger sweep never ends the adopted session of a request that is still building', () => {
  it('ends an extra, leaves the adopted one, ends rows of finished requests', async () => {
    const w = world({ callMs: 1000 })
    for (const id of ['adopted', 'extra', 'old']) {
      w.sessions.set(id, { id, status: id === 'adopted' ? 'running' : 'idle', archived_at: null, usage: { list_cost: { amount: '100', currency: 'USD' } } } as SessionLite)
    }
    const open = (session_id: string, request_id: string) => ({ session_id, request_id, discovered_at: iso(T0), last_attempt_at: null, ended_at: null, cost_recorded_at: null })
    const db = memDb({
      mc_requests: [
        { id: uid(1), status: 'in_progress', cloud_session_id: 'adopted', cloud_start_claimed_at: iso(T0 - 1000) },
        { id: uid(2), status: 'blocked', cloud_session_id: 'old', cloud_start_claimed_at: iso(T0 - 1000) },
      ],
      cloud_sessions: [open('adopted', uid(1)), open('extra', uid(1)), open('old', uid(2))],
      model_costs: [],
    })
    const res = await reconcileCloudBuilds({ deadline: makeDeadline(T0), deps: w.deps(db) })
    expect(res.swept).toBe(2)
    expect(w.calls.archive.sort()).toEqual(['extra', 'old'])
    expect(w.calls.archive).not.toContain('adopted')
    expect(w.calls.interrupt).not.toContain('adopted')
  })
})

describe('Handle-during item 1: a review-ready request reaches its reviewer', () => {
  it('two consecutive cron runs with the sweep and the orphan scan using their whole budgets', async () => {
    const w = world()
    const rows: Row[] = []
    const ledger: Row[] = []
    // 30 finished requests, each with an open ledger row on a running session: more work than the sweep's 50 s.
    for (let i = 0; i < 30; i++) {
      rows.push({ id: uid(100 + i), status: 'failed', cloud_session_id: `old_${i}` })
      w.sessions.set(`old_${i}`, { id: `old_${i}`, status: 'running', archived_at: null } as SessionLite)
      ledger.push({ session_id: `old_${i}`, request_id: uid(100 + i), discovered_at: iso(T0), last_attempt_at: null, ended_at: null, cost_recorded_at: null })
    }
    // Two requests waiting only for review: paths already checked, no verdict yet.
    for (const n of [1, 2]) {
      rows.push({
        id: uid(n), title: `R${n}`, project_id: 'p1', task_id: `t${n}`, status: 'in_progress', cloud_start_claimed_at: iso(T0 - 3_600_000),
        cloud_session_id: `sess_${n}`, cloud_repo: 'davidbillera-lab/personal-OS', cloud_branch: `mc-build-${uid(n)}`, cloud_head_sha: HEAD, cloud_base_sha: BASE,
        cloud_finish_requested_at: iso(T0 - 600_000), cloud_finish_lease_id: null, cloud_finish_lease_at: null,
        cloud_paths_checked_at: iso(T0 - 500_000), cloud_paths: [{ path: 'lib/a.ts', status: 'modified', old_sha: A1, new_sha: A2, old_mode: '100644', new_mode: '100644', new_size: 2, old_size: 2 }],
        cloud_qc: null, cloud_pr_url: null, cloud_notified_at: null, cloud_outcome: null,
      })
      w.sessions.set(`sess_${n}`, { id: `sess_${n}`, status: 'idle', archived_at: null, usage: { list_cost: { amount: '125', currency: 'USD' } }, final: summary } as any)
      ledger.push({ session_id: `sess_${n}`, request_id: uid(n), discovered_at: iso(T0 - 3_000_000), last_attempt_at: null, ended_at: null, cost_recorded_at: null })
    }
    // A start whose session never got written back: start recovery's search never completes, so it uses its whole budget too.
    rows.push({ id: uid(900), status: 'in_progress', cloud_session_id: null, cloud_start_claimed_at: iso(T0 - 600_000) })
    // The orphan scan never reaches a last page, so it uses its whole 30 s every run.
    w.setList(() => ({ data: [], nextPage: 'more' }))
    const db = memDb({ mc_requests: rows, cloud_sessions: ledger, projects: [{ id: 'p1', repo_url: 'https://github.com/davidbillera-lab/personal-OS' }], model_costs: [] })
    const qcOf = async (n: number) => (await db.from('mc_requests').select().eq('id', uid(n)).maybeSingle()).data.cloud_qc

    const run1 = await reconcileCloudBuilds({ deadline: makeDeadline(w.clock.t), deps: w.deps(db) })
    expect(run1.findings.join('\n')).toContain('orphan scan overflow') // the scan did use its whole budget
    expect(run1.swept).toBeLessThan(30) // and so did the sweep
    expect(w.sent.find(t => t.startsWith('Cloud builds: '))).toMatch(/^Cloud builds: \d+ issues?\n- /) // one separate plain-text findings message
    w.clock.t += 12 * 3_600_000 // the next cron run
    await reconcileCloudBuilds({ deadline: makeDeadline(w.clock.t), deps: w.deps(db) })

    expect((await qcOf(1))?.verdict).toBe('SHIP')
    expect((await qcOf(2))?.verdict).toBe('SHIP')
  })
})

describe('stuck-jobs alerting and cloud rows', () => {
  it('a normal in-progress cloud row (phase null) is not an alert bucket; recovery owns it', () => {
    const r = { id: uid(1), title: 'T', status: 'in_progress', phase: null, blocker: null, updated_at: '2026-11-01T00:00:00Z' }
    expect(alertBucket(r, new Date('2026-11-28T00:00:00Z'))).toBeNull() // stale for weeks, still not flagged
  })
})
