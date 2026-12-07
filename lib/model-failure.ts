import type { SupabaseClient } from '@supabase/supabase-js'

// Model-call failures made by Mission Control itself are written to mcp_audit_log (no new table) and
// read back by the daily digest. Best effort, like recordOwnerAudit: this never throws, so a broken
// database can still hide a failure. Not covered: the cloud builder's client, the dispatcher, Hermes.
export const MODEL_FAILURE_TOOL = 'model_call_failed'
export const MODEL_FALLBACK_TOOL = 'model_fallback_used'
export const MODEL_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000

export type ModelFailure = { purpose: string; model?: string; error: unknown; project_id?: string; task_id?: string; brain_dump_id?: string; fallback?: boolean }

export async function recordModelCallFailure(supabase: SupabaseClient, f: ModelFailure): Promise<void> {
  try {
    const error = (f.error instanceof Error ? f.error.message : String(f.error)).slice(0, 300)
    const { error: dbErr } = await supabase.from('mcp_audit_log').insert({
      actor: 'system',
      tool: f.fallback ? MODEL_FALLBACK_TOOL : MODEL_FAILURE_TOOL,
      ok: !!f.fallback, // a rescued call still worked; the primary model is what failed
      error,
      request_id: null,
      detail: { purpose: f.purpose, model: f.model ?? null, project_id: f.project_id ?? null, task_id: f.task_id ?? null, brain_dump_id: f.brain_dump_id ?? null },
    })
    if (dbErr) console.error('[model-failure] audit write rejected (non-fatal):', dbErr.message)
  } catch (err) {
    console.error('[model-failure] audit write failed (non-fatal):', err)
  }
}

export type ModelFailureRow = { tool?: string; error: string | null; created_at: string; detail: { purpose?: string } | null }

// Digest section, or null when there were none. Rows are the last 24h (the route filters); newest first.
// A "fallback used" row is a primary-model failure that a cheaper model rescued: shown separately so it can't hide.
export function buildModelFailureSection(rows: ModelFailureRow[]): string | null {
  if (rows.length === 0) return null
  const line = (label: string, rs: ModelFailureRow[]): string | null => {
    if (rs.length === 0) return null
    const byPurpose = new Map<string, number>()
    for (const r of rs) { const p = r.detail?.purpose ?? 'unknown'; byPurpose.set(p, (byPurpose.get(p) ?? 0) + 1) }
    const parts = [...byPurpose].map(([p, n]) => `${p} x${n}`).join(', ')
    return `• ${rs.length} ${label}: ${parts}. Latest: ${(rs[0].error ?? 'no message').replace(/\s+/g, ' ').slice(0, 160)}`
  }
  const isFallback = (r: ModelFailureRow) => r.tool === MODEL_FALLBACK_TOOL
  return ['🤖 MODEL CALLS FAILED (last 24h)', line('failed', rows.filter(r => !isFallback(r))), line('fallback used (primary model failed, a cheaper one answered)', rows.filter(isFallback))].filter(Boolean).join('\n')
}

// The digest sends when either part has something to say; null (send nothing) only when both are empty.
export function combineDigest(projectMessage: string | null, failureSection: string | null): string | null {
  return projectMessage && failureSection ? `${projectMessage}\n\n${failureSection}` : projectMessage ?? failureSection
}
