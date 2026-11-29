import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminSupabaseClient } from '@/lib/supabase'
import { routeTask } from '@/lib/models/router'
import { revalidatePath } from 'next/cache'
import { parseVerdict, qcStatusFor, type QcVerdict } from '@/lib/qc-verdict'

// Unguarded QC core: no 'use server', so it is never a public endpoint. Callers authorize first:
// the owner-gated wrappers in app/(app)/projects/[id]/actions.ts, or mc_complete_task (MCP key).
// Reviewer prompt ported from the CodexQC skill (codex-qc.mjs). Spec: specs/2026-11-08-mc-dashboard-step2-plans-and-qc.md

export const QC_MODEL = 'gpt-6.1-sol'
export const QC_FALLBACK_MODEL = 'gpt-5.5'
export const MAX_DIFF_CHARS = 300_000
const MAX_REPORT_TOKENS = 9000
// Longer than the 300s maxDuration, so a run killed mid-review frees the task on its own.
const QC_LEASE_MS = 6 * 60_000

export const REVIEWER_PROMPT = `You are an independent senior staff software engineer performing a SECOND-OPINION quality-control review for an AI-native business operator who builds every project as a clean, transferable, SELLABLE asset (default exit: acquisition / Flippa / Empire Flippers).

You are NOT the author of this code and you do NOT edit it. Your sole job is to OBSERVE AND REPORT. A separate engineer (Claude Code) will make any fixes. Be direct, specific, and honest — the operator values "this won't work because X" over encouragement. No padding.

Review through these lenses (the operator's four kill criteria + craft):
1. FUNCTIONALITY — bugs, logic errors, broken edge cases, race conditions, incorrect async, missing error handling, security holes (secret leakage, injection, authz gaps).
2. EFFICIENCY — wasteful queries/renders, N+1s, unnecessary API/model calls, cost leaks (especially LLM token waste), blocking work.
3. SCALABILITY — statefulness that breaks horizontally, missing rate limits, schema/index problems, anything that won't survive growth.
4. SELLABILITY / TRANSFERABILITY — founder-dependent magic, undocumented coupling, poor separation of concerns, things that would scare a technical acquirer.

For EVERY issue give: file:line (best effort) · severity · what's wrong · why it matters · suggested direction (do NOT write the full fix — that's Claude's job; point the way).

Output STRICT markdown in this shape:

# Codex QC Review — <verdict>
**Verdict:** SHIP ✅  |  FIX-FIRST ⚠️  |  RECONSIDER ⛔  (pick one)
**One-line summary:** ...

## 🔴 Blocking (must fix before merge/ship)
## 🟠 Should-fix (important, not blocking)
## 🟡 Nits (polish / style)
## 🏗️ Architecture & sellability notes
## ✅ What's solid (brief — genuine strengths only)

If a section has no items, write "_None._". Reference real file paths/lines from the provided material. Do not invent issues to fill space.`

export { parseVerdict, qcStatusFor, type QcVerdict } from '@/lib/qc-verdict'

function isModelUnavailable(err: unknown): boolean {
  const e = err as { status?: number; code?: string; message?: string }
  return e?.status === 404 || e?.code === 'model_not_found'
    || /model.*(does not exist|not found|not available|do not have access)/i.test(e?.message ?? '')
}

const CANCELLED = 'The review was cancelled.'

// `transient`: the failure was infrastructure (a database error, a provider 429/5xx or connection failure), not an answer
// about the change. Only the cloud finisher reads it (it defers instead of ending the build); other callers show the error.
export type QcResult =
  | { status: 'passed' | 'issues_found' | 'loop_detected'; notes: string; model: string; verdict: QcVerdict | null; error?: undefined }
  | { error: string; transient?: boolean }

// A provider failure that says nothing about the change. Our own abort (a timeout) is checked before this and is not one.
function isTransientProviderError(err: unknown): boolean {
  const e = err as { status?: unknown; name?: unknown; message?: unknown } | null
  const s = typeof e?.status === 'number' ? e.status : null
  if (s !== null) return s === 429 || s >= 500
  return /connection|ECONNRESET|ETIMEDOUT|fetch failed|socket/i.test(`${String(e?.name ?? '')} ${String(e?.message ?? '')}`)
}

