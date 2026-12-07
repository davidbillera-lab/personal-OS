import { afterEach, describe, expect, it, vi } from 'vitest'

const { getUser, admin } = vi.hoisted(() => ({ getUser: vi.fn(), admin: { client: undefined as unknown } }))

vi.mock('@/lib/supabase', () => ({
  createServerSupabaseClient: async () => ({ auth: { getUser } }),
  createAdminSupabaseClient: () => admin.client,
}))

import { callTool } from '@/lib/mcp-tools'
import { requireOwner } from '@/lib/owner'
import {
  applyOwnerAction,
  CONFLICT_MESSAGE,
  OWNER_WORKERS,
  ownerActionAvailability,
  planOwnerApprovePlan,
  planOwnerClose,
  planOwnerReassign,
  planOwnerReopen,
  validateEvidence,
  validateReason,
  validateRequestId,
  type OwnerRequestRow,
} from '@/lib/owner-requests'
import { isClaimablePlanned, isDispatcherRow } from '../scripts/lib/planned-claim.mjs'

const NOW = new Date('2026-11-03T12:00:00.000Z')
const STATUSES = ['submitted', 'queued', 'claimed', 'in_progress', 'blocked', 'awaiting_approval', 'completed', 'failed', 'cancelled']

const row = (over: Partial<OwnerRequestRow> = {}): OwnerRequestRow => ({
  id: '13df18cf-8d09-4fac-ae35-245131b0685f',
  status: 'queued',
  updated_at: '2026-11-03T10:00:00.123456+00:00',
  assigned_to: null,
  attempt_id: null,
  phase: null,
  plan: null,
  plan_submitted_at: null,
  plan_by: null,
  blocker: null,
  result_summary: null,
  approval_required: false,
  reviewed_sha: null,
  workspace_ref: null,
  ...over,
})

describe('requireOwner', () => {
  const saved = process.env.MC_OWNER_USER_ID
  afterEach(() => {
    if (saved === undefined) delete process.env.MC_OWNER_USER_ID
    else process.env.MC_OWNER_USER_ID = saved
    getUser.mockReset()
  })

  it('throws when the owner variable is unset', async () => {
    delete process.env.MC_OWNER_USER_ID
    getUser.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null })
    await expect(requireOwner()).rejects.toThrow('Not authorized')
  })

  it('throws when the owner variable is empty', async () => {
    process.env.MC_OWNER_USER_ID = ''
    getUser.mockResolvedValue({ data: { user: { id: '' } }, error: null })
    await expect(requireOwner()).rejects.toThrow('Not authorized')
  })

  it('throws on mismatch, without echoing either id', async () => {
    process.env.MC_OWNER_USER_ID = '11111111-1111-4111-8111-111111111111'
    getUser.mockResolvedValue({ data: { user: { id: 'other-2' } }, error: null })
    await expect(requireOwner()).rejects.toThrow(/^Not authorized$/)
  })

  it('throws when there is no user', async () => {
    process.env.MC_OWNER_USER_ID = '11111111-1111-4111-8111-111111111111'
    getUser.mockResolvedValue({ data: { user: null }, error: null })
    await expect(requireOwner()).rejects.toThrow('Not authorized')
  })

  it('throws when getUser errors', async () => {
    process.env.MC_OWNER_USER_ID = '11111111-1111-4111-8111-111111111111'
    getUser.mockResolvedValue({ data: { user: { id: '11111111-1111-4111-8111-111111111111' } }, error: { message: 'boom' } })
    await expect(requireOwner()).rejects.toThrow('Not authorized')
  })

  it('returns the userId on match', async () => {
    process.env.MC_OWNER_USER_ID = '11111111-1111-4111-8111-111111111111'
    getUser.mockResolvedValue({ data: { user: { id: '11111111-1111-4111-8111-111111111111' } }, error: null })
    await expect(requireOwner()).resolves.toEqual({ actor: 'owner', userId: '11111111-1111-4111-8111-111111111111' })
  })
})

