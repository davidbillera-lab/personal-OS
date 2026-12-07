import type { SupabaseClient } from '@supabase/supabase-js'

// Model-call failures made by Mission Control itself are written to mcp_audit_log (no new table) and
// read back by the daily digest. Best effort, like recordOwnerAudit: this never throws, so a broken
// database can still hide a failure. Not covered: the cloud builder's client, the dispatcher, Hermes.
// Only the model, a coarse error category and the call purpose are stored: never the raw provider error body.
export const MODEL_FAILURE_TOOL = 'model_call_failed'
export const MODEL_FALLBACK_TOOL = 'model_fallback_used'
export const MODEL_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000
export const TELEGRAM_LIMIT = 4096
export const MODEL_CHECK_FAILED_TEXT = '⚠ Could not check model failures (database read failed). Treat model calls as unchecked.'

export type FailureCategory = 'auth' | 'rate_limit' | 'timeout' | 'http_4xx' | 'http_5xx' | 'unknown'

export function errorCategory(err: unknown): FailureCategory {
  const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : null
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate_limit'
  if (status === 408 || status === 504) return 'timeout'
  if (status !== null && status >= 500) return 'http_5xx'
  if (status !== null && status >= 400) return 'http_4xx'
  const text = `${(err as { name?: unknown })?.name ?? ''} ${err instanceof Error ? err.message : ''}`.toLowerCase()
  return /timeout|timed out|abort/.test(text) ? 'timeout' : 'unknown'
}

export type ModelAttempt = { model: string; err: unknown }
type Ids = { purpose: string; project_id?: string; task_id?: string; brain_dump_id?: string }

// One row per failed attempt. rescued = another model answered the call; otherwise the call ended in a throw.
export async function recordModelAttempts(supabase: SupabaseClient, ids: Ids, attempts: ModelAttempt[], rescued: boolean): Promise<void> {
  try {
    const rows = attempts.map(a => {
      const category = errorCategory(a.err)
      return {
        actor: 'system',
        tool: rescued ? MODEL_FALLBACK_TOOL : MODEL_FAILURE_TOOL,
        ok: rescued, // a rescued call still worked; the failed model is what we are recording
        error: category,
        request_id: null,
        detail: { purpose: ids.purpose, model: a.model, category, project_id: ids.project_id ?? null, task_id: ids.task_id ?? null, brain_dump_id: ids.brain_dump_id ?? null },
      }
    })
    if (rows.length === 0) return
    const { error } = await supabase.from('mcp_audit_log').insert(rows)
    if (error) console.error('[model-failure] audit write rejected (non-fatal):', error.message)
  } catch (err) {
    console.error('[model-failure] audit write failed (non-fatal):', err)
  }
}

// Single-attempt convenience for callers outside routeTask (the Advisory Board chat call).
export function recordModelCallFailure(supabase: SupabaseClient, f: Ids & { model: string; error: unknown }): Promise<void> {
  return recordModelAttempts(supabase, f, [{ model: f.model, err: f.error }], false)
}

export type ModelFailureRow = { error: string | null; detail: { model?: string; category?: string } | null }
export type ModelFailureSummary = { failed: ModelFailureRow[]; failedCount: number; rescued: ModelFailureRow[]; rescuedCount: number }

// Failures and rescued failures are read by separate queries so one kind can't crowd the other out of a row limit.
// Window is the last 24h: a gap of more than 24h between cron runs can skip rows. Best effort.
export async function readModelFailures(supabase: SupabaseClient, now: Date = new Date()): Promise<ModelFailureSummary | null> {
  const since = new Date(now.getTime() - MODEL_FAILURE_WINDOW_MS).toISOString()
  const read = async (tool: string) => {
    const { data, count, error } = await supabase.from('mcp_audit_log')
      .select('error, detail', { count: 'exact' })
      .eq('tool', tool).gte('created_at', since).order('created_at', { ascending: false }).limit(200)
    if (error) throw new Error(error.message)
    return { rows: (data ?? []) as ModelFailureRow[], count: count ?? (data ?? []).length }
  }
  try {
    const [f, r] = await Promise.all([read(MODEL_FAILURE_TOOL), read(MODEL_FALLBACK_TOOL)])
    return { failed: f.rows, failedCount: f.count, rescued: r.rows, rescuedCount: r.count }
  } catch (err) {
    console.error('digest: model failure read failed', err)
    return null // the caller sends MODEL_CHECK_FAILED_TEXT, never "all clear"
  }
}

// Digest section: model + category + count only. Null when there is nothing to report.
export function buildModelFailureSection(s: ModelFailureSummary): string | null {
  const line = (label: string, rows: ModelFailureRow[], total: number): string | null => {
    if (total === 0) return null
    const groups = new Map<string, number>()
    for (const r of rows) { const k = `${r.detail?.model ?? 'unknown model'} ${r.detail?.category ?? r.error ?? 'unknown'}`; groups.set(k, (groups.get(k) ?? 0) + 1) }
    const top = [...groups].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => `${k} x${n}`).join(', ')
    // The total is exact; the breakdown only sees the newest rows. Say so when they differ.
    const sampled = total > rows.length ? ` (breakdown from the latest ${rows.length})` : ''
    return `• ${total} ${label}: ${top}${groups.size > 5 ? ', ...' : ''}${sampled}`
  }
  const lines = [
    line('failed', s.failed, s.failedCount),
    line('failed, but another model answered', s.rescued, s.rescuedCount),
  ].filter(Boolean)
  return lines.length ? `🤖 MODEL CALLS (last 24h, best effort)\n${lines.join('\n')}` : null
}

// The digest sends when either part has something to say; null (send nothing) only when both are empty.
// The model section (or the degraded warning) is reserved first; only the project text is trimmed to fit Telegram's limit.
const TRIMMED = '…(trimmed)'
const OMITTED = '…(project list omitted)'
// Every slice drops a trailing lone high surrogate so an emoji is never cut in half.
const cut = (text: string, n: number) => text.slice(0, Math.max(0, n)).replace(/[\uD800-\uDBFF]$/, '')
const fit = (text: string, max: number) => (text.length <= max ? text : `${cut(text, max - TRIMMED.length)}${TRIMMED}`)
export function combineDigest(projectMessage: string | null, section: string | null): string | null {
  if (!section) return projectMessage === null ? null : fit(projectMessage, TELEGRAM_LIMIT)
  const sec = fit(section, TELEGRAM_LIMIT)
  if (!projectMessage) return sec
  const room = TELEGRAM_LIMIT - sec.length - 2
  if (room >= TRIMMED.length) return `${fit(projectMessage, room)}

${sec}`
  // No room for any project text: say so rather than dropping it silently (costs the section at most a few trailing characters).
  return `${cut(sec, TELEGRAM_LIMIT - OMITTED.length)}${OMITTED}`
}