type QcOpts = { rerun: boolean; reviewedSha?: string; signal?: AbortSignal; cloud?: boolean }

// reviewedSha: the immutable head the diff was taken at (PR reviews), recorded in the report.
async function runQc(taskId: string, projectId: string, diff: string, commitUrl: string | undefined, o: QcOpts): Promise<QcResult> {
  const { signal } = o
  if (signal?.aborted) return { error: CANCELLED }
  if (!diff.trim()) return { error: 'The diff is empty; nothing to review.' }
  if (diff.length > MAX_DIFF_CHARS) {
    return { error: `The diff is ${diff.length.toLocaleString()} characters, over the ${MAX_DIFF_CHARS.toLocaleString()} limit. Review it with /CodexQC locally or split the PR.` }
  }
  const supabase = createAdminSupabaseClient()
  const { data: task, error: taskError } = await supabase.from('tasks').select('title, generated_spec, codex_qc_status').eq('id', taskId).maybeSingle()
  if (taskError) return { error: `Task lookup failed: ${taskError.message}`, transient: true }
  if (!task) return { error: 'Task not found' }

  // Claim the task: refused while another run holds an unexpired lease.
  const runId = crypto.randomUUID()
  const leaseCutoff = new Date(Date.now() - QC_LEASE_MS).toISOString()
  const { data: claimed, error: claimError } = await supabase.from('tasks')
    .update({ codex_qc_run_id: runId, codex_qc_run_started_at: new Date().toISOString() })
    .eq('id', taskId).or(`codex_qc_run_started_at.is.null,codex_qc_run_started_at.lt.${leaseCutoff}`)
    .select('id').maybeSingle()
  if (claimError) return { error: `Could not start the review: ${claimError.message}`, transient: true }
  if (!claimed) return { error: 'A QC review is already running for this task. Wait for it to finish, then re-run.' }

  try {
    return await reviewAndRecord(supabase, task, runId, taskId, projectId, diff, commitUrl, o)
  } finally {
    await supabase.from('tasks').update({ codex_qc_run_started_at: null }).eq('id', taskId).eq('codex_qc_run_id', runId)
  }
}

async function reviewAndRecord(
  supabase: ReturnType<typeof createAdminSupabaseClient>, task: { generated_spec: string | null; codex_qc_status: string | null },
  runId: string, taskId: string, projectId: string, diff: string, commitUrl: string | undefined, o: QcOpts,
): Promise<QcResult> {
  const { rerun, reviewedSha, signal, cloud = false } = o
  const prompt = `Original spec:\n${task.generated_spec ?? '(no spec recorded)'}\n\nChange under review: ${commitUrl ?? 'not provided'}\n\nGit diff:\n${diff}`
  const call = (model: string) => routeTask({
    prompt, system: REVIEWER_PROMPT, complexity_tier: 4, model, no_fallback: true, max_tokens: MAX_REPORT_TOKENS,
    purpose: rerun ? 'codex_qc_rerun' : 'codex_qc', project_id: projectId, task_id: taskId, supabase, signal,
  })
  let result: Awaited<ReturnType<typeof routeTask>>
  try {
    try {
      result = await call(QC_MODEL)
    } catch (err) {
      if (!isModelUnavailable(err)) throw err
      result = await call(QC_FALLBACK_MODEL)
    }
  } catch (err) {
    if (signal?.aborted) return { error: CANCELLED }
    return { error: err instanceof Error ? err.message : 'QC model call failed', transient: isTransientProviderError(err) }
  }

  // A cancelled run (the caller timed out) must not publish anything: no verdict, no status, no board, no revalidate.
  if (signal?.aborted) return { error: CANCELLED }

  // A report cut off at the token cap can carry a SHIP header without its findings: never record it.
  if (result.finish_reason && result.finish_reason !== 'stop') {
    return { error: `The review was incomplete (finish_reason: ${result.finish_reason}); nothing was recorded. Re-run, or review a smaller diff.` }
  }

  const verdict = parseVerdict(result.text)
  const status = qcStatusFor(result.text)
  const finalStatus = rerun && task.codex_qc_status === 'issues_found' && status === 'issues_found' ? 'loop_detected' : status
  const notes = `_Reviewed by ${result.model}${reviewedSha ? ` at ${reviewedSha.slice(0, 7)}` : ''}_\n\n${result.text}`
  // Cloud mode records the verdict but never completes the task: the task stays in review whatever the verdict, and the
  // completion half (completePassedTask) runs only when the cloud request reaches its approval state (lib/cloud-build.ts).
  const { data: saved, error: saveError } = await supabase.from('tasks').update({
    codex_qc_status: finalStatus,
    codex_qc_notes: notes,
    status: !cloud && finalStatus === 'passed' ? 'done' : 'review',
  }).eq('id', taskId).eq('codex_qc_run_id', runId).select('id').maybeSingle()
  if (saveError || !saved) {
    return { error: `The review finished (${verdict ?? 'no verdict'}) but saving it failed: ${saveError?.message ?? 'a newer review took over this task'}. Nothing else changed.`, transient: true }
  }
  if (!cloud && finalStatus === 'passed') await completePassedTask(supabase, { taskId, projectId, commitUrl })
  revalidatePath(`/projects/${projectId}`)
  return { status: finalStatus, notes, model: result.model, verdict }
}