describe('planOwnerClose', () => {
  it('refuses a claim with a dispatcher run in flight', () => {
    const r = planOwnerClose(row({ status: 'claimed', attempt_id: 'a1', updated_at: '2026-11-03T01:00:00Z' }), 'cancelled', 'x', undefined, NOW)
    expect(r).toMatchObject({ ok: false })
    expect((r as { reason: string }).reason).toMatch(/dispatcher run is in flight/)
  })

  it('refuses a fresh interactive claim, allows a stale one', () => {
    for (const status of ['claimed', 'in_progress']) {
      const fresh = planOwnerClose(row({ status, updated_at: '2026-11-03T10:30:00Z' }), 'cancelled', 'x', undefined, NOW)
      expect(fresh.ok).toBe(false)
      expect((fresh as { reason: string }).reason).toMatch(/less than 2 h/)
      expect(planOwnerClose(row({ status, updated_at: '2026-11-03T09:59:00Z' }), 'cancelled', 'x', undefined, NOW).ok).toBe(true)
    }
  })

  it('works for awaiting_approval with a null attempt', () => {
    expect(planOwnerClose(row({ status: 'awaiting_approval' }), 'cancelled', 'x', undefined, NOW).ok).toBe(true)
  })

  it('refuses terminal rows', () => {
    for (const status of ['completed', 'cancelled']) {
      expect(planOwnerClose(row({ status }), 'cancelled', 'x', undefined, NOW).ok).toBe(false)
    }
  })

  it('builds the closing update and detail', () => {
    const r = planOwnerClose(row({ blocker: 'b', phase: 'planned', attempt_id: null }), 'completed', ' done ', 'proof', NOW)
    expect(r).toMatchObject({
      ok: true,
      updates: {
        status: 'completed',
        result_summary: 'Closed by owner: done\nEvidence: proof',
        blocker: null,
        phase: null,
        attempt_id: null,
        approval_required: false,
        completed_at: NOW.toISOString(),
      },
      detail: { from_status: 'queued', to_status: 'completed', reason: 'done', evidence: 'proof' },
    })
    const c = planOwnerClose(row(), 'cancelled', 'no', undefined, NOW)
    expect(c.ok && 'completed_at' in c.updates).toBe(false)
  })

  it('rejects bad input', () => {
    expect(planOwnerClose(row(), 'cancelled', '  ', undefined, NOW).ok).toBe(false)
    expect(planOwnerClose(row(), 'cancelled', 'x', 'e'.repeat(2001), NOW).ok).toBe(false)
  })
})

describe('planOwnerReopen', () => {
  it('only reopens terminal-ish rows and never yields queued/submitted', () => {
    for (const status of STATUSES) {
      const r = planOwnerReopen(row({ status, plan: 'p', plan_by: 'hermes', plan_submitted_at: 't' }), 'why')
      if (['completed', 'cancelled', 'failed'].includes(status)) {
        expect(r).toMatchObject({
          ok: true,
          updates: {
            status: 'blocked',
            blocker: 'owner-hold: reopened by owner: why',
            plan: null, plan_by: null, plan_submitted_at: null, phase: null, attempt_id: null, completed_at: null,
            approval_required: false,
          },
          detail: { old_plan: 'p', old_plan_by: 'hermes', old_plan_submitted_at: 't' },
        })
        expect((r as { updates: Record<string, unknown> }).updates).not.toHaveProperty('result_summary')
      } else {
        expect(r.ok).toBe(false)
      }
    }
  })
})

describe('planOwnerReassign', () => {
  it('refuses claimed/in_progress/awaiting_approval/terminal rows', () => {
    for (const status of ['claimed', 'in_progress', 'awaiting_approval', 'completed', 'failed', 'cancelled']) {
      expect(planOwnerReassign(row({ status, assigned_to: 'codex' }), 'claude').ok).toBe(false)
    }
  })

  it('refuses unknown workers and no-ops', () => {
    expect(planOwnerReassign(row({ assigned_to: 'codex' }), 'bogus' as never).ok).toBe(false)
    expect(planOwnerReassign(row({ assigned_to: 'codex' }), 'codex').ok).toBe(false)
    expect(planOwnerReassign(row({ assigned_to: null }), null).ok).toBe(false)
  })

  it('explains the dispatcher refusal', () => {
    const r = planOwnerReassign(row({ status: 'queued', assigned_to: 'codex' }), 'claude')
    expect(r).toEqual({ ok: false, reason: 'Reassigning would let the rig run this' })
  })

  it('never yields a row matching either dispatcher predicate', () => {
    const variants: Partial<OwnerRequestRow>[] = [
      {}, { phase: 'planned', plan: 'p' }, { phase: 'planned', plan: null }, { phase: 'review', plan: 'p' },
    ]
    for (const status of STATUSES) {
      for (const v of variants) {
        for (const from of [...OWNER_WORKERS, 'codex-qc']) {
          for (const to of OWNER_WORKERS) {
            const before = row({ ...v, status, assigned_to: from })
            const r = planOwnerReassign(before, to)
            if (!r.ok) continue
            const after = { ...before, ...r.updates }
            expect(after.status === 'queued' && isDispatcherRow(after)).toBe(false)
            expect(isClaimablePlanned(after, true)).toBe(false)
            expect(r.updates).toEqual({ assigned_to: to })
          }
        }
      }
    }
  })

  it('allows a safe reassign', () => {
    expect(planOwnerReassign(row({ status: 'queued', assigned_to: null }), 'codex')).toMatchObject({
      ok: true,
      updates: { assigned_to: 'codex' },
      detail: { from_assigned: null, to_assigned: 'codex' },
    })
  })
})

