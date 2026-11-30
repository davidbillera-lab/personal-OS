/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
// CodexQC round 2 fixes for the cloud finisher (PR #54) and the pre-review audit: task completion only at the approval
// transition, PR validated before the status, recovery fairness, durable start failure, rate limits, plus audit fixes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real QC core (lib/codex-qc.ts) reads tasks through createAdminSupabaseClient: point it at the rig's tables.
const h = vi.hoisted(() => ({ tables: null as any, route: vi.fn() }))
vi.mock('@/lib/supabase', async () => {
  const { memDb } = await import('./helpers/cloud-rig')
  return { createAdminSupabaseClient: () => { if (!h.tables) throw new Error('inject a client'); return memDb(h.tables) } }
})
vi.mock('@/lib/models/router', () => ({ routeTask: (...a: unknown[]) => h.route(...a) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import {
  QC_ADMISSION_MS, blockStartFailure, defaultFinishDeps, finishCloudBuild, makeDeadline, reconcileCloudBuilds, startCloudBuild,
} from '@/lib/cloud-build'
import { GitHubHttpError, readBlob, readTree } from '@/lib/github'
import { ENV, HEAD, REPO, T0, iso, rig, uid, type Rig } from './helpers/cloud-rig'

const ID = uid(1)
const MIN = 60_000
const HOUR = 3_600_000
const fin = (r: Rig, deps = r.deps(), deadline = makeDeadline(r.clock.t)) => finishCloudBuild(ID, { deadline, deps })
const reconcile = (r: Rig, deadline = makeDeadline(r.clock.t)) => reconcileCloudBuilds({ deadline, deps: r.deps() })
const SHIP_REPORT = '# Codex QC Review — SHIP\n**Verdict:** SHIP ✅\n'
const boardCalls = () => h.route.mock.calls.filter(c => (c[0] as any).purpose === 'ship_advisory_board')

beforeEach(() => {
  h.tables = null
  h.route.mockReset()
  h.route.mockImplementation(async (input: any) => (input.purpose === 'ship_advisory_board'
    ? { text: '{"verdict":"keep","reasoning":"ready"}', model: 'm', cost_usd: 0 }
    : { text: SHIP_REPORT, model: 'gpt-6.2-sol', cost_usd: 0.01, finish_reason: 'stop' }))
})
afterEach(() => vi.restoreAllMocks())

// ---- 1. the task is completed only at the approval transition (real QC core, provider mocked) -----------------------------

// The rig with the REAL reviewer runner and the REAL task completer; only the model call is faked.
function realQcRig() {
  const r = rig()
  h.tables = r.tables
  r.tables.tasks = [{ id: 't1', project_id: 'p1', title: 'T', generated_spec: 's', status: 'in_progress', codex_qc_status: null, codex_qc_notes: null, codex_qc_run_id: null, codex_qc_run_started_at: null }]
  r.tables.agent_handoffs = [{ id: 'h1', task_id: 't1', status: 'in_progress' }]
  const real = defaultFinishDeps({ supabase: r.db, env: r.env })
  const deps = () => r.deps({ qc: real.qc, completeTask: real.completeTask })
  return { r, deps, task: () => r.tables.tasks[0] }
}

describe('task completion happens only at the approval transition', () => {
  it('SHIP, then the PR write fails: the request defers, the task stays in review with its verdict, no board, no handoff', async () => {
    const { r, deps, task } = realQcRig()
    r.seedBuild()
    const write = r.github.write
    r.github.write = async (op: any, ctx: any, t: number) => {
      if (op.kind === 'open_draft_pr') throw new GitHubHttpError(502, 'bad gateway')
      return write(op, ctx, t)
    }
    expect(await fin(r, deps())).toMatchObject({ state: 'deferred', why: 'error' })
    expect(task()).toMatchObject({ codex_qc_status: 'passed', status: 'review' })
    expect(r.tables.agent_handoffs[0].status).toBe('in_progress')
    expect(boardCalls()).toHaveLength(0)
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_outcome: null })
  })

  it('SHIP, then an invalid existing PR: the request is blocked and the task stays in review', async () => {
    const { r, deps, task } = realQcRig()
    r.seedBuild()
    r.g.prs.push({ number: 9, html_url: 'u', state: 'closed', merged: false, draft: true, base_ref: 'main', head_ref: `mc-review-${ID}`, head_sha: HEAD, head_repo: REPO, base_repo: REPO })
    expect(await fin(r, deps())).toEqual({ state: 'finished', status: 'blocked' })
    expect(task()).toMatchObject({ codex_qc_status: 'passed', status: 'review' })
    expect(boardCalls()).toHaveLength(0)
    expect(r.g.statuses).toEqual([]) // and no pass mark was posted (item 2)
  })

  it('SHIP reaching awaiting_approval completes the task once and runs the board once, even when the tail replays', async () => {
    const { r, deps, task } = realQcRig()
    r.seedBuild()
    let failOnce = true // the final status write fails once, after the task was completed: the tail replays
    r.fault = (t, m, p) => {
      if (t === 'mc_requests' && m === 'update' && p?.status === 'awaiting_approval' && failOnce) { failOnce = false; return 'db down' }
      return null
    }
    expect(await fin(r, deps())).toMatchObject({ state: 'deferred', why: 'error' })
    expect(task().status).toBe('done')
    r.tick(MIN)
    expect(await fin(r, deps())).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(task().status).toBe('done')
    expect(r.tables.agent_handoffs[0]).toMatchObject({ status: 'done', github_commit_url: `https://github.com/${REPO}/commit/${HEAD}` })
    expect(boardCalls()).toHaveLength(1)
    expect(r.tables.projects[0].ship_ab_verdict).toBe('keep')
    expect(r.sent).toHaveLength(1)
  })

  it('FIX-FIRST reaching awaiting_approval leaves the task in review', async () => {
    const { r, deps, task } = realQcRig()
    h.route.mockResolvedValue({ text: '# Codex QC Review\n**Verdict:** FIX-FIRST ⚠️\n', model: 'm', cost_usd: 0, finish_reason: 'stop' })
    r.seedBuild()
    expect(await fin(r, deps())).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(task()).toMatchObject({ codex_qc_status: 'issues_found', status: 'review' })
  })

  it('a provider outage (529) or a database error in the reviewer is a defer, never "QC didn\'t complete"', async () => {
    const { r, deps } = realQcRig()
    h.route.mockRejectedValue(Object.assign(new Error('overloaded'), { status: 529 }))
    r.seedBuild()
    expect(await fin(r, deps())).toMatchObject({ state: 'deferred', why: 'error' })
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_qc: null })
    expect(r.g.calls.writes).toEqual(['create_ref'])

    const r2 = rig()
    r2.seedBuild()
    r2.qc.impl = async () => ({ error: 'refused', transient: false }) // the reviewer's own answer: terminal, as before
    expect(await fin(r2)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r2.row(ID).cloud_outcome.reason).toBe("QC didn't complete")
  })
})

