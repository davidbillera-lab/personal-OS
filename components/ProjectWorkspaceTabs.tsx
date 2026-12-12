'use client'

import { createContext, useContext, useState, useTransition, useEffect, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import {
  runAdvisoryBoard,
  overrideAbToKeep,
  generateSpec,
  approveSpec,
  runCodexQC,
  rerunCodexQCOnSpec,
  updateAgentHandoff,
  markTaskDone,
  generateSuggestions,
  createProjectBrainDump,
  fetchRepoContents,
  archiveProject,
  sendTaskToAgent,
  approvePlan,
  sendFixesBack,
  draftPlan,
  retryCloudFinish,
  type RepoEntry,
} from '@/app/(app)/projects/[id]/actions'
import {
  FINISHED_STATUSES,
  ROUTE_LABELS,
  TASK_ROUTES,
  firstPrUrl,
  requestStatusLine,
  type LinkedRequest,
  type TaskRoute,
} from '@/lib/task-request'
import { cloudCardView, fixRoundNote } from '@/lib/cloud-card'
import type { OrphanRequest } from '@/lib/cloud-card-data'
import { qcReportMeta, type QcVerdict } from '@/lib/qc-verdict'
import { canOverride, effectiveVerdict, overrideInfo } from '@/lib/ab-verdict'
import { ProjectChat } from '@/components/ProjectChat'
import { ProjectGraph } from '@/components/ProjectGraph'
import type {
  Project,
  BrainDump,
  Task,
  ProjectChat as ProjectChatType,
  AgentHandoff,
  ProjectHealth,
  HealthStatus,
  CodexQcStatus,
  KillCriteriaCheck,
} from '@/lib/types'

// ─── Constants ────────────────────────────────────────────────────────────────

const HEALTH_DOT: Record<HealthStatus, string> = {
  ok:      'bg-green-400',
  warn:    'bg-yellow-400',
  error:   'bg-red-400',
  unknown: 'bg-gray-500',
}

const HANDOFF_STATUS_COLOR: Record<string, string> = {
  in_progress: 'text-yellow-400',
  done:        'text-green-400',
  failed:      'text-red-400',
  review:      'text-blue-400',
}

const dumpTypeColors: Record<string, string> = {
  idea:           'bg-blue-900/40 text-blue-300',
  task:           'bg-yellow-900/40 text-yellow-300',
  bug:            'bg-red-900/40 text-red-300',
  decision:       'bg-purple-900/40 text-purple-300',
  kill_candidate: 'bg-orange-900/40 text-orange-300',
  unclassified:   'bg-gray-800 text-gray-400',
}

const QC_STATUS_COLOR: Record<CodexQcStatus, string> = {
  pending:       'bg-gray-700 text-gray-300',
  passed:        'bg-green-900/40 text-green-300',
  issues_found:  'bg-red-900/40 text-red-300',
  loop_detected: 'bg-orange-900/40 text-orange-300',
}

// ─── Types ────────────────────────────────────────────────────────────────────

type ActiveStage = 'dumps' | 'spec_review' | 'in_flight' | 'done' | 'mission_brief' | 'handoff_log' | 'knowledge_graph' | 'kill_criteria'

interface Props {
  project: Project
  brainDumps: BrainDump[]
  tasks: Task[]
  doneTasks: Task[]
  initialChats: ProjectChatType[]
  claudeMd: string
  decisionsMd: string
  handoffs: AgentHandoff[]
  health: ProjectHealth | null
  killCriteriaChecks: KillCriteriaCheck[]
  linkedRequests: Record<string, LinkedRequest>
  // Open requests with no task (voice, Rio, agents); shown on In Flight.
  orphanRequests?: OrphanRequest[]
  // Finished task-less requests that ran a cloud build; shown on Done so their PR stays reachable.
  finishedOrphanRequests?: OrphanRequest[]
  // Computed server-side from env; the client only ever sees this boolean.
  cloudReady: boolean
  // Set when linked-request or cost reads failed or may be incomplete; shown instead of silently empty cards.
  cloudNote?: string | null
}

const CloudReadyContext = createContext(false)

// ─── Helpers ──────────────────────────────────────────────────────────────────

function timeSince(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

// ─── QCStatusBadge ────────────────────────────────────────────────────────────

function QCStatusBadge({ status }: { status: CodexQcStatus }) {
  return (
    <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${QC_STATUS_COLOR[status]}`}>
      QC: {status.replace(/_/g, ' ')}
    </span>
  )
}

const VERDICT_COLOR: Record<QcVerdict, string> = {
  'SHIP':       'bg-green-900/40 text-green-300',
  'FIX-FIRST':  'bg-orange-900/40 text-orange-300',
  'RECONSIDER': 'bg-red-900/40 text-red-300',
}

function QcReport({ notes }: { notes: string }) {
  const { verdict, model } = qcReportMeta(notes)
  return (
    <details>
      <summary className="cursor-pointer flex items-center gap-2 text-[11px] text-gray-300">
        {verdict && <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${VERDICT_COLOR[verdict]}`}>{verdict}</span>}
        QC report{model ? ` · ${model}` : ''}
      </summary>
      <pre className="mt-1 max-h-96 overflow-y-auto rounded border border-white/10 bg-black/30 p-2 text-[11px] text-gray-300 whitespace-pre-wrap leading-relaxed">
        {notes}
      </pre>
    </details>
  )
}

const QC_BLURB = 'Independent review of the finished build. It reports findings and does not build or change anything.'

// Reviews the agent's PR diff on the server; nothing to paste. A re-run keeps loop detection.
function PrCodexQC({ taskId, projectId, prUrl, qcStatus }: { taskId: string; projectId: string; prUrl: string; qcStatus?: CodexQcStatus | null }) {
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const isRerun = !!qcStatus && qcStatus !== 'pending'

  function handleRun() {
    setError(null)
    startTransition(async () => {
      const res = isRerun
        ? await rerunCodexQCOnSpec(taskId, projectId, '', prUrl)
        : await runCodexQC(taskId, projectId, '', prUrl)
      if (res.error || !('status' in res)) setError(res.error ?? 'QC failed')
    })
  }

  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-2">
      <p className="text-[11px] text-gray-400">{QC_BLURB}</p>
      <button
        onClick={handleRun}
        disabled={isPending || qcStatus === 'loop_detected'}
        className="self-start rounded bg-white/10 px-3 py-1 text-[11px] text-white hover:bg-white/20 disabled:opacity-40"
      >
        {isPending ? 'Reviewing… (up to 2 min)' : isRerun ? 'Re-run Codex QC on the PR' : 'Run Codex QC on the PR'}
      </button>
      {qcStatus === 'loop_detected' && <p className="text-[11px] text-orange-300">Loop detected: QC failed twice. Fix it by hand or re-send.</p>}
      {error && <p role="alert" className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{error}</p>}
    </div>
  )
}

// ─── CodexQCForm inline component ────────────────────────────────────────────

function CodexQCForm({ taskId, projectId, currentQcStatus }: { taskId: string; projectId: string; currentQcStatus?: CodexQcStatus }) {
  const [diff, setDiff] = useState('')
  const [commitUrl, setCommitUrl] = useState('')
  const [isPending, startTransition] = useTransition()
  const [result, setResult] = useState<{ status: string; notes: string } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const isRerun = currentQcStatus === 'issues_found'

  function handleRun() {
    if (!diff.trim() || isPending) return
    setError(null)
    setResult(null)
    startTransition(async () => {
      const res = isRerun
        ? await rerunCodexQCOnSpec(taskId, projectId, diff, commitUrl || undefined)
        : await runCodexQC(taskId, projectId, diff, commitUrl || undefined)
      if (res.error || !('status' in res)) {
        setError(res.error ?? 'QC failed')
      } else {
        setResult({ status: res.status ?? '', notes: res.notes ?? '' })
      }
    })
  }

  const statusColor = result?.status === 'passed'
    ? 'text-green-400'
    : result?.status === 'loop_detected'
    ? 'text-orange-400'
    : 'text-red-400'

  const statusLabel = result?.status === 'passed'
    ? 'Passed'
    : result?.status === 'loop_detected'
    ? 'Loop Detected'
    : 'Issues Found'

  return (
    <div className="flex flex-col gap-2 mt-2 border-t border-white/10 pt-2">
      <p className="text-[10px] text-gray-500 uppercase tracking-wide">
        {isRerun ? 'Re-run Codex QC' : 'Codex QC'}
      </p>
      <p className="text-[11px] text-gray-400">{QC_BLURB}</p>
      <textarea
        value={diff}
        onChange={e => setDiff(e.target.value)}
        disabled={isPending}
        placeholder="Paste git diff here…"
        rows={4}
        className="resize-none rounded border border-white/10 bg-white/5 px-2 py-1.5 text-[11px] text-gray-200 placeholder:text-gray-600 focus:outline-none focus:ring-1 focus:ring-white/20 disabled:opacity-50"
      />
      <input
        type="text"
        value={commitUrl}
        onChange={e => setCommitUrl(e.target.value)}
        disabled={isPending}
        placeholder="Commit URL (optional)"
        className="rounded border border-white/10 bg-white/5 px-2 py-1.5 text-[11px] text-gray-200 placeholder:text-gray-600 focus:outline-none focus:ring-1 focus:ring-white/20 disabled:opacity-50"
      />
      <button
        onClick={handleRun}
        disabled={isPending || !diff.trim()}
        className="self-start rounded bg-white/10 px-3 py-1 text-[11px] text-white hover:bg-white/20 disabled:opacity-40"
      >
        {isPending ? 'Running…' : isRerun ? 'Re-run Codex QC' : 'Run Codex QC'}
      </button>
      {error && (
        <p className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{error}</p>
      )}
      {result && (
        <div className="rounded border border-white/10 bg-white/5 px-2 py-1.5 text-[11px] text-gray-300">
          <span className={`font-medium mr-1 ${statusColor}`}>{statusLabel}</span>
          {result.notes}
        </div>
      )}
    </div>
  )
}