describe('planOwnerApprovePlan', () => {
  const planned = row({ status: 'submitted', assigned_to: 'hermes', phase: 'planned', plan: '1. do it', plan_by: 'hermes', plan_submitted_at: '2026-11-08' })

  it('hands a Hermes plan to the builder and keeps the plan', () => {
    const p = planOwnerApprovePlan(planned, 'codex')
    expect(p).toEqual({
      ok: true,
      updates: { status: 'queued', assigned_to: 'codex', preferred_worker: 'codex', phase: null, latest_progress: 'Plan approved by owner; waiting for codex to pick it up.' },
      detail: { builder: 'codex', cloud: false, plan_by: 'hermes', plan_submitted_at: '2026-11-08', plan_length: 8 },
    })
    expect(p.ok && 'plan' in p.updates).toBe(false)
    expect(planOwnerApprovePlan(planned, 'claude').ok).toBe(true)
  })

  describe('claude_cloud', () => {
    const cloudRow = { ...planned, task_id: 'task-1' }
    it('takes the start claim in the same update and maps to claude', () => {
      const p = planOwnerApprovePlan(cloudRow, 'claude_cloud', NOW, 'owner/name')
      expect(p).toMatchObject({
        ok: true,
        // The approved repo is fixed on the row in the same update as the claim.
        updates: { status: 'in_progress', assigned_to: 'claude', preferred_worker: 'claude', phase: null, cloud_start_claimed_at: NOW.toISOString(), cloud_repo: 'owner/name' },
        detail: { builder: 'claude_cloud', cloud: true },
      })
    })
    it('refuses any builder once a cloud start was claimed (one attempt per request)', () => {
      for (const b of ['codex', 'claude', 'claude_cloud']) {
        const p = planOwnerApprovePlan({ ...cloudRow, cloud_start_claimed_at: NOW.toISOString() }, b)
        expect(p).toEqual({ ok: false, reason: 'Cloud builds are one attempt per request; to retry, close this request on the Queue page, then start a new request from the task' })
      }
    })
    it('refuses a cloud approval with no approved repo', () => {
      expect(planOwnerApprovePlan(cloudRow, 'claude_cloud', NOW).ok).toBe(false)
    })
    it('refuses a request with no linked task', () => {
      expect(planOwnerApprovePlan({ ...planned, task_id: null }, 'claude_cloud').ok).toBe(false)
      expect(planOwnerApprovePlan({ ...planned, task_id: null }, 'codex').ok).toBe(true)
    })
  })

  it.each([
    ['not submitted', { status: 'queued' }, 'codex'],
    ['not planned', { phase: null }, 'codex'],
    ['wrong assignee', { assigned_to: 'claude' }, 'codex'],
    ['no plan', { plan: null }, 'codex'],
    ['empty plan', { plan: '' }, 'codex'],
    ['whitespace-only plan', { plan: ' \n\t ' }, 'codex'],
    ['bad builder', {}, 'hermes'],
  ] as const)('refuses: %s', (_name, over, builder) => {
    expect(planOwnerApprovePlan({ ...planned, ...over }, builder).ok).toBe(false)
  })
})

describe('ownerActionAvailability', () => {
  const unavailable = (a: ReturnType<typeof ownerActionAvailability>) => a.reassign.filter(r => r.unavailable === null).map(r => r.worker)

  it('offers close on a stale claim but not a fresh one', () => {
    expect(ownerActionAvailability(row({ status: 'claimed', assigned_to: 'claude', updated_at: '2026-11-03T08:00:00.000Z' }), NOW).close).toBeNull()
    expect(ownerActionAvailability(row({ status: 'claimed', assigned_to: 'claude', updated_at: '2026-11-03T11:30:00.000Z' }), NOW).close).toMatch(/Claimed less than 2 h ago/)
  })

  it('offers only reopen on a completed row', () => {
    const a = ownerActionAvailability(row({ status: 'completed' }), NOW)
    expect(a.reopen).toBeNull()
    expect(a.close).not.toBeNull()
    expect(unavailable(a)).toEqual([])
  })

  it('leaves out the current worker and allows only codex on a queued unassigned row', () => {
    const a = ownerActionAvailability(row({ status: 'queued', assigned_to: null }), NOW)
    expect(a.reassign.map(r => r.worker)).toEqual(['claude', 'hermes', 'codex'])
    expect(unavailable(a)).toEqual(['codex'])
  })
})

