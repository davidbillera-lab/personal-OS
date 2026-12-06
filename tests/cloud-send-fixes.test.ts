/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
// "Send fixes back" piece 3 (spec 2026-12-03): the sendFixesBack action. The RPC itself is covered by cloud-fix-round-pg.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const PARENT = '0b7c2b1e-4c1a-4f7e-9d2a-1f3e5a7c9b11'
const CHILD = '2b7c2b1e-4c1a-4f7e-9d2a-1f3e5a7c9b22'
const SHA = 'c'.repeat(40)

const h = vi.hoisted(() => ({
  ops: [] as Array<{ table: string; op: string; payload?: Record<string, any>; filters: Array<[string, unknown]> }>,
  rows: {} as Record<string, Record<string, any>>,
  rpc: vi.fn(),
  create: vi.fn(),
  owner: { ok: true },
  projectRepo: 'https://github.com/davidbillera-lab/personal-OS',
  raceTo: null as string | null, // the next read of the child sees `submitted`, then another caller moves it to this status
  childLookupError: false,
}))

vi.mock('@anthropic-ai/sdk', () => ({ default: class { beta = { sessions: { create: h.create } } } }))
vi.mock('@/lib/owner', () => ({ requireOwner: async () => { if (!h.owner.ok) throw new Error('no') } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/models/router', () => ({ routeTask: vi.fn() }))
vi.mock('@/lib/classify', () => ({ classifyBrainDump: vi.fn() }))
vi.mock('@/lib/vault', () => ({ captureToVault: vi.fn() }))
vi.mock('@/lib/codex-qc', () => ({ runCodexQCCore: vi.fn(), rerunCodexQCCore: vi.fn() }))
vi.mock('@/lib/github', () => ({ fetchGitHubPrDiff: vi.fn(), parsePrUrl: vi.fn() }))
vi.mock('@/lib/supabase', () => ({
  createAdminSupabaseClient: () => ({
    rpc: (...a: unknown[]) => h.rpc(...a),
    from: (table: string) => {
      const op = { table, op: 'select', payload: undefined as Record<string, any> | undefined, filters: [] as Array<[string, unknown]> }
      const run = () => {
        h.ops.push(op)
        const id = op.filters.find(f => f[0] === 'id')?.[1] as string | undefined
        const fixOf = op.filters.find(f => f[0] === 'fix_of_request_id')?.[1] as string | undefined
        if (table === 'mc_requests' && op.op === 'select' && fixOf) {
          const hit = Object.values(h.rows).find(r => r.fix_of_request_id === fixOf)
          if (h.childLookupError) return Promise.resolve({ data: null, error: { message: 'lookup down' } })
          const copy = hit ? { ...hit } : null
          // simulate: the child was read as `submitted`, then another caller moved it before our write
          if (hit && h.raceTo) { copy!.status = 'submitted'; hit.status = h.raceTo; h.raceTo = null }
          return Promise.resolve({ data: copy, error: null })
        }
        if (table === 'mc_requests' && op.op === 'select') {
          const hit = id ? h.rows[id] : undefined
          const copy = hit ? { ...hit } : null
          if (hit && h.raceTo && id === CHILD && hit.status === 'submitted') { hit.status = h.raceTo; h.raceTo = null }
          return Promise.resolve({ data: copy, error: null })
        }
        if (table === 'mcp_audit_log' && op.op === 'select') {
          const child = op.filters.find(f => f[0] === 'detail->>child')?.[1]
          const hit = h.ops.find(o => o.table === 'mcp_audit_log' && o.op === 'insert' && o.payload?.ok === true && o.payload?.detail?.child === child)
          return Promise.resolve({ data: hit ? { id: 'audit' } : null, error: null })
        }
        if (table === 'projects') return Promise.resolve({ data: { repo_url: h.projectRepo }, error: null })
        if (table === 'mc_requests' && op.op === 'update' && id && h.rows[id]
          && op.filters.some(f => f[0] === 'status' && f[1] !== h.rows[id].status)) return Promise.resolve({ data: null, error: null })
        if (table === 'mc_requests' && op.op === 'update' && id && h.rows[id]) { Object.assign(h.rows[id], op.payload); return Promise.resolve({ data: { id }, error: null }) }
        return Promise.resolve({ data: null, error: null })
      }
      const b: Record<string, unknown> = {
        select: () => b,
        insert: (p: Record<string, any>) => { op.op = 'insert'; op.payload = p; return b },
        update: (p: Record<string, any>) => { op.op = 'update'; op.payload = p; return b },
        eq: (c: string, v: unknown) => { op.filters.push([c, v]); return b },
        is: (c: string, v: unknown) => { op.filters.push([c, v]); return b },
        not: (c: string, _o: string, v: unknown) => { op.filters.push([c, v]); return b },
        or: (v: string) => { op.filters.push(['or', v]); return b },
        limit: () => b,
        abortSignal: () => b,
        maybeSingle: run,
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => run().then(res, rej),
      }
      return b
    },
  }),
}))

import { revalidatePath } from 'next/cache'
import { approvePlan, sendFixesBack } from '../app/(app)/projects/[id]/actions'

const READY_ENV: Record<string, string> = {
  CLOUD_BUILD_ENABLED: 'true',
  CLOUD_BUILD_ANTHROPIC_API_KEY: 'k1',
  CLOUD_BUILD_GITHUB_TOKEN: 'k2',
  CLOUD_BUILD_REVIEW_TOKEN: 'k3',
  CLOUD_BUILD_AGENT_ID: 'agent_1',
  CLOUD_BUILD_ENVIRONMENT_ID: 'env_1',
  CLOUD_BUILD_WEBHOOK_SECRET: 'k4',
  CLOUD_BUILD_REPOS: 'davidbillera-lab/personal-OS',
}
const stubReady = () => { for (const [k, v] of Object.entries(READY_ENV)) vi.stubEnv(k, v) }
const input = (over: Record<string, unknown> = {}) => ({ id: PARENT, projectId: 'proj-1', expectedUpdatedAt: 'u1', note: 'tighten it', ...over })

beforeEach(() => {
  h.ops.length = 0
  h.raceTo = null
  h.childLookupError = false
  h.owner.ok = true
  h.projectRepo = 'https://github.com/davidbillera-lab/personal-OS'
  h.rpc.mockReset()
  h.create.mockReset()
  h.rpc.mockImplementation(async () => ({ data: CHILD, error: null }))
  h.rows = {
    [PARENT]: {
      id: PARENT, status: 'awaiting_approval', updated_at: 'u1', cloud_repo: 'davidbillera-lab/personal-OS', fix_of_request_id: null,
      cloud_head_sha: SHA, task_id: 'task-1', plan: '1. do it', cloud_qc: { head_sha: SHA, verdict: 'FIX-FIRST', notes: 'Fix the null check' },
    },
    [CHILD]: {
      id: CHILD, task_id: 'task-1', project_id: 'proj-1', status: 'submitted', updated_at: 'c1', assigned_to: 'hermes', phase: 'planned',
      plan: '1. do it', plan_by: 'mc-fix-round', plan_submitted_at: 'x', title: 'T (fix round)', request_text: 'R', fix_of_request_id: PARENT,
      cloud_start_claimed_at: null, cloud_session_id: null, cloud_outcome: null,
    },
  }
  for (const k of Object.keys(READY_ENV)) vi.stubEnv(k, '')
  vi.stubEnv('TELEGRAM_BOT_TOKEN', '')
  vi.stubEnv('TELEGRAM_CHAT_ID', '')
})
afterEach(() => vi.unstubAllEnvs())

describe('sendFixesBack', () => {
  const refusals: Array<[string, () => void, string | RegExp]> = [
    ['a non-owner', () => { h.owner.ok = false }, 'Not authorized'],
    ['a request that is not awaiting approval', () => { h.rows[PARENT].status = 'completed' }, /FIX-FIRST/],
    ['a build that did not come back FIX-FIRST', () => { h.rows[PARENT].cloud_qc.verdict = 'SHIP' }, /FIX-FIRST/],
    ['a fix round itself', () => { h.rows[PARENT].fix_of_request_id = '1'.repeat(8) }, /no further round/],
    ['a stale page', () => { h.rows[PARENT].updated_at = 'u2' }, /changed|refresh/i],
    ['a build whose repo is off the allowlist', () => { h.rows[PARENT].cloud_repo = 'someone/else' }, /allowlist/],
    ['cloud builds not set up', () => { for (const k of Object.keys(READY_ENV)) vi.stubEnv(k, '') }, "Cloud builds aren't set up yet"],
    ['a parent with no plan', () => { h.rows[PARENT].plan = null }, /no plan/],
    ['a parent with an empty plan', () => { h.rows[PARENT].plan = '' }, /no plan/],
    ['a parent with a whitespace-only plan', () => { h.rows[PARENT].plan = ' \n\t ' }, /no plan/],
    ['a note over 2,000 characters', () => { /* via input */ }, /too long/],
  ]
  it.each(refusals)('refuses %s and calls no RPC', async (name, arrange, msg) => {
    stubReady()
    delete h.rows[CHILD]
    arrange()
    const res = await sendFixesBack(input(name.startsWith('a note') ? { note: 'x'.repeat(2001) } : {}))
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).toMatch(msg instanceof RegExp ? msg : new RegExp(msg))
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.create).not.toHaveBeenCalled()
  })

  it('on success calls the RPC, then approves the child with claude_cloud and starts it', async () => {
    stubReady()
    h.create.mockResolvedValue({ id: 'sesn_1' })
    expect(await sendFixesBack(input())).toEqual({ ok: true, requestId: CHILD })
    expect(h.rpc).toHaveBeenCalledWith('mc_start_fix_round', { p_parent: PARENT, p_expected_updated_at: 'u1', p_owner_note: 'tighten it' })
    const claim = h.ops.find(o => o.table === 'mc_requests' && o.op === 'update')!
    expect(claim.payload).toMatchObject({ status: 'in_progress', assigned_to: 'claude', cloud_repo: 'davidbillera-lab/personal-OS' })
    expect(claim.filters).toEqual(expect.arrayContaining([['id', CHILD], ['status', 'submitted'], ['updated_at', 'c1']]))
    expect(h.create).toHaveBeenCalledTimes(1)
    const body = h.create.mock.calls[0][0]
    expect(body.resources[0].checkout).toEqual({ type: 'commit', sha: SHA })
    expect(h.rows[CHILD].cloud_session_id).toBe('sesn_1')
  })

  it("approves against the parent's repo, not projects.repo_url", async () => {
    stubReady()
    vi.stubEnv('CLOUD_BUILD_REPOS', 'davidbillera-lab/personal-OS,other/allowed')
    h.projectRepo = 'https://github.com/other/allowed' // the project was re-pointed after the parent built
    h.create.mockResolvedValue({ id: 'sesn_1' })
    expect(await sendFixesBack(input())).toEqual({ ok: true, requestId: CHILD })
    expect(h.rows[CHILD].cloud_repo).toBe('davidbillera-lab/personal-OS')
    expect(h.ops.some(o => o.table === 'projects')).toBe(false)
  })

  it('an unclear start is reported as pending, not as a failure', async () => {
    stubReady()
    h.create.mockRejectedValue(Object.assign(new Error('boom'), { status: 503 }))
    expect(await sendFixesBack(input())).toMatchObject({ ok: true, requestId: CHILD, pending: expect.stringContaining('pending') })
  })

  it('a start refused after the approval write says the attempt is spent and a new request is needed', async () => {
    stubReady()
    h.create.mockRejectedValue(Object.assign(new Error('bad request'), { status: 400 }))
    const res = await sendFixesBack(input())
    expect(res).toMatchObject({ ok: false })
    const error = (res as { error: string }).error
    expect(error).toMatch(/cloud build was refused.*close this request on the Queue page, then start a new request from the task/)
    expect(error).not.toMatch(/approve it/)
    expect(h.rows[CHILD].status).not.toBe('submitted') // no Approve button to retry with
    expect(h.rows[CHILD].cloud_start_claimed_at).toBeTruthy()
  })

  it('a refusal before any approval write leaves the child submitted and says to retry from the card', async () => {
    stubReady()
    h.rows[CHILD].plan = null // planOwnerApprovePlan refuses: "This request has no plan"
    const res = await sendFixesBack(input())
    expect((res as { error: string }).error).toMatch(/^Fix round created but did not start: .*approve it with Claude \(cloud\) to retry\.$/)
    expect(h.rows[CHILD].status).toBe('submitted')
    expect(h.create).not.toHaveBeenCalled()
  })

  it('refuses before the RPC when the review does not match the reviewed commit, and leaves the parent untouched', async () => {
    stubReady()
    h.rows[PARENT].cloud_qc.head_sha = 'd'.repeat(40)
    const res = await sendFixesBack(input())
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).toMatch(/review does not match/)
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.rows[PARENT].status).toBe('awaiting_approval')
    expect(h.ops.some(o => o.table === 'mc_requests' && o.op !== 'select')).toBe(false)
  })

  it('a refusal from the RPC is shown, and a unique violation says the build already has a fix round', async () => {
    stubReady()
    delete h.rows[CHILD]
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'Only a FIX-FIRST build can be sent back for fixes.' } })
    expect(await sendFixesBack(input())).toEqual({ ok: false, error: 'Only a FIX-FIRST build can be sent back for fixes.' })
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: '23505', message: 'duplicate key value' } })
    expect(await sendFixesBack(input())).toEqual({ ok: false, error: 'This build already has a fix round.' })
    expect(h.create).not.toHaveBeenCalled()
  })
})

