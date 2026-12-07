/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => { throw new Error('inject a client') } }))

import { closeOutSession, defaultFinishDeps, finishCloudBuild, makeDeadline, uuidV5 } from '@/lib/cloud-build'
import {
  BASE, ENV, HEAD, MAIN2, REPO, T0, baseTree, diffOf, ent, headTree, iso, rig, sha1, summaryText, uid, type Rig,
} from './helpers/cloud-rig'

const ID = uid(1)
const fin = (r: Rig, id = ID, deadline = makeDeadline(r.clock.t)) => finishCloudBuild(id, { deadline, deps: r.deps() })
const SHA_D = 'd'.repeat(40)
const reviewBranch = (id = ID) => `mc-review-${id}`
const setHead = (r: Rig, entries: any[], truncated = false) => r.g.trees.set(HEAD, { entries, truncated })
const pr = (over: Record<string, unknown> = {}, id = ID) => ({
  number: 7, html_url: `https://github.com/${REPO}/pull/7`, state: 'open', merged: false, draft: true, base_ref: 'main',
  head_ref: reviewBranch(id), head_sha: HEAD, head_repo: REPO, base_repo: REPO, ...over,
}) as any
const crashOnce = (r: Rig, match: (t: string, m: string, p: any) => boolean) => {
  r.fault = (t, m, p) => { if (match(t, m, p)) { r.fault = null; return 'crash' } return null }
}

afterEach(() => vi.unstubAllGlobals())

// A fix round (child 1 of parent 9). `parentMb` answers merge-base(parentHead, childHead); the base-vs-head call keeps the rig's answer.
const SHA_P = 'f'.repeat(40)
const fixRig = (parentMb: () => string) => {
  const r = rig()
  r.seedBuild(1, { fix_of_request_id: uid(9) })
  r.seedBuild(9, { status: 'cancelled', cloud_pr_url: `https://github.com/${REPO}/pull/41`, cloud_head_sha: SHA_P })
  const mb = r.github.mergeBase
  r.github.mergeBase = async (repo, base, head, t) => (base === SHA_P ? parentMb() : mb(repo, base, head, t))
  return r
}