describe('input validation', () => {
  it('reason limits', () => {
    expect(() => validateReason('')).toThrow()
    expect(() => validateReason('   ')).toThrow()
    expect(validateReason('a')).toBe('a')
    expect(validateReason('a'.repeat(1000))).toHaveLength(1000)
    expect(() => validateReason('a'.repeat(1001))).toThrow()
  })
  it('evidence limits', () => {
    expect(validateEvidence(undefined)).toBe('')
    expect(validateEvidence('e'.repeat(2000))).toHaveLength(2000)
    expect(() => validateEvidence('e'.repeat(2001))).toThrow()
  })
  it('request id must be a uuid', () => {
    expect(validateRequestId('13df18cf-8d09-4fac-ae35-245131b0685f')).toBeTruthy()
    expect(() => validateRequestId('nope')).toThrow()
    expect(() => validateRequestId(undefined)).toThrow()
  })
})

function fakeClient(result: { data: unknown; error: unknown }, auditResult: { error: unknown } | 'throw' = { error: null }) {
  const eqs: unknown[][] = []
  const audits: Record<string, unknown>[] = []
  let updatePayload: Record<string, unknown> | undefined
  const q: Record<string, unknown> = {}
  q.update = (p: Record<string, unknown>) => { updatePayload = p; return q }
  q.eq = (...a: unknown[]) => { eqs.push(a); return q }
  q.select = () => q
  q.maybeSingle = async () => result
  const client = {
    from: (t: string) => t === 'mcp_audit_log'
      ? { insert: async (r: Record<string, unknown>) => { audits.push(r); if (auditResult === 'throw') throw new Error('net'); return auditResult } }
      : q,
  }
  return { client: client as never, eqs, audits, payload: () => updatePayload }
}

describe('applyOwnerAction', () => {
  const RAW = '2026-11-03T10:00:00.123456+00:00'

  it('0 rows -> conflict, audited with ok false', async () => {
    const f = fakeClient({ data: null, error: null })
    const r = await applyOwnerAction(f.client, 'id1', 'queued', RAW, { status: 'cancelled' }, { tool: 'owner_close_request', detail: { reason: 'x' } })
    expect(r).toEqual({ ok: false, error: CONFLICT_MESSAGE })
    expect(f.audits).toHaveLength(1)
    expect(f.audits[0]).toMatchObject({ actor: 'owner', tool: 'owner_close_request', ok: false, error: CONFLICT_MESSAGE, request_id: 'id1' })
  })

  it('db error -> failure, audited', async () => {
    const f = fakeClient({ data: null, error: { message: 'boom' } })
    const r = await applyOwnerAction(f.client, 'id1', 'queued', RAW, {}, { tool: 't' })
    expect(r.ok).toBe(false)
    expect(f.audits[0]).toMatchObject({ ok: false })
  })

  it('success -> audited with detail; compares on raw status and updated_at; bumps updated_at', async () => {
    const f = fakeClient({ data: { id: 'id1', status: 'cancelled' }, error: null })
    const detail = { from_status: 'queued', to_status: 'cancelled' }
    const r = await applyOwnerAction(f.client, 'id1', 'queued', RAW, { status: 'cancelled' }, { tool: 'owner_close_request', detail })
    expect(r.ok).toBe(true)
    expect(f.eqs).toContainEqual(['updated_at', RAW])
    expect(f.eqs).toContainEqual(['status', 'queued'])
    expect(f.eqs).toContainEqual(['id', 'id1'])
    expect(f.payload()).toMatchObject({ status: 'cancelled' })
    expect(f.payload()?.updated_at).not.toBe(RAW)
    expect(f.audits[0]).toMatchObject({ ok: true, detail, request_id: 'id1' })
  })

  it('an audit insert failure does not throw', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const audit of ['throw', { error: { message: 'rls' } }] as const) {
      const f = fakeClient({ data: { id: 'id1' }, error: null }, audit)
      await expect(applyOwnerAction(f.client, 'id1', 'queued', RAW, {}, { tool: 't' })).resolves.toMatchObject({ ok: true })
    }
    spy.mockRestore()
  })
})

