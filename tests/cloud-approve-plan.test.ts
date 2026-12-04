/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ID = '0b7c2b1e-4c1a-4f7e-9d2a-1f3e5a7c9b11'

const h = vi.hoisted(() => ({
  ops: [] as Array<{ table: string; op: string; payload?: Record<string, any>; filters: Array<[string, unknown]> }>,
  row: {} as Record<string, any>,
  create: vi.fn(),
}))

vi.mock('@anthropic-ai/sdk', () => ({
  default: class { beta = { sessions: { create: h.create } } },
}))
vi.mock('@/lib/owner', () => ({ requireOwner: async () => undefined }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/models/router', () => ({ routeTask: vi.fn() }))
vi.mock('@/lib/classify', () => ({ classifyBrainDump: vi.fn() }))
vi.mock('@/lib/vault', () => ({ captureToVault: vi.fn() }))
vi.mock('@/lib/codex-qc', () => ({ runCodexQCCore: vi.fn(), rerunCodexQCCore: vi.fn() }))
vi.mock('@/lib/github', () => ({ fetchGitHubPrDiff: vi.fn(), parsePrUrl: vi.fn() }))
vi.mock('@/lib/supabase', () => ({
  createAdminSupabaseClient: () => ({
    from: (table: string) => {
      const op = { table, op: 'select', payload: undefined as Record<string, any> | undefined, filters: [] as Array<[string, unknown]> }
      const run = () => {
        h.ops.push(op)
        if (table === 'mc_requests' && op.op === 'select') return Promise.resolve({ data: { ...h.row }, error: null })
        if (table === 'projects') return Promise.resolve({ data: { repo_url: 'https://github.com/davidbillera-lab/personal-OS' }, error: null })
        if (table === 'mc_requests' && op.op === 'update') { Object.assign(h.row, op.payload); return Promise.resolve({ data: { id: ID }, error: null }) }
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
        abortSignal: () => b,
        maybeSingle: run,
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => run().then(res, rej),
      }
      return b
    },
  }),
}))

import { approvePlan } from '../app/(app)/projects/[id]/actions'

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
const input = () => ({ id: ID, projectId: 'proj-1', expectedStatus: 'submitted', expectedUpdatedAt: 'u1', builder: 'claude_cloud' })
const requestUpdates = () => h.ops.filter(o => o.table === 'mc_requests' && o.op === 'update')

beforeEach(() => {
  h.ops.length = 0
  h.create.mockReset()
  h.row = {
    id: ID, task_id: 'task-1', project_id: 'proj-1', status: 'submitted', updated_at: 'u1', assigned_to: 'hermes',
    phase: 'planned', plan: '1. do it', plan_by: 'hermes', plan_submitted_at: 'x', title: 'T', request_text: 'R',
    cloud_start_claimed_at: null, cloud_session_id: null,
  }
  for (const k of Object.keys(READY_ENV)) vi.stubEnv(k, '')
  // The terminal tail pings Telegram; make sure a test can never send a real message.
  vi.stubEnv('TELEGRAM_BOT_TOKEN', '')
  vi.stubEnv('TELEGRAM_CHAT_ID', '')
})
afterEach(() => vi.unstubAllEnvs())

describe('approvePlan claude_cloud', () => {
  it('while not ready: refused, no start claim written, no session created, still approvable later', async () => {
    const res = await approvePlan(input())
    expect(res).toEqual({ ok: false, error: "Cloud builds aren't set up yet" })
    expect(requestUpdates()).toEqual([])
    expect(h.row.cloud_start_claimed_at).toBeNull()
    expect(h.create).not.toHaveBeenCalled()

    // Same request, now ready: it goes through, so the refusal did not spend the attempt.
    stubReady()
    h.create.mockResolvedValue({ id: 'sesn_1' })
    expect(await approvePlan(input())).toEqual({ ok: true })
    expect(h.row.cloud_start_claimed_at).toBeTruthy()
    expect(h.row.cloud_session_id).toBe('sesn_1')
  })

  it.each(Object.keys(READY_ENV))('refuses when %s is missing', async key => {
    stubReady()
    vi.stubEnv(key, '')
    expect(await approvePlan(input())).toEqual({ ok: false, error: "Cloud builds aren't set up yet" })
    expect(requestUpdates()).toEqual([])
  })

  it('takes the start claim in the conditional update, then starts the build', async () => {
    stubReady()
    h.create.mockResolvedValue({ id: 'sesn_9' })
    expect(await approvePlan(input())).toEqual({ ok: true })
    const claim = requestUpdates()[0]
    expect(claim.payload).toMatchObject({ status: 'in_progress', assigned_to: 'claude' })
    expect(claim.payload!.cloud_start_claimed_at).toBeTruthy()
    // The approved repo is fixed on the row in the same conditional update as the claim.
    expect(claim.payload!.cloud_repo).toBe('davidbillera-lab/personal-OS')
    expect(claim.filters).toEqual(expect.arrayContaining([['status', 'submitted'], ['updated_at', 'u1']]))
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.create.mock.calls[0][1]).toMatchObject({ maxRetries: 0 })
    const audit = h.ops.filter(o => o.table === 'mcp_audit_log' && o.op === 'insert').map(o => o.payload!)
    expect(audit[0].detail.cloud).toBe(true)
  })

  it('a 4xx from Anthropic reports the failure and leaves the row blocked', async () => {
    stubReady()
    h.create.mockRejectedValue(Object.assign(new Error('bad request'), { status: 400 }))
    const res = await approvePlan(input())
    expect(res).toMatchObject({ ok: false })
    expect(h.row.status).toBe('blocked')
  })

  it('a 5xx leaves the row in_progress with no session (recovery settles it) and says pending, not plain success', async () => {
    stubReady()
    h.create.mockRejectedValue(Object.assign(new Error('boom'), { status: 503 }))
    expect(await approvePlan(input())).toEqual({ ok: true, pending: 'Cloud start pending confirmation (recovery will settle it)' })
    expect(h.row.status).toBe('in_progress')
    expect(h.row.cloud_session_id).toBeNull()
  })

  it('refuses a second approval of a request that already spent its attempt', async () => {
    stubReady()
    h.row.cloud_start_claimed_at = '2026-11-28T00:00:00Z'
    for (const builder of ['codex', 'claude_cloud']) {
      const res = await approvePlan({ ...input(), builder })
      expect(res).toEqual({ ok: false, error: 'Cloud builds are one attempt per request; to retry, close this request on the Queue page, then start a new request from the task' })
    }
    expect(requestUpdates()).toEqual([])
  })

  it('refuses a request with no linked task', async () => {
    stubReady()
    h.row.task_id = null
    const res = await approvePlan(input())
    expect(res).toMatchObject({ ok: false })
    expect(requestUpdates()).toEqual([])
  })
})