describe('finishCloudBuild: the happy path', () => {
  it('pins, checks, reviews by sha, opens one draft PR, closes out, pings once, sets the status', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    const row = r.row(ID)
    expect(row).toMatchObject({ status: 'awaiting_approval', cloud_head_sha: HEAD, cloud_base_sha: BASE, cloud_finish_lease_id: null })
    expect(row.cloud_paths_checked_at).toBeTruthy()
    expect(row.cloud_paths.map((c: any) => c.path)).toEqual(['lib/a.ts'])
    expect(row.cloud_qc).toMatchObject({ base_sha: BASE, head_sha: HEAD, verdict: 'SHIP' })
    expect(row.cloud_pr_url).toBe(`https://github.com/${REPO}/pull/1`)
    expect(r.g.branches.get(reviewBranch())).toBe(HEAD)
    expect(r.g.statuses).toEqual([{ sha: HEAD, state: 'success', description: 'CodexQC: SHIP (reviewed bbbbbbb..aaaaaaa)' }])
    expect(r.g.prs).toHaveLength(1)
    expect(r.g.prs[0].head_ref).toBe(reviewBranch())
    // QC reviews the compare diff of the pinned shas, never the live PR diff, and is told which sha it reviewed.
    expect(r.g.calls.compare).toEqual([[BASE, HEAD]])
    expect(r.qc.calls).toHaveLength(1)
    expect(r.qc.calls[0]).toMatchObject({ reviewedSha: HEAD, diff: diffOf(['lib/a.ts']), taskId: 't1' })
    expect(r.costRows()).toEqual([expect.objectContaining({ id: uuidV5(sid), purpose: 'cloud_build', provider: 'anthropic', cost_usd: 1.5 })])
    expect(r.tables.cloud_sessions[0]).toMatchObject({ cost_cents: 150 })
    expect(r.tables.cloud_sessions[0].ended_at && r.tables.cloud_sessions[0].cost_recorded_at).toBeTruthy()
    expect(r.calls.archive).toEqual([sid])
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]).toContain('Cloud build ready for review')
    expect(r.sent[0]).toContain(`https://github.com/${REPO}/pull/1`)
    expect(r.sent[0]).toContain('Cost: $1.50')
    expect(row.cloud_notified_at).toBeTruthy()
  })

  it('the PR body links the first draft PR only on a fix round', async () => {
    const r = rig()
    r.seedBuild()
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.prs[0].body).not.toContain('Replaces the first attempt')

    const r2 = fixRig(() => SHA_P)
    expect(await fin(r2)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r2.g.prs[0].body).toContain(`Replaces the first attempt's draft PR: https://github.com/${REPO}/pull/41. Close that one; this PR contains its commits.`)
  })

  it.each([
    ['the first attempt is not an ancestor', () => 'e'.repeat(40)],
    ['the ancestry lookup throws', () => { throw new Error('github down') }],
  ])('a fix round whose PR cannot be confirmed to contain the first attempt warns instead (%s), and still finishes', async (_n, mb) => {
    const r = fixRig(mb)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    const body = r.g.prs[0].body as string
    expect(body).not.toContain('this PR contains its commits')
    expect(body).toContain(`Follows up on the first attempt's draft PR: https://github.com/${REPO}/pull/41. This PR is NOT confirmed to contain its reviewed commit; check before closing that one.`)
    expect(r.row(ID).cloud_pr_url).toBe(`https://github.com/${REPO}/pull/1`)
  })

  it('an already-finished row, or one with no marker, is a no-op that makes no calls', async () => {
    const r = rig()
    r.seedBuild(1, { status: 'awaiting_approval' })
    r.seedBuild(2, { cloud_finish_requested_at: null })
    expect(await fin(r, uid(1))).toEqual({ state: 'not_claimed' })
    expect(await fin(r, uid(2))).toEqual({ state: 'not_claimed' })
    expect(r.calls.get).toEqual([])
    expect(r.sent).toEqual([])
  })

  it('runs with CLOUD_BUILD_ENABLED off: that flag gates new approvals only', async () => {
    const r = rig({ env: { ...ENV, CLOUD_BUILD_ENABLED: 'false' } })
    r.seedBuild()
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
  })

  it('claim race: two concurrent finishes, exactly one proceeds and nothing doubles', async () => {
    const r = rig()
    r.seedBuild()
    const out = await Promise.all([fin(r), fin(r)])
    expect(out.map(o => o.state).sort()).toEqual(['finished', 'not_claimed'])
    expect(r.g.prs).toHaveLength(1)
    expect(r.sent).toHaveLength(1)
    expect(r.costRows()).toHaveLength(1)
    expect(r.qc.calls).toHaveLength(1)
  })

  it('a live lease blocks a claim; one older than 6 minutes (a crashed run) is taken over', async () => {
    const r = rig()
    r.seedBuild(1, { cloud_finish_lease_id: 'old', cloud_finish_lease_at: iso(T0 - 60_000) })
    expect(await fin(r)).toEqual({ state: 'not_claimed' })
    r.row(ID).cloud_finish_lease_at = iso(T0 - 7 * 60_000)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
  })

  it('a row with a marker but no session yet is deferred, not decided', async () => {
    const r = rig()
    r.seedBuild(1, { cloud_session_id: null })
    expect(await fin(r)).toEqual({ state: 'deferred', why: 'no_session' })
    expect(r.row(ID).cloud_outcome).toBeNull()
  })
})

describe('step 1: reading the session', () => {
  it('still running: clears the marker, releases the lease, leaves the row in_progress', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    r.sessions.get(sid).status = 'running'
    expect(await fin(r)).toEqual({ state: 'running' })
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_finish_requested_at: null, cloud_finish_lease_id: null, cloud_outcome: null })
    expect(r.sent).toEqual([])
  })

  it('marker versioning: an idle webhook that lands after the read keeps its newer marker', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    r.sessions.get(sid).status = 'running'
    const newer = iso(T0 + 5000)
    r.hooks.onGet = () => { r.row(ID).cloud_finish_requested_at = newer; r.hooks.onGet = undefined }
    expect(await fin(r)).toEqual({ state: 'running' })
    expect(r.row(ID).cloud_finish_requested_at).toBe(newer)
    expect(r.row(ID).cloud_finish_lease_id).toBeNull()
  })
})

