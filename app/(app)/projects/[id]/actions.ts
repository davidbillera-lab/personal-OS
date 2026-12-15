'use server'

import { createAdminSupabaseClient } from '@/lib/supabase'
import { routeTask } from '@/lib/models/router'
import { classifyBrainDump } from '@/lib/classify'
import { captureToVault } from '@/lib/vault'
import { requireOwner } from '@/lib/owner'
import {
  applyOwnerAction,
  CONFLICT_MESSAGE,
  planOwnerApprovePlan,
  recordOwnerAudit,
  validateRequestId,
  type OwnerRequestRow,
} from '@/lib/owner-requests'
import { buildTaskRequest, isTaskRoute, routeWorker } from '@/lib/task-request'
import { runCodexQCCore, rerunCodexQCCore, type QcResult } from '@/lib/codex-qc'
import { fetchGitHubPrDiff, parsePrUrl } from '@/lib/github'
import { approvedRepoNow, defaultFinishDeps, finishCloudBuild, makeDeadline, setFinishMarker, startCloudBuild, cloudBuildReadyNow } from '@/lib/cloud-build'
import { repoSlug } from '../../../../scripts/lib/clone-target.mjs'
import { draftPlanForRequest, defaultPlanDraftDeps } from '@/lib/plan-draft'
import { MC_PLANNER_ACTOR, validatePlanPrecondition, writePlan } from '@/lib/plan-write'
import { revalidatePath } from 'next/cache'
import { appendOverride, canOverride, effectiveVerdict, overrideInfo, combineBoardRuns, parseBoardJson } from '@/lib/ab-verdict'

// Every export here is a public POST endpoint, and proxy.ts only checks sign-in, so each one refuses non-owners.
// Never throws on refusal: Next redacts thrown server-action errors in production.
const NOT_AUTHORIZED = { ok: false as const, error: 'Not authorized' }
// A dump's project comes from the dump row, not the caller. Global dumps (no project) also live on the inbox.
function revalidateDumpPaths(dumpProjectId: string | null, callerProjectId: string) {
  revalidatePath(`/projects/${dumpProjectId ?? callerProjectId}`)
  if (!dumpProjectId) revalidatePath('/inbox')
}
const WRONG_PROJECT = 'That dump belongs to a different project'
async function isOwner(): Promise<boolean> {
  try {
    await requireOwner()
    return true
  } catch {
    return false
  }
}

export async function runAdvisoryBoard(dumpId: string, projectId: string) {
  if (!(await isOwner())) return NOT_AUTHORIZED
  const supabase = createAdminSupabaseClient()
  const { data: dump } = await supabase
    .from('brain_dumps')
    .select('raw_text, classified_type, ai_summary, project_id, updated_at')
    .eq('id', dumpId)
    .single()
  const { data: project } = await supabase
    .from('projects')
    .select('name, stage, status, next_action, blockers')
    .eq('id', projectId)
    .single()
  if (!dump || !project) return { error: 'Dump or project not found' }
  if (dump.project_id && dump.project_id !== projectId) return { error: WRONG_PROJECT }
  const system = `You are the Advisory Board for a solo AI-native holdco operator. Give honest kill/keep verdicts on ideas — no sugarcoating.

Apply four kill criteria: Functionality (solves a real problem?), Efficiency (right solution?), Scalability (grows without proportional work?), Time-to-revenue (realistic return timeline?).

Respond ONLY with valid JSON:
{"verdict": "keep" | "kill", "reasoning": "Full argument. If kill: why it won't work specifically. If keep: what makes it worth building and what to watch for."}`
  const prompt = `Project: ${project.name} (Stage: ${project.stage})
Status: ${project.status ?? 'none'}
Next action: ${project.next_action ?? 'none'}
Blockers: ${project.blockers ?? 'none'}

Brain dump (type: ${dump.classified_type ?? 'unclassified'}):
"${dump.raw_text}"`
  // Temperature is not available (the API rejects sampling parameters), so the board runs twice and a disagreement is "unclear".
  // allSettled, not all: both paid runs finish (and log their cost or failure) before the action returns.
  const call = () => routeTask({
    prompt, system, complexity_tier: 1, purpose: 'advisory_board',
    project_id: projectId, brain_dump_id: dumpId, supabase,
  })
  const settled = await Promise.allSettled([call(), call()])
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) {
    const err = failed.reason
    return { error: `Model call failed: ${err instanceof Error ? err.message : String(err)}` }
  }
  const results = settled.map(r => (r as PromiseFulfilledResult<{ text: string }>).value)
  const { verdict, reasoning } = combineBoardRuns(parseBoardJson(results[0].text), parseBoardJson(results[1].text))
  // Compare-and-set on the version read before the model call: a decision saved meanwhile (e.g. an owner override) wins.
  // Success is reported only when the saved row comes back, so the card never shows a verdict that was not committed.
  const { data: saved, error: saveErr } = await supabase.from('brain_dumps')
    .update({ ab_verdict: verdict, ab_reasoning: reasoning })
    .eq('id', dumpId).eq('updated_at', dump.updated_at).select('updated_at').maybeSingle()
  if (saveErr) return { error: `Verdict not saved (${saveErr.message}). Run the board again.` }
  if (!saved) return { error: 'The card changed while the board ran, so this result was not saved. Refresh and run it again if you still want it.' }
  revalidateDumpPaths(dump.project_id, projectId)
  return { verdict, reasoning, updated_at: saved.updated_at as string }
}

// The verdict as downstream prompts should see it: an owner override reads as KEEP, and says so.
function abVerdictText(d: { ab_verdict: string | null; ab_reasoning: string | null }): string {
  const v = effectiveVerdict(d)
  return v === 'none' ? 'none' : `${v}${overrideInfo(d) ? ' (owner override of the board)' : ''}`
}

