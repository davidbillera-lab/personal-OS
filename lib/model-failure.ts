import type { SupabaseClient } from '@supabase/supabase-js'

// Model-call failures made by Mission Control itself are written to mcp_audit_log (no new table) and
// read back by the daily digest. Best effort, like recordOwnerAudit: this never throws, so a broken
// database can still hide a failure. Not covered: the cloud builder's client, the dispatcher, Hermes.
export const MODEL_FAILURE_TOOL = 'model_call_failed'
export const MODEL_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000

export type ModelFailure = { purpose: string; model?: string; error: unknown; project_id?: string; task_id?: string; brain_dump_id?: string }

export async function recordModelCallFailure(supabase: SupabaseClient, f: ModelFailure): Promise<void> {
  try {
    const error = (f.error instanceof Error ? f.error.message : String(f.error)).slice(0, 300)
    const { error: dbErr } = await supabase.from('mcp_audit_log').insert({
      actor: 'system',
      tool: MODEL_FAILURE_TOOL,
      ok: false,
      error,
      request_id: null,
      detail: { purpose: f.purpose, model: f.model ?? null, project_id: f.project_id ?? null, task_id: f.task_id ?? null, brain_dump_id: f.brain_dump_id ?? null },
    })
    if (dbErr) console.error('[model-failure] audit write rejected (non-fatal):', dbErr.message)
  } catch (err) {
    console.error('[model-failure] audit write failed (non-fatal):', err)
  }
}

export type ModelFailureRow = { error: string | null; created_at: string; detail: { purpose?: string } | null }

// Digest section, or null when there were none. Rows are the last 24h (the route filters); newest first.
export function buildModelFailureSection(rows: ModelFailureRow[]): string | null {
  if (rows.length === 0) return null
  const byPurpose = new Map<string, number>()
  for (const r of rows) byPurpose.set(r.detail?.purpose ?? 'unknown', (byPurpose.get(r.detail?.purpose ?? 'unknown') ?? 0) + 1)
  const parts = [...byPurpose].map(([p, n]) => `${p} x${n}`).join(', ')
  const latest = (rows[0].error ?? 'no message').replace(/\s+/g, ' ').slice(0, 160)
  return `🤖 MODEL CALLS FAILED (last 24h)\n• ${rows.length} failed: ${parts}\n• Latest: ${latest}`
}

// The digest sends when either part has something to say; null (send nothing) only when both are empty.
export function combineDigest(projectMessage: string | null, failureSection: string | null): string | null {
  return projectMessage && failureSection ? `${projectMessage}\n\n${failureSection}` : projectMessage ?? failureSection
}