describe('every blocked or failed outcome still writes the cost row and sends the ping', () => {
  const cases: Array<[string, (r: Rig, sid: string) => void, 'blocked' | 'failed', RegExp]> = [
    ['budget reached', (r, sid) => { r.sessions.get(sid).final = { stopReason: 'budget_reached', text: summaryText() } }, 'blocked', /cap/],
    ['requires_action', (r, sid) => { r.sessions.get(sid).final = { stopReason: 'requires_action', text: summaryText() } }, 'blocked', /confirmation/],
    ['refusal', (r, sid) => { r.sessions.get(sid).final = { stopReason: 'refusal', text: summaryText() } }, 'blocked', /refused/],
    ['terminated with an error', (r, sid) => { Object.assign(r.sessions.get(sid), { status: 'terminated', final: { errored: true, text: summaryText() } }) }, 'failed', /error/],
    ['retries exhausted', (r, sid) => { r.sessions.get(sid).final = { stopReason: 'retries_exhausted', text: summaryText() } }, 'failed', /gave up/],
    ['no summary block', (r, sid) => { r.sessions.get(sid).final = { text: 'all done, trust me' } }, 'blocked', /no valid summary/],
    ['tests failed', (r, sid) => { r.sessions.get(sid).final = { text: summaryText({ tests: 'failed' }) } }, 'blocked', /tests failed/],
    ['tests not run', (r, sid) => { r.sessions.get(sid).final = { text: summaryText({ tests: 'not_run' }) } }, 'blocked', /not run/],
    ['CHANGED: none', (r, sid) => { r.sessions.get(sid).final = { text: summaryText({ changed: 'none' }) } }, 'blocked', /no change/],
    ['protected file', r => setHead(r, [ent('lib/a.ts', '2'), ent('package.json', 'p2'), ent('vercel.json', 'v1')]), 'blocked', /package\.json/],
    ['nothing pushed (no branch)', r => { r.g.branches.delete(`mc-build-${ID}`) }, 'blocked', /pushed nothing/],
    ['nothing pushed (empty change set)', r => setHead(r, baseTree()), 'blocked', /pushed nothing/],
    ['QC error', r => { r.qc.impl = async () => ({ error: 'reviewer exploded' }) }, 'blocked', /QC didn't complete/],
    ['QC timeout', r => { r.qc.impl = async () => ({ error: 'The review timed out.' }) }, 'blocked', /QC didn't complete/],
    ['RECONSIDER', r => { r.qc.impl = async () => ({ verdict: 'RECONSIDER', notes: 'no' }) }, 'blocked', /RECONSIDER/],
    ['no parseable verdict', r => { r.qc.impl = async () => ({ verdict: null, notes: '' }) }, 'blocked', /QC didn't complete/],
  ]
  it.each(cases)('%s', async (_name, arrange, status, reason) => {
    const r = rig()
    const { sid } = r.seedBuild()
    arrange(r, sid)
    expect(await fin(r)).toEqual({ state: 'finished', status })
    const row = r.row(ID)
    expect(row.status).toBe(status)
    expect(row.cloud_outcome.reason).toMatch(reason)
    expect(row.blocker).toMatch(reason)
    expect(r.costRows()).toHaveLength(1)
    expect(r.tables.cloud_sessions[0].cost_recorded_at).toBeTruthy()
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]).toContain(status === 'failed' ? 'Cloud build failed' : 'Cloud build blocked')
    expect(r.g.prs).toEqual([]) // the merge gate: none of these opens a PR
    expect(r.g.statuses).toEqual([])
    if (status === 'blocked') expect(r.sent[0]).not.toContain('Tests (agent-reported)')
  })

  it('a blocked build that got as far as QC still hides the agent-reported tests line', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    r.qc.impl = async () => ({ verdict: 'RECONSIDER', notes: 'no' })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.sent[0]).toContain('Cloud build blocked')
    expect(r.sent[0]).not.toContain('Tests (agent-reported)')
    expect(r.row(ID).cloud_outcome.ping_text).not.toContain('Tests (agent-reported)')
    void sid
  })
})