describe('sendFixesBack after a lost RPC response or a lost compare-and-set', () => {
  const audits = () => h.ops.filter(o => o.table === 'mcp_audit_log' && o.op === 'insert')
  // the action's own audit row (detail.parent); the approve step writes its own rows under the same tool name
  const auditOk = () => audits().filter(o => o.payload?.tool === 'owner_fix_round' && o.payload?.ok === true && o.payload?.detail?.parent === PARENT)
  // The write committed (the child exists, the parent is cancelled) but the answer never arrived.
  const committedThenLost = (error: Record<string, unknown>) => {
    h.rpc.mockImplementationOnce(async () => { h.rows[PARENT].status = 'cancelled'; h.rows[PARENT].updated_at = 'u9'; return { data: null, error } })
  }

  it('a network error with the child committed is a success: same start path, exactly one creation audit', async () => {
    stubReady()
    h.create.mockResolvedValue({ id: 'sesn_1' })
    committedThenLost({ message: 'TypeError: fetch failed' })
    expect(await sendFixesBack(input())).toEqual({ ok: true, requestId: CHILD, notice: expect.stringContaining('could not confirm whether the note') })
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.rows[CHILD].cloud_session_id).toBe('sesn_1')
    expect(auditOk()).toHaveLength(1)
  })

  it('a lost compare-and-set with a child present is a success too', async () => {
    stubReady()
    h.create.mockResolvedValue({ id: 'sesn_1' })
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'This request changed since the page loaded. Refresh and try again.' } })
    expect(await sendFixesBack(input())).toEqual({ ok: true, requestId: CHILD, notice: expect.stringContaining('could not confirm whether the note') })
    expect(auditOk()).toHaveLength(1)
  })

  it('a network error with no child and the parent unchanged says it could not confirm, not the raw error', async () => {
    stubReady()
    delete h.rows[CHILD]
    h.rpc.mockResolvedValueOnce({ data: null, error: { message: 'TypeError: fetch failed' } })
    expect(await sendFixesBack(input())).toEqual({ ok: false, error: 'Could not confirm whether the fix round was created. Refresh the page in a moment before trying again.' })
    expect(h.create).not.toHaveBeenCalled()
    expect(auditOk()).toHaveLength(0)
  })

  it('no child but the parent changed returns the refresh message', async () => {
    stubReady()
    delete h.rows[CHILD]
    h.rpc.mockImplementationOnce(async () => { h.rows[PARENT].updated_at = 'u9'; return { data: null, error: { message: 'timeout' } } })
    const res = await sendFixesBack(input())
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).toMatch(/changed|refresh/i)
    expect(h.create).not.toHaveBeenCalled()
  })

  it('a child another click already started is reported as success without a second start or audit', async () => {
    stubReady()
    h.rows[CHILD].status = 'in_progress'
    committedThenLost({ message: 'timeout' })
    expect(await sendFixesBack(input())).toEqual({ ok: true, requestId: CHILD, notice: expect.stringContaining('could not confirm whether the note') })
    expect(h.create).not.toHaveBeenCalled()
    expect(auditOk()).toHaveLength(0)
  })
})

