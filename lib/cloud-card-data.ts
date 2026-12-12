// Reads the linked requests (and cloud cost) for a project card. Bounded, narrow, and loud about failures.
// No silent loss: every read has an explicit limit, and a read that errors or may be truncated sets a visible note.
import { FINISHED_STATUSES, type LinkedRequest } from '@/lib/task-request'

// Only the most recent done tasks get a linked request; older ones are out of scope, not dropped.
export const DONE_CARD_LIMIT = 50
// Row caps per read. Reaching a cap means rows may be missing, so the card says so.
export const REQUEST_ROW_LIMIT = 500
export const LEDGER_ROW_LIMIT = 2000

export const OPEN_REQUEST_COLUMNS = 'id, task_id, status, phase, assigned_to, latest_progress, blocker, result_summary, artifact_refs, plan_submitted_at, plan, plan_by, updated_at, cloud_start_claimed_at, cloud_session_id, cloud_pr_url, cloud_qc, cloud_outcome, fix_of_request_id'
// Done cards render only lib/cloud-card.ts fields, so they get only those (no plans, no artifact refs).
export const DONE_REQUEST_COLUMNS = 'id, task_id, status, updated_at, cloud_start_claimed_at, cloud_session_id, cloud_pr_url, cloud_qc, cloud_outcome, fix_of_request_id'

// A task-less request (voice, Rio, agents) shown on the In Flight tab; title/source/created_at feed its card.
export const ORPHAN_REQUEST_COLUMNS = `${OPEN_REQUEST_COLUMNS}, title, source, created_at`
export const FINISHED_ORPHAN_COLUMNS = `${DONE_REQUEST_COLUMNS}, title, source, created_at`
export type OrphanRequest = LinkedRequest & { title: string | null; source: string | null; created_at: string }

export const LOAD_NOTE = "Some build history didn't load. Cloud build details below may be missing; refresh to retry."

type Sb = { from: (table: string) => any } // eslint-disable-line @typescript-eslint/no-explicit-any
type SessionRow = { request_id: string; cost_cents: number | null; cost_recorded_at: string | null }

export async function loadLinkedRequests(
  sb: Sb, projectId: string, openTaskIds: string[], doneTaskIdsNewestFirst: string[],
): Promise<{ linked: Record<string, LinkedRequest>; orphans: OrphanRequest[]; finishedOrphans: OrphanRequest[]; note: string | null }> {
  const linked: Record<string, LinkedRequest> = {}
  let note: string | null = null
  const fail = (what: string, detail: unknown) => {
    console.error(`[project ${projectId}] ${what}`, detail)
    note = LOAD_NOTE
  }
  const doneIds = doneTaskIdsNewestFirst.slice(0, DONE_CARD_LIMIT)

  // Newest first, so a truncated read loses the oldest requests, never the newest tasks' PR links.
  const read = async (ids: string[], columns: string) => {
    if (ids.length === 0) return
    const { data, error } = await sb.from('mc_requests').select(columns).in('task_id', ids)
      .order('created_at', { ascending: false }).limit(REQUEST_ROW_LIMIT)
    if (error) return fail('mc_requests read failed', error.message ?? error)
    const rows = (data ?? []) as LinkedRequest[]
    if (rows.length >= REQUEST_ROW_LIMIT) fail('mc_requests read hit its row limit', REQUEST_ROW_LIMIT)
    for (const r of rows) if (r.task_id && !linked[r.task_id]) linked[r.task_id] = r // newest per task
  }
  // Open requests with no task never reach the task cards above; surface them so e.g. "Draft plan" is reachable.
  let orphans: OrphanRequest[] = []
  const readOrphans = async () => {
    const { data, error } = await sb.from('mc_requests').select(ORPHAN_REQUEST_COLUMNS).eq('project_id', projectId).is('task_id', null)
      .not('status', 'in', `(${FINISHED_STATUSES.join(',')})`).order('created_at', { ascending: false }).limit(REQUEST_ROW_LIMIT)
    if (error) return fail('mc_requests orphan read failed', error.message ?? error)
    orphans = (data ?? []) as OrphanRequest[]
    if (orphans.length >= REQUEST_ROW_LIMIT) fail('mc_requests orphan read hit its row limit', REQUEST_ROW_LIMIT)
  }
  // Finished task-less requests that ran a cloud build keep their PR/verdict visible on the Done tab, like a done task's.
  // Same recency scope as done tasks (DONE_CARD_LIMIT, newest finish first); ones that never built have no PR and stay out.
  let finishedOrphans: OrphanRequest[] = []
  const readFinishedOrphans = async () => {
    const { data, error } = await sb.from('mc_requests').select(FINISHED_ORPHAN_COLUMNS).eq('project_id', projectId).is('task_id', null)
      .in('status', [...FINISHED_STATUSES]).not('cloud_start_claimed_at', 'is', null).order('updated_at', { ascending: false }).limit(DONE_CARD_LIMIT)
    if (error) return fail('mc_requests finished orphan read failed', error.message ?? error)
    finishedOrphans = (data ?? []) as OrphanRequest[]
  }
  await Promise.all([read(openTaskIds, OPEN_REQUEST_COLUMNS), read(doneIds, DONE_REQUEST_COLUMNS), readOrphans(), readFinishedOrphans()])

  // Cost lives on the session ledger. Open row = a session still being closed out.
  const cloud = [...Object.values(linked), ...orphans, ...finishedOrphans].filter(r => r.cloud_start_claimed_at)
  if (cloud.length > 0) {
    const { data, error } = await sb.from('cloud_sessions').select('request_id, cost_cents, cost_recorded_at')
      .in('request_id', cloud.map(r => r.id)).limit(LEDGER_ROW_LIMIT)
    const rows = (data ?? []) as SessionRow[]
    let unavailable = false
    if (error) { fail('cloud_sessions read failed', error.message ?? error); unavailable = true }
    else if (rows.length >= LEDGER_ROW_LIMIT) { fail('cloud_sessions read hit its row limit', LEDGER_ROW_LIMIT); unavailable = true }
    const sums = new Map<string, { cents: number; open: boolean }>()
    for (const s of rows) {
      const e = sums.get(s.request_id) ?? { cents: 0, open: false }
      e.cents += s.cost_cents ?? 0
      if (!s.cost_recorded_at) e.open = true
      sums.set(s.request_id, e)
    }
    for (const r of cloud) {
      if (unavailable) { r.cloud_cost_unavailable = true; continue }
      const e = sums.get(r.id)
      if (e) { r.cloud_cost_cents = e.cents; r.cloud_cost_open = e.open }
    }
  }
  return { linked, orphans, finishedOrphans, note }
}