// ─── AgentHandoffPanel ────────────────────────────────────────────────────────

const HANDOFF_STATUS_LABELS: Record<string, string> = {
  in_progress: 'In Progress',
  done:        'Done',
  failed:      'Failed',
  review:      'Review',
}

function AgentHandoffPanel({ handoffs, projectId }: { handoffs: AgentHandoff[]; projectId: string }) {
  const [selectedId, setSelectedId] = useState<string | null>(handoffs[0]?.id ?? null)
  const [outcome, setOutcome] = useState('')
  const [commitUrl, setCommitUrl] = useState('')
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  const selected = handoffs.find(h => h.id === selectedId) ?? null

  function select(h: AgentHandoff) {
    setSelectedId(h.id)
    setOutcome(h.outcome ?? '')
    setCommitUrl(h.github_commit_url ?? '')
    setError(null)
    setSaved(false)
  }

  function handleSave() {
    if (!selected || isPending) return
    setError(null)
    setSaved(false)
    startTransition(async () => {
      const res = await updateAgentHandoff(selected.id, projectId, {
        outcome: outcome || undefined,
        github_commit_url: commitUrl || undefined,
      })
      if (res.error) setError(res.error)
      else setSaved(true)
    })
  }

  function handleStatus(status: string) {
    if (!selected || isPending) return
    setError(null)
    startTransition(async () => {
      const res = await updateAgentHandoff(selected.id, projectId, { status })
      if (res.error) setError(res.error)
    })
  }

  if (handoffs.length === 0) {
    return (
      <p className="text-sm text-gray-500 py-12 text-center">No agent sessions yet for this project.</p>
    )
  }

  return (
    <div className="flex gap-3 min-h-0">
      {/* Left: handoff list */}
      <div className="w-44 shrink-0 flex flex-col gap-1.5 overflow-y-auto">
        {handoffs.map(h => (
          <button
            key={h.id}
            onClick={() => select(h)}
            className={`text-left rounded-lg border px-2.5 py-2 flex flex-col gap-0.5 transition-colors ${
              h.id === selectedId
                ? 'border-white/30 bg-white/10'
                : 'border-white/10 bg-white/5 hover:bg-white/8'
            }`}
          >
            <span className={`text-[11px] font-medium ${HANDOFF_STATUS_COLOR[h.status] ?? 'text-gray-400'}`}>
              {h.agent_name}
            </span>
            <span className="text-[10px] text-gray-500">{HANDOFF_STATUS_LABELS[h.status] ?? h.status}</span>
            <span className="text-[10px] text-gray-600">{timeSince(h.started_at)}</span>
          </button>
        ))}
      </div>

      {/* Right: detail pane */}
      {selected && (
        <div className="flex-1 flex flex-col gap-3 rounded-lg border border-white/10 bg-white/5 p-3">
          {/* Header */}
          <div className="flex items-start gap-2 flex-wrap">
            <div className="flex flex-col gap-0.5 flex-1">
              <span className={`text-sm font-semibold ${HANDOFF_STATUS_COLOR[selected.status] ?? 'text-gray-400'}`}>
                {selected.agent_name}
              </span>
              {selected.task_description && (
                <p className="text-xs text-gray-300 leading-snug">{selected.task_description}</p>
              )}
            </div>
            <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-gray-400 shrink-0">
              {HANDOFF_STATUS_LABELS[selected.status] ?? selected.status}
            </span>
          </div>

          {/* Timestamps */}
          <div className="flex items-center gap-4 text-[10px] text-gray-600">
            <span>Started {timeSince(selected.started_at)}</span>
            {selected.completed_at && <span>Completed {timeSince(selected.completed_at)}</span>}
          </div>

          {/* Spec path */}
          {selected.spec_path && (
            <p className="text-[10px] text-gray-500 font-mono">{selected.spec_path}</p>
          )}

          {/* Outcome */}
          <div className="flex flex-col gap-1.5">
            <label className="text-[10px] text-gray-500 uppercase tracking-wide">Outcome</label>
            <textarea
              value={outcome}
              onChange={e => { setOutcome(e.target.value); setSaved(false) }}
              disabled={isPending}
              placeholder="Describe what was shipped, what changed, or what blocked completion…"
              rows={3}
              className="resize-none rounded border border-white/10 bg-white/5 px-2 py-1.5 text-[11px] text-gray-200 placeholder:text-gray-600 focus:outline-none focus:ring-1 focus:ring-white/20 disabled:opacity-50"
            />
          </div>

          {/* Commit URL */}
          <div className="flex flex-col gap-1.5">
            <label className="text-[10px] text-gray-500 uppercase tracking-wide">Commit URL</label>
            <input
              type="text"
              value={commitUrl}
              onChange={e => { setCommitUrl(e.target.value); setSaved(false) }}
              disabled={isPending}
              placeholder="https://github.com/…"
              className="rounded border border-white/10 bg-white/5 px-2 py-1.5 text-[11px] text-gray-200 placeholder:text-gray-600 focus:outline-none focus:ring-1 focus:ring-white/20 disabled:opacity-50"
            />
          </div>

          {/* Save + status controls */}
          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={handleSave}
              disabled={isPending}
              className="rounded bg-white/10 px-3 py-1 text-[11px] text-white hover:bg-white/20 disabled:opacity-40"
            >
              {isPending ? 'Saving…' : 'Save'}
            </button>
            {saved && <span className="text-[10px] text-green-400">Saved</span>}
            <div className="ml-auto flex gap-1.5">
              {(['done', 'review', 'failed'] as const).filter(s => s !== selected.status).map(s => (
                <button
                  key={s}
                  onClick={() => handleStatus(s)}
                  disabled={isPending}
                  className={`rounded px-2 py-0.5 text-[10px] disabled:opacity-40 ${
                    s === 'done'   ? 'bg-green-900/40 text-green-300 hover:bg-green-900/60' :
                    s === 'failed' ? 'bg-red-900/40 text-red-300 hover:bg-red-900/60' :
                                     'bg-blue-900/40 text-blue-300 hover:bg-blue-900/60'
                  }`}
                >
                  Mark {HANDOFF_STATUS_LABELS[s]}
                </button>
              ))}
            </div>
          </div>

          {error && <p className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{error}</p>}
        </div>
      )}
    </div>
  )
}

// ─── GitHubFileTree ───────────────────────────────────────────────────────────