// Minimal in-memory mc_requests with PostgREST-like chains. Emulates the 029
// trigger (every successful write gets a fresh unique updated_at) and runs a
// one-shot hook between a handler's read and its first write.
type MemRow = Record<string, unknown>
function memRequests(initial: MemRow) {
  const rows = new Map<string, MemRow>()
  let n = 0
  let hook: (() => Promise<void>) | null = null
  const stamp = () => `2026-11-03T11:00:00.${String(++n).padStart(6, '0')}+00:00`
  rows.set(initial.id as string, { ...initial, updated_at: stamp() })
  const pick = (r: MemRow, cols: string) =>
    cols.trim() === '*' ? { ...r } : Object.fromEntries(cols.split(',').map(c => c.trim()).map(c => [c, r[c] ?? null]))
  const builder = (mode: 'select' | 'update', payload: MemRow | undefined, selCols: string) => {
    const preds: [string, unknown][] = []
    let cols = selCols
    const run = async (single: boolean) => {
      if (mode === 'update' && hook) { const h = hook; hook = null; await h() }
      const hit = [...rows.values()].find(r => preds.every(([c, v]) => c === '__plan_or_machine__' ? (r.plan == null || r.plan_by === 'mc-planner') : (r[c] ?? null) === v))
      if (!hit) return { data: null, error: single ? { message: 'no rows' } : null }
      if (mode === 'update') { Object.assign(hit, payload); hit.updated_at = stamp() }
      return { data: pick(hit, cols), error: null }
    }
    const b: Record<string, unknown> = {
      eq: (c: string, v: unknown) => { preds.push([c, v]); return b },
      is: (c: string, v: unknown) => { preds.push([c, v]); return b },
      // writePlan's "plan is null or plan_by = mc-planner" filter; the only .or() the code under test uses.
      or: () => { preds.push(['__plan_or_machine__', true]); return b },
      select: (c: string) => { cols = c; return b },
      single: () => run(true),
      maybeSingle: () => run(false),
    }
    return b
  }
  const client = {
    from: (t: string) => t === 'mcp_audit_log'
      ? { insert: async () => ({ error: null }) }
      : { select: (c: string) => builder('select', undefined, c), update: (p: MemRow) => builder('update', p, '*') },
  }
  const id = initial.id as string
  return {
    client,
    get: () => ({ ...rows.get(id)! }) as unknown as OwnerRequestRow,
    touch: () => { rows.get(id)!.updated_at = stamp() },
    onFirstUpdate: (fn: () => Promise<void>) => { hook = fn },
  }
}
type Mem = ReturnType<typeof memRequests>

async function ownerApply(m: Mem, plan: (r: OwnerRequestRow) => ReturnType<typeof planOwnerClose>, tool: string) {
  const cur = m.get()
  const p = plan(cur)
  if (!p.ok) throw new Error(p.reason)
  const r = await applyOwnerAction(m.client as never, cur.id, cur.status, cur.updated_at, p.updates, { tool, detail: p.detail })
  if (!r.ok) throw new Error(r.error)
}

const ID = '13df18cf-8d09-4fac-ae35-245131b0685f'
const setup = (over: Partial<OwnerRequestRow> & Record<string, unknown> = {}) => {
  const m = memRequests({ ...row(over), title: 't' })
  admin.client = m.client
  return m
}

