/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
// CodexQC round 1 fixes for the cloud finisher (PR #54): repo snapshot, whole-change proof, recovery rotation,
// per-phase credentials, review slot budget, sweep eligibility, close-out lookup errors, bounded database calls, wording.
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => { throw new Error('inject a client') } }))

import {
  CAP_API_MS, QC_ADMISSION_MS, REVIEW_PRE_QC_CALLS, REVIEW_SLOT_MIN_MS, boundedDb, closeOutSession, finalizeCloudRequest,
  finishCloudBuild, makeDeadline, OutOfTime, reconcileCloudBuilds,
} from '@/lib/cloud-build'
import { GitHubHttpError } from '@/lib/github'
import { A1, A2, BASE, ENV, HEAD, REPO, T0, baseTree, diffOf, ent, headTree, iso, rig, sha1, uid, type Rig } from './helpers/cloud-rig'

const ID = uid(1)
const MIN = 60_000
const fin = (r: Rig, id = ID, deadline = makeDeadline(r.clock.t)) => finishCloudBuild(id, { deadline, deps: r.deps() })
const reconcile = (r: Rig, deadline = makeDeadline(r.clock.t)) => reconcileCloudBuilds({ deadline, deps: r.deps() })
const ledger = (r: Rig, sid: string) => r.tables.cloud_sessions.find(l => l.session_id === sid)!
const setHead = (r: Rig, entries: any[]) => r.g.trees.set(HEAD, { entries, truncated: false })
const lastQc = (r: Rig) => r.qc.calls[r.qc.calls.length - 1]
const PATHS = [{ path: 'lib/a.ts', status: 'modified', old_sha: A1, new_sha: A2, old_mode: '100644', new_mode: '100644' }]
// Pinned, paths checked, waiting only for the reviewer.
const reviewReady = (r: Rig, k = 1, over: Record<string, unknown> = {}) =>
  r.seedBuild(k, { cloud_head_sha: HEAD, cloud_base_sha: BASE, cloud_paths_checked_at: iso(T0 - 5000), cloud_paths: PATHS, ...over })

afterEach(() => vi.restoreAllMocks())

// ---- 1. repo snapshot ----------------------------------------------------------------------------------------------

describe('repo snapshot (cloud_repo)', () => {
  it('finishing uses the repo fixed at approval even if the project was re-pointed afterwards, and never reads projects', async () => {
    const r = rig({ env: { ...ENV, CLOUD_BUILD_REPOS: `${REPO},someone/else` } })
    r.seedBuild()
    r.tables.projects[0].repo_url = 'https://github.com/someone/else' // re-pointed to another ALLOWLISTED repo after the claim
    r.fault = t => (t === 'projects' ? 'projects must not be read after the claim' : null)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect([...r.g.repos]).toEqual([REPO]) // every read and write went to cloud_repo
  })

  it.each([
    ['no repo recorded', null],
    ['a repo that is not on the allowlist', 'someone/else'],
  ])('%s ends blocked with "no approved repo" and touches no repository', async (_n, cloudRepo) => {
    const r = rig()
    r.seedBuild(1, { cloud_repo: cloudRepo })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toMatch(/no approved repo/)
    expect(r.g.repos.size).toBe(0)
    expect(r.qc.calls).toEqual([])
  })

  it.each([
    ['repo', { repo: 'someone/else', base_sha: BASE, head_sha: HEAD }],
    ['base sha', { repo: REPO, base_sha: 'e'.repeat(40), head_sha: HEAD }],
    ['head sha', { repo: REPO, base_sha: BASE, head_sha: 'e'.repeat(40) }],
  ])('a saved review made for another %s is not reused and blocks', async (_n, qc) => {
    const r = rig()
    r.seedBuild(1, { cloud_qc: { ...qc, verdict: 'SHIP', notes: 'n' } })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toMatch(/saved review does not match/)
    expect(r.qc.calls).toEqual([])
    expect(r.g.prs).toEqual([])
    expect(r.g.statuses).toEqual([])
  })

  it('a saved review for this repo and these shas (any case of the repo name) is still reused', async () => {
    const r = rig()
    r.seedBuild(1, { cloud_qc: { repo: REPO.toLowerCase(), base_sha: BASE, head_sha: HEAD, verdict: 'SHIP', notes: 'n' } })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.qc.calls).toEqual([])
  })
})