describe('sendFixesBack reconciles to an existing fix round', () => {
  const auditOk = () => h.ops.filter(o => o.table === 'mcp_audit_log' && o.payload?.tool === 'owner_fix_round' && o.payload?.ok === true && o.payload?.detail?.parent === PARENT)

  it('double click: the second call sees the cancelled parent and answers with the existing child; one creation audit in total', async () => {
    stubReady()
    h.create.mockResolvedValue({ id: 'sesn_1' })
    h.rpc.mockImplementationOnce(async () => { h.rows[PARENT].status = 'cancelled'; h.rows[PARENT].updated_at = 'u9'; return { data: CHILD, error: null } })
    expect(await sendFixesBack(input())).toEqual({ ok: true, requestId: CHILD })
    expect(await sendFixesBack(input())).toEqual({ ok: true, requestId: CHILD, notice: expect.stringContaining('was not added') }) // stale expectedUpdatedAt, parent cancelled
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(auditOk()).toHaveLength(1) // still exactly one: the second call finds the first's row
  })

  it('the RPC refusing "not waiting for review" with a child present reconciles to it', async () => {
    stubReady()
    h.create.mockResolvedValue({ id: 'sesn_1' })
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'This request is not waiting for review (status: cancelled).' } })
    expect(await sendFixesBack(input())).toEqual({ ok: true, requestId: CHILD, notice: expect.stringContaining('could not confirm whether the note') })
    expect(auditOk()).toHaveLength(1)
  })

  it('a reconciled caller that loses the start compare-and-set reports already started, not "did not start"', async () => {
    stubReady()
    h.rows[PARENT].status = 'cancelled'; h.rows[PARENT].updated_at = 'u9'
    h.raceTo = 'in_progress'
    expect(await sendFixesBack(input())).toEqual({ ok: true, requestId: CHILD, notice: expect.stringContaining('was not added') })
    expect(h.create).not.toHaveBeenCalled()
    expect(auditOk()).toHaveLength(1)
  })

  it('a child in any other state gets the already-exists refusal', async () => {
    stubReady()
    h.rows[PARENT].status = 'cancelled'; h.rows[PARENT].updated_at = 'u9'
    h.rows[CHILD].status = 'failed'
    expect(await sendFixesBack(input())).toEqual({ ok: false, error: 'A fix round already exists (status: failed). Refresh the page to see it.' })
  })
})