describe('step 4: pinning and the complete change set', () => {
  const blockedBy = async (r: Rig, reason: RegExp) => {
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toMatch(reason)
    expect(r.g.prs).toEqual([])
    expect(r.qc.calls).toEqual([])
    expect(r.g.branches.has(reviewBranch())).toBe(false) // no review branch before the check passes
  }

  it('HEAD_SHA in the summary differs from the pinned head: blocked, no PR', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    r.sessions.get(sid).final = { text: summaryText({ head: SHA_D }) }
    await blockedBy(r, /tested commit is not the pushed commit/)
  })

  it('the HEAD_SHA check is repeated on a resumed run, even though the path check is skipped', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    expect(await fin(r, ID, makeDeadline(r.clock.t - 140_000))).toEqual({ state: 'deferred', why: 'no_time' }) // pinned and checked
    r.sessions.get(sid).final = { text: summaryText({ head: SHA_D }) }
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toMatch(/tested commit is not the pushed commit/)
    expect(r.qc.calls).toEqual([])
    expect(r.g.prs).toEqual([])
  })

  it.each([
    ['a submodule entry', [ent('vendor/sub', 's1', '160000', 'commit')], /submodule/],
    ['a symlink entry', [ent('lnk', '5', '120000')], /symlink/],
    ['a .gitmodules change', [ent('.gitmodules', 'g1')], /gitmodules|submodule/],
  ])('%s blocks', async (_n, extra, reason) => {
    const r = rig()
    r.seedBuild()
    setHead(r, [...headTree(), ...extra])
    await blockedBy(r, reason)
  })

  it('a branch with no merge-base blocks', async () => {
    const r = rig()
    r.seedBuild()
    r.g.mergeBase = null
    await blockedBy(r, /shares no history/)
  })

  it('a protected path that sorts last among exactly 300 changed paths is caught', async () => {
    const r = rig()
    r.seedBuild()
    const adds = Array.from({ length: 298 }, (_, i) => ent(`a/f${String(i).padStart(3, '0')}.ts`, `n${i}`))
    setHead(r, [ent('lib/a.ts', '2'), ent('package.json', 'p2'), ent('vercel.json', 'v1'), ...adds])
    await blockedBy(r, /package\.json/)
    expect(r.row(ID).cloud_outcome.reason).not.toMatch(/too large/)
  })

  it('more than 300 changed paths blocks as too large to review', async () => {
    const r = rig()
    r.seedBuild()
    setHead(r, [...headTree(), ...Array.from({ length: 300 }, (_, i) => ent(`a/f${i}.ts`, `n${i}`))])
    await blockedBy(r, /too large to review/)
  })

  it('a rename FROM a protected path is caught', async () => {
    const r = rig()
    r.seedBuild()
    setHead(r, [ent('lib/a.ts', '2'), ent('docs/p.json', 'p1'), ent('vercel.json', 'v1')])
    await blockedBy(r, /package\.json/)
  })

  it('a rename TO a protected path is caught', async () => {
    const r = rig()
    r.seedBuild()
    r.g.trees.set(BASE, { entries: [...baseTree(), ent('lib/old.ts', '9')], truncated: false })
    setHead(r, [...headTree(), ent('.github/workflows/ci.yml', '9')])
    await blockedBy(r, /ci\.yml/)
  })

  it('a mode-only change on a protected path is caught', async () => {
    const r = rig()
    r.seedBuild()
    setHead(r, [ent('lib/a.ts', '2'), ent('package.json', 'p1', '100755'), ent('vercel.json', 'v1')])
    await blockedBy(r, /package\.json/)
  })

  it.each([['head', true, false], ['base', false, true]])('truncated: true on the %s tree blocks', async (_n, h, b) => {
    const r = rig()
    r.seedBuild()
    setHead(r, headTree(), h)
    r.g.trees.set(BASE, { entries: baseTree(), truncated: b })
    await blockedBy(r, /too large to verify/)
  })

  it('vercel.json at head differs from current main: blocked, no review branch', async () => {
    const r = rig()
    r.seedBuild()
    r.g.branches.set('main', MAIN2) // main moved on and changed vercel.json since this branch was cut
    r.g.trees.set(MAIN2, { entries: [ent('lib/a.ts', '1'), ent('package.json', 'p1'), ent('vercel.json', 'v2')], truncated: false })
    await blockedBy(r, /older main/)
  })

  it('mc-review-<id> already at another sha blocks and creates nothing', async () => {
    const r = rig()
    r.seedBuild()
    r.g.branches.set(reviewBranch(), SHA_D)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toMatch(/different commit/)
    expect(r.g.calls.writes).toEqual([])
    expect(r.qc.calls).toEqual([])
  })

  it('records cloud_branch when the pushed branch is found and pinned', async () => {
    const r = rig()
    r.seedBuild(undefined, { cloud_branch: null })
    r.g.trees.delete(HEAD) // stop right after the pin write
    await fin(r)
    expect(r.row(ID)).toMatchObject({ cloud_branch: `mc-build-${ID}`, cloud_head_sha: HEAD })
  })

  it('a re-run after pinning uses the saved base sha even though main moved', async () => {
    const r = rig()
    r.seedBuild()
    r.g.trees.delete(HEAD) // transient failure after the pin is written
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    expect(r.row(ID)).toMatchObject({ cloud_head_sha: HEAD, cloud_base_sha: BASE, cloud_paths_checked_at: null })
    setHead(r, headTree())
    r.g.branches.set('main', MAIN2)
    r.g.trees.set(MAIN2, { entries: [...baseTree(), ent('docs/new.md', 'm1')], truncated: false })
    r.g.mergeBase = 'e'.repeat(40)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.calls.mergeBase).toBe(1) // never recomputed
    expect(r.row(ID).cloud_base_sha).toBe(BASE)
    expect(r.g.calls.compare).toEqual([[BASE, HEAD]])
  })

  it('mc-build-<id> moving after pinning changes nothing: the pinned sha is reviewed and the PR head stays on the review branch', async () => {
    const r = rig()
    r.seedBuild()
    const out = await fin(r, ID, makeDeadline(r.clock.t - 140_000)) // pins and checks, then runs out of time before the reviewer
    expect(out).toEqual({ state: 'deferred', why: 'no_time' })
    r.g.branches.set(`mc-build-${ID}`, SHA_D) // the bot pushes again
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    r.g.branches.set(`mc-build-${ID}`, 'e'.repeat(40)) // and again after the PR exists
    expect(r.row(ID).cloud_head_sha).toBe(HEAD)
    expect(r.qc.calls[0].reviewedSha).toBe(HEAD)
    expect(r.g.prs[0]).toMatchObject({ head_ref: reviewBranch(), head_sha: HEAD })
    expect(r.g.branches.get(reviewBranch())).toBe(HEAD)
  })
})