describe('transitionRequest write contract', () => {
  it('a 0-row update throws Request changed', async () => {
    const m = setup({ status: 'claimed', assigned_to: 'claude' })
    m.onFirstUpdate(async () => m.touch())
    await expect(callTool('mc_post_progress', { request_id: ID, progress: 'x' })).rejects.toThrow('Request changed')
    expect(m.get().status).toBe('claimed')
  })

  it('refuses owner-hold rows (progress and fail)', async () => {
    const m = setup({ status: 'blocked', blocker: 'owner-hold: reopened by owner: x' })
    await expect(callTool('mc_post_progress', { request_id: ID, progress: 'x' })).rejects.toThrow(/held by the owner/)
    await expect(callTool('mc_mark_failed', { request_id: ID, reason: 'x' })).rejects.toThrow(/held by the owner/)
    expect(m.get().status).toBe('blocked')
  })

  it('mc_complete_request refuses awaiting_approval', async () => {
    const m = setup({ status: 'awaiting_approval' })
    await expect(callTool('mc_complete_request', { request_id: ID, result_summary: 'done' })).rejects.toThrow(/Not allowed from status 'awaiting_approval'/)
    expect(m.get().status).toBe('awaiting_approval')
  })

  it.each(['completed', 'cancelled'] as const)('worker progress/complete fail against a row the owner closed as %s', async (outcome) => {
    const m = setup({ status: 'queued' })
    await ownerApply(m, r => planOwnerClose(r, outcome, 'done elsewhere'), 'owner_close_request')
    await expect(callTool('mc_post_progress', { request_id: ID, progress: 'x' })).rejects.toThrow(/Not allowed from status/)
    await expect(callTool('mc_complete_request', { request_id: ID, result_summary: 'x' })).rejects.toThrow(/Not allowed from status/)
    expect(m.get().status).toBe(outcome)
  })
})

describe('interleaving: owner vs worker', () => {
  it('A->B->A: owner close + reopen between a worker read and write refuses the write', async () => {
    const m = setup({ status: 'blocked', assigned_to: 'claude', blocker: 'waiting on a thing' })
    m.onFirstUpdate(async () => {
      await ownerApply(m, r => planOwnerClose(r, 'cancelled', 'dup'), 'owner_close_request')
      await ownerApply(m, r => planOwnerReopen(r, 'actually needed'), 'owner_reopen_request')
    })
    await expect(callTool('mc_post_progress', { request_id: ID, progress: 'x' })).rejects.toThrow('Request changed')
    expect(m.get().status).toBe('blocked')
    expect(m.get().blocker).toMatch(/^owner-hold:/)
  })
})

describe('interleaving: mc_submit_plan', () => {
  it('owner reassign between read and write refuses the plan; row stays unplanned and not dispatcher-eligible', async () => {
    const m = setup({ status: 'submitted', assigned_to: 'hermes' })
    m.onFirstUpdate(() => ownerApply(m, r => planOwnerReassign(r, 'claude'), 'owner_reassign_request'))
    await expect(callTool('mc_submit_plan', { request_id: ID, plan: 'the plan' }, 'full')).rejects.toThrow('Request changed')
    const after = m.get()
    expect(after.plan).toBeNull()
    expect(after.assigned_to).toBe('claude')
    expect(after.status === 'queued' && isDispatcherRow(after)).toBe(false)
    expect(isClaimablePlanned(after, true)).toBe(false)
  })

  it('two concurrent submissions: the second lands, the first is refused and does not overwrite', async () => {
    const m = setup({ status: 'submitted', assigned_to: 'hermes' })
    m.onFirstUpdate(async () => { await callTool('mc_submit_plan', { request_id: ID, plan: 'second' }, 'full') })
    await expect(callTool('mc_submit_plan', { request_id: ID, plan: 'first' }, 'full')).rejects.toThrow('Request changed')
    expect(m.get().plan).toBe('second')
  })
})

describe('assign/resume compare on updated_at', () => {
  it('resume based on an old read does not release a row changed since', async () => {
    const m = setup({ status: 'blocked', blocker: 'owner-hold: reopened by owner: x', request_text: 'do a thing' })
    m.onFirstUpdate(async () => m.touch())
    await expect(callTool('mc_resume_request', { request_id: ID, reason: 'go' })).rejects.toThrow('Request changed while resume')
    expect(m.get().blocker).toMatch(/^owner-hold:/)
  })

  it('resume of a Hermes-workflow row that still has a plan restores phase=planned and is claimable', async () => {
    const m = setup({ status: 'blocked', blocker: 'stuck', request_text: 'Workflow: spec_build_qc_push\nOutcome: x', assigned_to: 'hermes', plan: 'the reviewed plan' })
    await callTool('mc_resume_request', { request_id: ID, reason: 'go' })
    const after = m.get()
    expect(after).toMatchObject({ status: 'submitted', phase: 'planned', plan: 'the reviewed plan' })
    expect(isClaimablePlanned(after, true)).toBe(true)
  })

  it('resume of a Hermes-workflow row without a plan leaves phase null', async () => {
    const m = setup({ status: 'blocked', blocker: 'stuck', request_text: 'Workflow: spec_build_qc_push\nOutcome: x', assigned_to: 'hermes' })
    await callTool('mc_resume_request', { request_id: ID, reason: 'go' })
    expect(m.get()).toMatchObject({ status: 'submitted', phase: null })
  })

  it('resume to queued never sets phase=planned, even with a plan', async () => {
    const m = setup({ status: 'failed', request_text: 'do a thing', plan: 'old plan' })
    await callTool('mc_resume_request', { request_id: ID, reason: 'go' })
    expect(m.get()).toMatchObject({ status: 'queued', phase: null })
  })

  it('assign based on an old read is refused when the row changed since', async () => {
    const m = setup({ status: 'queued', request_text: 'do a thing' })
    m.onFirstUpdate(async () => m.touch())
    await expect(callTool('mc_assign_request', { request_id: ID, worker: 'claude' })).rejects.toThrow('Request changed while assignment')
    expect(m.get().assigned_to).toBeNull()
  })
})