// ---- 2. the reviewer gets the whole change ---------------------------------------------------------------------------

const base20 = `${Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join('\n')}\n`
const head20 = base20.replace('l2\n', 'L2\n').replace('l18\n', 'L18\n')
const fileHeader = (p: string) => `diff --git a/${p} b/${p}\nindex 1..2 100644\n--- a/${p}\n+++ b/${p}\n`
const hunk1 = '@@ -1,5 +1,5 @@\n l1\n-l2\n+L2\n l3\n l4\n l5\n'
const hunk2 = '@@ -15,6 +15,6 @@\n l15\n l16\n l17\n-l18\n+L18\n l19\n l20\n'
const multiHunkWorld = (r: Rig, diff: string) => {
  r.g.blobs.set(sha1(base20), Buffer.from(base20))
  r.g.blobs.set(sha1(head20), Buffer.from(head20))
  r.g.trees.set(BASE, { entries: [ent('lib/a.ts', sha1(base20)), ent('package.json', 'p1'), ent('vercel.json', 'v1')], truncated: false })
  setHead(r, [ent('lib/a.ts', sha1(head20)), ent('package.json', 'p1'), ent('vercel.json', 'v1')])
  r.g.diff = diff
}
const addBlock = (p: string) => `diff --git a/${p} b/${p}\nnew file mode 100644\nindex 0000000..1\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+x\n`

describe('the reviewer must receive the whole change (reconstruction proof)', () => {
  it('a correct multi-hunk diff passes and is sent to the reviewer unchanged', async () => {
    const r = rig()
    r.seedBuild()
    const diff = fileHeader('lib/a.ts') + hunk1 + hunk2
    multiHunkWorld(r, diff)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(lastQc(r).diff).toBe(diff)
    expect(r.g.calls.blobs).toEqual([sha1(base20)]) // only the base blob was read
  })

  it('a file present in the diff but missing one of its hunks is blocked before the reviewer (CodexQC regression)', async () => {
    const r = rig()
    r.seedBuild()
    multiHunkWorld(r, fileHeader('lib/a.ts') + hunk1) // the path and a hunk are there; the second hunk is not
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toMatch(/review input incomplete.*does not match the pushed commit/)
    expect(r.qc.calls).toEqual([])
    expect(r.row(ID).cloud_qc).toBeNull()
    expect(r.g.prs).toEqual([])
  })

  it('a base file GitHub cannot return blocks; a transient GitHub error defers and is never an outcome', async () => {
    const r1 = rig()
    r1.seedBuild()
    r1.g.blobs.delete(A1)
    expect(await fin(r1)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r1.row(ID).cloud_outcome.reason).toMatch(/a base file could not be read/)

    const r2 = rig()
    r2.seedBuild()
    r2.github.blob = async () => { throw new GitHubHttpError(502, 'bad gateway') }
    expect(await fin(r2)).toMatchObject({ state: 'deferred', why: 'error' })
    expect(r2.row(ID)).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_finish_lease_id: null })
    expect(r2.qc.calls).toEqual([])
  })

  it('100 changed paths are verified; 101 are blocked before the diff is even fetched', async () => {
    const adds = (n: number) => Array.from({ length: n }, (_, i) => `a/f${String(i).padStart(3, '0')}.ts`)
    const x = sha1('x\n')

    const ok = rig()
    ok.seedBuild()
    setHead(ok, [...headTree(), ...adds(99).map(p => ent(p, x))]) // lib/a.ts + 99 = 100 paths
    ok.g.diff = diffOf(['lib/a.ts']) + adds(99).map(addBlock).join('')
    expect(await fin(ok)).toEqual({ state: 'finished', status: 'awaiting_approval' })

    const tooMany = rig()
    tooMany.seedBuild()
    setHead(tooMany, [...headTree(), ...adds(100).map(p => ent(p, x))]) // lib/a.ts + 100 = 101 paths
    expect(await fin(tooMany)).toEqual({ state: 'finished', status: 'blocked' })
    expect(tooMany.row(ID).cloud_outcome.reason).toMatch(/too many files to verify review input/)
    expect(tooMany.g.calls.compare).toEqual([])
    expect(tooMany.qc.calls).toEqual([])
  })
})