describe('step 6: review input and the merge gate', () => {
  const noReview = async (r: Rig, reason: RegExp) => {
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toMatch(reason)
    expect(r.row(ID).cloud_qc).toBeNull() // no verdict saved
    expect(r.g.prs).toEqual([])
    expect(r.g.statuses).toEqual([])
  }

  it.each([
    ['a diff missing a path from cloud_paths', diffOf(['lib/a.ts']), /missing lib\/b\.ts/],
    ['a diff with an extra path', diffOf(['lib/a.ts', 'lib/zzz.ts']), /extra lib\/zzz\.ts/],
    ['a binary change', 'diff --git a/lib/a.ts b/lib/a.ts\nindex 1..2 100644\nBinary files a/lib/a.ts and b/lib/a.ts differ\n', /binary file/],
    ['a changed path with no hunk', 'diff --git a/lib/a.ts b/lib/a.ts\nindex 1..2 100644\n', /shows no changes/],
    ['an unparseable header', 'diff --git "a/lib/a.ts" "b/lib/a.ts"\n', /file header/],
  ])('%s blocks before the reviewer is called', async (_n, diff, reason) => {
    const r = rig()
    r.seedBuild()
    if (/missing/.test(String(reason))) setHead(r, [...headTree(), ent('lib/b.ts', 'b1')])
    r.g.diff = diff
    await noReview(r, /reviewer can't (check|see|read)|can't read/)
    expect(r.row(ID).cloud_outcome.reason).toMatch(reason)
    expect(r.qc.calls).toEqual([])
  })

  it('a diff over 300,000 characters goes to the reviewer unclipped and its refusal blocks', async () => {
    const r = rig()
    r.seedBuild()
    // A real big change: lib/a.ts becomes 300,001 characters, and the diff really produces it (so the proof passes).
    const bigText = `${'x'.repeat(300_000)}\n`
    r.g.blobs.set(sha1(bigText), Buffer.from(bigText))
    setHead(r, [ent('lib/a.ts', sha1(bigText)), ent('package.json', 'p1'), ent('vercel.json', 'v1')])
    const big = `diff --git a/lib/a.ts b/lib/a.ts\nindex 1..2 100644\n--- a/lib/a.ts\n+++ b/lib/a.ts\n@@ -1 +1 @@\n-a\n+${bigText}`
    r.g.diff = big
    let seen = ''
    const spy = vi.fn(async (a: any) => { seen = a.diff; return { error: 'The diff is 300,030 characters, over the 300,000 limit.' } })
    r.qc.impl = spy
    await noReview(r, /QC didn't complete/)
    expect(seen).toBe(big) // passed through unchanged, never trimmed
    // and the real core does refuse it before doing anything else
    const { runCodexQCCore } = await import('@/lib/codex-qc')
    expect(await runCodexQCCore('t1', 'p1', big)).toMatchObject({ error: expect.stringMatching(/over the 300,000 limit/) })
  })

  it('GitHub refusing the diff as too large counts as a reviewer error', async () => {
    const r = rig()
    r.seedBuild()
    const { GitHubHttpError } = await import('@/lib/github')
    r.g.diff = new GitHubHttpError(406, 'diff too large')
    await noReview(r, /GitHub refused to produce the diff/)
  })

  it('QC lease held by another run: non-terminal, marker kept, no ping, no outcome', async () => {
    const r = rig()
    r.seedBuild()
    r.qc.impl = async () => ({ error: 'A QC review is already running for this task. Wait for it to finish, then re-run.' })
    expect(await fin(r)).toEqual({ state: 'deferred', why: 'qc_lease' })
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_finish_lease_id: null })
    expect(r.row(ID).cloud_finish_requested_at).toBeTruthy()
    expect(r.sent).toEqual([])
    expect(r.g.prs).toEqual([])
  })

  it('deferred for time (under 150 s left): no reviewer call, no PR, no outcome; the next run makes no tree reads and no path check', async () => {
    const r = rig()
    r.seedBuild()
    expect(await fin(r, ID, makeDeadline(r.clock.t - 140_000))).toEqual({ state: 'deferred', why: 'no_time' })
    const row = r.row(ID)
    expect(row).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_finish_lease_id: null })
    expect(row.cloud_finish_requested_at).toBeTruthy()
    expect(row.cloud_paths_checked_at).toBeTruthy()
    expect(r.qc.calls).toEqual([])
    expect(r.g.prs).toEqual([])
    const [trees, mb, heads] = [r.g.calls.tree.length, r.g.calls.mergeBase, r.g.calls.branchHead.length]
    const checkedAt = row.cloud_paths_checked_at
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.calls.tree.length).toBe(trees)
    expect(r.g.calls.mergeBase).toBe(mb)
    expect(r.row(ID).cloud_paths_checked_at).toBe(checkedAt)
    expect(r.g.calls.branchHead.slice(heads)).toEqual([reviewBranch()]) // the one deliberate revalidation read
    expect(r.qc.calls).toHaveLength(1)
  })

  it('out of time before the first call never writes an outcome', async () => {
    const r = rig()
    r.seedBuild()
    // Too little time to checkpoint and release: nothing is claimed at all (no lease, no calls), and no outcome.
    expect(await fin(r, ID, makeDeadline(r.clock.t - 275_000))).toEqual({ state: 'deferred', why: 'no_time' })
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_outcome: null, cloud_finish_lease_id: null, cloud_finish_lease_at: null })
    expect(r.calls.get).toEqual([])
    expect(r.sent).toEqual([])
  })

  it('a verdict saved on the task by another path is not reused: only cloud_qc is', async () => {
    const r = rig()
    r.seedBuild()
    r.tables.tasks[0] = { id: 't1', codex_qc_status: 'passed', codex_qc_verdict: 'SHIP', codex_qc_reviewed_sha: HEAD }
    await fin(r)
    expect(r.qc.calls).toHaveLength(1)
  })

  it('a saved cloud_qc is reused: no second reviewer call', async () => {
    const r = rig()
    r.seedBuild(1, { cloud_qc: { repo: REPO, base_sha: BASE, head_sha: HEAD, verdict: 'FIX-FIRST', notes: 'n' } })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.qc.calls).toEqual([])
    expect(r.g.statuses[0]).toMatchObject({ state: 'failure' })
  })

  it('a PR is opened only after cloud_qc holds SHIP or FIX-FIRST', async () => {
    const r = rig()
    r.seedBuild()
    const seen: unknown[] = []
    r.g.onPr = () => { seen.push(r.row(ID).cloud_qc?.verdict) }
    await fin(r)
    expect(seen).toEqual(['SHIP'])
  })

  it('SHIP sets mc/codex-qc success on the head; FIX-FIRST sets failure and still opens the PR', async () => {
    const r = rig()
    r.seedBuild()
    r.qc.impl = async () => ({ verdict: 'FIX-FIRST', notes: 'n' })
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.statuses).toEqual([{ sha: HEAD, state: 'failure', description: 'CodexQC: FIX-FIRST, read the review (reviewed bbbbbbb..aaaaaaa)' }])
    expect(r.g.prs[0].body).toContain('read the review before merging')
    expect(r.sent[0]).toContain('CodexQC: FIX-FIRST')
  })

  it('RECONSIDER and a reviewer error name the review branch in the ping and set no status', async () => {
    for (const impl of [async () => ({ verdict: 'RECONSIDER', notes: 'n' }), async () => ({ error: 'boom' })]) {
      const r = rig()
      r.seedBuild()
      r.qc.impl = impl as never
      await fin(r)
      expect(r.g.statuses).toEqual([])
      expect(r.sent[0]).toContain(`Review branch (no PR): ${reviewBranch()}`)
      expect(r.g.branches.get(reviewBranch())).toBe(HEAD)
    }
  })
})

