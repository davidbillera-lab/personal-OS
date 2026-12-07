import { createAdminSupabaseClient } from '@/lib/supabase'
import { QueueAutoRefresh } from '@/components/QueueAutoRefresh'
import { QueueScrollToAnchor } from '@/components/QueueScrollToAnchor'
import { OwnerRequestActions } from '@/components/queue/OwnerRequestActions'
import { ownerActionAvailability, type OwnerRequestRow } from '@/lib/owner-requests'

// Minimal local type for mc_requests (supabase/migrations/017_mc_requests.sql + 020_voice_slice.sql).
// No shared McRequest type exists in lib/types.ts yet — add one there if this table gains more consumers.
interface McRequest {
  id: string
  title: string | null
  request_text: string
  priority: 'low' | 'normal' | 'high' | 'urgent'
  status:
    | 'submitted' | 'queued' | 'claimed' | 'in_progress' | 'blocked'
    | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled'
  assigned_to: string | null
  latest_progress: string | null
  blocker: string | null
  result_summary: string | null
  project_id: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
  phase: string | null
  approved_by: string | null
  approved_at: string | null
  workspace_ref: string | null
  reviewed_sha: string | null
  attempt_id: string | null
  plan: string | null
}

// Written at send time (lib/task-request.ts); stale once a plan exists, so hide it at display time.
const WAITING_FOR_PLAN = /waiting for hermes to plan/i
const hasPlan = (r: McRequest) => !!r.plan && r.plan.trim() !== ''

const statusColors: Record<string, string> = {
  submitted: 'bg-slate-100 text-slate-600',
  queued: 'bg-slate-100 text-slate-600',
  claimed: 'bg-blue-100 text-blue-700',
  in_progress: 'bg-blue-100 text-blue-700',
  awaiting_approval: 'bg-amber-100 text-amber-700',
  blocked: 'bg-orange-100 text-orange-700',
  completed: 'bg-green-100 text-green-700',
  failed: 'bg-red-100 text-red-700',
  cancelled: 'bg-muted text-muted-foreground',
}

const priorityColors: Record<string, string> = {
  urgent: 'bg-red-100 text-red-700',
  high: 'bg-orange-100 text-orange-700',
  normal: 'bg-slate-100 text-slate-500',
  low: 'bg-slate-100 text-slate-500',
}

function formatDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  })
}

// Live data and version tokens: never prerender.
export const dynamic = 'force-dynamic'

const OPEN_LIMIT = 500
const TERMINAL = '(completed,failed,cancelled)'