// ---- 2. the PR is validated before the pass mark ------------------------------------------------------------------------

describe('step 7 order: validate the PR, then the status, then the PR write', () => {
  it.each([['SHIP'], ['FIX-FIRST']])('%s with an invalid existing PR: no set_status call at all', async verdict => {
    const r = rig()
    r.seedBuild()
    r.qc.impl = async () => ({ verdict, notes: 'n' })
    r.g.prs.push({ number: 3, html_url: 'u', state: 'open', merged: false, draft: true, base_ref: 'dev', head_ref: `mc-review-${ID}`, head_sha: HEAD, head_repo: REPO, base_repo: REPO })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.g.calls.writes).not.toContain('set_status')
    expect(r.g.statuses).toEqual([])
  })

  it('with no PR: the draft is opened and saved before the status is posted (round 3: PR first, then the mark)', async () => {
    const r = rig()
    r.seedBuild()
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.calls.writes).toEqual(['create_ref', 'open_draft_pr', 'set_status'])
  })
})

// ---- 3. recovery fairness -------------------------------------------------------------------------------------------------

describe('probes and stall cleanup have their own budget', () => {
  // Three marked rows that defer on every run (their session read always fails), seeded ahead of a stalled session.
  const world = (env = ENV) => {
    const r = rig({ env })
    for (let k = 1; k <= 3; k++) r.hooks.failGet.add(r.seedBuild(k).sid)
    const stalled = r.seedBuild(4, { cloud_finish_requested_at: null, cloud_start_claimed_at: iso(T0 - 3 * HOUR) }, { status: 'running' })
    return { r, stalled }
  }

  it('three permanently deferring marked rows ahead of a stalled session: the stall is handled in the first run, and they keep deferring', async () => {
    const { r, stalled } = world()
    const out = await reconcile(r)
    expect(out.stalled).toEqual([stalled.id])
    expect(r.row(stalled.id)).toMatchObject({ status: 'blocked', blocker: 'cloud build stalled' })
    expect(r.calls.archive).toContain(stalled.sid)
    for (let k = 1; k <= 3; k++) expect(r.row(uid(k)).status).toBe('in_progress')
    r.tick(MIN)
    const again = await reconcile(r)
    expect(again.finishes.map(f => f.result.state)).toEqual(['deferred', 'deferred', 'deferred'])
  })

  it('with GitHub read missing, a stalled session is still ended and an idle one gets its marker (and waits for GitHub)', async () => {
    const { r, stalled } = world({ ...ENV, GITHUB_PAT: undefined })
    const idle = r.seedBuild(5, { cloud_finish_requested_at: null })
    const out = await reconcile(r)
    expect(r.row(stalled.id).status).toBe('blocked')
    expect(r.tables.cloud_sessions.find(l => l.session_id === stalled.sid)!.ended_at).toBeTruthy()
    expect(r.row(idle.id)).toMatchObject({ status: 'in_progress', cloud_outcome: null })
    expect(r.row(idle.id).cloud_finish_requested_at).toBeTruthy()
    expect(r.g.repos.size).toBe(0)
    expect(out.findings.join('\n')).toMatch(/finish recovery \(GITHUB_PAT\)/)
  })

  it('leased markerless rows are excluded in the query, so they cannot take the probe places', async () => {
    const r = rig()
    for (let k = 1; k <= 25; k++) r.seedBuild(k, { cloud_finish_requested_at: null, cloud_finish_lease_id: 'other', cloud_finish_lease_at: iso(T0 - 1000) }, { status: 'running' })
    const idle = r.seedBuild(26, { cloud_finish_requested_at: null })
    await reconcile(r)
    expect(r.row(idle.id).status).toBe('awaiting_approval') // probed, marked, then finished in the same run
  })
})