describe('step 7: the PR', () => {
  const blocked = async (r: Rig, reason: RegExp) => {
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toMatch(reason)
    expect(r.g.calls.writes).not.toContain('open_draft_pr') // nothing opened, reopened or retargeted
    expect(r.row(ID).cloud_pr_url).toBeNull()
  }

  it.each([
    ['closed', { state: 'closed' }],
    ['merged', { state: 'closed', merged: true }],
    ['retargeted off main', { base_ref: 'dev' }],
    ['from a fork', { head_repo: 'someone/fork' }],
    ['into a fork', { base_repo: 'someone/fork' }],
    ['at another head sha', { head_sha: SHA_D }],
  ])('an existing PR that is %s blocks', async (_n, over) => {
    const r = rig()
    r.seedBuild()
    r.g.prs.push(pr(over))
    await blocked(r, /closed, merged, retargeted or moved/)
    expect(r.g.prs).toHaveLength(1)
  })

  it('more than one PR for the head blocks', async () => {
    const r = rig()
    r.seedBuild()
    r.g.prs.push(pr(), pr({ number: 8 }))
    await blocked(r, /more than one/)
  })

  it('an existing valid open PR is adopted, not duplicated', async () => {
    const r = rig()
    r.seedBuild()
    r.g.prs.push(pr())
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.row(ID).cloud_pr_url).toBe(`https://github.com/${REPO}/pull/7`)
    expect(r.g.calls.writes).not.toContain('open_draft_pr')
  })

  it('the PR body is inert: agent text sits inside a longer fence, and the request text and plan never appear', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    const notes = 'closing ``` fence\n````\n@someone [click](http://evil.test) *b* _i_ `c`'
    r.sessions.get(sid).final = { text: summaryText({ notes }) }
    await fin(r)
    const body = r.g.prs[0].body!
    const lines = body.split('\n')
    const open = lines.findIndex(l => /^`{3,}$/.test(l))
    const fence = lines[open]
    const close = lines.indexOf(fence, open + 1)
    expect(fence).toBe('`````') // one longer than the longest run (4) in the text
    expect(close).toBeGreaterThan(open)
    const inner = lines.slice(open + 1, close).join('\n')
    const outer = [...lines.slice(0, open), ...lines.slice(close + 1)].join('\n')
    expect(inner).toContain('@\u200dsomeone') // defused: a zero-width joiner after the @, so it can never notify
    expect(inner).toContain('http://evil.test')
    expect(outer).not.toMatch(/@someone|evil\.test/)
    expect(body).not.toMatch(/SECRET-REQUEST-TEXT|SECRET-PLAN|@everyone/)
    expect(body).toContain(`Reviewed commit: \`${HEAD}\``)
  })

  it('the Telegram send carries agent text as plain text with no parse mode', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    const notes = 'closing ``` fence\n@someone [click](http://evil.test) *b* _i_ `c` <b>x</b>'
    r.sessions.get(sid).final = { text: summaryText({ notes }) }
    await fin(r)
    const ping = r.sent[0]
    expect(ping).toContain(notes.replace('@someone', '@‍someone')) // literal text; only the @ of the @name is defused
    const fetchFn = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchFn)
    const d = defaultFinishDeps({ ...r.deps(), telegram: undefined, env: { ...ENV, TELEGRAM_BOT_TOKEN: 'tg', TELEGRAM_CHAT_ID: '42' } })
    expect(await d.telegram(ping, 5000)).toBe(true)
    const body = JSON.parse((fetchFn.mock.calls[0] as any)[1].body)
    expect(body).not.toHaveProperty('parse_mode')
    expect(body).toMatchObject({ chat_id: '42', text: ping, disable_web_page_preview: true })
  })
})

