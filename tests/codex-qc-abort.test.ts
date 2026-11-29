/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { memDb } from './helpers/cloud-rig'

// A cancelled QC run (the cloud finisher gave up waiting) must publish nothing and must still free its own lease.
const h = vi.hoisted(() => ({
  tables: {} as Record<string, any[]>,
  route: vi.fn(),
  revalidate: vi.fn(),
}))

vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => memDb(h.tables) }))
vi.mock('@/lib/models/router', () => ({ routeTask: (...a: unknown[]) => h.route(...a) }))
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => h.revalidate(...a) }))

import { runCodexQCCore } from '@/lib/codex-qc'
import { defaultFinishDeps } from '@/lib/cloud-build'

const task = () => h.tables.tasks[0]
const REPORT = '# Codex QC Review — SHIP\n**Verdict:** SHIP ✅\n'
const reply = { text: REPORT, model: 'gpt-6.1-sol', cost_usd: 0.01, finish_reason: 'stop' }

beforeEach(() => {
  h.tables = { tasks: [{ id: 't1', title: 'T', generated_spec: 's', codex_qc_status: null, codex_qc_notes: null, status: 'in_progress', codex_qc_run_id: null, codex_qc_run_started_at: null }], agent_handoffs: [] }
  h.route.mockReset()
  h.revalidate.mockReset()
})

describe('runCodexQCCore with an AbortSignal', () => {
  it('a run aborted during the model call writes no verdict or status and releases its lease', async () => {
    const ac = new AbortController()
    h.route.mockImplementation((input: any) => new Promise((_res, rej) => {
      expect(input.signal).toBe(ac.signal) // the provider call is given the signal
      input.signal.addEventListener('abort', () => rej(new Error('aborted')))
    }))
    const p = runCodexQCCore('t1', 'p1', 'diff --git a/x b/x\n+1', undefined, undefined, ac.signal)
    await new Promise(r => setTimeout(r, 5))
    expect(task().codex_qc_run_started_at).toBeTruthy() // lease held while it runs
    ac.abort()
    expect(await p).toMatchObject({ error: expect.stringMatching(/cancelled/i) })
    expect(task()).toMatchObject({ codex_qc_status: null, codex_qc_notes: null, status: 'in_progress', codex_qc_run_started_at: null })
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('a model reply that arrives after the abort is dropped: no task write, no board, no revalidate', async () => {
    const ac = new AbortController()
    h.route.mockImplementation(async () => { ac.abort(); return reply }) // the answer lands as the caller times out
    expect(await runCodexQCCore('t1', 'p1', 'diff --git a/x b/x\n+1', undefined, undefined, ac.signal)).toMatchObject({ error: expect.stringMatching(/cancelled/i) })
    expect(task()).toMatchObject({ codex_qc_status: null, codex_qc_notes: null, status: 'in_progress', codex_qc_run_started_at: null })
    expect(h.route).toHaveBeenCalledTimes(1)
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('an already-aborted signal never claims the task', async () => {
    const ac = new AbortController()
    ac.abort()
    expect(await runCodexQCCore('t1', 'p1', 'diff --git a/x b/x\n+1', undefined, undefined, ac.signal)).toMatchObject({ error: expect.stringMatching(/cancelled/i) })
    expect(h.route).not.toHaveBeenCalled()
    expect(task().codex_qc_run_id).toBeNull()
  })

  it('no signal: unchanged behaviour, the verdict is recorded and the page revalidated', async () => {
    h.route.mockResolvedValue(reply)
    const res = await runCodexQCCore('t1', 'p1', 'diff --git a/x b/x\n+1')
    expect(res).toMatchObject({ status: 'passed', verdict: 'SHIP' })
    expect(task()).toMatchObject({ codex_qc_status: 'passed', status: 'done', codex_qc_run_started_at: null })
    expect(h.revalidate).toHaveBeenCalled()
    expect(h.route.mock.calls[0][0].signal).toBeUndefined()
  })
})

describe('the cloud finisher QC runner', () => {
  it('times out by aborting: error returned, nothing written to the task, lease released', async () => {
    h.route.mockImplementation((input: any) => new Promise((_res, rej) => input.signal.addEventListener('abort', () => rej(new Error('aborted')))))
    const deps = defaultFinishDeps({ supabase: {} as never, env: {} })
    const out = await deps.qc({ taskId: 't1', projectId: 'p1', diff: 'diff --git a/x b/x\n+1', commitUrl: 'https://github.com/o/r/commit/abc', reviewedSha: 'abc', timeoutMs: 30, db: memDb(h.tables), cleanupDb: memDb(h.tables) })
    expect(out).toEqual({ error: 'The review timed out.' })
    expect(h.route.mock.calls[0][0].signal.aborted).toBe(true)
    expect(task()).toMatchObject({ codex_qc_status: null, codex_qc_notes: null, status: 'in_progress', codex_qc_run_started_at: null })
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('a reviewer that answers in time still returns its verdict', async () => {
    h.route.mockResolvedValue(reply)
    const deps = defaultFinishDeps({ supabase: {} as never, env: {} })
    expect(await deps.qc({ taskId: 't1', projectId: 'p1', diff: 'diff --git a/x b/x\n+1', commitUrl: 'u', reviewedSha: 'abc', timeoutMs: 5_000, db: memDb(h.tables), cleanupDb: memDb(h.tables) })).toMatchObject({ verdict: 'SHIP' })
  })
})
