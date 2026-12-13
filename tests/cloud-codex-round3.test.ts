/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
// CodexQC round 3 fixes for the cloud finisher (PR #54): the PR before the mark, the verified-input checkpoint, task
// completion bound to the exact cloud review, bounded QC database calls, and adoption vs "no session" settlement.
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real QC core (lib/codex-qc.ts) reads tasks through createAdminSupabaseClient when it is not given a client: point it
// at the rig's tables, through a client that never hangs (so a test that needs the bounded client fails without it).
const h = vi.hoisted(() => ({ tables: null as any, route: vi.fn() }))
vi.mock('@/lib/supabase', async () => {
  const { memDb } = await import('./helpers/cloud-rig')
  return { createAdminSupabaseClient: () => { if (!h.tables) throw new Error('inject a client'); return memDb(h.tables) } }
})
vi.mock('@/lib/models/router', () => ({ routeTask: (...a: unknown[]) => h.route(...a) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import {
  OutOfTime, START_NOT_FOUND_REASON, boundedDb, defaultFinishDeps, finishCloudBuild, makeDeadline, reconcileCloudBuilds, startCloudBuild,
} from '@/lib/cloud-build'
import { runCodexQCCore } from '@/lib/codex-qc'
import { GitHubHttpError } from '@/lib/github'
import { A1, A2, BASE, HEAD, MAIN2, REPO, T0, diffOf, iso, rig, uid, type Rig } from './helpers/cloud-rig'

const ID = uid(1)
const MIN = 60_000
const fin = (r: Rig, deps = r.deps(), deadline = makeDeadline(r.clock.t)) => finishCloudBuild(ID, { deadline, deps })
const reconcile = (r: Rig, deadline = makeDeadline(r.clock.t)) => reconcileCloudBuilds({ deadline, deps: r.deps() })
const sha256 = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')
const SHIP_REPORT = '# Codex QC Review — SHIP\n**Verdict:** SHIP ✅\n'
const FIX_REPORT = '# Codex QC Review — FIX-FIRST\n**Verdict:** FIX-FIRST ⚠️\n'
const boardCalls = () => h.route.mock.calls.filter(c => (c[0] as any).purpose === 'ship_advisory_board')
const PATHS = [{ path: 'lib/a.ts', status: 'modified', old_sha: A1, new_sha: A2, old_mode: '100644', new_mode: '100644', new_size: 2, old_size: 2 }]
const checkpoint = (over: Record<string, unknown> = {}) => ({ repo: REPO, base_sha: BASE, head_sha: HEAD, diff_sha256: sha256(diffOf(['lib/a.ts'])), verified_at: iso(T0), ...over })
// Pinned, paths checked, waiting only for the reviewer.
const reviewReady = (r: Rig, over: Record<string, unknown> = {}) =>
  r.seedBuild(1, { cloud_head_sha: HEAD, cloud_base_sha: BASE, cloud_paths_checked_at: iso(T0 - 5000), cloud_paths: PATHS, ...over })

beforeEach(() => {
  h.tables = null
  h.route.mockReset()
  h.route.mockImplementation(async (input: any) => (input.purpose === 'ship_advisory_board'
    ? { text: '{"verdict":"keep","reasoning":"ready"}', model: 'm', cost_usd: 0 }
    : { text: SHIP_REPORT, model: 'gpt-6.2-sol', cost_usd: 0.01, finish_reason: 'stop' }))
})
afterEach(() => vi.restoreAllMocks())

// The rig with the REAL reviewer runner and the REAL task completer; only the model call is faked.
function realQcRig() {
  const r = rig()
  h.tables = r.tables
  r.tables.tasks = [{ id: 't1', project_id: 'p1', title: 'T', generated_spec: 's', status: 'in_progress', codex_qc_status: null, codex_qc_notes: null, codex_qc_run_id: null, codex_qc_run_started_at: null }]
  r.tables.agent_handoffs = [{ id: 'h1', task_id: 't1', status: 'in_progress' }]
  const real = defaultFinishDeps({ supabase: r.db, env: r.env })
  const deps = () => r.deps({ qc: real.qc, completeTask: real.completeTask })
  return { r, deps, task: () => r.tables.tasks[0], handoff: () => r.tables.agent_handoffs[0] }
}

// ---- 1. the PR first, then the mark -------------------------------------------------------------------------------------

describe('step 7: the PR is opened and saved before the commit is marked', () => {
  it('the PR create fails: no set_status call, nothing marked, a defer', async () => {
    const r = rig()
    r.seedBuild()
    const write = r.github.write
    const kinds: string[] = []
    r.github.write = async (op: any, ctx: any, t: number) => {
      kinds.push(op.kind)
      if (op.kind === 'open_draft_pr') throw new GitHubHttpError(502, 'bad gateway')
      return write(op, ctx, t)
    }
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    expect(kinds).toEqual(['create_ref', 'open_draft_pr'])
    expect(r.g.statuses).toEqual([])
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_pr_url: null })
  })

  it('the status write fails after the PR is saved: a defer; the replay posts the status on that PR without opening a second', async () => {
    const r = rig()
    r.seedBuild()
    const write = r.github.write
    let failOnce = true
    r.github.write = async (op: any, ctx: any, t: number) => {
      if (op.kind === 'set_status' && failOnce) { failOnce = false; throw new GitHubHttpError(502, 'bad gateway') }
      return write(op, ctx, t)
    }
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    expect(r.row(ID).cloud_pr_url).toBe(`https://github.com/${REPO}/pull/1`)
    expect(r.g.statuses).toEqual([]) // the PR shows no mc/codex-qc status: unreviewed, the safe side
    r.tick(MIN)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.prs).toHaveLength(1)
    expect(r.g.calls.writes.filter(k => k === 'open_draft_pr')).toHaveLength(1)
    expect(r.g.statuses).toHaveLength(1)
    // The description names the reviewed range: both short shas, within GitHub's 140 characters.
    const d = r.g.statuses[0].description
    expect(d).toContain(`${BASE.slice(0, 7)}..${HEAD.slice(0, 7)}`)
    expect(d.length).toBeLessThanOrEqual(140)
  })

  it('a PR this request opened that is no longer listed blocks; nothing is reopened or marked', async () => {
    const r = rig()
    reviewReady(r, { cloud_qc: { repo: REPO, base_sha: BASE, head_sha: HEAD, verdict: 'SHIP', notes: 'n', qc_run_id: 'run-1' }, cloud_pr_url: `https://github.com/${REPO}/pull/7` })
    r.g.branches.set(`mc-review-${ID}`, HEAD)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).blocker).toMatch(/no longer listed/)
    expect(r.g.calls.writes).toEqual([])
  })
})