// ---- owner server actions (app/(app)/queue/actions.ts) ----
const { revalidatePath } = vi.hoisted(() => ({ revalidatePath: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath }))

import { closeRequest, reassignRequest, reopenRequest } from '../app/(app)/queue/actions'

type Audit = { tool: string; ok: boolean; error: string | null; request_id: string; detail: Record<string, unknown> | null }
function actionSetup(over: Partial<OwnerRequestRow> & Record<string, unknown> = {}) {
  const m = setup(over)
  const audits: Audit[] = []
  const ops: string[] = []
  admin.client = {
    from: (t: string) => {
      if (t === 'mcp_audit_log') return { insert: async (r: Audit) => { audits.push(r); return { error: null } } }
      const q = m.client.from(t) as { select: (c: string) => unknown; update: (p: unknown) => unknown }
      return {
        select: (c: string) => { ops.push('select'); return q.select(c) },
        update: (p: unknown) => { ops.push('update'); return q.update(p) },
      }
    },
  }
  return { m, audits, ops }
}
const asOwner = () => {
  process.env.MC_OWNER_USER_ID = '11111111-1111-4111-8111-111111111111'
  getUser.mockResolvedValue({ data: { user: { id: '11111111-1111-4111-8111-111111111111' } }, error: null })
}
const args = (m: Mem, over: Record<string, unknown> = {}) => {
  const r = m.get()
  return { id: ID, expectedStatus: r.status, expectedUpdatedAt: r.updated_at, reason: 'because', ...over }
}