// Owner-only: overrule a KILL (or an unreadable board reply). The board's verdict and reasoning stay; one line is appended.
export async function overrideAbToKeep(input: { dumpId: string; projectId: string; expectedUpdatedAt: string }) {
  const tool = 'ab_override_keep'
  const supabase = createAdminSupabaseClient()
  if (!(await isOwner())) {
    await recordOwnerAudit(supabase, { tool, ok: false, error: NOT_AUTHORIZED.error, request_id: null, detail: { brain_dump_id: input.dumpId } })
    return NOT_AUTHORIZED
  }
  const refuse = async (error: string) => {
    await recordOwnerAudit(supabase, { tool, ok: false, error, request_id: null, detail: { brain_dump_id: input.dumpId } })
    return { ok: false as const, error }
  }
  const { data: dump } = await supabase.from('brain_dumps')
    .select('id, project_id, ab_verdict, ab_reasoning, updated_at').eq('id', input.dumpId).maybeSingle()
  if (!dump) return refuse('Dump not found')
  if (dump.project_id && dump.project_id !== input.projectId) return refuse(WRONG_PROJECT)
  if (dump.updated_at !== input.expectedUpdatedAt) return refuse(CONFLICT_MESSAGE)
  if (!canOverride(dump)) return refuse('Only a KILL or an unclear board result can be overridden, once')
  const { data: updated, error } = await supabase.from('brain_dumps')
    .update({ ab_reasoning: appendOverride(dump.ab_reasoning), updated_at: new Date().toISOString() })
    .eq('id', dump.id).eq('updated_at', input.expectedUpdatedAt)
    .select('ab_verdict, ab_reasoning, updated_at').maybeSingle()
  if (error || !updated) return refuse(error ? `Update failed: ${error.message}` : CONFLICT_MESSAGE)
  await recordOwnerAudit(supabase, { tool, ok: true, request_id: null, detail: { brain_dump_id: dump.id, original_verdict: dump.ab_verdict } })
  revalidateDumpPaths(dump.project_id, input.projectId)
  return { ok: true as const, ab_reasoning: updated.ab_reasoning as string, updated_at: updated.updated_at as string }
}

export async function generateSpec(dumpId: string, projectId: string, claudeMd: string, decisionsMd: string) {
  if (!(await isOwner())) return NOT_AUTHORIZED
  const supabase = createAdminSupabaseClient()
  const { data: dump } = await supabase.from('brain_dumps')
    .select('raw_text, classified_type, ai_summary, ab_verdict, ab_reasoning, project_id')
    .eq('id', dumpId).single()
  if (!dump) return { error: 'Dump not found' }
  if (dump.project_id && dump.project_id !== projectId) return { error: WRONG_PROJECT }
  const system = `You are a technical spec writer for an AI-native operator. Write a concise, context-loaded implementation spec.

The spec must include:
1. Task description (plain English — what to build and why)
2. Relevant context (project stage, status, blockers)
3. Files likely involved (best guess from the task description)
4. Recommended model tier (1–4) with reasoning
5. Recommended tool (claude_code / codex / cursor) with reasoning
6. Acceptance criteria (how to know it's done)

Be specific. No fluff. The engineer reading this has zero context about the project.
Do not add holds, prerequisites or "don't build until..." conditions unless the brain dump text itself asks for them.`
  const prompt = `CLAUDE.md:\n${claudeMd || '(not available)'}\n\ndecisions.md:\n${decisionsMd || '(not available)'}\n\nBrain dump:\n"${dump.raw_text}"\n\nAdvisory Board verdict: ${abVerdictText(dump)} — ${dump.ab_reasoning ?? ''}\n\nGenerate the implementation spec.`
  let result: { text: string; model: string; cost_usd: number; finish_reason?: string }
  try {
    result = await routeTask({ prompt, system, complexity_tier: 2, max_tokens: 16000, purpose: 'spec_generation', project_id: projectId, brain_dump_id: dumpId, supabase })
  } catch (err) {
    return { error: `Model call failed: ${err instanceof Error ? err.message : String(err)}` }
  }
  const specContent = result.finish_reason === 'length'
    ? `> WARNING: this spec was cut off by the model's length limit. Regenerate or edit before sending.

${result.text}`
    : result.text
  const today = new Date().toISOString().slice(0, 10)
  const slug = dump.raw_text.toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').slice(0, 60)
  const specPath = `docs/superpowers/plans/${today}-${slug}.md`
  const tier = dump.classified_type === 'bug' ? 1 : 2
  const tool = 'claude_code'
  const { data: task, error } = await supabase.from('tasks').insert({
    project_id: projectId, brain_dump_id: dumpId,
    title: dump.raw_text.slice(0, 120), description: dump.ai_summary,
    complexity_tier: tier, recommended_tool: tool, tool, model_tier: tier,
    generated_spec: specContent, spec_path: specPath, status: 'pending',
  }).select().single()
  if (error) return { error: error.message }
  await captureToVault({
    type: 'build_spec',
    title: `Spec: ${dump.raw_text.slice(0, 80)}`,
    content: specContent,
    project_id: projectId,
    source_table: 'tasks',
    source_id: task.id,
    capture_source: 'spec_gen',
    tags: ['spec'],
    metadata: { spec_path: specPath },
  })
  await supabase.from('brain_dumps').update({ status: 'spec_generated' }).eq('id', dumpId)
  revalidatePath(`/projects/${projectId}`)
  return { task, specContent, specPath }
}

export async function approveSpec(taskId: string, projectId: string, localPath?: string) {
  if (!(await isOwner())) return NOT_AUTHORIZED
  const supabase = createAdminSupabaseClient()
  const { data: task } = await supabase.from('tasks').select('title, spec_path, generated_spec').eq('id', taskId).single()
  if (!task) return { error: 'Task not found' }
  const { error: updateError } = await supabase.from('tasks').update({ status: 'in_progress' }).eq('id', taskId)
  if (updateError) return { error: updateError.message }
  const { error: handoffError } = await supabase.from('agent_handoffs').insert({
    project_id: projectId, task_id: taskId, agent_name: 'Claude Code',
    task_description: task.title, spec_path: task.spec_path, status: 'in_progress',
  })
  if (handoffError) return { error: handoffError.message }
  await captureToVault({
    type: 'agent_session',
    title: `Claude Code: ${task.title.slice(0, 80)}`,
    content: `Task: ${task.title}\n\nSpec path: ${task.spec_path ?? '(none)'}`,
    project_id: projectId,
    source_table: 'agent_handoffs',
    capture_source: 'agent_handoff',
    tags: ['agent', 'Claude Code', 'in_progress'],
    metadata: { task_id: taskId, spec_path: task.spec_path },
  })
  revalidatePath(`/projects/${projectId}`)
  const vscodePath = localPath ? `vscode://file/${localPath.replace(/\\/g, '/')}` : null
  return { ok: true, vscodePath }
}