// ---- 2. the verified review input is checkpointed -----------------------------------------------------------------------

describe('the review-input proof is checkpointed (spec § Handle during the build, items 1 and 4)', () => {
  it('two cron runs, earlier phases using their whole windows, latency on every database, compare and blob call: run 1 verifies and defers, run 2 reaches a saved verdict', async () => {
    const r = rig({ callMs: 10_000, dbMs: 10_000 })
    reviewReady(r)
    // Each run starts 20 s in (the sweep used its whole window) and the orphan scan's listing takes its 10 s.
    await reconcile(r, makeDeadline(r.clock.t - 20_000))
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_qc: null, cloud_outcome: null, cloud_finish_lease_id: null })
    expect(r.row(ID).cloud_review_input).toEqual(checkpoint({ verified_at: expect.any(String) }))
    expect(r.g.calls.blobs).toHaveLength(1)
    expect(r.qc.calls).toEqual([]) // the proof ended past the admission point: deferred before the reviewer was paid for

    r.tick(15 * MIN)
    await reconcile(r, makeDeadline(r.clock.t - 20_000))
    expect(r.qc.calls).toHaveLength(1)
    expect(r.row(ID).cloud_qc).toMatchObject({ verdict: 'SHIP', head_sha: HEAD })
    expect(r.g.calls.blobs).toHaveLength(1) // not proven again
    expect(r.g.calls.compare).toHaveLength(2) // the diff is read (and hashed) every run
  })

  it('a checkpoint whose diff hash differs is not trusted: the proof runs again and, passing, overwrites it', async () => {
    const r = rig()
    reviewReady(r, { cloud_review_input: checkpoint({ diff_sha256: 'f'.repeat(64) }) })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.calls.blobs).toHaveLength(1)
    expect(r.row(ID).cloud_review_input.diff_sha256).toBe(sha256(diffOf(['lib/a.ts'])))
  })

  it('a checkpoint for another head sha is not used', async () => {
    const r = rig()
    reviewReady(r, { cloud_review_input: checkpoint({ head_sha: MAIN2 }) })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.calls.blobs).toHaveLength(1)
    expect(r.row(ID).cloud_review_input.head_sha).toBe(HEAD)
  })

  it('a matching checkpoint skips the blob reads', async () => {
    const r = rig()
    reviewReady(r, { cloud_review_input: checkpoint() })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.calls.blobs).toEqual([])
    expect(r.qc.calls[0].diff).toBe(diffOf(['lib/a.ts']))
  })
})

// ---- 3. completion is bound to the exact cloud review ------------------------------------------------------------------