// ---- 4. durable start failure ----------------------------------------------------------------------------------------------

describe('a definitive start failure is saved before it is reported', () => {
  const unstarted = (r: Rig) => {
    const { id, sid } = r.seedBuild(1, { cloud_session_id: null, cloud_branch: null, cloud_finish_requested_at: null, cloud_start_claimed_at: iso(T0 - 10 * MIN) })
    r.tables.cloud_sessions.splice(r.tables.cloud_sessions.findIndex(l => l.session_id === sid), 1)
    return id
  }
  const startListings = (r: Rig) => r.calls.list.filter((q: any) => q.createdAtGte !== iso(r.clock.t - 48 * HOUR))

  it('the lease claim fails after the write: recovery settles the row with the original reason and lists no sessions for it', async () => {
    const r = rig()
    const id = unstarted(r)
    let failClaim = true
    r.fault = (t, m, p) => {
      if (t === 'mc_requests' && m === 'update' && p?.cloud_finish_lease_id && failClaim) { failClaim = false; return 'db down' }
      return null
    }
    expect(await blockStartFailure(r.db, id, '400 agent not found', r.deps(), 'Build 1')).toBe(true)
    expect(r.row(id)).toMatchObject({ status: 'in_progress', cloud_outcome: { status: 'blocked', reason: 'Cloud build did not start: 400 agent not found' } })
    expect(r.sent).toEqual([])
    await reconcile(r)
    expect(r.row(id)).toMatchObject({ status: 'blocked', blocker: 'Cloud build did not start: 400 agent not found' })
    expect(r.sent[0]).toContain('400 agent not found')
    expect(startListings(r)).toEqual([])
  })

  it('the tail fails mid-way (the status write): the same, with no second ping', async () => {
    const r = rig()
    const id = unstarted(r)
    let failStatus = true
    r.fault = (t, m, p) => {
      if (t === 'mc_requests' && m === 'update' && p?.status === 'blocked' && failStatus) { failStatus = false; return 'db down' }
      return null
    }
    expect(await blockStartFailure(r.db, id, '403 forbidden', r.deps(), 'Build 1')).toBe(true)
    expect(r.row(id).status).toBe('in_progress')
    expect(r.sent).toHaveLength(1)
    await reconcile(r)
    expect(r.row(id)).toMatchObject({ status: 'blocked', blocker: 'Cloud build did not start: 403 forbidden' })
    expect(r.sent).toHaveLength(1)
    expect(startListings(r)).toEqual([])
  })

  it('end to end: a 400 from create with the claim failing still reports blocked, and a finish retry replays it without a session', async () => {
    const r = rig()
    const id = unstarted(r)
    let failClaim = true
    r.fault = (t, m, p) => {
      if (t === 'mc_requests' && m === 'update' && p?.cloud_finish_lease_id && failClaim) { failClaim = false; return 'db down' }
      return null
    }
    const client = { beta: { sessions: { create: async () => { throw Object.assign(new Error('bad'), { status: 400 }) } } } }
    expect(await startCloudBuild(id, { supabase: r.db, client: client as any, env: r.env, finish: r.deps() })).toMatchObject({ ok: false, kind: 'blocked' })
    expect(await finishCloudBuild(id, { deadline: makeDeadline(r.clock.t), deps: r.deps() })).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(id).blocker).toBe('Cloud build did not start: 400 bad')
  })
})