export type SendTaskResult =
  | { ok: true; requestId: string; warning?: string }
  | { ok: false; error: string; requestId?: string }

// Dashboard -> agent queue bridge. Spec: specs/2026-11-06-mc-dashboard-agent-bridge.md
// Never throws: Next redacts thrown server-action errors in production.
export async function sendTaskToAgent(taskId: string, projectId: string, route: string): Promise<SendTaskResult> {
  const tool = 'owner_send_task'
  try {
    const supabase = createAdminSupabaseClient()
    const refuse = async (error: string, requestId: string | null = null): Promise<SendTaskResult> => {
      await recordOwnerAudit(supabase, { tool, ok: false, error, request_id: requestId, detail: { task_id: taskId, route } })
      return requestId ? { ok: false, error, requestId } : { ok: false, error }
    }

    try {
      await requireOwner()
    } catch {
      return refuse('Not authorized')
    }
    if (!isTaskRoute(route)) return refuse('Unknown route')
    try {
      validateRequestId(taskId)
      validateRequestId(projectId)
    } catch {
      return refuse('Invalid task or project id')
    }

    const [{ data: task, error: taskError }, { data: project, error: projectError }] = await Promise.all([
      supabase.from('tasks').select('id, title, status, generated_spec, project_id')
        .eq('id', taskId).eq('project_id', projectId).maybeSingle(),
      supabase.from('projects').select('id, name, repo_url').eq('id', projectId).maybeSingle(),
    ])
    if (taskError || projectError) return refuse(`Lookup failed: ${(taskError ?? projectError)!.message}`)
    if (!task || !project) return refuse('Task not found')
    if (task.status === 'done' || task.status === 'killed') return refuse(`Task is ${task.status}`)

    let row: ReturnType<typeof buildTaskRequest>
    try {
      row = buildTaskRequest(task, project, route)
    } catch (err) {
      return refuse((err as Error).message)
    }

    const { data: created, error: insertError } = await supabase.from('mc_requests').insert(row).select('id').single()
    if (insertError) {
      if (insertError.code === '23505') {
        const { data: live } = await supabase.from('mc_requests').select('id')
          .eq('task_id', taskId).not('status', 'in', '("completed","failed","cancelled")').maybeSingle()
        return refuse('This task already has a live request.', live?.id ?? null)
      }
      return refuse(`Could not create request: ${insertError.message}`)
    }

    // The card reads the request, not the task, so a failed task write loses nothing.
    let warning: string | undefined
    const { data: moved, error: taskUpdateError } = await supabase.from('tasks')
      .update({ status: 'in_progress', agent_assigned_to: routeWorker(route) })
      .eq('id', taskId).eq('status', task.status).select('id').maybeSingle()
    if (!taskUpdateError && !moved) {
      // The task changed after our read. If it was closed meanwhile, the new request must not stay live.
      const { data: now } = await supabase.from('tasks').select('status').eq('id', taskId).maybeSingle()
      if (!now || now.status === 'done' || now.status === 'killed') {
        const { data: undone } = await supabase.from('mc_requests')
          .update({ status: 'cancelled', latest_progress: 'Task was closed while sending; request cancelled.' })
          .eq('id', created.id).eq('status', row.status).select('id').maybeSingle()
        return refuse(undone
          ? 'Task was closed while sending; the request was cancelled.'
          : 'Task was closed while sending and the request is already live; close it in the queue.', created.id)
      }
    }
    if (taskUpdateError || !moved) warning = 'Request created, but the task status could not be updated.'

    await recordOwnerAudit(supabase, {
      tool, ok: true, request_id: created.id,
      detail: { task_id: taskId, request_id: created.id, route, ...(warning ? { warning } : {}) },
    })
    revalidatePath(`/projects/${projectId}`)
    revalidatePath('/queue')
    return warning ? { ok: true, requestId: created.id, warning } : { ok: true, requestId: created.id }
  } catch (err) {
    console.error(`[owner] ${tool} failed:`, err)
    return { ok: false, error: 'Action failed unexpectedly; refresh and try again.' }
  }
}

// `pending`: the cloud start was inconclusive (the claim is saved, recovery settles it); the card says so instead of plain success.
export type ApprovePlanResult = { ok: true; pending?: string } | { ok: false; error: string }
const CLOUD_START_PENDING = 'Cloud start pending confirmation (recovery will settle it)'

type ApprovableRow = OwnerRequestRow & { task_id: string | null; project_id: string | null; fix_of_request_id?: string | null }

const APPROVABLE_COLUMNS = 'id,task_id,status,updated_at,assigned_to,attempt_id,phase,plan,plan_submitted_at,plan_by,blocker,result_summary,approval_required,reviewed_sha,workspace_ref,project_id,cloud_start_claimed_at,cloud_session_id,fix_of_request_id'