describe('the task is completed only for the review run the cloud verdict came from', () => {
  it('the cloud verdict records the QC run id, and completion uses it', async () => {
    const { r, deps, task } = realQcRig()
    r.seedBuild()
    expect(await fin(r, deps())).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.row(ID).cloud_qc.qc_run_id).toBe(task().codex_qc_run_id)
    expect(task().status).toBe('done')
  })

  it('a local QC run on the same task after the cloud verdict: no completion, no handoff write, and the card says why', async () => {
    const { r, deps, task, handoff } = realQcRig()
    r.seedBuild()
    h.route.mockImplementationOnce(async () => ({ text: SHIP_REPORT, model: 'm', cost_usd: 0, finish_reason: 'stop' })) // the cloud review
      .mockImplementationOnce(async () => ({ text: FIX_REPORT, model: 'm', cost_usd: 0, finish_reason: 'stop' })) // the local one
    const write = r.github.write
    r.github.write = async (op: any, ctx: any, t: number) => {
      // Between the cloud verdict and the approval transition, someone runs QC on the task from the dashboard.
      if (op.kind === 'set_status') expect(await runCodexQCCore('t1', 'p1', 'diff --git a/x b/x\n+1')).toMatchObject({ verdict: 'FIX-FIRST' })
      return write(op, ctx, t)
    }
    expect(await fin(r, deps())).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(task()).toMatchObject({ status: 'review', codex_qc_status: 'issues_found' })
    expect(handoff()).toEqual({ id: 'h1', task_id: 't1', status: 'in_progress' })
    expect(boardCalls()).toHaveLength(0)
    expect(r.row(ID).result_summary).toMatch(/another review was started on the task/)
  })

  it('a review still running on the task (its run id, the cloud verdict still on record) is not completed under', async () => {
    const { r, deps, task, handoff } = realQcRig()
    r.seedBuild()
    const write = r.github.write
    r.github.write = async (op: any, ctx: any, t: number) => {
      if (op.kind === 'set_status') Object.assign(task(), { codex_qc_run_id: 'local-run', codex_qc_run_started_at: iso(r.clock.t) }) // claimed, not saved
      return write(op, ctx, t)
    }
    expect(await fin(r, deps())).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(task()).toMatchObject({ status: 'review', codex_qc_status: 'passed', codex_qc_run_id: 'local-run' })
    expect(handoff().status).toBe('in_progress')
    expect(boardCalls()).toHaveLength(0)
  })

  it('a crash between the transition and the handoff close: the replay closes the handoff and the board is not run twice', async () => {
    const { r, deps, task, handoff } = realQcRig()
    r.seedBuild()
    let failOnce = true
    r.fault = (t, m) => {
      if (t === 'agent_handoffs' && m === 'update' && failOnce) { failOnce = false; return 'db down' }
      return null
    }
    expect(await fin(r, deps())).toMatchObject({ state: 'deferred', why: 'error' })
    expect(task().status).toBe('done')
    expect(handoff().status).toBe('in_progress')
    r.tick(MIN)
    expect(await fin(r, deps())).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(handoff()).toMatchObject({ status: 'done', github_commit_url: `https://github.com/${REPO}/commit/${HEAD}` })
    expect(boardCalls()).toHaveLength(1)
    expect(r.sent).toHaveLength(1)
  })
})

// ---- 4. the QC path's database calls are bounded ------------------------------------------------------------------------

describe('the reviewer path uses the deadline-bounded client', () => {
  it('a hanging database call in QC (the verdict write, not the model) is aborted: a defer with no outcome, and the QC lease is released', async () => {
    const ac = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => ac.signal)
    const { r, deps, task } = realQcRig()
    r.seedBuild()
    let hangOnce = true
    r.hang = (t, m, p) => {
      if (t === 'tasks' && m === 'update' && p?.codex_qc_notes !== undefined && hangOnce) { hangOnce = false; setTimeout(() => ac.abort(), 5); return true }
      return false
    }
    expect(await fin(r, deps())).toMatchObject({ state: 'deferred', why: 'error', error: expect.stringMatching(/reviewer could not run/) })
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_qc: null, cloud_outcome: null, cloud_finish_lease_id: null })
    expect(task()).toMatchObject({ codex_qc_status: null, codex_qc_run_started_at: null, status: 'in_progress' })
    expect(r.sent).toEqual([])
  })
})

// ---- 5. adoption and the "no session" settlement are mutually exclusive ------------------------------------------------