// The completion half of a passing review: the task is done, its handoff closed, and the project's ship board runs.
// Local QC calls it right after its verdict write (which already set the task done in the same guarded update).
// The cloud finisher calls it with `fromReview` once the request's awaiting_approval + SHIP outcome is saved: the handoff
// is closed first (idempotent), then the task write is a one-time review -> done transition on a task whose recorded
// verdict passed, and only the call that made that transition goes on to the board, so a replay never runs it twice.
// `boardSignal: null` skips the board (no time left for it). A board failure never fails the completion.
export async function completePassedTask(
  supabase: SupabaseClient,
  a: { taskId: string; projectId: string; commitUrl?: string; fromReview?: boolean; boardSignal?: AbortSignal | null },
): Promise<{ completed: boolean }> {
  const closeHandoff = () => supabase.from('agent_handoffs')
    .update({ status: 'done', github_commit_url: a.commitUrl, completed_at: new Date().toISOString() }).eq('task_id', a.taskId)
  if (a.fromReview) {
    // The handoff first: it is idempotent, so an error throws (the caller defers and replays) and a replay repeats it safely.
    if (a.commitUrl) {
      const { error: hErr } = await closeHandoff()
      if (hErr) throw new Error(`Could not close the handoff: ${hErr.message}`)
    }
    const { data, error } = await supabase.from('tasks').update({ status: 'done' })
      .eq('id', a.taskId).eq('status', 'review').eq('codex_qc_status', 'passed').select('id').maybeSingle()
    if (error) throw new Error(`Could not complete the task: ${error.message}`)
    if (!data) return { completed: false } // already done by an earlier run, or changed by hand: nothing else to do
  } else if (a.commitUrl) {
    await closeHandoff()
  }
  if (!a.fromReview) {
    await runProjectShipAdvisoryBoard(a.projectId)
  } else if (!a.boardSignal) {
    console.error('[codex-qc] ship board skipped: no time left in this run')
  } else {
    // minimal: a board skipped for time (or lost to a crash after the transition) is not retried; it is advisory and runs
    // again when the next task of the project completes. Upgrade path: a board-pending flag on projects.
    try {
      const board = await runProjectShipAdvisoryBoard(a.projectId, { supabase, signal: a.boardSignal })
      if ('error' in board && board.error) console.error('[codex-qc] ship board failed:', String(board.error).slice(0, 200))
    } catch (err) {
      console.error('[codex-qc] ship board failed:', err instanceof Error ? err.message.slice(0, 200) : 'error')
    }
  }
  return { completed: true }
}