// Shared by approvePlan and sendFixesBack: the cloud checks (before any write), the compare-and-set approval, and the cloud
// start. `wrote`: the approval landed, so the caller should revalidate. Never throws past its caller's try/catch.
async function approveAndStart(
  supabase: ReturnType<typeof createAdminSupabaseClient>, row: ApprovableRow, builder: string,
  expectedStatus: string, expectedUpdatedAt: string, tool: string,
): Promise<{ result: ApprovePlanResult; wrote: boolean }> {
  const id = row.id
  const refuseWith = async (error: string, detail?: Record<string, unknown>): Promise<{ result: ApprovePlanResult; wrote: boolean }> => {
    await recordOwnerAudit(supabase, { tool, ok: false, error, request_id: id, detail })
    return { result: { ok: false, error }, wrote: false }
  }
  const cloud = builder === 'claude_cloud'
  // Invariant for EVERY approval path: a fix-round child (fix_of_request_id) is only ever built by claude_cloud, on the PARENT's repo.
  if (row.fix_of_request_id && !cloud) return refuseWith('A fix round can only be built with Claude (cloud)', { task_id: row.task_id, builder })
  let cloudRepo: string | null = null
  if (cloud) {
    // Before any write, so a refusal never spends the request's one attempt.
    const why = { task_id: row.task_id, builder, cloud }
    if (!cloudBuildReadyNow()) return refuseWith("Cloud builds aren't set up yet", why)
    let repoUrl: string | null | undefined
    if (row.fix_of_request_id) {
      // Never projects.repo_url: a fix round builds on the repo the reviewed commit lives in, even on a retry after that changed.
      const { data: parent, error: parentError } = await supabase.from('mc_requests').select('cloud_repo').eq('id', row.fix_of_request_id).maybeSingle()
      if (parentError) return refuseWith(`Lookup failed: ${parentError.message}`)
      if (!parent?.cloud_repo) return refuseWith('The first attempt has no recorded repo to fix on', why)
      repoUrl = parent.cloud_repo as string
    } else {
      const { data: project, error: projectError } = await supabase.from('projects').select('repo_url').eq('id', row.project_id).maybeSingle()
      if (projectError) return refuseWith(`Lookup failed: ${projectError.message}`)
      repoUrl = project?.repo_url as string | null | undefined
    }
    // The canonical repo is fixed on the row in the claim below; start and finishing use that, never projects.repo_url again.
    cloudRepo = approvedRepoNow(repoUrl)
    if (!cloudRepo) return refuseWith("This project's repo isn't on the cloud build allowlist", why)
  }

  const planned = planOwnerApprovePlan(row, builder, new Date(), cloudRepo)
  if (!planned.ok) return refuseWith(planned.reason, { task_id: row.task_id, builder, cloud })
  const applied = await applyOwnerAction(supabase, id, expectedStatus, expectedUpdatedAt, planned.updates, {
    tool, detail: { task_id: row.task_id, ...planned.detail },
  })
  if (!applied.ok) return { result: { ok: false, error: applied.error }, wrote: false }
  let startError: string | null = null
  let pending: string | undefined
  if (cloud) {
    // The start claim is already saved. An unclear failure leaves the row in_progress for recovery (piece 2).
    const started = await startCloudBuild(id, { supabase })
    await recordOwnerAudit(supabase, {
      tool: 'owner_cloud_start', ok: started.ok, error: started.ok ? undefined : started.error, request_id: id,
      detail: { task_id: row.task_id, cloud: true, outcome: started.ok ? 'started' : started.kind },
    })
    if (!started.ok && started.kind === 'blocked') startError = `Cloud build did not start: ${started.error}`
    else if (!started.ok) pending = CLOUD_START_PENDING
  }
  const result: ApprovePlanResult = startError ? { ok: false, error: startError } : pending ? { ok: true, pending } : { ok: true }
  return { result, wrote: true }
}