// ---- 3. finish recovery rotation ----------------------------------------------------------------------------------------

describe('finish recovery rotation', () => {
  it('an idle row behind 10+ running rows is probed within two runs, because every probe stamps cloud_probed_at', async () => {
    const r = rig()
    for (let k = 1; k <= 12; k++) r.seedBuild(k, { cloud_finish_requested_at: null }, { status: 'running' })
    r.seedBuild(13, { cloud_finish_requested_at: null }) // idle: its webhook was missed
    await reconcile(r)
    expect(r.row(uid(13)).status).toBe('in_progress') // run 1 spent its 10 probes on the first ten
    expect(r.tables.mc_requests.filter(q => q.cloud_probed_at).length).toBe(10)
    r.tick(MIN)
    await reconcile(r)
    expect(r.row(uid(13)).status).toBe('awaiting_approval')
  })

  it('every probe is stamped whatever it finds, even when the session read fails', async () => {
    const r = rig()
    const { id, sid } = r.seedBuild(1, { cloud_finish_requested_at: null }, { status: 'running' })
    r.hooks.failGet.add(sid)
    await reconcile(r)
    expect(r.row(id).cloud_probed_at).toBeTruthy()
  })

  it('markerless rows cannot crowd out marked rows beyond the old 25-row window', async () => {
    const r = rig()
    for (let k = 1; k <= 30; k++) r.seedBuild(k, { cloud_finish_requested_at: null }, { status: 'running' })
    for (const k of [31, 32]) r.seedBuild(k, { cloud_finish_lease_at: iso(T0 - 3_600_000) }) // marked, tried before
    await reconcile(r)
    expect(r.row(uid(31)).status).toBe('awaiting_approval')
    expect(r.row(uid(32)).status).toBe('awaiting_approval')
  })

  it('30 marked rows with 25 failing ones: the 5 healthy rows past the old limit are reached by rotation', async () => {
    const r = rig()
    for (let k = 1; k <= 30; k++) {
      const { sid } = r.seedBuild(k)
      if (k <= 25) r.hooks.failGet.add(sid)
    }
    for (let run = 0; run < 12; run++) { r.tick(MIN); await reconcile(r) } // 3 finishes a run
    for (let k = 26; k <= 30; k++) expect(r.row(uid(k)).status).toBe('awaiting_approval')
    for (let k = 1; k <= 25; k++) expect(r.row(uid(k)).cloud_finish_lease_at).toBeTruthy() // each failing row was tried
  })
})

// ---- 4. per-phase credentials -------------------------------------------------------------------------------------------