describe('sendFixesBack outcome follows the actual state of the child', () => {
  it('the CREATOR loses the start compare-and-set to another caller who started it: success, no "did not start"', async () => {
    stubReady()
    h.raceTo = 'in_progress'
    expect(await sendFixesBack(input())).toEqual({ ok: true, requestId: CHILD })
    expect(h.create).not.toHaveBeenCalled()
  })

  it.each(['failed', 'cancelled'])('the competing transition is to %s: a refusal naming the status, not success', async status => {
    stubReady()
    h.raceTo = status
    const res = await sendFixesBack(input())
    expect(res).toEqual({ ok: false, error: `A fix round already exists (status: ${status}). Refresh the page to see it.` })
  })

  it('the creator whose child is still submitted is told to approve it to retry', async () => {
    stubReady()
    // realistic cause: after the RPC the parent's repo is no longer on the allowlist, so approving the child refuses before any write
    h.rpc.mockImplementationOnce(async () => { h.rows[PARENT].cloud_repo = 'someone/else'; return { data: CHILD, error: null } })
    expect((await sendFixesBack(input()) as { error: string }).error).toMatch(/allowlist.*approve it with Claude \(cloud\) to retry\.$/)
    expect(h.rows[CHILD].status).toBe('submitted')
  })

  it('an in_progress child with a claimed start and no session yet is reported as pending, not plain success', async () => {
    stubReady()
    h.rows[CHILD].status = 'in_progress'; h.rows[CHILD].cloud_start_claimed_at = 't1'; h.rows[CHILD].cloud_session_id = null
    h.rows[PARENT].status = 'cancelled'; h.rows[PARENT].updated_at = 'u9'
    expect(await sendFixesBack(input({ note: '' }))).toEqual({ ok: true, requestId: CHILD, pending: 'Cloud start pending confirmation (recovery will settle it)' })
  })

  it('a reconciled retry with no note carries no notice', async () => {
    stubReady()
    h.rows[CHILD].status = 'in_progress'
    h.rows[PARENT].status = 'cancelled'; h.rows[PARENT].updated_at = 'u9'
    expect(await sendFixesBack(input({ note: '' }))).toEqual({ ok: true, requestId: CHILD })
  })
})