// Approve a Hermes plan from the task card: hands the row to the chosen builder, plan kept.
// Same compare-and-set as the /queue owner actions. Never throws.
export async function approvePlan(input: {
  id: string; projectId: string; expectedStatus: string; expectedUpdatedAt: string; builder: string
}): Promise<ApprovePlanResult> {
  const tool = 'owner_approve_plan'
  let id: string
  try {
    id = validateRequestId(input?.id)
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
  try {
    const supabase = createAdminSupabaseClient()
    const refuse = async (error: string, detail?: Record<string, unknown>): Promise<ApprovePlanResult> => {
      await recordOwnerAudit(supabase, { tool, ok: false, error, request_id: id, detail })
      return { ok: false, error }
    }
    if (!(await isOwner())) return refuse(NOT_AUTHORIZED.error)
    if (typeof input.expectedStatus !== 'string' || typeof input.expectedUpdatedAt !== 'string') return refuse('Missing expected version')

    const { data, error } = await supabase.from('mc_requests')
      .select(APPROVABLE_COLUMNS)
      .eq('id', id).maybeSingle()
    if (error) return refuse(`Lookup failed: ${error.message}`)
    if (!data) return refuse('Request not found')
    const row = data as unknown as ApprovableRow
    if (row.status !== input.expectedStatus || row.updated_at !== input.expectedUpdatedAt) return refuse(CONFLICT_MESSAGE)

    const { result, wrote } = await approveAndStart(supabase, row, input.builder, input.expectedStatus, input.expectedUpdatedAt, tool)
    if (wrote) {
      if (input.projectId) revalidatePath(`/projects/${input.projectId}`)
      revalidatePath('/queue')
    }
    return result
  } catch (err) {
    console.error(`[owner] ${tool} failed:`, err)
    return { ok: false, error: 'Action failed unexpectedly; refresh and try again.' }
  }
}

// `notice`: the caller reused an existing fix round, so the note it sent was NOT added to it (the card shows this).
export type SendFixesResult = { ok: true; requestId: string; pending?: string; notice?: string } | { ok: false; error: string }
const FIX_ROUND_UNCONFIRMED = 'Could not confirm whether the fix round was created. Refresh the page in a moment before trying again.'
const FIX_ROUND_NOTE_NOT_ADDED = 'A fix round for this build already existed, so it was used. The note you just sent was not added to it.'
const FIX_ROUND_NOTE_UNCONFIRMED = "An existing fix round was found, but this page could not confirm whether the note you just sent was included. Check the fix round's request text."
// How `finish` learned of the child: 'rpc' = this call's RPC returned the id; 'before' = found before the RPC ran (provably not ours);
// 'after' = found after an RPC error, no id or rejection (may be ours, response lost).
type ChildOrigin = 'rpc' | 'before' | 'after'
type ChildLookup = { state: 'found'; row: ApprovableRow } | { state: 'absent' } | { state: 'unreadable' }

// "Send fixes back" after a CodexQC FIX-FIRST cloud build (spec 2026-12-03): mc_start_fix_round closes the parent and creates
// the linked child in one transaction, then the child goes through the same approve-and-start path as any cloud plan. Cloud
// readiness and the repo allowlist are checked before the RPC, so the parent is never closed for a build that can't start.
// Never throws.
export async function sendFixesBack(input: { id: string; projectId: string; expectedUpdatedAt: string; note?: string }): Promise<SendFixesResult> {
  const tool = 'owner_fix_round'
  let id: string
  try {
    id = validateRequestId(input?.id)
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
  try {
    const supabase = createAdminSupabaseClient()
    const refuse = async (error: string): Promise<SendFixesResult> => {
      await recordOwnerAudit(supabase, { tool, ok: false, error, request_id: id })
      return { ok: false, error }
    }
    if (!(await isOwner())) return await refuse(NOT_AUTHORIZED.error)
    if (typeof input.expectedUpdatedAt !== 'string') return await refuse('Missing expected version')
    if (input.note != null && typeof input.note !== 'string') return await refuse('The note must be text')
    const note = (input.note ?? '').trim()
    if (note.length > 2000) return await refuse('The note is too long (2,000 characters at most)')

    const { data: parent, error: parentError } = await supabase.from('mc_requests')
      .select('id,status,updated_at,cloud_repo,cloud_qc,cloud_head_sha,task_id,fix_of_request_id,plan')
      .eq('id', id).maybeSingle()
    if (parentError) return await refuse(`Lookup failed: ${parentError.message}`)
    if (!parent) return await refuse('Request not found')
    // The fix round for this parent, if one exists (one per parent: unique index). A lookup error is "unreadable", never "absent".
    const findChild = async (): Promise<ChildLookup> => {
      const { data, error } = await supabase.from('mc_requests').select(APPROVABLE_COLUMNS).eq('fix_of_request_id', id).maybeSingle()
      if (error) return { state: 'unreadable' }
      return data ? { state: 'found', row: data as unknown as ApprovableRow } : { state: 'absent' }
    }

    // The ONE state-to-outcome mapping, used by every exit of `finish`. `submitted` returns null: the caller decides (start it, or say it did not start).
    // A caller that reused an existing round (`!created`) is told its note was not added to it.
    const noticeFor = (origin: ChildOrigin) => (!note || origin === 'rpc' ? {} : { notice: origin === 'before' ? FIX_ROUND_NOTE_NOT_ADDED : FIX_ROUND_NOTE_UNCONFIRMED })
    const outcomeFor = async (childId: string, now: { status: string; cloud_start_claimed_at?: string | null; cloud_session_id?: string | null }, origin: ChildOrigin): Promise<SendFixesResult | null> => {
      const status = now.status
      if (status === 'submitted') return null
      // in_progress with a claimed start and no session yet: the start is unconfirmed (recovery settles it), so say pending.
      if (status === 'in_progress') return { ok: true, requestId: childId, ...(now.cloud_start_claimed_at && !now.cloud_session_id ? { pending: CLOUD_START_PENDING } : {}), ...noticeFor(origin) }
      return await refuse(`A fix round already exists (status: ${status}). Refresh the page to see it.`)
    }

    // Everything after a child is known. `created`: this call's RPC returned the id, and only that caller writes the creation
    // audit. A reconciled hit (double click, second tab, lost response) writes it only when none exists, and never starts the build a second time.
    const finish = async (childId: string, known: ApprovableRow | null, origin: ChildOrigin): Promise<SendFixesResult> => {
      const created = origin === 'rpc'
      revalidatePath(`/projects/${input.projectId}`)
      revalidatePath('/queue')
      if (known) {
        const settled = await outcomeFor(childId, known, origin)
        if (settled) return settled
      }
      // Best effort, not a guarantee: normally one creation audit row per child. The caller whose RPC returned the id writes it; a reconciled
      // caller writes it only if it finds none. Concurrent reconcilers can both write (a duplicate), and a child approved separately after a
      // lost response may have none.
      // minimal: upgrade path for exactly-once is a unique index on the audit's child reference.
      const alreadyAudited = !created && (await supabase.from('mcp_audit_log').select('id').eq('tool', tool).eq('ok', true).eq('detail->>child', childId).limit(1).maybeSingle()).data
      if (created || !alreadyAudited) {
        // The retry's note is not recorded on a reconciled path: it was not applied to this child.
        await recordOwnerAudit(supabase, { tool, ok: true, request_id: id, detail: { parent: id, child: childId, ...(created ? { note: note.length } : { recorded_on_reconcile: true }) } })
      }
      const { data: child, error: childError } = known
        ? { data: known, error: null }
        : await supabase.from('mc_requests').select(APPROVABLE_COLUMNS).eq('id', childId).maybeSingle()
      if (childError || !child) {
        return { ok: false, error: `Fix round created but could not be read back (${childError?.message ?? 'not found'}). Refresh the page to see it.` }
      }
      const row = child as unknown as ApprovableRow
      const { result, wrote } = await approveAndStart(supabase, row, 'claude_cloud', 'submitted', row.updated_at, tool)
      if (!result.ok) {
        if (!wrote) {
          // Whoever we are, the start may have lost its compare-and-set to another caller: answer from the child's actual state.
          const { data: now, error: nowError } = await supabase.from('mc_requests').select('status,cloud_start_claimed_at,cloud_session_id').eq('id', childId).maybeSingle()
          if (nowError || !now) return { ok: false, error: FIX_ROUND_UNCONFIRMED }
          const settled = await outcomeFor(childId, now as { status: string; cloud_start_claimed_at?: string | null; cloud_session_id?: string | null }, origin)
          if (settled) return settled
        }
        // Not written: the child is still `submitted` and has an Approve button. Written: its one attempt is spent and it is not `submitted`.
        return { ok: false, error: wrote
          ? `Fix round created, but the cloud build was refused: ${result.error}. Its one attempt is closed, so close this request on the Queue page, then start a new request from the task.`
          : `Fix round created but did not start: ${result.error}. It is on the card; approve it with Claude (cloud) to retry.` }
      }
      return { ok: true, requestId: childId, ...(result.pending ? { pending: result.pending } : {}), ...noticeFor(origin) }
    }

    // A parent that already moved on (second click, second tab) may have a fix round: answer with that, not a refusal.
    if (parent.status !== 'awaiting_approval' || parent.updated_at !== input.expectedUpdatedAt) {
      const existing = await findChild()
      if (existing.state === 'unreadable') return await refuse(FIX_ROUND_UNCONFIRMED)
      if (existing.state === 'found') return await finish(existing.row.id, existing.row, 'before')
    }
    if (parent.updated_at !== input.expectedUpdatedAt) return await refuse(CONFLICT_MESSAGE)
    if (parent.status !== 'awaiting_approval' || (parent.cloud_qc as { verdict?: string } | null)?.verdict !== 'FIX-FIRST') {
      return await refuse('Only a cloud build that came back FIX-FIRST can be sent back for fixes')
    }
    if (parent.fix_of_request_id) return await refuse('A fix round gets no further round')
    if (!cloudBuildReadyNow()) return await refuse("Cloud builds aren't set up yet")
    if (!approvedRepoNow(parent.cloud_repo as string | null | undefined)) return await refuse("This build's repo isn't on the cloud build allowlist")

    // Refuse deterministic start failures before the parent is closed (same checks as startCloudBuild). The RPC's updated_at
    // compare-and-set makes this pre-check race-free: anything that changes the row after this read makes the RPC refuse.
    if (!parent.cloud_head_sha) return await refuse('This build has no reviewed commit to fix from')
    if ((parent.cloud_qc as { head_sha?: string } | null)?.head_sha !== parent.cloud_head_sha) return await refuse('The review does not match the reviewed commit of this build')
    if (!parent.task_id) return await refuse('This build has no task to attach the fix round to')
    // The child copies the parent's plan and planOwnerApprovePlan refuses a null one: never close a parent for a child that can't be approved.
    if (typeof parent.plan !== 'string' || parent.plan.trim() === '') return await refuse('This build has no plan to carry into a fix round')

    let rpcData: unknown = null
    let rpcError: { code?: string; message: string } | null = null
    try {
      const res = await supabase.rpc('mc_start_fix_round', { p_parent: id, p_expected_updated_at: input.expectedUpdatedAt, p_owner_note: note || null })
      rpcData = res.data
      rpcError = res.error as typeof rpcError
    } catch (err) {
      // A rejected call is a lost response: the write may have committed. Reconcile below.
      rpcError = { message: err instanceof Error ? err.message : String(err) }
    }
    if (typeof rpcData === 'string') return await finish(rpcData, null, 'rpc')

    // No clean "child created" answer: refusal, lost response or lost compare-and-set. Look for the child before saying anything.
    const code = rpcError?.code
    const existing = await findChild()
    if (existing.state === 'found') return await finish(existing.row.id, existing.row, 'after')
    if (existing.state === 'unreadable') return await refuse(FIX_ROUND_UNCONFIRMED)
    if (code === '23505') return await refuse('This build already has a fix round.')
    // A coded refusal rolled back: nothing was written, so its own message is accurate.
    if (rpcError && code) return await refuse(rpcError.message)
    const { data: now, error: nowError } = await supabase.from('mc_requests').select('status,updated_at').eq('id', id).maybeSingle()
    if (nowError || !now) return await refuse(FIX_ROUND_UNCONFIRMED)
    const unchanged = now.status === parent.status && now.updated_at === input.expectedUpdatedAt
    return await refuse(unchanged ? FIX_ROUND_UNCONFIRMED : CONFLICT_MESSAGE)
  } catch (err) {
    console.error(`[owner] ${tool} failed:`, err)
    return { ok: false, error: 'Action failed unexpectedly; refresh and try again.' }
  }
}

export type DraftPlanResult = { ok: true } | { ok: false; error: string }

// Owner clicks "Draft plan": the server reads the repo and writes a plan (actor mc-planner) with the same
// compare-and-set as mc_submit_plan. A machine plan can be redrafted; Hermes and human plans stay write-once.
// No Telegram ping: the owner is already on the page. Never throws.
export async function draftPlan(input: { id: string; projectId: string; expectedUpdatedAt: string }): Promise<DraftPlanResult> {
  const tool = 'owner_draft_plan'
  let id: string
  try {
    id = validateRequestId(input?.id)
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
  try {
    const supabase = createAdminSupabaseClient()
    const refuse = async (error: string): Promise<DraftPlanResult> => {
      await recordOwnerAudit(supabase, { tool, ok: false, error, request_id: id })
      return { ok: false, error }
    }
    if (!(await isOwner())) return refuse(NOT_AUTHORIZED.error)
    if (typeof input.expectedUpdatedAt !== 'string') return refuse('Missing expected version')

    const { data: row, error } = await supabase.from('mc_requests')
      .select('id,title,status,assigned_to,plan,plan_by,updated_at,request_text,project_id')
      .eq('id', id).maybeSingle()
    if (error) return refuse(`Lookup failed: ${error.message}`)
    if (!row) return refuse('Request not found')
    if (row.updated_at !== input.expectedUpdatedAt) return refuse(CONFLICT_MESSAGE)
    try {
      validatePlanPrecondition(row)
    } catch (err) {
      return refuse((err as Error).message)
    }

    const { data: project, error: projectError } = await supabase.from('projects').select('repo_url').eq('id', row.project_id).maybeSingle()
    if (projectError) return refuse(`Lookup failed: ${projectError.message}`)
    const repo = project?.repo_url ? repoSlug(project.repo_url as string) : null
    if (!repo) return refuse('This project has no GitHub repo')

    let drafted
    try {
      drafted = await draftPlanForRequest(
        { repo, title: row.title, requestText: row.request_text, projectId: row.project_id ?? undefined, signal: AbortSignal.timeout(240_000) },
        defaultPlanDraftDeps(supabase),
      )
    } catch (err) {
      return refuse(`Drafting failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!drafted.ok) return refuse(drafted.error)

    const written = await writePlan(supabase, { id, plan: drafted.plan, actor: MC_PLANNER_ACTOR, expectedUpdatedAt: row.updated_at })
    if (!written) return refuse(CONFLICT_MESSAGE)
    await recordOwnerAudit(supabase, {
      tool, ok: true, request_id: id,
      detail: { files_read: drafted.files_read, model: drafted.model, cost_usd: drafted.cost_usd },
    })
    if (input.projectId) revalidatePath(`/projects/${input.projectId}`)
    revalidatePath('/queue')
    return { ok: true }
  } catch (err) {
    console.error(`[owner] ${tool} failed:`, err)
    return { ok: false, error: 'Action failed unexpectedly; refresh and try again.' }
  }
}

export type RetryFinishResult = { ok: true; state: string; detail?: string } | { ok: false; error: string }

// Retry finish (spec § Where it runs, on demand): sets the finish marker if missing, then runs finishCloudBuild for this
// one request with its own 280 s deadline (the page sets maxDuration 300). Runs regardless of CLOUD_BUILD_ENABLED.
export async function retryCloudFinish(input: { id: string; projectId?: string }): Promise<RetryFinishResult> {
  const tool = 'owner_cloud_retry_finish'
  const startedAt = Date.now()
  let id: string
  try {
    id = validateRequestId(input?.id)
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
  try {
    const supabase = createAdminSupabaseClient()
    const refuse = async (error: string): Promise<RetryFinishResult> => {
      await recordOwnerAudit(supabase, { tool, ok: false, error, request_id: id, detail: { cloud: true } })
      return { ok: false, error }
    }
    if (!(await isOwner())) return refuse(NOT_AUTHORIZED.error)
    const { data: row, error } = await supabase.from('mc_requests').select('id,status,cloud_start_claimed_at').eq('id', id).maybeSingle()
    if (error) return refuse(`Lookup failed: ${error.message}`)
    if (!row) return refuse('Request not found')
    if (row.status !== 'in_progress' || !row.cloud_start_claimed_at) return refuse('Only a cloud build that is still in progress can be retried')

    const deps = defaultFinishDeps({ supabase })
    await setFinishMarker(supabase, id, deps.now())
    const res = await finishCloudBuild(id, { deadline: makeDeadline(startedAt), deps })
    const detail = res.state === 'finished' ? res.status : res.state === 'deferred' ? res.why : undefined
    await recordOwnerAudit(supabase, { tool, ok: true, request_id: id, detail: { cloud: true, state: res.state, result: detail ?? null } })
    if (input.projectId) revalidatePath(`/projects/${input.projectId}`)
    revalidatePath('/queue')
    return { ok: true, state: res.state, detail }
  } catch (err) {
    console.error(`[owner] ${tool} failed:`, err)
    return { ok: false, error: 'Action failed unexpectedly; refresh and try again.' }
  }
}

// With an empty diff and a PR URL as commitUrl, the PR's diff is fetched from GitHub.
async function ownerRunQc(taskId: string, projectId: string, diff: string, commitUrl: string | undefined, rerun: boolean): Promise<QcResult | typeof NOT_AUTHORIZED> {
  const tool = 'owner_run_qc'
  try {
    const supabase = createAdminSupabaseClient()
    if (!(await isOwner())) {
      await recordOwnerAudit(supabase, { tool, ok: false, error: NOT_AUTHORIZED.error, request_id: null, detail: { task_id: taskId, rerun } })
      return NOT_AUTHORIZED
    }
    let source = diff
    let reviewedSha: string | undefined
    if (!source.trim() && commitUrl && parsePrUrl(commitUrl)) {
      try {
        ({ diff: source, headSha: reviewedSha } = await fetchGitHubPrDiff(commitUrl))
      } catch (err) {
        const error = `Could not fetch the PR diff: ${err instanceof Error ? err.message : String(err)}`
        await recordOwnerAudit(supabase, { tool, ok: false, error, request_id: null, detail: { task_id: taskId, rerun } })
        return { error }
      }
    }
    const res = await (rerun ? rerunCodexQCCore : runCodexQCCore)(taskId, projectId, source, commitUrl, reviewedSha)
    const ran = 'model' in res
    await recordOwnerAudit(supabase, {
      tool, ok: ran, error: ran ? undefined : res.error, request_id: null,
      detail: { task_id: taskId, rerun, reviewed_sha: reviewedSha ?? null, model: ran ? res.model : null, verdict: ran ? res.verdict : null },
    })
    return res
  } catch (err) {
    console.error(`[owner] ${tool} failed:`, err)
    return { error: 'QC failed unexpectedly; refresh and try again.' }
  }
}

export async function runCodexQC(taskId: string, projectId: string, diff: string, commitUrl?: string) {
  return ownerRunQc(taskId, projectId, diff, commitUrl, false)
}

export async function rerunCodexQCOnSpec(taskId: string, projectId: string, diff: string, commitUrl?: string) {
  return ownerRunQc(taskId, projectId, diff, commitUrl, true)
}

export type RepoEntry = { name: string; type: 'file' | 'dir'; path: string; html_url: string }

export async function fetchRepoContents(
  repoUrl: string,
  path: string = ''
): Promise<{ entries?: RepoEntry[]; error?: string }> {
  if (!(await isOwner())) return NOT_AUTHORIZED
  const match = repoUrl.match(/github\.com\/([^/]+)\/([^/]+)/)
  if (!match) return { error: 'Invalid GitHub URL' }
  const [, owner, repo] = match
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${path}`
  const pat = process.env.GITHUB_PAT
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    ...(pat ? { Authorization: `token ${pat}` } : {}),
  }
  try {
    const res = await fetch(apiUrl, { headers, next: { revalidate: 60 } })
    if (!res.ok) return { error: `GitHub API error: ${res.status}` }
    const data = await res.json()
    if (!Array.isArray(data)) return { error: 'Unexpected response from GitHub' }
    const entries: RepoEntry[] = data
      .filter((e: { type: string }) => e.type === 'file' || e.type === 'dir')
      .map((e: { name: string; type: string; path: string; html_url: string }) => ({
        name: e.name,
        type: e.type as 'file' | 'dir',
        path: e.path,
        html_url: e.html_url,
      }))
      .sort((a: RepoEntry, b: RepoEntry) => {
        if (a.type === b.type) return a.name.localeCompare(b.name)
        return a.type === 'dir' ? -1 : 1
      })
    return { entries }
  } catch {
    return { error: 'Failed to fetch repo contents' }
  }
}

export async function updateAgentHandoff(
  handoffId: string,
  projectId: string,
  fields: { status?: string; outcome?: string; github_commit_url?: string }
) {
  if (!(await isOwner())) return NOT_AUTHORIZED
  const supabase = createAdminSupabaseClient()
  const update: Record<string, string | null> = {}
  if (fields.status !== undefined) update.status = fields.status
  if (fields.outcome !== undefined) update.outcome = fields.outcome
  if (fields.github_commit_url !== undefined) update.github_commit_url = fields.github_commit_url || null
  if (fields.status === 'done') update.completed_at = new Date().toISOString()
  const { error } = await supabase.from('agent_handoffs').update(update).eq('id', handoffId)
  if (error) return { error: error.message }
  revalidatePath(`/projects/${projectId}`)
  return { ok: true }
}

export async function markTaskDone(taskId: string, projectId: string) {
  if (!(await isOwner())) return NOT_AUTHORIZED
  const supabase = createAdminSupabaseClient()
  const { error } = await supabase.from('tasks').update({ status: 'done' }).eq('id', taskId)
  if (error) return { error: error.message }
  revalidatePath(`/projects/${projectId}`)
  return { ok: true }
}

export async function archiveProject(projectId: string) {
  if (!(await isOwner())) return NOT_AUTHORIZED
  const supabase = createAdminSupabaseClient()
  // Kill all pending/in-progress tasks so they don't linger
  await supabase
    .from('tasks')
    .update({ status: 'killed' })
    .eq('project_id', projectId)
    .in('status', ['pending', 'in_progress', 'review'])
  // Mark any open handoffs as done
  await supabase
    .from('agent_handoffs')
    .update({ status: 'done', completed_at: new Date().toISOString() })
    .eq('project_id', projectId)
    .eq('status', 'in_progress')
  const { error } = await supabase
    .from('projects')
    .update({ stage: 'kill', status: 'Archived.' })
    .eq('id', projectId)
  if (error) return { error: error.message }
  revalidatePath(`/projects/${projectId}`)
  revalidatePath('/')
  return { ok: true }
}

export async function generateSuggestions(projectId: string) {
  if (!(await isOwner())) return { ...NOT_AUTHORIZED, suggestions: null }
  const supabase = createAdminSupabaseClient()
  const { data: project } = await supabase.from('projects')
    .select('id, name, stage, status, next_action, blockers, description').eq('id', projectId).single()
  if (!project) return { error: 'Project not found', suggestions: null }
  // project.id (from the DB, not the caller) is safe inside the or() filter.
  const { data: recentDumps } = await supabase.from('brain_dumps')
    .select('raw_text, classified_type, ab_verdict, ab_reasoning').or(`project_id.eq.${project.id},is_global.eq.true`)
    .order('created_at', { ascending: false }).limit(5)
  const prompt = `Project: ${project.name}\nStage: ${project.stage}\nStatus: ${project.status ?? 'none'}\nNext action: ${project.next_action ?? 'none'}\nBlockers: ${project.blockers ?? 'none'}\n\nRecent brain dumps:\n${(recentDumps ?? []).map(d => `- [${d.classified_type ?? 'unclassified'}${effectiveVerdict(d) !== 'none' ? `, AB: ${abVerdictText(d)}` : ''}] ${d.raw_text}`).join('\n')}\n\nGive 3 concrete, actionable suggestions for what the operator should tackle next on this project. Be specific. No fluff.`
  let result: { text: string; model: string; cost_usd: number }
  try {
    result = await routeTask({ prompt, complexity_tier: 2, purpose: 'project_suggestions', project_id: projectId, supabase })
  } catch (err) {
    return { error: `Model call failed: ${err instanceof Error ? err.message : String(err)}`, suggestions: null }
  }
  await supabase.from('projects').update({ lead_suggestions: result.text, suggestions_updated_at: new Date().toISOString() }).eq('id', projectId)
  revalidatePath(`/projects/${projectId}`)
  return { suggestions: result.text, error: null }
}

export async function sendChatMessage(projectId: string, text: string, focusedContext?: string) {
  if (!(await isOwner())) return NOT_AUTHORIZED
  const supabase = createAdminSupabaseClient()
  const { data: project } = await supabase.from('projects')
    .select('name, stage, status, next_action, blockers, description').eq('id', projectId).single()
  if (!project) return { error: 'Project not found' }
  await supabase.from('project_chats').insert({ project_id: projectId, role: 'user', content: text, model: null })
  const system = `You are an AI assistant helping an operator manage and grow a portfolio project. Be concise, direct, and actionable. The project context is:\n\nProject: ${project.name}\nStage: ${project.stage}\nStatus: ${project.status ?? 'none'}\nNext action: ${project.next_action ?? 'none'}\nBlockers: ${project.blockers ?? 'none'}${focusedContext ? `\n\nOperator's current focus:\n${focusedContext}` : ''}`
  let result: { text: string; model: string; cost_usd: number }
  try {
    result = await routeTask({ prompt: text, system, complexity_tier: 2, purpose: 'project_chat', project_id: projectId, supabase })
  } catch (err) {
    return { error: `Model call failed: ${err instanceof Error ? err.message : String(err)}` }
  }
  await supabase.from('project_chats').insert({ project_id: projectId, role: 'assistant', content: result.text, model: result.model })
  revalidatePath(`/projects/${projectId}`)
  return { reply: result.text }
}

export async function createProjectBrainDump(
  projectId: string,
  rawText: string
): Promise<{ id?: string; error?: string }> {
  if (!(await isOwner())) return NOT_AUTHORIZED
  const supabase = createAdminSupabaseClient()
  const { data, error } = await supabase
    .from('brain_dumps')
    .insert({
      project_id: projectId,
      raw_text: rawText,
      status: 'inbox',
      classified_type: null,
    })
    .select('id')
    .single()
  if (error) return { error: error.message }

  const dumpId = data.id
  await classifyBrainDump(dumpId, rawText, supabase).catch(console.error)
  await runAdvisoryBoard(dumpId, projectId).catch(console.error)
  await captureToVault({
    type: 'brain_dump_mirror',
    title: rawText.slice(0, 120),
    content: rawText,
    project_id: projectId,
    source_table: 'brain_dumps',
    source_id: dumpId,
    capture_source: 'brain_dump',
    tags: ['inbox'],
  })
  revalidatePath(`/projects/${projectId}`)
  return { id: dumpId }
}
