import { notFound } from 'next/navigation'
import { createAdminSupabaseClient } from '@/lib/supabase'
import { ProjectWorkspaceTabs } from '@/components/ProjectWorkspaceTabs'
import { getProjectHealth } from '@/lib/health'
import type { AgentHandoff, KillCriteriaCheck } from '@/lib/types'
import type { LinkedRequest } from '@/lib/task-request'
import { cloudBuildReadyNow } from '@/lib/cloud-build'

// Server actions run under this page's limit; a Codex QC review takes 30-90s. 300s is the Hobby (Fluid) max.
export const maxDuration = 300

interface Props {
  params: Promise<{ id: string }>
}

export default async function ProjectWorkspacePage({ params }: Props) {
  const { id } = await params
  // id goes into a PostgREST or() filter below; only a UUID may reach it.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) notFound()
  const supabase = createAdminSupabaseClient()

  const [
    { data: project },
    { data: brainDumps },
    { data: tasks },
    { data: chats },
    { data: handoffs },
    { data: doneTasks },
    { data: killChecks },
  ] = await Promise.all([
    supabase.from('projects').select('*').eq('id', id).single(),
    supabase.from('brain_dumps').select('*').or(`project_id.eq.${id},is_global.eq.true`).order('created_at', { ascending: false }),
    supabase.from('tasks').select('*').eq('project_id', id).not('status', 'in', '("done","killed")').order('created_at', { ascending: false }),
    supabase.from('project_chats').select('*').eq('project_id', id).order('created_at', { ascending: true }).limit(50),
    supabase.from('agent_handoffs').select('*').eq('project_id', id).order('started_at', { ascending: false }).limit(20),
    supabase.from('tasks').select('*').eq('project_id', id).eq('status', 'done').order('updated_at', { ascending: false }).limit(20),
    supabase.from('kill_criteria_checks').select('*').eq('project_id', id).order('created_at', { ascending: false }).limit(10),
  ])

  if (!project) notFound()

  const health = await getProjectHealth(id).catch(() => null)

  // Newest linked agent request per open task (read-through; nothing is copied into tasks).
  // Done tasks are included: a cloud build that shipped moves its task to done, and its PR link must stay visible there.
  const taskIds = [...(tasks ?? []), ...(doneTasks ?? [])].map(t => t.id)
  const linkedRequests: Record<string, LinkedRequest> = {}
  if (taskIds.length > 0) {
    const { data: requests } = await supabase
      .from('mc_requests')
      .select('id, task_id, status, phase, assigned_to, latest_progress, blocker, result_summary, artifact_refs, plan_submitted_at, plan, plan_by, updated_at, cloud_start_claimed_at, cloud_session_id, cloud_pr_url, cloud_qc, cloud_outcome')
      .in('task_id', taskIds)
      .order('created_at', { ascending: false })
    for (const r of (requests ?? []) as LinkedRequest[]) {
      if (!linkedRequests[r.task_id]) linkedRequests[r.task_id] = r
    }
    // Cost lives on the session ledger. Open row = a session still being closed out.
    const cloudIds = Object.values(linkedRequests).filter(r => r.cloud_start_claimed_at).map(r => r.id)
    if (cloudIds.length > 0) {
      const { data: sessions } = await supabase.from('cloud_sessions').select('request_id, cost_cents, cost_recorded_at').in('request_id', cloudIds)
      for (const r of Object.values(linkedRequests)) {
        const mine = (sessions ?? []).filter(s => s.request_id === r.id)
        if (mine.length === 0) continue
        r.cloud_cost_cents = mine.reduce((n, s) => n + (s.cost_cents ?? 0), 0)
        r.cloud_cost_open = mine.some(s => !s.cost_recorded_at)
      }
    }
  }

  let claudeMd = ''
  let decisionsMd = ''

  if (project.repo_url) {
    const pat = process.env.GITHUB_PAT
    const rawBase = project.repo_url
      .replace('https://github.com/', 'https://raw.githubusercontent.com/')
      + '/main'
    const headers: Record<string, string> = pat ? { Authorization: `token ${pat}` } : {}

    const [cRes, dRes] = await Promise.allSettled([
      fetch(`${rawBase}/CLAUDE.md`, { headers }),
      fetch(`${rawBase}/decisions.md`, { headers }),
    ])

    if (cRes.status === 'fulfilled' && cRes.value.ok) claudeMd = await cRes.value.text()
    if (dRes.status === 'fulfilled' && dRes.value.ok) decisionsMd = await dRes.value.text()
  }

  return (
    <ProjectWorkspaceTabs
      project={project}
      brainDumps={brainDumps ?? []}
      tasks={tasks ?? []}
      doneTasks={doneTasks ?? []}
      initialChats={chats ?? []}
      claudeMd={claudeMd}
      decisionsMd={decisionsMd}
      handoffs={(handoffs ?? []) as AgentHandoff[]}
      health={health}
      killCriteriaChecks={(killChecks ?? []) as KillCriteriaCheck[]}
      linkedRequests={linkedRequests}
      cloudReady={cloudBuildReadyNow()}
    />
  )
}