describe('per-phase credentials (names only, never values)', () => {
  const SECRET = 'SECRET-VALUE-DO-NOT-PRINT'
  // A request waiting to be swept: its build finished and its session is still running.
  const sweepable = (r: Rig) => r.seedBuild(5, { status: 'blocked', cloud_finish_requested_at: null }, { status: 'running' })

  it('no Anthropic key: every phase that needs it is skipped and named, but only when there is cloud work', async () => {
    const env = { ...ENV, CLOUD_BUILD_ANTHROPIC_API_KEY: undefined, CLOUD_BUILD_REVIEW_TOKEN: SECRET }
    const idle = rig({ env })
    expect((await reconcile(idle)).findings).toEqual([])
    expect(idle.sent).toEqual([])
    const busy = rig({ env })
    busy.seedBuild()
    const out = await reconcile(busy)
    expect(out.findings).toHaveLength(1)
    expect(out.findings[0]).toContain('CLOUD_BUILD_ANTHROPIC_API_KEY')
    expect(out.findings[0]).toContain('ledger sweep')
    expect(busy.sent.join('\n')).not.toContain(SECRET)
    expect(busy.calls.get).toEqual([])
    expect(busy.calls.list).toEqual([])
  })

  it('no GitHub read token: finishing phases are skipped, the sweep and orphan scan still run', async () => {
    const r = rig({ env: { ...ENV, GITHUB_PAT: undefined } })
    r.seedBuild() // wants finishing
    const { sid } = sweepable(r)
    const out = await reconcile(r)
    expect(out.swept).toBe(1)
    expect(ledger(r, sid).ended_at && ledger(r, sid).cost_recorded_at).toBeTruthy()
    expect(r.calls.list).not.toEqual([]) // orphan scan ran
    expect(r.row(uid(1)).status).toBe('in_progress') // not finished
    expect(r.g.repos.size).toBe(0)
    expect(out.findings.join('\n')).toMatch(/review slot.*GITHUB_PAT.*finish recovery/)
  })

  it('no agent id: the orphan scan is skipped, and start recovery treats the missing listing as unknown (never "not found")', async () => {
    const r = rig({ env: { ...ENV, CLOUD_BUILD_AGENT_ID: undefined } })
    const { id, sid } = r.seedBuild(1, { cloud_session_id: null, cloud_finish_requested_at: null, cloud_branch: null, cloud_start_claimed_at: iso(T0 - 40 * MIN) })
    r.tables.cloud_sessions.splice(r.tables.cloud_sessions.findIndex(l => l.session_id === sid), 1)
    const out = await reconcile(r)
    expect(r.calls.list).toEqual([])
    expect(out.findings.join('\n')).toMatch(/orphan scan \(CLOUD_BUILD_AGENT_ID\)/)
    expect(r.row(id)).toMatchObject({ status: 'in_progress', cloud_outcome: null }) // 40 min old, but the search was never made
    expect(out.startBlocked).toEqual([])
  })

  it('no review token: finishing defers before step 5 with a finding, never an outcome; the other phases run; it finishes once the token is back', async () => {
    const env: Record<string, string | undefined> = { ...ENV, CLOUD_BUILD_REVIEW_TOKEN: undefined }
    const r = rig({ env })
    r.seedBuild()
    const { sid } = sweepable(r)
    const out = await reconcile(r)
    expect(out.swept).toBe(1)
    expect(ledger(r, sid).ended_at).toBeTruthy()
    expect(r.row(uid(1))).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_finish_lease_id: null })
    expect(r.g.calls.writes).toEqual([]) // no review branch, status or PR
    expect(r.qc.calls).toEqual([])
    expect(out.findings.join('\n')).toContain('CLOUD_BUILD_REVIEW_TOKEN is not set')
    expect(r.sent.join('\n')).not.toContain('k3')

    env.CLOUD_BUILD_REVIEW_TOKEN = 'k3'
    r.tick(MIN)
    await reconcile(r)
    expect(r.row(uid(1)).status).toBe('awaiting_approval')
  })
})

// ---- 6. review slot budget -----------------------------------------------------------------------------------------------