function RequestCard({ req, projectName }: { req: McRequest; projectName: string | null }) {
  const isBlocked = req.status === 'blocked' || !!req.blocker
  const title = req.title ?? req.request_text.slice(0, 80)
  const progress = hasPlan(req) && req.latest_progress && WAITING_FOR_PLAN.test(req.latest_progress) ? null : req.latest_progress

  return (
    <div id={req.id} className="scroll-mt-20 rounded-lg border border-border bg-card px-4 py-3 flex flex-col gap-1.5 target:border-blue-500 target:bg-blue-50 target:shadow-lg target:ring-4 target:ring-blue-400/60 dark:target:bg-blue-950/40">
      <div className="flex items-center gap-2 flex-wrap">
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${statusColors[req.status] ?? 'bg-slate-100 text-slate-600'}`}>
          {req.status.replace(/_/g, ' ')}
        </span>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${priorityColors[req.priority] ?? 'bg-slate-100 text-slate-500'}`}>
          {req.priority}
        </span>
        {projectName && (
          <span className="text-[10px] text-muted-foreground">{projectName}</span>
        )}
        {req.assigned_to && (
          <span className="rounded-full px-2 py-0.5 text-[10px] font-medium bg-emerald-100 text-emerald-700">
            {req.assigned_to}
          </span>
        )}
        <span className="ml-auto text-[10px] text-muted-foreground/60">{formatDate(req.created_at)}</span>
      </div>

      <p className="text-[11px] font-semibold text-foreground">{title}</p>
      <p className="text-[11px] text-muted-foreground leading-snug">{req.request_text}</p>

      {(req.phase || progress) && (
        <p className="text-[11px] text-foreground/80">
          {req.phase && <span className="font-medium">{req.phase}</span>}
          {req.phase && progress && ' — '}
          {progress}
        </p>
      )}

      {isBlocked && req.blocker && (
        <p className="text-[11px] text-orange-700 bg-orange-50 rounded px-2 py-1">
          Blocked: {req.blocker}
        </p>
      )}

      {req.result_summary && (
        <p className="text-[11px] text-muted-foreground italic">{req.result_summary}</p>
      )}

      {(req.reviewed_sha || req.workspace_ref || req.approved_by) && (
        <div className="flex flex-wrap gap-x-3 text-[10px] text-muted-foreground/70">
          {req.reviewed_sha && <span>sha {req.reviewed_sha.slice(0, 7)}</span>}
          {req.workspace_ref && <span>{req.workspace_ref}</span>}
          {req.approved_by && <span>approved by {req.approved_by}{req.approved_at ? ` · ${formatDate(req.approved_at)}` : ''}</span>}
        </div>
      )}

      {req.completed_at && (
        <p className="text-[10px] text-muted-foreground/60">Completed {formatDate(req.completed_at)}</p>
      )}

      <OwnerRequestActions
        id={req.id}
        status={req.status}
        updatedAt={req.updated_at}
        assignedTo={req.assigned_to}
        attemptId={req.attempt_id}
        phase={req.phase}
        reviewedSha={req.reviewed_sha}
        workspaceRef={req.workspace_ref}
        availability={ownerActionAvailability(req as unknown as OwnerRequestRow, new Date())}
      />
    </div>
  )
}

export default async function QueuePage() {
  const supabase = createAdminSupabaseClient()

  const [open, closed, { data: projects }] = await Promise.all([
    // Oldest-touched first so stale work surfaces; terminal rows can never crowd these out.
    supabase.from('mc_requests').select('*', { count: 'exact' }).not('status', 'in', TERMINAL)
      .order('updated_at', { ascending: true }).limit(OPEN_LIMIT),
    supabase.from('mc_requests').select('*').in('status', ['completed', 'failed', 'cancelled'])
      .order('updated_at', { ascending: false }).limit(50),
    supabase.from('projects').select('id, name'),
  ])

  const loadError = open.error ?? closed.error
  if (loadError) {
    return (
      <div className="flex flex-col gap-6">
        <h1 className="text-2xl font-bold tracking-tight">Request Queue</h1>
        <p role="alert" className="text-sm text-red-700">Couldn&apos;t load the queue: {loadError.message}</p>
      </div>
    )
  }

  const projectMap = new Map((projects ?? []).map(p => [p.id, p.name]))
  const openItems = (open.data ?? []) as McRequest[]
  const closedItems = (closed.data ?? []) as McRequest[]
  const openTotal = open.count ?? openItems.length
  const renderList = (items: McRequest[]) => (
    <div className="flex flex-col gap-2">
      {items.map(req => (
        <RequestCard key={req.id} req={req} projectName={req.project_id ? projectMap.get(req.project_id) ?? null : null} />
      ))}
    </div>
  )

  return (
    <div className="flex flex-col gap-6">
      <QueueScrollToAnchor />
      <div className="flex items-center gap-3">
        <h1 className="text-2xl font-bold tracking-tight">Request Queue</h1>
        <QueueAutoRefresh />
      </div>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">Needs attention</h2>
        {openTotal > OPEN_LIMIT && (
          <p className="rounded bg-amber-50 px-2 py-1 text-[11px] text-amber-700">
            Showing {OPEN_LIMIT} of {openTotal} open requests
          </p>
        )}
        {openItems.length === 0 ? (
          <p className="text-sm text-muted-foreground py-6 text-center">Nothing open.</p>
        ) : renderList(openItems)}
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">Recently closed</h2>
        {closedItems.length === 0 ? (
          <p className="text-sm text-muted-foreground py-6 text-center">No closed requests yet.</p>
        ) : renderList(closedItems)}
      </section>
    </div>
  )
}