describe('owner server actions', () => {
  const saved = process.env.MC_OWNER_USER_ID
  afterEach(() => {
    if (saved === undefined) delete process.env.MC_OWNER_USER_ID
    else process.env.MC_OWNER_USER_ID = saved
    getUser.mockReset()
    revalidatePath.mockReset()
  })

  it('stale tab: refused with the conflict message, audited, no update issued', async () => {
    asOwner()
    const { m, audits, ops } = actionSetup({ status: 'queued' })
    const a = args(m)
    m.touch()
    expect(await closeRequest({ ...a, outcome: 'cancelled' })).toEqual({ ok: false, error: CONFLICT_MESSAGE })
    expect(ops).not.toContain('update')
    expect(audits).toMatchObject([{ tool: 'owner_close_request', ok: false, error: CONFLICT_MESSAGE, request_id: ID }])
    expect(m.get().status).toBe('queued')

    expect(await reopenRequest({ ...args(m), expectedStatus: 'blocked' })).toEqual({ ok: false, error: CONFLICT_MESSAGE })
    expect(ops).not.toContain('update')
  })

  it('owner check: not authorized, audited, no mc_requests access', async () => {
    delete process.env.MC_OWNER_USER_ID
    const { m, audits, ops } = actionSetup({ status: 'queued' })
    expect(await closeRequest({ ...args(m), outcome: 'cancelled' })).toEqual({ ok: false, error: 'Not authorized' })
    process.env.MC_OWNER_USER_ID = '11111111-1111-4111-8111-111111111111'
    getUser.mockResolvedValue({ data: { user: { id: 'someone-else' } }, error: null })
    expect(await reassignRequest({ ...args(m), worker: 'codex' })).toEqual({ ok: false, error: 'Not authorized' })
    expect(ops).toEqual([])
    expect(audits).toMatchObject([
      { tool: 'owner_close_request', ok: false, error: 'Not authorized', request_id: ID },
      { tool: 'owner_reassign_request', ok: false, error: 'Not authorized', request_id: ID },
    ])
  })

  it('planner denial: reason returned and audited, no update', async () => {
    asOwner()
    const { m, audits, ops } = actionSetup({ status: 'claimed', assigned_to: 'claude', attempt_id: 'run-1' })
    const r = await closeRequest({ ...args(m), outcome: 'cancelled' })
    expect(r).toEqual({ ok: false, error: 'A dispatcher run is in flight; it cannot be closed from here' })
    expect(ops).not.toContain('update')
    expect(audits).toMatchObject([{ ok: false, error: 'A dispatcher run is in flight; it cannot be closed from here' }])
  })

  it('success: close applies with the client raw version, audits once, revalidates /queue', async () => {
    asOwner()
    const { m, audits } = actionSetup({ status: 'queued' })
    const a = args(m, { reason: 'done elsewhere', evidence: 'PR 12' })
    expect(await closeRequest({ ...a, outcome: 'completed' })).toEqual({ ok: true })
    const after = m.get() as unknown as Record<string, unknown>
    expect(after.status).toBe('completed')
    expect(after.result_summary).toBe('Closed by owner: done elsewhere\nEvidence: PR 12')
    expect(audits).toMatchObject([{ tool: 'owner_close_request', ok: true, detail: { reason: 'done elsewhere', evidence: 'PR 12' } }])
    expect(audits).toHaveLength(1)
    expect(revalidatePath).toHaveBeenCalledWith('/queue')
  })

  it('a write that loses the race returns the conflict message and does not revalidate', async () => {
    asOwner()
    const { m, audits } = actionSetup({ status: 'queued' })
    const a = args(m)
    m.onFirstUpdate(async () => m.touch())
    expect(await closeRequest({ ...a, outcome: 'cancelled' })).toEqual({ ok: false, error: CONFLICT_MESSAGE })
    expect(audits).toMatchObject([{ ok: false, error: CONFLICT_MESSAGE }])
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('reopen works and holds the row', async () => {
    asOwner()
    const { m } = actionSetup({ status: 'cancelled' })
    expect(await reopenRequest(args(m))).toEqual({ ok: true })
    expect(m.get().status).toBe('blocked')
    expect(m.get().blocker).toMatch(/^owner-hold:/)
  })

  it('reassign: real reason in the audit, empty string maps to null, rig-eligible result refused', async () => {
    asOwner()
    const { m, audits } = actionSetup({ status: 'queued', assigned_to: null })
    expect(await reassignRequest({ ...args(m, { reason: 'Hermes should own this' }), worker: 'codex' })).toEqual({ ok: true })
    expect(m.get().assigned_to).toBe('codex')
    expect(audits[0].detail).toMatchObject({ reason: 'Hermes should own this', to_assigned: 'codex' })

    // a queued row with no worker is rig-eligible, so unassign is exercised on a blocked row
    const { m: mb, audits: auditsB } = actionSetup({ status: 'blocked', assigned_to: 'codex' })
    expect(await reassignRequest({ ...args(mb, { reason: 'unassign' }), worker: '' })).toEqual({ ok: true })
    expect(mb.get().assigned_to).toBeNull()
    expect(auditsB[0].detail).toMatchObject({ reason: 'unassign', to_assigned: null })

    const { m: m2, audits: audits2 } = actionSetup({ status: 'queued', assigned_to: 'codex' })
    expect(await reassignRequest({ ...args(m2), worker: 'claude' })).toEqual({ ok: false, error: 'Reassigning would let the rig run this' })
    expect(m2.get().assigned_to).toBe('codex')
    expect(audits2).toMatchObject([{ ok: false }])
  })

  it('input: invalid id is refused before any DB call; bad reason/outcome/worker are audited refusals', async () => {
    asOwner()
    const { m, audits, ops } = actionSetup({ status: 'queued' })
    expect(await closeRequest({ ...args(m, { id: 'nope' }), outcome: 'cancelled' })).toEqual({ ok: false, error: 'Invalid request id' })
    expect(ops).toEqual([])
    expect(audits).toEqual([])

    expect(await closeRequest({ ...args(m, { reason: '  ' }), outcome: 'cancelled' })).toMatchObject({ ok: false })
    expect(await closeRequest({ ...args(m), outcome: 'bogus' as never })).toEqual({ ok: false, error: 'Outcome must be completed or cancelled' })
    expect(await reassignRequest({ ...args(m), worker: 'bogus' })).toEqual({ ok: false, error: 'Unknown worker' })
    expect(await reopenRequest(args(m, { expectedUpdatedAt: '' }))).toMatchObject({ ok: false })
    expect(ops).not.toContain('update')
    expect(audits.every(a => a.ok === false)).toBe(true)
  })
})
