// Data shaping for the cloud-build part of the project card. Pure: no React, no I/O.
// Everything agent- or path-derived stays a plain string (the card renders it as a React text node).
// Links come only from fields the server wrote, and only for hosts we expect.

export type CloudCardInput = {
  status: string
  cloud_start_claimed_at?: string | null
  cloud_session_id?: string | null
  cloud_pr_url?: string | null
  cloud_qc?: { verdict?: unknown; binaries?: unknown } | null
  cloud_outcome?: { status?: unknown; reason?: unknown; verdict?: unknown; pr_url?: unknown } | null
  // Sum of cloud_sessions.cost_cents for this request; costOpen = some row has no recorded cost yet.
  cloud_cost_cents?: number | null
  cloud_cost_open?: boolean
  cloud_cost_unavailable?: boolean
}

export type CloudCardView = {
  headline: string | null // "Building in the cloud" while in progress
  sessionId: string | null // shown as text
  consoleUrl: string | null // the Console's session list; the per-session URL shape is not documented, so no deep link
  prUrl: string | null
  cost: string | null
  verdict: string | null
  binaryLine: string | null
  reason: string | null // any outcome's plain-text reason (blocked, failed, ...)
}

// platform.claude.com/sessions is the documented Console session list (Managed Agents section).
export const CONSOLE_SESSIONS_URL = 'https://platform.claude.com/sessions'

const PR_RE = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/

export function safePrUrl(u: unknown): string | null {
  return typeof u === 'string' && PR_RE.test(u) ? u : null
}

export function isCloudRequest(r: Pick<CloudCardInput, 'cloud_start_claimed_at'>): boolean {
  return !!r.cloud_start_claimed_at
}

export function cloudCardView(r: CloudCardInput): CloudCardView | null {
  if (!isCloudRequest(r)) return null
  const building = r.status === 'in_progress'
  const outcome = r.cloud_outcome ?? null
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null)
  const verdict = text(r.cloud_qc?.verdict) ?? text(outcome?.verdict)
  // only the notes the reviewer did not see: a checked file shown as text (as_text) is not "not reviewed"
  const binaries = Array.isArray(r.cloud_qc?.binaries) ? (r.cloud_qc!.binaries as unknown[]).filter(b => !(b as { as_text?: unknown } | null)?.as_text).length : 0
  return {
    headline: building ? 'Building in the cloud' : null,
    sessionId: text(r.cloud_session_id),
    consoleUrl: building && r.cloud_session_id ? CONSOLE_SESSIONS_URL : null,
    prUrl: safePrUrl(r.cloud_pr_url) ?? safePrUrl(outcome?.pr_url),
    cost: r.cloud_cost_unavailable ? 'unavailable (could not load the cost record; refresh to retry)'
      : r.cloud_cost_cents == null ? null
      : r.cloud_cost_open ? 'pending (session still being closed out)'
      : `$${(r.cloud_cost_cents / 100).toFixed(2)}`,
    verdict,
    binaryLine: binaries > 0 ? `${binaries} binary file${binaries === 1 ? '' : 's'} not reviewed; the complete list is in the PR description` : null,
    reason: text(outcome?.reason),
  }
}

// Where "Send fixes back" ended up, read from the child request alone so it survives the parent card leaving
// awaiting_approval. null = nothing to add (not a fix round, or the build is past its start).
export function fixRoundNote(r: Pick<CloudCardInput, 'status' | 'cloud_start_claimed_at' | 'cloud_session_id' | 'cloud_outcome'> & { fix_of_request_id?: string | null }): string | null {
  if (!r.fix_of_request_id) return null
  if (r.status === 'submitted' && !r.cloud_start_claimed_at) return 'Fix round created but not started. Approve it with Claude (cloud) below to start it.'
  if (!r.cloud_start_claimed_at || r.cloud_session_id) return r.cloud_session_id && r.status === 'in_progress' ? 'Fix round started.' : null
  const reason = typeof r.cloud_outcome?.reason === 'string' && r.cloud_outcome.reason.trim() ? `: ${r.cloud_outcome.reason}` : ''
  if (r.cloud_outcome || r.status === 'blocked' || r.status === 'failed') return `Fix round created, but the cloud build did not start${reason}. Its one attempt is closed; close this request on the Queue page, then start a new request from the task.`
  if (r.status === 'in_progress') return 'Fix round created; the cloud start is pending confirmation (recovery will settle it).'
  return null
}