function GitHubFileTree({ repoUrl }: { repoUrl: string }) {
  const [isOpen, setIsOpen] = useState(false)
  const [currentPath, setCurrentPath] = useState('')
  const [entries, setEntries] = useState<RepoEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!isOpen) return
    setLoading(true)
    setError(null)
    fetchRepoContents(repoUrl, currentPath).then(res => {
      setLoading(false)
      if (res.error) {
        setError(res.error)
      } else {
        setEntries(res.entries ?? [])
      }
    })
  }, [isOpen, currentPath, repoUrl])

  const breadcrumbs = currentPath ? currentPath.split('/') : []

  function navigateTo(path: string) {
    setCurrentPath(path)
    setEntries([])
  }

  return (
    <div className="rounded-lg border border-white/10 bg-white/[0.03] mb-1">
      <button
        onClick={() => setIsOpen(o => !o)}
        className="flex w-full items-center justify-between px-3 py-2 text-[11px] font-medium text-gray-400 hover:text-white"
      >
        <span className="flex items-center gap-1.5">
          <span className="text-gray-500">{'<>'}</span>
          Repo File Tree
        </span>
        <span className="text-gray-600">{isOpen ? '▲' : '▼'}</span>
      </button>

      {isOpen && (
        <div className="border-t border-white/10 px-3 pb-3 pt-2 flex flex-col gap-2">
          {/* Breadcrumb */}
          <div className="flex items-center gap-1 text-[10px] text-gray-500 flex-wrap">
            <button
              onClick={() => navigateTo('')}
              className="hover:text-white"
            >
              root
            </button>
            {breadcrumbs.map((crumb, i) => {
              const path = breadcrumbs.slice(0, i + 1).join('/')
              return (
                <span key={path} className="flex items-center gap-1">
                  <span>/</span>
                  <button
                    onClick={() => navigateTo(path)}
                    className="hover:text-white"
                  >
                    {crumb}
                  </button>
                </span>
              )
            })}
          </div>

          {/* Entries */}
          {loading && (
            <p className="text-[11px] text-gray-600 py-2">Loading…</p>
          )}
          {error && (
            <p className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{error}</p>
          )}
          {!loading && !error && (
            <div className="flex flex-col gap-0.5 max-h-64 overflow-y-auto">
              {currentPath && (
                <button
                  onClick={() => {
                    const parent = currentPath.split('/').slice(0, -1).join('/')
                    navigateTo(parent)
                  }}
                  className="flex items-center gap-1.5 rounded px-1.5 py-1 text-[11px] text-gray-500 hover:bg-white/5 hover:text-gray-300 text-left"
                >
                  <span>↑</span>
                  <span>..</span>
                </button>
              )}
              {entries.map(entry => (
                entry.type === 'dir' ? (
                  <button
                    key={entry.path}
                    onClick={() => navigateTo(entry.path)}
                    className="flex items-center gap-1.5 rounded px-1.5 py-1 text-[11px] text-blue-300 hover:bg-white/5 text-left"
                  >
                    <span className="text-gray-500">📁</span>
                    <span>{entry.name}/</span>
                  </button>
                ) : (
                  <a
                    key={entry.path}
                    href={entry.html_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1.5 rounded px-1.5 py-1 text-[11px] text-gray-300 hover:bg-white/5 hover:text-white"
                  >
                    <span className="text-gray-600">📄</span>
                    <span>{entry.name}</span>
                  </a>
                )
              ))}
              {entries.length === 0 && !loading && (
                <p className="text-[11px] text-gray-600 py-1 px-1.5">Empty directory</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ─── NewDumpForm ──────────────────────────────────────────────────────────────

function NewDumpForm({ projectId, onCreated }: { projectId: string; onCreated: () => void }) {
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!text.trim()) return
    setLoading(true)
    setError('')
    const result = await createProjectBrainDump(projectId, text.trim())
    if (result.error) {
      setError(result.error)
      setLoading(false)
      return
    }
    setText('')
    setLoading(false)
    onCreated()
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3 mb-6">
      <textarea
        value={text}
        onChange={e => setText(e.target.value)}
        placeholder="Brain dump here — idea, task, bug, decision, kill candidate..."
        rows={4}
        className="w-full rounded-lg border border-white/10 bg-white/[0.04] px-3 py-2 text-sm text-white placeholder:text-gray-600 resize-none focus:outline-none focus:border-violet-500/50"
      />
      {error && <p className="text-xs text-red-400">{error}</p>}
      <button
        type="submit"
        disabled={loading || !text.trim()}
        className="px-4 py-1.5 rounded-md text-sm font-medium bg-violet-600 hover:bg-violet-500 text-white disabled:opacity-40"
      >
        {loading ? 'Saving + analyzing…' : 'Submit Brain Dump'}
      </button>
    </form>
  )
}

// ─── DumpCard ─────────────────────────────────────────────────────────────────

function DumpCard({
  dump,
  project,
  claudeMd,
  decisionsMd,
}: {
  dump: BrainDump
  project: Project
  claudeMd: string
  decisionsMd: string
}) {
  const [isPendingAB, startAB] = useTransition()
  const [isPendingSpec, startSpec] = useTransition()
  const [abVerdict, setAbVerdict] = useState<string | null>(dump.ab_verdict ?? null)
  const [abReasoning, setAbReasoning] = useState<string | null>(dump.ab_reasoning ?? null)
  const [abError, setAbError] = useState<string | null>(null)
  const [version, setVersion] = useState(dump.updated_at)
  const [isPendingOverride, startOverride] = useTransition()
  const router = useRouter()
  const [specError, setSpecError] = useState<string | null>(null)
  const [specDone, setSpecDone] = useState(false)

  function handleRunAB() {
    setAbError(null)
    startAB(async () => {
      const res = await runAdvisoryBoard(dump.id, project.id)
      if ('error' in res) {
        setAbError(res.error ?? 'Advisory Board failed')
      } else {
        setAbVerdict(res.verdict)
        setAbReasoning(res.reasoning)
        setVersion(res.updated_at ?? version)
      }
    })
  }

  function handleOverride() {
    setAbError(null)
    startOverride(async () => {
      const res = await overrideAbToKeep({ dumpId: dump.id, projectId: project.id, expectedUpdatedAt: version })
      if (res.ok) {
        setAbReasoning(res.ab_reasoning)
        setVersion(res.updated_at)
      } else {
        setAbError(res.error)
      }
    })
  }

  function handleGenerateSpec() {
    setSpecError(null)
    startSpec(async () => {
      const res = await generateSpec(dump.id, project.id, claudeMd, decisionsMd)
      if ('error' in res && res.error) {
        setSpecError(res.error)
      } else {
        setSpecDone(true)
      }
    })
  }

  const verdict = abVerdict ?? dump.ab_verdict
  const reasoning = abReasoning ?? dump.ab_reasoning
  const ab = { ab_verdict: verdict ?? null, ab_reasoning: reasoning ?? null }
  const effective = effectiveVerdict(ab)
  const override = overrideInfo(ab)

  return (
    <div className="rounded-lg border border-white/10 bg-white/5 p-3 flex flex-col gap-2">
      {/* Header row */}
      <div className="flex items-center gap-2 flex-wrap">
        {dump.classified_type && (
          <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${dumpTypeColors[dump.classified_type] ?? 'bg-gray-800 text-gray-400'}`}>
            {dump.classified_type.replace('_', ' ')}
          </span>
        )}
        {dump.is_global ? (
          <span className="rounded px-1.5 py-0.5 text-[10px] bg-emerald-900/50 text-emerald-400">
            Global
          </span>
        ) : dump.project_id && (
          <span className="rounded px-1.5 py-0.5 text-[10px] bg-white/10 text-gray-400">
            project assigned
          </span>
        )}
        <span className="ml-auto text-[10px] text-gray-600">{timeSince(dump.created_at)}</span>
      </div>

      {/* Raw text */}
      <p className="text-xs text-gray-200 leading-snug whitespace-pre-wrap">{dump.raw_text}</p>

      {/* AB verdict */}
      {effective !== 'none' && (
        <div className="flex flex-col gap-1">
          <span className={`text-xs font-semibold ${verdict === 'keep' ? 'text-green-400' : verdict === 'kill' ? 'text-red-400' : 'text-yellow-400'}`}>
            {verdict === 'keep' ? 'KEEP ✓' : verdict === 'kill' ? 'KILL ✗' : 'Board unclear'}
          </span>
          {reasoning && (
            <p className="text-[11px] text-gray-400 leading-relaxed whitespace-pre-wrap">{override ? override.base : reasoning}</p>
          )}
          {override && (
            <p className="text-[11px] text-green-400">Overridden to KEEP by owner, {new Date(override.at).toLocaleString()}</p>
          )}
        </div>
      )}

      {/* Actions */}
      <div className="flex items-center gap-2 flex-wrap pt-1">
        {effective === 'none' ? (
          <button
            onClick={handleRunAB}
            disabled={isPendingAB}
            className="rounded bg-white/10 px-3 py-1 text-[11px] text-white hover:bg-white/20 disabled:opacity-40"
          >
            {isPendingAB ? 'Running…' : 'Run Advisory Board'}
          </button>
        ) : (
          <button
            onClick={handleRunAB}
            disabled={isPendingAB}
            className="rounded border border-white/10 px-3 py-1 text-[11px] text-gray-400 hover:text-white hover:border-white/30 disabled:opacity-40"
          >
            {isPendingAB ? 'Running…' : effective === 'unclear' ? 'Run again' : 'Re-run Advisory Board'}
          </button>
        )}

        {canOverride(ab) && (
          <button
            onClick={handleOverride}
            disabled={isPendingOverride}
            className="rounded border border-green-700/60 px-3 py-1 text-[11px] text-green-300 hover:bg-green-900/30 disabled:opacity-40"
          >
            {isPendingOverride ? 'Saving…' : 'Override → Keep'}
          </button>
        )}

        {(effective === 'keep') && !specDone && dump.status !== 'spec_generated' && (
          <button
            onClick={handleGenerateSpec}
            disabled={isPendingSpec}
            className="rounded bg-blue-700/60 px-3 py-1 text-[11px] text-blue-100 hover:bg-blue-700/80 disabled:opacity-40"
          >
            {isPendingSpec ? 'Generating…' : 'Approve → Generate Spec'}
          </button>
        )}

        {(specDone || dump.status === 'spec_generated') && (
          <span className="text-[11px] text-green-400">Spec generated ✓</span>
        )}
      </div>

      {abError && (
        <p className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">
          AB error: {abError}
          {/changed/i.test(abError) && (
            <button onClick={() => router.refresh()} className="ml-2 underline text-red-200 hover:text-white">Refresh</button>
          )}
        </p>
      )}

      {specError && (
        <p className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{specError}</p>
      )}
    </div>
  )
}

// ─── Send to agent + linked request status ───────────────────────────────────

// Hermes and Codex wait for someone to pick the row up. A queued Claude row is auto-claimed by the rig dispatcher
// (scripts/dispatcher.mjs claimOne) when that is running. A cloud build starts when a Hermes plan is approved
// with "Claude (cloud)".
const ROUTE_WAIT_NOTE: Record<TaskRoute, string> = {
  hermes_plan: ': waits for a plan',
  codex: ': waits for Codex to pick it up',
  claude: ': starts when the rig dispatcher picks it up',
}

function SendToAgentControl({ taskId, projectId }: { taskId: string; projectId: string }) {
  const [route, setRoute] = useState<TaskRoute>('hermes_plan')
  const [isPending, startSend] = useTransition()
  const [message, setMessage] = useState<{ kind: 'error' | 'warning'; text: string; requestId?: string } | null>(null)

  function handleSend() {
    setMessage(null)
    startSend(async () => {
      const res = await sendTaskToAgent(taskId, projectId, route)
      if (!res.ok) setMessage({ kind: 'error', text: res.error, requestId: res.requestId })
      else if (res.warning) setMessage({ kind: 'warning', text: res.warning, requestId: res.requestId })
    })
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2 flex-wrap">
        <select
          value={route}
          onChange={e => setRoute(e.target.value as TaskRoute)}
          disabled={isPending}
          aria-label="Who works this task"
          className="rounded border border-white/10 bg-black/30 px-2 py-1 text-[11px] text-gray-300"
        >
          {TASK_ROUTES.map(r => <option key={r} value={r}>{ROUTE_LABELS[r]}{ROUTE_WAIT_NOTE[r]}</option>)}
        </select>
        <button
          onClick={handleSend}
          disabled={isPending}
          className="rounded bg-indigo-700/60 px-3 py-1 text-[11px] text-indigo-100 hover:bg-indigo-700/80 disabled:opacity-40"
        >
          {isPending ? 'Sending…' : 'Send to agent'}
        </button>
      </div>
      {message && (
        <p className={`text-[11px] rounded px-2 py-1 ${message.kind === 'error' ? 'text-red-400 bg-red-900/20' : 'text-yellow-300 bg-yellow-900/20'}`}>
          {message.text}
          {message.requestId && <> <a href={`/queue#${message.requestId}`} className="font-medium underline underline-offset-2">Open in queue</a></>}
        </p>
      )}
    </div>
  )
}

const REQUEST_STATUS_COLOR: Record<string, string> = {
  submitted:         'bg-blue-900/40 text-blue-300',
  queued:            'bg-gray-700 text-gray-300',
  claimed:           'bg-yellow-900/40 text-yellow-300',
  in_progress:       'bg-yellow-900/40 text-yellow-300',
  blocked:           'bg-orange-900/40 text-orange-300',
  awaiting_approval: 'bg-purple-900/40 text-purple-300',
  completed:         'bg-green-900/40 text-green-300',
  failed:            'bg-red-900/40 text-red-300',
  cancelled:         'bg-gray-800 text-gray-400',
}

function DraftPlanButton({ request, projectId, label }: { request: LinkedRequest; projectId: string; label: string }) {
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  function handleDraft() {
    setError(null)
    startTransition(async () => {
      const res = await draftPlan({ id: request.id, projectId, expectedUpdatedAt: request.updated_at })
      if (!res.ok) setError(res.error)
    })
  }
  return (
    <>
      <button
        onClick={handleDraft}
        disabled={isPending}
        className="rounded bg-white/10 px-3 py-1 text-[11px] text-gray-200 hover:bg-white/20 disabled:opacity-40"
      >
        {isPending ? 'Reading the repo and drafting... up to 4 min' : label}
      </button>
      {error && <p role="alert" className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{error}</p>}
    </>
  )
}

function PlanApproval({ request, projectId }: { request: LinkedRequest; projectId: string }) {
  const cloudReady = useContext(CloudReadyContext)
  const [builder, setBuilder] = useState('')
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  function handleApprove() {
    setError(null)
    setNotice(null)
    startTransition(async () => {
      const res = await approvePlan({
        id: request.id, projectId, expectedStatus: request.status, expectedUpdatedAt: request.updated_at, builder,
      })
      if (!res.ok) setError(res.error)
      else if (res.pending) setNotice(res.pending)
    })
  }

  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1.5">
      <details>
        <summary className="cursor-pointer text-[11px] text-gray-300">
          Plan{request.plan_by ? ` by ${request.plan_by}` : ''} ({request.plan!.length.toLocaleString()} chars)
        </summary>
        <pre className="mt-1 max-h-80 overflow-y-auto rounded border border-white/10 bg-black/30 p-2 text-[11px] text-gray-300 whitespace-pre-wrap leading-relaxed">
          {request.plan}
        </pre>
      </details>
      <div className="flex items-center gap-2 flex-wrap">
        <select
          value={builder}
          onChange={e => setBuilder(e.target.value)}
          disabled={isPending}
          aria-label="Builder"
          className="rounded border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-gray-200 disabled:opacity-50"
        >
          <option value="" disabled>Choose a builder…</option>
          <option value="codex">Codex: you start it in the Codex app</option>
          <option value="claude">Claude (rig): waits until the rig is on</option>
          <option value="claude_cloud" disabled={!cloudReady}>Claude (cloud): starts on approve{cloudReady ? '' : ' - not set up'}</option>
        </select>
        {builder === 'claude_cloud' && (
          <span className="text-[10px] text-amber-400">The request and plan may end up in a public branch.</span>
        )}
        {builder === 'codex' && (
          <span className="text-[10px] text-amber-400">After approving, open Codex in this project&apos;s repo and give it request <span className="select-all font-mono">{request.id}</span>.</span>
        )}
        {builder === 'claude' && (
          <span className="text-[10px] text-amber-400">The dispatcher is off, so this will sit queued until the rig runs.</span>
        )}
        <button
          onClick={handleApprove}
          disabled={isPending || builder === ''}
          className="rounded bg-green-700/60 px-3 py-1 text-[11px] text-green-100 hover:bg-green-700/80 disabled:opacity-40"
        >
          {isPending ? 'Approving…' : 'Approve plan'}
        </button>
        {request.plan_by === 'mc-planner' && <DraftPlanButton request={request} projectId={projectId} label="Redraft" />}
        <span className="text-[10px] text-gray-500">To reject it, close it in the queue.</span>
      </div>
      {error && <p role="alert" className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{error}</p>}
      {notice && <p role="status" className="text-[11px] text-amber-300 bg-amber-900/20 rounded px-2 py-1">{notice}</p>}
    </div>
  )
}

// Bare on purpose; piece 3 builds the real cloud card.
function RetryFinish({ request, projectId }: { request: LinkedRequest; projectId: string }) {
  const [isPending, startTransition] = useTransition()
  const [message, setMessage] = useState<string | null>(null)
  function handleRetry() {
    setMessage(null)
    startTransition(async () => {
      const res = await retryCloudFinish({ id: request.id, projectId })
      setMessage(res.ok ? `Finish ran: ${res.detail ?? res.state}` : res.error)
    })
  }
  return (
    <div className="flex items-center gap-2">
      <button onClick={handleRetry} disabled={isPending} className="rounded bg-white/10 px-2 py-0.5 text-[11px] text-gray-200 hover:bg-white/20 disabled:opacity-40">
        {isPending ? 'Retrying…' : 'Retry finish'}
      </button>
      {message && <span role="status" className="text-[11px] text-gray-400">{message}</span>}
    </div>
  )
}

// Cloud-build state. Everything agent- or path-derived is a React text node (no markdown, no raw HTML); links come only
// from lib/cloud-card.ts, which accepts a github.com pull URL and the fixed Console list URL.
function CloudBuildInfo({ request }: { request: LinkedRequest }) {
  const v = cloudCardView(request)
  if (!v) return null
  const link = 'text-[11px] text-blue-400 hover:text-blue-300'
  return (
    <div className="flex flex-col gap-0.5 text-[11px] text-gray-300">
      {v.headline && <p className="font-medium text-amber-300">{v.headline}</p>}
      {v.sessionId && (
        <p className="text-gray-400">
          Session: <span className="font-mono">{v.sessionId}</span>
          {v.consoleUrl && <> <a href={v.consoleUrl} target="_blank" rel="noopener noreferrer" className={link}>Open Console sessions →</a></>}
        </p>
      )}
      {v.reason && <p className="text-orange-300 whitespace-pre-wrap">{v.reason}</p>}
      {v.prUrl && <a href={v.prUrl} target="_blank" rel="noopener noreferrer" className={link}>Cloud build PR →</a>}
      {v.verdict && <p>CodexQC: {v.verdict}</p>}
      {v.binaryLine && <p className="text-amber-300">{v.binaryLine}</p>}
      {v.cost && <p>Cost: {v.cost}</p>}
    </div>
  )
}

// Cloud build came back FIX-FIRST: one more build from the reviewed commit, with the review's findings (spec 2026-12-03).
function SendFixesBack({ request, projectId, onNotice }: { request: LinkedRequest; projectId: string; onNotice: (n: string | null) => void }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  // Only a refusal is local state (the parent stays here). Anything that created the child shows on the CHILD's card, from its saved state.
  function handleSend() {
    setError(null)
    startTransition(async () => {
      const res = await sendFixesBack({ id: request.id, projectId, expectedUpdatedAt: request.updated_at, note })
      if (!res.ok) setError(res.error)
      else {
        // The parent card may unmount once the page refreshes, so the notice lives in the panel above, not here.
        onNotice(res.notice ?? res.pending ?? null)
        setOpen(false)
      }
    })
  }
  return (
    <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1.5">
      {!open ? (
        <button onClick={() => setOpen(true)} className="self-start rounded bg-amber-700/50 px-3 py-1 text-[11px] text-amber-100 hover:bg-amber-700/70">
          Send fixes back
        </button>
      ) : (
        <>
          <p className="text-[11px] text-amber-300">
            Starts a second cloud build (up to $5) from the reviewed commit, with the review&apos;s findings. Keep the current draft PR open; close it only after the new PR says it contains the first attempt's commits.
          </p>
          <textarea
            value={note}
            onChange={e => setNote(e.target.value)}
            disabled={isPending}
            maxLength={2000}
            rows={3}
            aria-label="Note for the fix round (optional)"
            placeholder="Optional note for the fix round"
            className="rounded border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-gray-200 disabled:opacity-50"
          />
          <div className="flex items-center gap-2">
            <button onClick={handleSend} disabled={isPending} className="rounded bg-green-700/60 px-3 py-1 text-[11px] text-green-100 hover:bg-green-700/80 disabled:opacity-40">
              {isPending ? 'Starting…' : 'Start fix round'}
            </button>
            <button onClick={() => setOpen(false)} disabled={isPending} className="text-[11px] text-gray-400 hover:text-gray-200">Cancel</button>
          </div>
        </>
      )}
      {error && <p role="alert" className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{error}</p>}
    </div>
  )
}

function LinkedRequestPanel({ request, projectId }: { request: LinkedRequest; projectId: string }) {
  const cloudReady = useContext(CloudReadyContext)
  const [fixNotice, setFixNotice] = useState<string | null>(null)
  useEffect(() => { setFixNotice(null) }, [request.id])
  const prUrl = request.status === 'completed' ? firstPrUrl(request.artifact_refs) : null
  const planReady = request.status === 'submitted' && request.phase === 'planned' && !!request.plan
  return (
    <div className="rounded border border-white/10 bg-black/20 p-2 flex flex-col gap-1">
      <div className="flex items-center gap-2 flex-wrap">
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${REQUEST_STATUS_COLOR[request.status] ?? 'bg-gray-800 text-gray-400'}`}>
          {request.status.replace(/_/g, ' ')}
        </span>
        <span className="text-[11px] text-gray-200">{requestStatusLine(request)}</span>
        {request.assigned_to && <span className="text-[10px] text-gray-500">worker: {request.assigned_to}</span>}
        <a href={`/queue#${request.id}`} className="ml-auto rounded border border-blue-400/40 bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-300 underline underline-offset-2 hover:bg-blue-500/20 hover:text-blue-200">Open in queue →</a>
      </div>
      {request.status !== 'blocked' && !FINISHED_STATUSES.includes(request.status) && request.latest_progress && (
        <p className="text-[11px] text-gray-400">{request.latest_progress}</p>
      )}
      {request.status === 'completed' && request.result_summary && (
        <p className="text-[11px] text-gray-300 whitespace-pre-wrap">{request.result_summary}</p>
      )}
      {prUrl && (
        <a href={prUrl} target="_blank" rel="noopener noreferrer" className="text-[11px] text-blue-400 hover:text-blue-300">
          View PR →
        </a>
      )}
      {request.fix_of_request_id && <p className="text-[11px] text-gray-400">Fix round of request <span className="font-mono">{request.fix_of_request_id.slice(0, 8)}</span></p>}
      {fixRoundNote(request) && <p role="status" className="text-[11px] text-amber-300">{fixRoundNote(request)}</p>}
      {fixNotice && <p role="status" className="text-[11px] text-amber-300">{fixNotice}</p>}
      <CloudBuildInfo request={request} />
      {request.status === 'submitted' && request.assigned_to === 'hermes' && !request.plan && (
        <div className="flex flex-col gap-1.5 border-t border-white/10 pt-1.5">
          <DraftPlanButton request={request} projectId={projectId} label="Draft plan" />
        </div>
      )}
      {planReady && <PlanApproval request={request} projectId={projectId} />}
      {request.status === 'awaiting_approval' && request.cloud_qc?.verdict === 'FIX-FIRST' && !request.fix_of_request_id && cloudReady && (
        <SendFixesBack request={request} projectId={projectId} onNotice={setFixNotice} />
      )}
      {request.status === 'in_progress' && !!request.cloud_start_claimed_at && <RetryFinish request={request} projectId={projectId} />}
    </div>
  )
}

// ─── TaskSpecCard (Spec Review stage) ─────────────────────────────────────────

function TaskSpecCard({ task, project, linkedRequest }: { task: Task; project: Project; linkedRequest?: LinkedRequest }) {
  const hasLiveRequest = !!linkedRequest && !FINISHED_STATUSES.includes(linkedRequest.status)
  const [isPendingApprove, startApprove] = useTransition()
  const [isPendingDone, startDone] = useTransition()
  const [approveError, setApproveError] = useState<string | null>(null)
  const [approved, setApproved] = useState(false)
  const [markedDone, setMarkedDone] = useState(false)
  const [copied, setCopied] = useState(false)

  function handleCopySpec() {
    if (!task.generated_spec) return
    navigator.clipboard.writeText(task.generated_spec).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  function handleApprove() {
    setApproveError(null)
    startApprove(async () => {
      const res = await approveSpec(task.id, project.id, project.local_path ?? undefined)
      if ('error' in res && res.error) {
        setApproveError(res.error)
      } else if ('vscodePath' in res && res.vscodePath) {
        window.location.href = res.vscodePath
        setApproved(true)
      } else {
        setApproved(true)
      }
    })
  }

  function handleMarkDone() {
    startDone(async () => {
      await markTaskDone(task.id, project.id)
      setMarkedDone(true)
    })
  }

  if (markedDone) return null

  return (
    <div className="rounded-lg border border-white/10 bg-white/5 p-3 flex flex-col gap-2">
      <div className="flex items-center gap-2 flex-wrap">
        <p className="text-sm font-medium text-white">{task.title}</p>
        <span className="ml-auto text-[10px] text-gray-600">{timeSince(task.created_at)}</span>
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        {task.tool && (
          <span className="rounded-full px-2 py-0.5 text-[10px] font-medium bg-white/10 text-gray-300">
            {task.tool.replace('_', ' ')}
          </span>
        )}
        {task.model_tier != null && (
          <span className="rounded-full px-2 py-0.5 text-[10px] font-medium bg-blue-900/40 text-blue-300">
            Tier {task.model_tier}
          </span>
        )}
      </div>

      {task.generated_spec && (
        <pre className="max-h-64 overflow-y-auto rounded border border-white/10 bg-black/30 p-2 text-[11px] text-gray-300 whitespace-pre-wrap leading-relaxed">
          {task.generated_spec}
        </pre>
      )}

      <div className="flex items-center gap-2 flex-wrap pt-1">
        {task.generated_spec && (
          <button
            onClick={handleCopySpec}
            className="rounded border border-white/10 px-3 py-1 text-[11px] text-gray-400 hover:text-white hover:border-white/30"
          >
            {copied ? 'Copied ✓' : 'Copy spec'}
          </button>
        )}
        {!approved ? (
          <button
            onClick={handleApprove}
            disabled={isPendingApprove}
            className="rounded bg-green-700/60 px-3 py-1 text-[11px] text-green-100 hover:bg-green-700/80 disabled:opacity-40"
          >
            {isPendingApprove ? 'Opening…' : 'Open in VS Code →'}
          </button>
        ) : (
          <span className="text-[11px] text-green-400">Approved — task in flight ✓</span>
        )}

        <button
          onClick={handleMarkDone}
          disabled={isPendingDone}
          className="rounded border border-white/10 px-3 py-1 text-[11px] text-gray-400 hover:text-white hover:border-white/30 disabled:opacity-40"
        >
          {isPendingDone ? '…' : 'Mark Done'}
        </button>
      </div>

      {linkedRequest && <LinkedRequestPanel request={linkedRequest} projectId={project.id} />}
      {task.generated_spec && !hasLiveRequest && <SendToAgentControl taskId={task.id} projectId={project.id} />}

      {approveError && (
        <p className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{approveError}</p>
      )}
    </div>
  )
}

// ─── Done panel ───────────────────────────────────────────────────────────────

function DonePanel({
  project,
  doneTasks,
  handoffs,
  linkedRequests,
  finishedOrphans,
}: {
  project: Project
  doneTasks: Task[]
  handoffs: AgentHandoff[]
  linkedRequests: Record<string, LinkedRequest>
  finishedOrphans: OrphanRequest[]
}) {
  const [archiveState, setArchiveState] = useState<'idle' | 'confirm' | 'loading' | 'done'>('idle')
  const [isPending, startTransition] = useTransition()
  const router = useRouter()

  const doneHandoffs = handoffs.filter(h => h.status === 'done')
  const commitsByTask = new Map<string, string>()
  for (const h of doneHandoffs) {
    if (h.task_id && h.github_commit_url) commitsByTask.set(h.task_id, h.github_commit_url)
  }

  const passedCount = doneTasks.filter(t => t.codex_qc_status === 'passed').length

  function handleArchive() {
    setArchiveState('loading')
    startTransition(async () => {
      const res = await archiveProject(project.id)
      if (res.error) {
        setArchiveState('confirm')
        alert(res.error)
      } else {
        setArchiveState('done')
        router.push('/')
      }
    })
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Header row */}
      <div className="flex items-center gap-3">
        <h2 className="text-sm font-semibold text-white flex-1">Done</h2>
        {doneTasks.length > 0 && (
          <span className="text-[11px] text-gray-600">
            {passedCount}/{doneTasks.length} QC passed
          </span>
        )}
        {/* Archive button */}
        {project.stage !== 'kill' && archiveState === 'idle' && (
          <button
            onClick={() => setArchiveState('confirm')}
            className="rounded border border-red-500/30 px-3 py-1 text-[11px] font-medium text-red-400 hover:border-red-500/60 hover:bg-red-950/30 transition-colors"
          >
            Archive project
          </button>
        )}
        {archiveState === 'confirm' && (
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-red-400">Kill all open tasks and archive?</span>
            <button
              onClick={handleArchive}
              disabled={isPending}
              className="rounded bg-red-600/20 border border-red-500/40 px-2 py-1 text-[11px] font-medium text-red-300 hover:bg-red-600/30 transition-colors disabled:opacity-50"
            >
              Confirm
            </button>
            <button
              onClick={() => setArchiveState('idle')}
              className="text-[11px] text-gray-500 hover:text-gray-300"
            >
              Cancel
            </button>
          </div>
        )}
        {archiveState === 'loading' && (
          <span className="text-[11px] text-gray-500">Archiving…</span>
        )}
      </div>

      {/* Task list */}
      {doneTasks.length === 0 && finishedOrphans.length === 0 ? (
        <div className="py-12 text-center">
          <p className="text-sm text-gray-500">No completed tasks yet.</p>
          <p className="mt-1 text-xs text-gray-700">Completed tasks from In Flight will appear here.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {finishedOrphans.map(req => (
            <div key={req.id} className="rounded-lg border border-white/10 bg-white/5 p-3 flex flex-col gap-2">
              <div className="flex items-start gap-2">
                <p className="flex-1 text-sm font-medium text-white leading-snug">{req.title ?? 'Untitled request'}</p>
                <span className="shrink-0 text-[10px] text-gray-600 mt-0.5">{timeSince(req.updated_at)}</span>
              </div>
              <p className="text-[10px] text-gray-500">no task: came in from {req.source ?? 'outside the dashboard'} ({req.status})</p>
              <CloudBuildInfo request={req} />
            </div>
          ))}
          {doneTasks.map(task => {
            const commitUrl = task.id ? commitsByTask.get(task.id) : undefined
            return (
              <div key={task.id} className="rounded-lg border border-white/10 bg-white/5 p-3 flex flex-col gap-2">
                <div className="flex items-start gap-2">
                  <p className="flex-1 text-sm font-medium text-white leading-snug">{task.title}</p>
                  <span className="shrink-0 text-[10px] text-gray-600 mt-0.5">{timeSince(task.updated_at)}</span>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {task.tool && (
                    <span className="rounded-full px-2 py-0.5 text-[10px] font-medium bg-white/10 text-gray-300">
                      {task.tool.replace('_', ' ')}
                    </span>
                  )}
                  {task.codex_qc_status && <QCStatusBadge status={task.codex_qc_status} />}
                  {commitUrl && (
                    <a
                      href={commitUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="rounded-full px-2 py-0.5 text-[10px] font-medium bg-green-900/20 text-green-400 hover:text-green-300 ring-1 ring-green-500/20"
                    >
                      View commit →
                    </a>
                  )}
                </div>
                {linkedRequests[task.id] && <CloudBuildInfo request={linkedRequests[task.id]} />}
                {task.codex_qc_notes && task.codex_qc_status !== 'passed' && (
                  <p className="text-[11px] text-gray-500 leading-snug border-t border-white/5 pt-2">
                    {task.codex_qc_notes}
                  </p>
                )}
                {task.spec_path && (
                  <p className="text-[11px] text-gray-700 font-mono truncate">{task.spec_path}</p>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ─── Main component ───────────────────────────────────────────────────────────

export function ProjectWorkspaceTabs({
  project,
  brainDumps,
  tasks,
  doneTasks,
  initialChats,
  claudeMd,
  decisionsMd,
  handoffs,
  health,
  killCriteriaChecks,
  linkedRequests,
  orphanRequests = [],
  finishedOrphanRequests = [],
  cloudReady,
  cloudNote,
}: Props) {
  const router = useRouter()
  const [activeStage, setActiveStage] = useState<ActiveStage>('dumps')
  const [isPending, startTransition] = useTransition()
  const [suggestionsText, setSuggestionsText] = useState(project.lead_suggestions ?? '')
  const [killScores, setKillScores] = useState({ functionality: 3, efficiency: 3, scalability: 3, time_to_revenue: 3 })
  const [killNotes, setKillNotes] = useState('')
  const [killSubmitting, setKillSubmitting] = useState(false)
  const [killError, setKillError] = useState<string | null>(null)

  const focusedContext = useMemo(() => {
    if (activeStage === 'dumps') {
      const pending = brainDumps.filter(d => d.status === 'inbox' || d.status === 'reviewed')
      if (pending.length === 0) return 'Operator is on the Brain Dumps tab. No pending dumps.'
      return `Operator is on the Brain Dumps tab. Pending dumps:\n${pending.slice(0, 5).map(d => `- ${d.ai_summary ?? d.raw_text.slice(0, 120)}`).join('\n')}`
    }
    if (activeStage === 'spec_review') {
      const specTasks = tasks.filter(t => t.status === 'pending' && t.generated_spec)
      if (specTasks.length === 0) return 'Operator is on the Spec Review tab. No tasks with specs yet.'
      return `Operator is reviewing specs for these tasks:\n${specTasks.slice(0, 5).map(t => `- ${t.title}${t.description ? ': ' + t.description : ''}`).join('\n')}`
    }
    if (activeStage === 'in_flight') {
      const inFlight = tasks.filter(t => t.status === 'in_progress' || t.status === 'review')
      if (inFlight.length === 0) return 'Operator is on the In Flight tab. No tasks currently in progress.'
      return `Operator is monitoring these in-flight tasks:\n${inFlight.slice(0, 5).map(t => `- ${t.title} (${t.status}${t.agent_assigned_to ? ', agent: ' + t.agent_assigned_to : ''})`).join('\n')}`
    }
    if (activeStage === 'done') return 'Operator is reviewing completed tasks.'
    if (activeStage === 'mission_brief') return 'Operator is reviewing the Mission Brief (project overview, stage, status, blockers).'
    if (activeStage === 'handoff_log') return 'Operator is reviewing the agent handoff log.'
    if (activeStage === 'knowledge_graph') return 'Operator is viewing the project knowledge graph.'
    if (activeStage === 'kill_criteria') {
      const last = killCriteriaChecks[0]
      if (!last) return 'Operator is on the Kill Criteria tab. No checks have been run yet.'
      return `Operator is reviewing kill criteria. Last check verdict: ${last.verdict}. Scores — Functionality: ${last.functionality_score}, Efficiency: ${last.efficiency_score}, Scalability: ${last.scalability_score}, Time to Revenue: ${last.time_to_revenue_score}.`
    }
    return undefined
  }, [activeStage, brainDumps, tasks, killCriteriaChecks])
  const [suggestError, setSuggestError] = useState<string | null>(null)

  function handleRefreshSuggestions() {
    setSuggestError(null)
    startTransition(async () => {
      const result = await generateSuggestions(project.id)
      if (result.error) {
        setSuggestError(result.error)
      } else {
        setSuggestionsText(result.suggestions ?? '')
      }
    })
  }

  // Derived counts for badges
  const unreviewedDumps = brainDumps.filter(d => d.status === 'inbox' || d.status === 'reviewed').length
  const specReviewTasks = tasks.filter(t => t.status === 'pending' && t.generated_spec != null).length
  const inFlightTasks = tasks.filter(t => t.status === 'in_progress' || t.status === 'review').length + orphanRequests.length
  const doneCount = doneTasks.length + finishedOrphanRequests.length

  const PIPELINE_STAGES: { key: ActiveStage; label: string; count: number }[] = [
    { key: 'dumps',       label: 'Dumps',       count: unreviewedDumps },
    { key: 'spec_review', label: 'Spec Review',  count: specReviewTasks },
    { key: 'in_flight',   label: 'In Flight',    count: inFlightTasks },
    { key: 'done',        label: 'Done',         count: doneCount },
  ]

  const CONTEXT_STAGES: { key: ActiveStage; label: string }[] = [
    { key: 'mission_brief',   label: 'Mission Brief' },
    { key: 'handoff_log',     label: 'Handoff Log' },
    { key: 'knowledge_graph', label: 'Knowledge Graph' },
    { key: 'kill_criteria',   label: 'Kill Check' },
  ]

  return (
    <CloudReadyContext.Provider value={cloudReady}>
    <div className="flex flex-col gap-4">
      {/* Page header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">{project.name}</h1>
          {project.description && (
            <p className="mt-1 text-sm text-gray-400">{project.description}</p>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {project.local_path && (
            <a
              href={`vscode://file/${project.local_path.replace(/\\/g, '/')}`}
              className="rounded border border-white/10 px-3 py-1.5 text-[11px] font-medium text-gray-400 hover:text-white hover:border-white/30"
            >
              Open in VS Code
            </a>
          )}
          <a
            href={`/projects/${project.id}/edit`}
            className="rounded border border-white/10 px-3 py-1.5 text-[11px] font-medium text-gray-400 hover:text-white hover:border-white/30"
          >
            Edit
          </a>
        </div>
      </div>

      {/* 3-column layout */}
      <div className="flex gap-0 items-start">

        {/* ── Left sidebar: 160px pipeline nav ── */}
        <div className="w-40 shrink-0 flex flex-col gap-1 pr-3 border-r border-white/10">
          {/* Pipeline stages */}
          {PIPELINE_STAGES.map(({ key, label, count }) => (
            <button
              key={key}
              onClick={() => setActiveStage(key)}
              className={[
                'flex items-center justify-between rounded px-2 py-1.5 text-xs font-medium transition-colors text-left w-full',
                activeStage === key
                  ? 'bg-white/10 text-white'
                  : 'text-gray-400 hover:text-white hover:bg-white/5',
              ].join(' ')}
            >
              <span>{label}</span>
              {count > 0 && (
                <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] text-gray-400 tabular-nums">
                  {count}
                </span>
              )}
            </button>
          ))}

          {/* Divider */}
          <div className="my-2 border-t border-white/10" />

          {/* Context links */}
          {CONTEXT_STAGES.map(({ key, label }) => (
            <button
              key={key}
              onClick={() => setActiveStage(key)}
              className={[
                'rounded px-2 py-1.5 text-xs font-medium transition-colors text-left w-full',
                activeStage === key
                  ? 'bg-white/10 text-white'
                  : 'text-gray-400 hover:text-white hover:bg-white/5',
              ].join(' ')}
            >
              {label}
            </button>
          ))}
        </div>

        {/* ── Main panel: flex-1 ── */}
        <div className="flex-1 min-w-0 px-5">
          {cloudNote && (activeStage === 'spec_review' || activeStage === 'in_flight' || activeStage === 'done') && (
            <p role="status" className="mb-3 rounded border border-amber-500/30 bg-amber-900/10 px-3 py-2 text-[11px] text-amber-300">{cloudNote}</p>
          )}

          {/* DUMPS */}
          {activeStage === 'dumps' && (
            <div className="flex flex-col gap-3">
              <h2 className="text-sm font-semibold text-white">Brain Dumps</h2>
              <NewDumpForm
                projectId={project.id}
                onCreated={() => router.refresh()}
              />
              {brainDumps.length === 0 ? (
                <p className="text-sm text-gray-500 py-12 text-center">
                  No brain dumps yet. Submit one above to get started.
                </p>
              ) : (
                brainDumps.map(dump => (
                  <DumpCard
                    key={`${dump.id}:${dump.updated_at}`}
                    dump={dump}
                    project={project}
                    claudeMd={claudeMd}
                    decisionsMd={decisionsMd}
                  />
                ))
              )}
            </div>
          )}

          {/* SPEC REVIEW */}
          {activeStage === 'spec_review' && (
            <div className="flex flex-col gap-3">
              <h2 className="text-sm font-semibold text-white">Spec Review</h2>
              {specReviewTasks === 0 ? (
                <p className="text-sm text-gray-500 py-12 text-center">
                  No specs pending review.
                </p>
              ) : (
                tasks
                  .filter(t => t.status === 'pending' && t.generated_spec != null)
                  .map(task => (
                    <TaskSpecCard key={task.id} task={task} project={project} linkedRequest={linkedRequests[task.id]} />
                  ))
              )}
            </div>
          )}

          {/* IN FLIGHT */}
          {activeStage === 'in_flight' && (
            <div className="flex flex-col gap-3">
              <h2 className="text-sm font-semibold text-white">In Flight</h2>
              {project.repo_url && <GitHubFileTree repoUrl={project.repo_url} />}
              {inFlightTasks === 0 ? (
                <p className="text-sm text-gray-500 py-12 text-center">
                  No tasks in flight.
                </p>
              ) : (
                <>
                {orphanRequests.map(req => (
                  <div key={req.id} className="rounded-lg border border-white/10 bg-white/5 p-3 flex flex-col gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-sm font-medium text-white">{req.title ?? 'Untitled request'}</p>
                      <span className="ml-auto text-[10px] text-gray-600">{timeSince(req.created_at)}</span>
                    </div>
                    <p className="text-[10px] text-gray-500">no task: came in from {req.source ?? 'outside the dashboard'}</p>
                    <LinkedRequestPanel request={req} projectId={project.id} />
                  </div>
                ))}
                {tasks
                  .filter(t => t.status === 'in_progress' || t.status === 'review')
                  .map(task => {
                    const relatedHandoff = handoffs.find(h => h.task_id === task.id)
                    const linked = linkedRequests[task.id]
                    const linkedPrUrl = linked?.status === 'completed' ? firstPrUrl(linked.artifact_refs) : null
                    return (
                      <div key={task.id} className="rounded-lg border border-white/10 bg-white/5 p-3 flex flex-col gap-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="text-sm font-medium text-white">{task.title}</p>
                          <span className="ml-auto text-[10px] text-gray-600">{timeSince(task.created_at)}</span>
                        </div>

                        <div className="flex items-center gap-2 flex-wrap">
                          {task.tool && (
                            <span className="rounded-full px-2 py-0.5 text-[10px] font-medium bg-white/10 text-gray-300">
                              {task.tool.replace('_', ' ')}
                            </span>
                          )}
                          {task.codex_qc_status && (
                            <QCStatusBadge status={task.codex_qc_status} />
                          )}
                        </div>

                        {task.codex_qc_notes && <QcReport notes={task.codex_qc_notes} />}

                        {linked && <LinkedRequestPanel request={linked} projectId={project.id} />}
                        {linked && FINISHED_STATUSES.includes(linked.status) && task.generated_spec && (
                          <SendToAgentControl taskId={task.id} projectId={project.id} />
                        )}

                        {relatedHandoff?.github_commit_url && (
                          <a
                            href={relatedHandoff.github_commit_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[11px] text-blue-400 hover:text-blue-300"
                          >
                            View commit →
                          </a>
                        )}

                        {linkedPrUrl ? (
                          <PrCodexQC taskId={task.id} projectId={project.id} prUrl={linkedPrUrl} qcStatus={task.codex_qc_status} />
                        ) : task.tool === 'codex' && task.codex_qc_status && task.codex_qc_status !== 'pending' ? (
                          <details className="mt-1">
                            <summary className="cursor-pointer text-[10px] text-gray-600 hover:text-gray-400 select-none">
                              Run QC manually
                            </summary>
                            <div className="mt-2">
                              <CodexQCForm taskId={task.id} projectId={project.id} currentQcStatus={task.codex_qc_status} />
                            </div>
                          </details>
                        ) : (
                          <CodexQCForm taskId={task.id} projectId={project.id} currentQcStatus={task.codex_qc_status ?? undefined} />
                        )}
                      </div>
                    )
                  })}
                </>
              )}
            </div>
          )}

          {/* DONE */}
          {activeStage === 'done' && (
            <DonePanel
              project={project}
              doneTasks={doneTasks}
              handoffs={handoffs}
              linkedRequests={linkedRequests}
              finishedOrphans={finishedOrphanRequests}
            />
          )}

          {/* MISSION BRIEF */}
          {activeStage === 'mission_brief' && (
            <div className="flex flex-col gap-6">
              <h2 className="text-sm font-semibold text-white">Mission Brief</h2>

              {/* Health indicators */}
              {health && (
                <div className="flex items-center gap-4 rounded-md border border-white/10 bg-white/5 px-4 py-2.5">
                  {([
                    { label: 'GitHub',   status: health.github_status },
                    { label: 'Vercel',   status: health.vercel_status },
                    { label: 'Supabase', status: health.supabase_status },
                  ] as { label: string; status: HealthStatus }[]).map(({ label, status }) => (
                    <div key={label} className="flex items-center gap-1.5">
                      <span className={`h-2 w-2 rounded-full ${HEALTH_DOT[status]}`} />
                      <span className="text-xs text-gray-400">{label}</span>
                      <span className="text-[10px] text-gray-600">{status}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* Metadata grid */}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  { label: 'Stage',  value: project.stage },
                  { label: 'Tier',   value: `Tier ${project.tier}` },
                  { label: 'Status', value: project.status ?? '—' },
                  { label: 'Kill',   value: project.kill_criteria_status ?? '—' },
                ].map(({ label, value }) => (
                  <div key={label} className="rounded-md border border-white/10 bg-white/5 px-3 py-2">
                    <p className="text-[10px] text-gray-500">{label}</p>
                    <p className="text-xs font-medium text-white">{value}</p>
                  </div>
                ))}
              </div>

              {project.next_action && (
                <div className="rounded-md bg-white/5 border border-white/10 px-3 py-2 text-sm">
                  <span className="font-medium text-white">Next: </span>
                  <span className="text-gray-400">{project.next_action}</span>
                </div>
              )}

              {project.blockers && (
                <div className="rounded-md bg-red-900/20 border border-red-500/20 px-3 py-2 text-sm">
                  <span className="font-medium text-red-400">Blocked: </span>
                  <span className="text-red-300">{project.blockers}</span>
                </div>
              )}

              {/* CLAUDE.md */}
              {claudeMd && (
                <div className="flex flex-col gap-2">
                  <h3 className="text-sm font-semibold text-white">CLAUDE.md</h3>
                  <div className="rounded-md border border-white/10 bg-black/30 p-3 text-[11px] text-gray-400 leading-relaxed max-h-64 overflow-y-auto whitespace-pre-wrap">
                    {claudeMd}
                  </div>
                </div>
              )}

              {/* decisions.md */}
              {decisionsMd && (
                <div className="flex flex-col gap-2">
                  <h3 className="text-sm font-semibold text-white">decisions.md</h3>
                  <div className="rounded-md border border-white/10 bg-black/30 p-3 text-[11px] text-gray-400 leading-relaxed max-h-64 overflow-y-auto whitespace-pre-wrap">
                    {decisionsMd}
                  </div>
                </div>
              )}

              {/* AI Suggestions */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-white">AI Suggestions</h3>
                  <div className="flex items-center gap-2">
                    {project.suggestions_updated_at && (
                      <span className="text-[10px] text-gray-600">
                        {timeSince(project.suggestions_updated_at)}
                      </span>
                    )}
                    <button
                      disabled={isPending}
                      onClick={handleRefreshSuggestions}
                      className="rounded border border-white/10 px-3 py-1 text-[11px] text-gray-400 hover:text-white hover:border-white/30 disabled:opacity-50"
                    >
                      {isPending ? '…' : 'Refresh Suggestions'}
                    </button>
                  </div>
                </div>

                {suggestError && (
                  <p className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{suggestError}</p>
                )}

                {suggestionsText ? (
                  <div className="rounded-md border border-white/10 bg-white/5 p-3 text-[11px] text-gray-400 leading-relaxed whitespace-pre-wrap">
                    {suggestionsText}
                  </div>
                ) : (
                  <p className="text-[11px] text-gray-600 italic">
                    {isPending ? 'Generating suggestions…' : 'No suggestions yet. Click Refresh Suggestions to generate.'}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* HANDOFF LOG */}
          {activeStage === 'handoff_log' && (
            <div className="flex flex-col gap-3">
              <h2 className="text-sm font-semibold text-white">Handoff Log</h2>
              <AgentHandoffPanel handoffs={handoffs} projectId={project.id} />
            </div>
          )}

          {/* KNOWLEDGE GRAPH */}
          {activeStage === 'knowledge_graph' && (
            <div className="flex flex-col gap-3">
              <h2 className="text-sm font-semibold text-white">Knowledge Graph</h2>
              <ProjectGraph
                brainDumps={brainDumps}
                tasks={tasks}
                doneTasks={doneTasks}
                handoffs={handoffs}
              />
            </div>
          )}

          {/* KILL CHECK */}
          {activeStage === 'kill_criteria' && (() => {
            const scoreLabels: Record<number, string> = { 1: '1 — Critical', 2: '2 — Failing', 3: '3 — Warning', 4: '4 — Passing', 5: '5 — Strong' }
            const liveMin = Math.min(killScores.functionality, killScores.efficiency, killScores.scalability, killScores.time_to_revenue)
            const liveVerdict = liveMin <= 2 ? 'fail' : liveMin <= 3 ? 'warning' : 'pass'
            const verdictStyle = liveVerdict === 'fail' ? 'bg-red-900/50 text-red-400' : liveVerdict === 'warning' ? 'bg-yellow-900/50 text-yellow-400' : 'bg-green-900/50 text-green-400'
            const historyVerdictStyle = (v: string) => v === 'fail' ? 'bg-red-900/50 text-red-400' : v === 'warning' ? 'bg-yellow-900/50 text-yellow-400' : 'bg-green-900/50 text-green-400'

            async function handleKillSubmit(e: React.FormEvent) {
              e.preventDefault()
              setKillSubmitting(true)
              setKillError(null)
              try {
                const res = await fetch('/api/kill-criteria', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    project_id: project.id,
                    functionality_score: killScores.functionality,
                    efficiency_score: killScores.efficiency,
                    scalability_score: killScores.scalability,
                    time_to_revenue_score: killScores.time_to_revenue,
                    notes: killNotes.trim() || undefined,
                  }),
                })
                if (!res.ok) {
                  const d = await res.json()
                  setKillError(d.error ?? 'Submit failed')
                } else {
                  setKillNotes('')
                  router.refresh()
                }
              } catch (err) {
                setKillError(String(err))
              } finally {
                setKillSubmitting(false)
              }
            }

            const scoreFields: { key: keyof typeof killScores; label: string }[] = [
              { key: 'functionality',    label: 'Functionality' },
              { key: 'efficiency',       label: 'Efficiency' },
              { key: 'scalability',      label: 'Scalability' },
              { key: 'time_to_revenue',  label: 'Time to Revenue' },
            ]

            return (
              <div className="flex flex-col gap-6">
                <h2 className="text-sm font-semibold text-white">Kill Check</h2>

                {/* Form */}
                <form onSubmit={handleKillSubmit} className="flex flex-col gap-4 rounded-lg border border-white/10 bg-white/5 p-4">
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    {scoreFields.map(({ key, label }) => (
                      <div key={key} className="flex flex-col gap-1">
                        <label className="text-[10px] text-gray-500">{label}</label>
                        <select
                          value={killScores[key]}
                          onChange={e => setKillScores(prev => ({ ...prev, [key]: Number(e.target.value) }))}
                          className="rounded border border-white/10 bg-black/40 px-2 py-1.5 text-xs text-white"
                        >
                          {[1, 2, 3, 4, 5].map(n => (
                            <option key={n} value={n}>{scoreLabels[n]}</option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>

                  <textarea
                    value={killNotes}
                    onChange={e => setKillNotes(e.target.value)}
                    placeholder="Notes (optional)"
                    rows={2}
                    className="rounded border border-white/10 bg-black/40 px-3 py-2 text-xs text-white placeholder-gray-600 resize-none"
                  />

                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] text-gray-500">Verdict preview:</span>
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${verdictStyle}`}>{liveVerdict}</span>
                    </div>
                    <button
                      type="submit"
                      disabled={killSubmitting}
                      className="rounded border border-white/10 px-4 py-1.5 text-xs font-medium text-gray-300 hover:text-white hover:border-white/30 disabled:opacity-50"
                    >
                      {killSubmitting ? 'Saving…' : 'Run Check'}
                    </button>
                  </div>

                  {killError && (
                    <p className="text-[11px] text-red-400 bg-red-900/20 rounded px-2 py-1">{killError}</p>
                  )}
                </form>

                {/* History */}
                <div className="flex flex-col gap-2">
                  <h3 className="text-xs font-semibold text-gray-400">History</h3>
                  {killCriteriaChecks.length === 0 ? (
                    <p className="text-sm text-gray-500 py-8 text-center">No checks yet — run the first check above.</p>
                  ) : (
                    killCriteriaChecks.map(check => (
                      <div key={check.id} className="rounded-lg border border-white/10 bg-white/5 p-3 flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] text-gray-600">{new Date(check.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</span>
                          <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${historyVerdictStyle(check.verdict ?? 'pass')}`}>{check.verdict ?? '—'}</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {[
                            { label: 'Func', value: check.functionality_score },
                            { label: 'Eff',  value: check.efficiency_score },
                            { label: 'Scale', value: check.scalability_score },
                            { label: 'TTR',   value: check.time_to_revenue_score },
                          ].map(({ label, value }) => (
                            <span key={label} className="rounded bg-white/10 px-2 py-0.5 text-[10px] text-gray-300">
                              {label} {value}
                            </span>
                          ))}
                        </div>
                        {check.notes && (
                          <p className="text-[11px] text-gray-400 leading-relaxed line-clamp-2">{check.notes}</p>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )
          })()}
        </div>

        {/* ── Right sidebar: Build Partner 288px ── */}
        <div className="w-72 shrink-0 sticky top-4 pl-4 border-l border-white/10">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">Build Partner</h2>
              {project.lead_model && (
                <span className="text-[10px] text-gray-600">{project.lead_model}</span>
              )}
            </div>
            <div className="rounded-lg border border-white/10 bg-white/5 p-3">
              <ProjectChat projectId={project.id} initialMessages={initialChats} focusedContext={focusedContext} />
            </div>
          </div>
        </div>

      </div>
    </div>
    </CloudReadyContext.Provider>
  )
}