// `signal` (optional): abort cancels the provider call; an aborted run writes nothing but still releases its own lease.
// `cloud` (optional): record the verdict on the task but leave the task in review (see completePassedTask).
export function runCodexQCCore(taskId: string, projectId: string, diff: string, commitUrl?: string, reviewedSha?: string, signal?: AbortSignal, cloud?: boolean) {
  return runQc(taskId, projectId, diff, commitUrl, { rerun: false, reviewedSha, signal, cloud })
}

// Re-run keeps loop detection: issues_found twice in a row becomes loop_detected.
export function rerunCodexQCCore(taskId: string, projectId: string, diff: string, commitUrl?: string, reviewedSha?: string) {
  return runQc(taskId, projectId, diff, commitUrl, { rerun: true, reviewedSha })
}

// `o` (optional, the cloud finisher only): a bounded client and a signal that cancels the board's model call.
export async function runProjectShipAdvisoryBoard(projectId: string, o: { supabase?: SupabaseClient; signal?: AbortSignal } = {}) {
  const supabase = o.supabase ?? createAdminSupabaseClient()

  // Only run if all tasks are done — bail fast for intermediate completions
  const { count } = await supabase
    .from('tasks')
    .select('id', { count: 'exact', head: true })
    .eq('project_id', projectId)
    .not('status', 'in', '("done","killed")')
  if ((count ?? 1) > 0) return { skipped: true }

  const { data: project } = await supabase
    .from('projects')
    .select('name, stage, status, next_action, blockers, description')
    .eq('id', projectId)
    .single()
  if (!project) return { error: 'Project not found' }

  const { data: tasks } = await supabase
    .from('tasks')
    .select('title, generated_spec, codex_qc_notes, codex_qc_status')
    .eq('project_id', projectId)
    .eq('status', 'done')

  const taskSummary = (tasks ?? [])
    .map(t => `- ${t.title}${t.codex_qc_notes ? ` (QC: ${t.codex_qc_notes})` : ''}`)
    .join('\n')

  const system = `You are the Advisory Board for a solo AI-native holdco operator. Evaluate whether this project is ready to ship — meaning it is complete, stable, and worth launching publicly. Give an honest verdict.

Apply four kill criteria: Functionality (solves a real problem?), Efficiency (right solution?), Scalability (grows without proportional work?), Time-to-revenue (realistic return timeline?).

Respond ONLY with valid JSON:
{"verdict": "keep" | "kill", "reasoning": "Full argument. If keep: what makes it ship-ready and what to watch after launch. If kill: why it should not ship."}`

  const prompt = `Project: ${project.name} (Stage: ${project.stage})
Status: ${project.status ?? 'none'}
Description: ${project.description ?? 'none'}
Next action: ${project.next_action ?? 'none'}
Blockers: ${project.blockers ?? 'none'}

All build tasks completed:
${taskSummary || '(no tasks recorded)'}

All tasks are done. Is this project ready to ship?`

  let result: Awaited<ReturnType<typeof routeTask>>
  try {
    result = await routeTask({
      prompt, system, complexity_tier: 2, purpose: 'ship_advisory_board',
      project_id: projectId, supabase, signal: o.signal,
    })
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Ship advisory board model call failed' }
  }

  let verdict: 'keep' | 'kill' = 'keep'
  let reasoning = ''
  try {
    const cleaned = result.text.replace(/^```[a-z]*\n?/m, '').replace(/```$/m, '').trim()
    const parsed = JSON.parse(cleaned)
    verdict = (['keep', 'kill'] as const).includes(parsed.verdict) ? parsed.verdict : 'keep'
    reasoning = parsed.reasoning ?? ''
  } catch { reasoning = result.text }

  await supabase.from('projects').update({ ship_ab_verdict: verdict, ship_ab_reasoning: reasoning }).eq('id', projectId)
  revalidatePath(`/projects/${projectId}`)
  revalidatePath('/')
  return { verdict, reasoning }
}