describe('review slot budget', () => {
  // Reads of the diff and the blobs are quick in real life; keep them free so the test isolates the enumerated calls.
  const freeReads = (r: Rig) => {
    for (const k of ['compareDiff', 'blob'] as const) {
      const orig = (r.github as any)[k]
      ;(r.github as any)[k] = async (...a: unknown[]) => { const t = r.clock.t; const v = await orig(...a); r.clock.t = t; return v }
    }
    const list = r.api.listSessions
    r.api.listSessions = async (...a) => { const t = r.clock.t; const v = await list(...a); r.clock.t = t; return v }
  }

  it('the minimum is reviewer admission plus every call that runs before the reviewer, at its cap', () => {
    expect(REVIEW_PRE_QC_CALLS).toBe(4) // session read, final-message read, review-branch read, review-branch create
    expect(REVIEW_SLOT_MIN_MS).toBe(QC_ADMISSION_MS + REVIEW_PRE_QC_CALLS * CAP_API_MS)
  })

  it('a request admitted at the minimum (+1 s for the input reads) still reaches the reviewer with every pre-reviewer call taking its full 20 s', async () => {
    const r = rig({ callMs: CAP_API_MS })
    freeReads(r)
    reviewReady(r)
    // 29 s into the invocation: the slot's own deadline (280 - 20 reserve) leaves REVIEW_SLOT_MIN_MS + 1 s. The input
    // reads are bounded to end by the reviewer's admission point, and a call needs at least 1 s (round 2: verifyBy).
    await reconcile(r, makeDeadline(r.clock.t - 29_000))
    expect(r.qc.calls).toHaveLength(1)
    expect(r.row(ID).cloud_qc).toMatchObject({ verdict: 'SHIP' }) // and the verdict was saved
  })

  it('start recovery still runs after a slot that used every second it was given', async () => {
    const r = rig()
    reviewReady(r)
    // A start whose session is already on the ledger: recovery adopts it with no listing call.
    r.seedBuild(2, { cloud_session_id: null, cloud_finish_requested_at: null, cloud_branch: null, cloud_start_claimed_at: iso(T0 - 20 * MIN) })
    const sid2 = 'sess_2'
    r.qc.impl = async () => { r.clock.t = T0 + 255_000; return { verdict: 'SHIP', notes: 'n' } } // the reviewer runs to the slot's end
    const out = await reconcile(r, makeDeadline(T0))
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_finish_lease_id: null }) // slot ran out of time: a defer
    expect(out.adopted).toEqual([uid(2)])
    expect(r.row(uid(2)).cloud_session_id).toBe(sid2)
  })
})

// ---- 7. ledger sweep eligibility is applied in the query -------------------------------------------------------------------

describe('ledger sweep', () => {
  it('250 open rows that cannot be touched do not hide the one that can', async () => {
    const r = rig()
    for (let k = 1; k <= 250; k++) {
      const id = uid(1000 + k)
      const sid = `adopted_${k}`
      r.tables.mc_requests.push({ id, status: 'in_progress', cloud_start_claimed_at: iso(T0 - 1000), cloud_session_id: sid, project_id: 'p1', task_id: 't1' })
      r.tables.cloud_sessions.push({ session_id: sid, request_id: id, discovered_at: iso(T0), last_attempt_at: null, ended_at: null, cost_recorded_at: null })
      r.sessions.set(sid, { id: sid, status: 'running', archived_at: null })
    }
    const { sid } = r.seedBuild(1, { status: 'blocked', cloud_finish_requested_at: null }, { status: 'running' }) // inserted last
    const out = await reconcile(r)
    expect(out.swept).toBe(1)
    expect(ledger(r, sid).ended_at && ledger(r, sid).cost_recorded_at).toBeTruthy()
    expect(r.calls.archive).toEqual([sid]) // none of the 250 adopted sessions was touched
    expect(r.calls.interrupt).toEqual([sid])
  })
})

// ---- 8. close-out: a lookup error is not a miss ---------------------------------------------------------------------------------

describe('closeOutSession request lookup', () => {
  it('an error on the request lookup writes no cost row and leaves the cost open; the retry attributes it correctly', async () => {
    const r = rig()
    const { sid } = r.seedBuild(1, { status: 'blocked', cloud_finish_requested_at: null })
    r.fault = (t, m) => (t === 'mc_requests' && m === 'select' ? 'db down' : null)
    const out = await closeOutSession(sid, r.deps(), makeDeadline(r.clock.t))
    expect(out.error).toMatch(/request lookup failed/)
    expect(r.costRows()).toEqual([])
    expect(ledger(r, sid).cost_recorded_at).toBeNull()
    expect(ledger(r, sid).ended_at).toBeTruthy() // ending was recorded; only the cost is still owed
    r.fault = null
    expect(await closeOutSession(sid, r.deps(), makeDeadline(r.clock.t))).toMatchObject({ ended: true, costRecorded: true })
    expect(r.costRows()).toEqual([expect.objectContaining({ project_id: 'p1', task_id: 't1' })])
  })

  it('a request that genuinely does not exist keeps the current behavior: cost recorded with no attribution', async () => {
    const r = rig()
    const { sid } = r.seedBuild(1, { status: 'blocked', cloud_finish_requested_at: null })
    r.tables.mc_requests.length = 0
    expect(await closeOutSession(sid, r.deps(), makeDeadline(r.clock.t))).toMatchObject({ ended: true, costRecorded: true })
    expect(r.costRows()).toEqual([expect.objectContaining({ project_id: null, task_id: null })])
  })
})