describe('sendFixesBack never treats an unreadable lookup as absent, and never lets a promise escape', () => {
  it('a rejected rpc promise with an existing child reconciles to it', async () => {
    stubReady()
    h.create.mockResolvedValue({ id: 'sesn_1' })
    h.rpc.mockImplementationOnce(async () => { h.rows[PARENT].status = 'cancelled'; h.rows[PARENT].updated_at = 'u9'; throw new Error('socket hang up') })
    expect(await sendFixesBack(input())).toMatchObject({ ok: true, requestId: CHILD })
    expect(h.create).toHaveBeenCalledTimes(1)
  })

  it('a child lookup error after the rpc is the ambiguous message, never a conflict or "already has a fix round"', async () => {
    stubReady()
    h.childLookupError = true
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: '23505', message: 'duplicate key value' } })
    expect(await sendFixesBack(input())).toEqual({ ok: false, error: 'Could not confirm whether the fix round was created. Refresh the page in a moment before trying again.' })
  })

  it('a child lookup error on a stale parent is the ambiguous message', async () => {
    stubReady()
    h.childLookupError = true
    h.rows[PARENT].updated_at = 'u2'
    expect(await sendFixesBack(input())).toEqual({ ok: false, error: 'Could not confirm whether the fix round was created. Refresh the page in a moment before trying again.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('a rejection inside finish lands in the generic catch', async () => {
    stubReady()
    vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error('revalidate broke') })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await sendFixesBack(input())).toEqual({ ok: false, error: 'Action failed unexpectedly; refresh and try again.' })
  })
})

describe('approvePlan on a fix-round child (every approval path)', () => {
  const approve = (builder: string) => approvePlan({ id: CHILD, projectId: 'proj-1', expectedStatus: 'submitted', expectedUpdatedAt: 'c1', builder })

  it("a retry builds on the parent's repo even after projects.repo_url changed", async () => {
    stubReady()
    vi.stubEnv('CLOUD_BUILD_REPOS', 'davidbillera-lab/personal-OS,other/allowed')
    h.projectRepo = 'https://github.com/other/allowed'
    h.create.mockResolvedValue({ id: 'sesn_1' })
    expect(await approve('claude_cloud')).toEqual({ ok: true })
    expect(h.rows[CHILD].cloud_repo).toBe('davidbillera-lab/personal-OS')
    expect(h.ops.some(o => o.table === 'projects')).toBe(false)
  })

  it.each(['codex', 'claude'])('refuses builder %s and writes nothing', async builder => {
    stubReady()
    const res = await approve(builder)
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).toMatch(/fix round/i)
    expect(h.ops.some(o => o.op === 'update')).toBe(false)
    expect(h.rows[CHILD].status).toBe('submitted')
  })
})