describe('crash and re-run', () => {
  it('step 3: a cost write that dies mid-way loses nothing (one row, no duplicate), and the ping still goes out', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    // the model_costs row lands, then the ledger update dies: the next close-out re-runs as a no-op insert + the update
    crashOnce(r, (t, m, p) => t === 'cloud_sessions' && m === 'update' && !!p?.cost_recorded_at)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]).toContain('Cost: pending')
    expect(r.costRows()).toHaveLength(1)
    expect(r.tables.cloud_sessions[0].cost_recorded_at).toBeNull()
    const out = await closeOutSession(sid, r.deps(), makeDeadline(r.clock.t))
    expect(out).toMatchObject({ ended: true, costRecorded: true, costCents: 150 })
    expect(r.costRows()).toHaveLength(1)
    expect(r.tables.cloud_sessions[0].cost_recorded_at).toBeTruthy()
    expect(r.calls.archive).toEqual([sid]) // ended once
  })

  it('step 3: an end call that fails leaves the ledger open and the row still finishes with a ping', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    r.hooks.failArchive.add(sid)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.sent[0]).toContain('Cost: pending')
    expect(r.tables.cloud_sessions[0].ended_at).toBeNull()
    expect(r.costRows()).toEqual([])
  })

  it('step 5: a crash after the review branch is created adopts it on re-run, no second create', async () => {
    const r = rig()
    r.seedBuild()
    r.g.faults.add('create_ref:after')
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    expect(r.g.branches.get(reviewBranch())).toBe(HEAD)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.calls.writes.filter(k => k === 'create_ref')).toHaveLength(1)
    expect(r.g.prs).toHaveLength(1)
    expect(r.sent).toHaveLength(1)
  })

  it('step 5: losing the create race (422) adopts the branch only at the same sha', async () => {
    const r = rig()
    r.seedBuild()
    const orig = r.github.branchHead
    let first = true
    r.github.branchHead = async (repo, branch, t) => {
      const v = await orig(repo, branch, t)
      if (branch === reviewBranch() && first) { first = false; r.g.branches.set(reviewBranch(), HEAD); return null } // looked, absent; then someone created it
      return v
    }
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    r.github.branchHead = orig
  })

  it('step 6: a crash before the reviewer is reached repeats nothing expensive and does not redo the path check', async () => {
    const r = rig()
    r.seedBuild()
    r.g.faults.add('compare')
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    const trees = r.g.calls.tree.length
    expect(r.row(ID).cloud_paths_checked_at).toBeTruthy()
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.calls.tree.length).toBe(trees)
    expect(r.qc.calls).toHaveLength(1)
  })

  it('QC crash window, after the verdict is saved: no second reviewer call, one PR, one ping', async () => {
    const r = rig()
    r.seedBuild()
    r.g.faults.add('pr:after') // step 7 dies after the PR exists but before its url is saved
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    expect(r.row(ID).cloud_qc).toMatchObject({ verdict: 'SHIP' })
    expect(r.row(ID).cloud_pr_url).toBeNull()
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.qc.calls).toHaveLength(1)
    expect(r.g.prs).toHaveLength(1) // step 7: the existing PR was found and adopted
    expect(r.g.calls.writes.filter(k => k === 'open_draft_pr')).toHaveLength(1)
    expect(r.row(ID).cloud_pr_url).toBe(`https://github.com/${REPO}/pull/1`)
    expect(r.sent).toHaveLength(1)
    expect(r.costRows()).toHaveLength(1)
  })

  it('QC crash window, before the verdict is saved: exactly one repeat reviewer call, still one outcome and one ping', async () => {
    const r = rig()
    r.seedBuild()
    crashOnce(r, (t, m, p) => t === 'mc_requests' && m === 'update' && !!p?.cloud_qc)
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    expect(r.qc.calls).toHaveLength(1)
    expect(r.row(ID).cloud_qc).toBeNull()
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.qc.calls).toHaveLength(2)
    expect(r.sent).toHaveLength(1)
    expect(r.g.prs).toHaveLength(1)
    expect(r.costRows()).toHaveLength(1)
  })

  it('step 8: a crash after the outcome is saved and before the ping replays the stored outcome and sends it once', async () => {
    const r = rig()
    r.seedBuild()
    r.fault = (t, m, p) => { // the run dies (out of time) the moment the outcome is written
      if (t === 'mc_requests' && m === 'update' && p?.cloud_outcome) { r.fault = null; r.clock.t += 279_000 }
      return null
    }
    expect(await fin(r, ID, makeDeadline(r.clock.t))).toEqual({ state: 'deferred', why: 'deadline' })
    const saved = structuredClone(r.row(ID).cloud_outcome)
    expect(saved).toMatchObject({ status: 'awaiting_approval' })
    expect(r.row(ID)).toMatchObject({ status: 'in_progress', cloud_notified_at: null })
    expect(r.sent).toEqual([])
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.row(ID).cloud_outcome).toEqual(saved)
    expect(r.sent).toEqual([saved.ping_text])
    expect(r.qc.calls).toHaveLength(1)
    expect(r.g.prs).toHaveLength(1)
    expect(r.costRows()).toHaveLength(1)
  })

  it('durable outcome: a crash after the ping is saved but before the status write replays the same outcome, no second ping, no recompute', async () => {
    const r = rig()
    r.seedBuild()
    r.qc.impl = async () => ({ error: 'transient reviewer trouble' }) // pinged as blocked
    crashOnce(r, (t, m, p) => t === 'mc_requests' && m === 'update' && p?.status === 'blocked')
    expect(await fin(r)).toMatchObject({ state: 'deferred', why: 'error' })
    const saved = structuredClone(r.row(ID).cloud_outcome)
    expect(saved).toMatchObject({ status: 'blocked' })
    expect(r.row(ID)).toMatchObject({ status: 'in_progress' })
    expect(r.row(ID).cloud_notified_at).toBeTruthy()
    expect(r.sent).toHaveLength(1)
    r.qc.impl = async () => ({ verdict: 'SHIP', notes: 'would pass now' }) // a recompute would open a PR
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome).toEqual(saved)
    expect(r.row(ID).status).toBe('blocked')
    expect(r.sent).toHaveLength(1)
    expect(r.qc.calls).toHaveLength(1)
    expect(r.g.prs).toEqual([])
  })
})
