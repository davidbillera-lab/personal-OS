import { createAdminSupabaseClient } from '@/lib/supabase'
import { LIAISON_WORKERS } from '@/lib/liaison-workflows'

// Read-only handlers for the Grok Bot connector ('grok' scope). They are separate
// from callTool because callTool returns specs, request text, plans, results and
// audit rows for every project. Grok gets only the columns below, only for the
// projects listed here. Field contract: specs/2026-12-31-grok-readonly-connector.md.

// Projects Grok may see. Adding one is David's decision: all 16 bots see it.
export const GROK_PROJECT_IDS: readonly string[] = [
  '95e468ba-d76b-4329-aef0-3c56289a96fa', // FlipRadar
]

export const GROK_PROJECT_COLS = 'id, name, stage, status, next_action, blockers, last_update'
export const GROK_REQUEST_COLS =
  'id, project_id, title, status, priority, assigned_to, phase, approval_required, created_at, updated_at, completed_at'
export const GROK_TASK_COLS = 'id, project_id, title, status, agent_assigned_to, created_at'

// One message for hidden, missing and failed lookups, so a refusal never reveals
// that a record exists or leaks database error text.
export const GROK_REFUSAL = 'Not available to this connection'

const TERMINAL = ['completed', 'failed', 'cancelled']
const STALE_MS = 30 * 60_000

function limitOf(raw: string | undefined): number {
  return Math.min(Math.max(parseInt(raw ?? '', 10) || 20, 1), 50)
}

// Rows from a select, or a refusal. The real error goes to the server log only.
function rows<T>(tool: string, res: { data: T[] | null; error: { message: string } | null }): T[] {
  if (res.error) {
    console.error(`[grok-tools] ${tool} failed:`, res.error.message)
    throw new Error(GROK_REFUSAL)
  }
  return res.data ?? []
}

export async function callGrokTool(name: string, args: Record<string, string | undefined>): Promise<string> {
  const supabase = createAdminSupabaseClient()
  const ids = [...GROK_PROJECT_IDS]
  const requests = () => supabase.from('mc_requests').select(GROK_REQUEST_COLS).in('project_id', ids)

  switch (name) {
    case 'mc_list_projects':
      return JSON.stringify(rows(name, await supabase
        .from('projects').select(GROK_PROJECT_COLS).in('id', ids).order('name', { ascending: true }).limit(limitOf(args.limit))))

    case 'mc_get_project_summary':
    case 'mc_get_project_context': {
      if (!args.project_id || !ids.includes(args.project_id)) throw new Error(GROK_REFUSAL)
      const [project] = rows(name, await supabase.from('projects').select(GROK_PROJECT_COLS).eq('id', args.project_id).limit(1))
      if (!project) throw new Error(GROK_REFUSAL)
      return JSON.stringify(project)
    }

    case 'mc_get_pending_tasks': {
      if (args.project_id && !ids.includes(args.project_id)) throw new Error(GROK_REFUSAL)
      return JSON.stringify(rows(name, await supabase
        .from('tasks').select(GROK_TASK_COLS)
        .in('project_id', args.project_id ? [args.project_id] : ids)
        .not('generated_spec', 'is', null)
        .not('status', 'in', '("done","killed")')
        .order('created_at', { ascending: false }).limit(50)))
    }

    case 'mc_list_recent_requests': {
      let q = requests()
      if (args.status) q = q.eq('status', args.status)
      return JSON.stringify(rows(name, await q.order('created_at', { ascending: false }).limit(limitOf(args.limit))))
    }

    case 'mc_list_pending_approvals':
      return JSON.stringify(rows(name, await requests()
        .eq('status', 'awaiting_approval').eq('approval_required', true)
        .order('updated_at', { ascending: true }).limit(limitOf(args.limit))))

    case 'mc_queue_status': {
      const all = rows(name, await requests().order('created_at', { ascending: true }))
      const byStatus: Record<string, number> = {}
      for (const r of all) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1
      const active = all.filter(r => !TERMINAL.includes(r.status))
      return JSON.stringify({ total: all.length, active: active.length, by_status: byStatus, oldest_active: active[0] ?? null })
    }

    case 'mc_whats_stalled': {
      const cutoff = Date.now() - STALE_MS
      const all = rows(name, await requests()
        .in('status', ['blocked', 'awaiting_approval', 'failed', 'claimed', 'in_progress'])
        .order('updated_at', { ascending: true }))
      return JSON.stringify(all.filter(r =>
        !['claimed', 'in_progress'].includes(r.status) || Date.parse(r.updated_at) < cutoff))
    }

    // Same safe row for all of these: request text, plans, progress notes, results
    // and artifact links are withheld.
    case 'mc_get_request_status':
    case 'mc_get_request':
    case 'mc_get_result':
    case 'mc_get_workflow_status':
    case 'mc_get_workflow_result': {
      const id = args.request_id ?? args.workflow_id
      if (!id) throw new Error(GROK_REFUSAL)
      const [request] = rows(name, await requests().eq('id', id).limit(1))
      if (!request) throw new Error(GROK_REFUSAL)
      return JSON.stringify(request)
    }

    case 'mc_list_workers':
      return JSON.stringify({ workers: LIAISON_WORKERS })

    default:
      throw new Error(GROK_REFUSAL)
  }
}