// ---- 9. database calls are bounded by the deadline ------------------------------------------------------------------------------

describe('database calls are bounded by the deadline', () => {
  it('each call gets min(20 s, time left - 10 s); with no time left the call is refused (OutOfTime)', () => {
    const timeouts: number[] = []
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => { timeouts.push(ms); return new AbortController().signal })
    const r = rig()
    const left = (ms: number) => boundedDb(r.db, makeDeadline(T0 - 280_000 + ms), () => T0)
    left(100_000).from('mc_requests').select('id')
    left(25_000).from('mc_requests').update({ blocker: null }).eq('id', 'x')
    expect(timeouts).toEqual([20_000, 15_000])
    expect(() => left(10_500).from('mc_requests').select('id')).toThrow(OutOfTime)
  })

  it('a hanging call is aborted and the run defers: no outcome is written, the lease is released', async () => {
    const ac = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => ac.signal)
    const r = rig()
    r.seedBuild(1, {}, { final: { stopReason: 'end_turn', text: 'no summary block here' } }) // will end blocked: straight to the tail
    let hangOnce = true
    r.hang = (t, m) => {
      if (t === 'cloud_sessions' && m === 'select' && hangOnce) { hangOnce = false; setTimeout(() => ac.abort(), 5); return true }
      return false
    }
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error', error: expect.stringMatching(/ledger/) })
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_finish_lease_id: null })
    expect(r.sent).toEqual([])
  })

  it('the tail does not start a claim or a write it has no time to finish', async () => {
    const r = rig()
    r.seedBuild()
    // 5 s left: finishing claims nothing at all.
    expect(await fin(r, ID, makeDeadline(r.clock.t - 275_000))).toEqual({ state: 'deferred', why: 'no_time' })
    expect(r.row(ID).cloud_finish_lease_at).toBeNull()
    // The terminal tail itself refuses a database call it has no time for.
    await expect(finalizeCloudRequest(ID, 'lease-x', { status: 'blocked', reason: 'x' }, r.deps(), makeDeadline(r.clock.t - 275_000))).rejects.toThrow(OutOfTime)
    expect(r.row(ID).cloud_outcome).toBeNull()
  })
})

// ---- 12. wording ---------------------------------------------------------------------------------------------------------------

describe('outcome wording', () => {
  it('SHIP: "QC: SHIP; draft PR open"', async () => {
    const r = rig()
    r.seedBuild()
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.row(ID).cloud_outcome.reason).toBe('QC: SHIP; draft PR open')
    expect(r.sent[0]).toContain('Why: QC: SHIP; draft PR open')
    expect(r.sent[0]).not.toMatch(/not cleared/)
  })

  it('FIX-FIRST: a failing status, and the ping and card say the PR is for reading, not cleared to merge', async () => {
    const r = rig()
    r.seedBuild()
    r.qc.impl = async () => ({ verdict: 'FIX-FIRST', notes: 'n' })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    const reason = 'QC: FIX-FIRST; draft PR open for reading, not cleared to merge'
    expect(r.row(ID).cloud_outcome.reason).toBe(reason)
    expect(r.row(ID).cloud_outcome.summary).toContain('not cleared to merge')
    expect(r.sent[0]).toContain(`Why: ${reason}`)
    expect(r.sent[0]).not.toMatch(/review passed/i)
    expect(r.g.statuses[0]).toMatchObject({ state: 'failure' })
  })
})

// Used by the fixtures above; keeps the shared trees honest if they ever change.
it('fixtures: the default diff rebuilds the default head tree', () => {
  expect(baseTree()[0].sha).toBe(A1)
  expect(headTree()[0].sha).toBe(A2)
})