describe('adopting a late session and settling "no session found" cannot both happen', () => {
  const unstarted = (r: Rig) => {
    const { id, sid } = r.seedBuild(1, { cloud_session_id: null, cloud_branch: null, cloud_finish_requested_at: null, cloud_start_claimed_at: iso(T0 - 40 * MIN) })
    const i = r.tables.cloud_sessions.findIndex(l => l.session_id === sid)
    const ledgerRow = r.tables.cloud_sessions.splice(i, 1)[0]
    return { id, sid, ledgerRow }
  }

  it('settlement first: the adoption loses, the session is ended as an extra, the request ends blocked with the settled reason', async () => {
    const r = rig()
    const { id, sid } = unstarted(r)
    r.sessions.get(sid)!.status = 'running'
    r.setList(() => ({ data: [{ id: sid, status: 'running', archived_at: null, created_at: iso(T0 - 39 * MIN), metadata: { mc_request_id: id } }], nextPage: null }))
    let raced = false
    r.fault = (t, m, p) => {
      // Another run settles the row (no session found) just before this run's adoption write lands.
      if (t === 'mc_requests' && m === 'update' && p?.cloud_session_id && !raced) {
        raced = true
        Object.assign(r.row(id), {
          cloud_finish_requested_at: iso(r.clock.t),
          cloud_outcome: { status: 'blocked', reason: START_NOT_FOUND_REASON, verdict: null, pr_url: null, summary: `Cloud build blocked: ${START_NOT_FOUND_REASON}`, ping_text: 'Cloud build blocked: Build 1' },
        })
      }
      return null
    }
    const out = await reconcile(r)
    expect(raced).toBe(true)
    expect(out.adopted).toEqual([])
    expect(r.row(id).cloud_session_id).toBeNull()
    r.tick(MIN)
    await reconcile(r)
    expect(r.row(id)).toMatchObject({ status: 'blocked', blocker: START_NOT_FOUND_REASON, cloud_session_id: null })
    expect(r.calls.archive).toContain(sid)
    expect(r.tables.cloud_sessions.find(l => l.session_id === sid)!.ended_at).toBeTruthy()
  })

  it('adoption first: the settlement loses, nothing is pinged as "no session", and the finisher runs the build normally', async () => {
    const r = rig()
    const { id, sid, ledgerRow } = unstarted(r)
    let raced = false
    r.fault = (t, m, p) => {
      // Another run adopts a late session just before this run's "no session found" write lands.
      if (t === 'mc_requests' && m === 'update' && p?.cloud_outcome && !raced) {
        raced = true
        Object.assign(r.row(id), { cloud_session_id: sid, cloud_branch: `mc-build-${id}` })
        r.tables.cloud_sessions.push(ledgerRow)
      }
      return null
    }
    const out = await reconcile(r)
    expect(raced).toBe(true)
    expect(out.startBlocked).toEqual([])
    expect(r.sent.join('\n')).not.toContain("start didn't happen")
    if (r.row(id).status === 'in_progress') { r.tick(MIN); await reconcile(r) }
    expect(r.row(id)).toMatchObject({ status: 'awaiting_approval', cloud_session_id: sid })
  })

  it('a start call for a row already settled with no session never creates a session', async () => {
    const r = rig()
    const { id } = unstarted(r)
    r.row(id).cloud_outcome = { status: 'blocked', reason: 'Cloud build did not start: 400 bad', verdict: null, pr_url: null, summary: 's', ping_text: 'p' }
    const create = vi.fn()
    expect(await startCloudBuild(id, { supabase: r.db, client: { beta: { sessions: { create } } } as any, env: r.env, finish: r.deps() }))
      .toEqual({ ok: false, kind: 'blocked', error: 'Cloud build did not start: 400 bad' })
    expect(create).not.toHaveBeenCalled()
  })
})

// ---- audit (P1-P11 on the code changed in this leg) ------------------------------------------------------------------------

describe('round 3 audit', () => {
  it('no-stuck: a call that needs 10-20 s fails in the slot (10 s cap) but the same run finishes it at the normal cap', async () => {
    const r = rig()
    reviewReady(r)
    const compare = r.github.compareDiff
    r.github.compareDiff = async (repo, b, hd, t) => {
      if (t < 15_000) { r.tick(t); throw new Error('timeout') } // this GitHub call takes 15 s
      r.tick(15_000)
      return compare(repo, b, hd, t)
    }
    const out = await reconcile(r)
    expect(out.finishes.map(f => f.result.state)).toEqual(['deferred', 'finished'])
    expect(r.row(ID)).toMatchObject({ status: 'awaiting_approval' })
  })

  it('P3: a QC call that throws (not the reviewer answering) is transient; out of time is rethrown as a defer', async () => {
    const r = rig()
    const qc = defaultFinishDeps({ supabase: r.db, env: r.env }).qc
    const base = { taskId: 't1', projectId: 'p1', diff: 'diff --git a/x b/x\n+1', commitUrl: 'u', reviewedSha: HEAD, timeoutMs: 5_000 }
    const boom = { from: () => { throw new Error('socket hang up') } } as any
    expect(await qc({ ...base, db: boom, cleanupDb: boom })).toEqual({ error: 'socket hang up', transient: true })
    const spent = boundedDb(r.db, makeDeadline(r.clock.t - 280_000), () => r.clock.t)
    await expect(qc({ ...base, db: spent, cleanupDb: r.db })).rejects.toBeInstanceOf(OutOfTime)
  })
})