// ---- 5. rate limits are transient ---------------------------------------------------------------------------------------------

describe('a GitHub rate limit is never an outcome', () => {
  const res = (status: number, headers: Record<string, string> = {}, body = '{}') => new Response(body, { status, headers })
  const err = async (r: Response) => readBlob(REPO, 'a'.repeat(40), { token: 't', fetchImpl: (async () => r) as any }).then(() => { throw new Error('expected an error') }, e => e as GitHubHttpError)

  it('keeps the rate-limit signals and classifies them', async () => {
    expect((await err(res(403, { 'x-ratelimit-remaining': '0' }))).throttled).toBe(true)
    expect((await err(res(403, { 'retry-after': '60' }))).throttled).toBe(true)
    expect((await err(res(403, {}, '{"message":"You have exceeded a secondary rate limit."}'))).throttled).toBe(true)
    expect((await err(res(429))).throttled).toBe(true)
    const plain = await err(res(403, { 'x-ratelimit-remaining': '4999' }, '{"message":"Resource not accessible"}'))
    expect(plain).toMatchObject({ status: 403, throttled: false, rateLimit: { remaining: '4999', retryAfter: null, secondary: false } })
  })

  it('a throttled 403 on a blob read defers with the marker kept; a plain 403 still blocks', async () => {
    const r = rig()
    r.seedBuild()
    r.github.blob = async () => { throw new GitHubHttpError(403, 'API rate limit exceeded', { remaining: '0', retryAfter: null, secondary: false }) }
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_finish_lease_id: null })
    expect(r.row(ID).cloud_finish_requested_at).toBeTruthy()

    const r2 = rig()
    r2.seedBuild()
    r2.github.blob = async () => { throw new GitHubHttpError(403, 'forbidden') }
    expect(await fin(r2)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r2.row(ID).cloud_outcome.reason).toMatch(/base commit could not be read/)
  })

  it('a throttled diff read defers too (429)', async () => {
    const r = rig()
    r.seedBuild()
    r.g.diff = new GitHubHttpError(429, 'slow down')
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    expect(r.row(ID).cloud_outcome).toBeNull()
  })
})

// ---- audit fixes ---------------------------------------------------------------------------------------------------------------

describe('pre-review audit', () => {
  it('P2: a checkpoint write that matches no row (the lease is gone) stops the run before any GitHub write', async () => {
    const r = rig()
    r.seedBuild()
    const mergeBase = r.github.mergeBase
    r.github.mergeBase = async (...a) => { r.row(ID).cloud_finish_lease_id = 'someone-else'; return mergeBase(...a) }
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error', error: expect.stringMatching(/matched no row/) })
    expect(r.g.calls.writes).toEqual([])
    expect(r.row(ID).cloud_outcome).toBeNull()
  })

  it('P3: no build branch AND no readable main is a defer, not "agent pushed nothing"', async () => {
    const r = rig()
    r.seedBuild()
    r.g.branches.clear() // the token cannot see the repo at all: every ref reads as missing
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    expect(r.row(ID).cloud_outcome).toBeNull()
    const r2 = rig()
    r2.seedBuild()
    r2.g.branches.delete(`mc-build-${ID}`) // main is readable: the branch really is missing
    expect(await fin(r2)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r2.row(ID).cloud_outcome.reason).toMatch(/agent pushed nothing/)
  })

  it('P3/P7: a tree response without a tree is an error, never an empty tree', async () => {
    const f = (async () => new Response('{"sha":"x"}', { status: 200 })) as any
    await expect(readTree(REPO, 'a'.repeat(40), { token: 't', fetchImpl: f })).rejects.toThrow(/unexpected form/)
  })

  it('P5: a proof that ends past the reviewer admission point is checkpointed, and the run defers before the reviewer', async () => {
    const r = rig()
    r.seedBuild()
    // 152 s left when the input is read: the diff read takes 5 s, so the reviewer cannot be admitted after it. Since round 3
    // the proof still runs (a saved proof is never wasted) and the next run skips it.
    r.github.compareDiff = async () => { r.tick(5_000); return r.g.diff as string }
    const deadline = makeDeadline(r.clock.t - (280_000 - (QC_ADMISSION_MS + 2_000)))
    expect(await fin(r, r.deps(), deadline)).toEqual({ state: 'deferred', why: 'no_time' })
    expect(r.g.calls.blobs).toHaveLength(1)
    expect(r.row(ID).cloud_review_input).toMatchObject({ repo: REPO, head_sha: HEAD })
    expect(r.qc.calls).toEqual([])
  })
})
