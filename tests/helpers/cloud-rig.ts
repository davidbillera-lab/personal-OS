/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
// Shared fakes for the cloud-build tests: a small in-memory stand-in for the slice of supabase-js the cloud code
// uses, plus a stateful Anthropic and GitHub world on a fake clock. Not a test file (vitest only runs *.test.ts).
import { GitHubHttpError, reviewBranchFor, type PullInfo } from '@/lib/github'
import type { CloudApi, FinishDeps, SessionLite } from '@/lib/cloud-build'
import { gitBlobSha } from '@/lib/review-diff'

export const T0 = Date.parse('2026-11-28T12:00:00Z')
export const HEAD = 'a'.repeat(40)
export const BASE = 'b'.repeat(40)
export const MAIN2 = 'c'.repeat(40)
export const AGENT = 'agent_1'
export const REPO = 'davidbillera-lab/personal-OS'
export const ENV: Record<string, string | undefined> = {
  CLOUD_BUILD_ANTHROPIC_API_KEY: 'k1', CLOUD_BUILD_GITHUB_TOKEN: 'k2', CLOUD_BUILD_REVIEW_TOKEN: 'k3', CLOUD_BUILD_AGENT_ID: AGENT,
  CLOUD_BUILD_ENVIRONMENT_ID: 'env_1', CLOUD_BUILD_WEBHOOK_SECRET: 'k4', CLOUD_BUILD_REPOS: REPO, GITHUB_PAT: 'k5',
}
export const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
export const iso = (t: number) => new Date(t).toISOString()

// ---- in-memory supabase ---------------------------------------------------------------------------

export type Row = Record<string, any>
// Called before every operation; return a message to make that operation fail (once or always, the caller decides).
export type Fault = (table: string, mode: string, patch: any) => string | null
const PK: Record<string, string> = { cloud_sessions: 'session_id', cloud_build_events: 'event_id' }

// `hang`: return true to make this one operation never answer on its own; it resolves with an abort error when the
// caller's abortSignal fires (the way supabase-js reports a timed-out request). The callback should consume itself.
// `onOp`: called once per operation as it settles (the rig uses it to put latency on every database call).
export function memDb(tables: Record<string, Row[]>, opts: { fault?: Fault; hang?: (table: string, mode: string, patch: any) => boolean; onOp?: () => void } = {}) {
  const from = (name: string) => {
    const rows = (tables[name] ??= [])
    const pk = PK[name] ?? 'id'
    let mode: 'select' | 'update' | 'insert' | 'upsert' = 'select'
    let patch: any
    let sort: { col: string; asc: boolean; nullsFirst: boolean } | null = null
    let max = Infinity
    let signal: AbortSignal | null = null
    let wantCount = false
    const filters: Array<(r: Row) => boolean> = []
    const cmp = (r: Row, c: string, op: string, v: string) => {
      if (op === 'is') return r[c] == null
      if (op === 'lt') return r[c] != null && r[c] < v
      if (op === 'gt') return r[c] != null && r[c] > v
      throw new Error(`fake: unsupported or-op ${op}`)
    }
    const run = (): { data: any; error: any } => {
      const f = opts.fault?.(name, mode, patch)
      if (f) return { data: null, error: { message: f } }
      if (mode === 'insert' || mode === 'upsert') {
        for (const item of Array.isArray(patch) ? patch : [patch]) {
          const dup = rows.find(r => r[pk] === item[pk])
          if (dup && mode === 'insert') return { data: null, error: { message: 'duplicate key' } }
          if (!dup) rows.push({ ...item })
        }
        return { data: null, error: null }
      }
      let hit = rows.filter(r => filters.every(fl => fl(r)))
      if (mode === 'update') { for (const r of hit) Object.assign(r, patch); return { data: hit.map(r => ({ ...r })), error: null } }
      if (sort) {
        const s = sort
        hit = [...hit].sort((a, b) => {
          const [x, y] = [a[s.col], b[s.col]]
          if (x == null || y == null) return x == null && y == null ? 0 : (x == null) === s.nullsFirst ? -1 : 1
          return (x < y ? -1 : x > y ? 1 : 0) * (s.asc ? 1 : -1)
        })
      }
      return { data: hit.slice(0, max).map(r => ({ ...r })), error: null, ...(wantCount ? { count: hit.length } : {}) }
    }
    const settle = (): Promise<{ data: any; error: any }> => {
      opts.onOp?.()
      if (opts.hang?.(name, mode, patch)) {
        return new Promise(resolve => {
          const done = () => resolve({ data: null, error: { message: 'AbortError: The operation was aborted' } })
          if (signal?.aborted) done(); else signal?.addEventListener('abort', done)
        })
      }
      return Promise.resolve(run())
    }
    const b: any = {
      select: (_cols?: string, o?: { count?: string }) => { if (o?.count) wantCount = true; return b },
      insert: (p: any) => { mode = 'insert'; patch = p; return b },
      upsert: (p: any) => { mode = 'upsert'; patch = p; return b },
      update: (p: any) => { mode = 'update'; patch = p; return b },
      eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return b },
      is: (c: string, v: unknown) => { filters.push(r => (v === null ? r[c] == null : r[c] === v)); return b },
      not: (c: string, op: string, v: unknown) => {
        if (op === 'in' && typeof v === 'string') { const set = v.replace(/^\(|\)$/g, '').split(',').filter(Boolean).map(s => s.replace(/^"|"$/g, '')); filters.push(r => !set.includes(String(r[c]))); return b }
        if (op !== 'is' || v !== null) throw new Error('fake: not')
        filters.push(r => r[c] != null)
        return b
      },
      abortSignal: (sg: AbortSignal) => { signal = sg; return b },
      lt: (c: string, v: string) => { filters.push(r => r[c] != null && r[c] < v); return b },
      in: (c: string, vs: unknown[]) => { filters.push(r => vs.includes(r[c])); return b },
      or: (s: string) => {
        const parts = s.split(',').map(p => { const [c, op, ...v] = p.split('.'); return { c, op, v: v.join('.') } })
        filters.push(r => parts.some(p => cmp(r, p.c, p.op, p.v)))
        return b
      },
      order: (col: string, o: { ascending?: boolean; nullsFirst?: boolean } = {}) => { sort = { col, asc: o.ascending !== false, nullsFirst: !!o.nullsFirst }; return b },
      limit: (n: number) => { max = n; return b },
      maybeSingle: () => settle().then(r => ({ data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error })),
      single: () => settle().then(r => ({ data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error })),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => settle().then(res, rej),
    }
    return b
  }
  // The one stored function the cloud code calls (migration 036). Same rules as the SQL: an open obligation on the ledger row,
  // and its request either done building or holding a different adopted session; least recently tried first, at most 200.
  const rpc = (fn: string, args: { p_limit?: number } = {}) => {
    let signal: AbortSignal | null = null
    const run = (): { data: any; error: any } => {
      const f = opts.fault?.(`rpc:${fn}`, 'rpc', args)
      if (f) return { data: null, error: { message: f } }
      if (fn !== 'cloud_ledger_sweep_rows') return { data: null, error: { message: `fake: unknown function ${fn}` } }
      const reqs = tables.mc_requests ?? []
      const hit = (tables.cloud_sessions ?? []).filter(l => (l.ended_at == null || l.cost_recorded_at == null) && (() => {
        const q = reqs.find(r => r.id === l.request_id)
        return !!q && (q.status !== 'in_progress' || (q.cloud_session_id != null && q.cloud_session_id !== l.session_id))
      })())
      hit.sort((a, b) => {
        if ((a.last_attempt_at == null) !== (b.last_attempt_at == null)) return a.last_attempt_at == null ? -1 : 1
        if (a.last_attempt_at !== b.last_attempt_at) return a.last_attempt_at < b.last_attempt_at ? -1 : 1
        return a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0
      })
      const lim = Math.min(Math.max(args.p_limit ?? 200, 1), 200)
      return { data: hit.slice(0, lim).map(r => ({ session_id: r.session_id, request_id: r.request_id, discovered_at: r.discovered_at })), error: null }
    }
    const settle = (): Promise<{ data: any; error: any }> => {
      opts.onOp?.()
      if (opts.hang?.(`rpc:${fn}`, 'rpc', args)) {
        return new Promise(resolve => {
          const done = () => resolve({ data: null, error: { message: 'AbortError: The operation was aborted' } })
          if (signal?.aborted) done(); else signal?.addEventListener('abort', done)
        })
      }
      return Promise.resolve(run())
    }
    const q: any = {
      abortSignal: (sg: AbortSignal) => { signal = sg; return q },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => settle().then(res, rej),
    }
    return q
  }
  return { from, rpc } as any
}

// ---- diff / tree / summary fixtures ---------------------------------------------------------------

// A blob entry carries a size, as GitHub's recursive tree does; pass `null` for an entry without one.
export const ent = (path: string, sha: string, mode = '100644', type = 'blob', size: number | null = type === 'blob' ? 100 : null) => ({ path, sha, mode, type, ...(size === null ? {} : { size }) })
// lib/a.ts is "a\n" at base and "b\n" at head: the one-hunk diff below really turns one into the other, so the
// review-input proof (lib/review-diff.ts) passes on the happy path. Blob ids are real git ids.
export const sha1 = (text: string) => gitBlobSha(Buffer.from(text, 'utf8'))
export const A1 = sha1('a\n')
export const A2 = sha1('b\n')
export const baseTree = () => [ent('lib/a.ts', A1), ent('package.json', 'p1'), ent('vercel.json', 'v1')]
export const headTree = () => [ent('lib/a.ts', A2), ent('package.json', 'p1'), ent('vercel.json', 'v1')]
export const hunk = (path: string) => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`
export const diffOf = (paths: string[]) => paths.map(hunk).join('')
export const summaryText = (o: { head?: string; notes?: string; tests?: string; changed?: string } = {}) =>
  `Done.\n## MC-BUILD-SUMMARY\nHEAD_SHA: ${o.head ?? HEAD}\nCHANGED: ${o.changed ?? 'lib/a.ts'}\nTESTS_COMMAND: npx vitest run\nTESTS_RESULT: ${o.tests ?? 'passed'}\nNOTES: ${o.notes ?? 'ok'}\n## END\n`

// ---- the world ------------------------------------------------------------------------------------

export type Rig = ReturnType<typeof rig>

// `callMs`: latency of every Anthropic, GitHub, reviewer and Telegram call (never longer than the call's timeout).
// `dbMs`: latency of every database call. Both move the fake clock.
export function rig(o: { callMs?: number; dbMs?: number; env?: Record<string, string | undefined> } = {}) {
  const callMs = o.callMs ?? 0
  const clock = { t: T0 }
  const tick = (ms: number) => { clock.t += ms }
  const tables: Record<string, Row[]> = {
    mc_requests: [], cloud_sessions: [], model_costs: [], cloud_build_events: [], tasks: [{ id: 't1', codex_qc_status: null }],
    projects: [{ id: 'p1', repo_url: `https://github.com/${REPO}` }],
  }
  const x: any = { clock, tick, tables, env: o.env ?? ENV, fault: null as Fault | null, hang: null as null | ((t: string, m: string, p: any) => boolean) }
  x.dbMs = o.dbMs ?? 0
  x.db = memDb(tables, { fault: (t, m, p) => x.fault?.(t, m, p) ?? null, hang: (t, m, p) => x.hang?.(t, m, p) ?? false, onOp: () => tick(x.dbMs) })

  // Anthropic
  const sessions = new Map<string, any>()
  const calls = { get: [] as string[], archive: [] as string[], interrupt: [] as string[], list: [] as any[] }
  const hooks: { onGet?: (id: string) => void; failGet: Set<string>; failArchive: Set<string>; archiveNoop: boolean } = { failGet: new Set(), failArchive: new Set(), archiveNoop: false }
  let listImpl: (q: any, t: number) => { data: SessionLite[]; nextPage: string | null } = () => ({ data: [], nextPage: null })
  const api: CloudApi = {
    getSession: async (id, t) => {
      calls.get.push(id); tick(Math.min(callMs, t)); hooks.onGet?.(id)
      if (hooks.failGet.has(id)) throw new Error('anthropic boom')
      return { ...sessions.get(id) } as SessionLite
    },
    archiveSession: async (id, t) => {
      calls.archive.push(id); tick(Math.min(callMs, t))
      if (hooks.failArchive.has(id)) throw new Error('archive boom')
      const s = sessions.get(id)
      if (!hooks.archiveNoop) s.archived_at = iso(clock.t)
      return { ...s }
    },
    interrupt: async (id, t) => { calls.interrupt.push(id); tick(Math.min(callMs, t)); sessions.get(id).status = 'idle' },
    readFinal: async (id, t) => {
      tick(Math.min(callMs, t))
      const f = sessions.get(id).final ?? {}
      return { stopReason: f.stopReason ?? 'end_turn', errored: !!f.errored, lastAgentText: f.text ?? null }
    },
    listSessions: async (q, t) => { calls.list.push(q); tick(Math.min(callMs, t)); return listImpl(q, t) },
  }

  // GitHub
  const g = {
    branches: new Map<string, string>([['main', BASE]]),
    blobs: new Map<string, Buffer>([[A1, Buffer.from('a\n')], [A2, Buffer.from('b\n')]]),
    repos: new Set<string>(),
    trees: new Map<string, { entries: any[]; truncated: boolean }>([[BASE, { entries: baseTree(), truncated: false }], [HEAD, { entries: headTree(), truncated: false }]]),
    mergeBase: BASE as string | null,
    diff: diffOf(['lib/a.ts']) as string | Error,
    prs: [] as Array<PullInfo & { title?: string; body?: string }>,
    statuses: [] as Array<{ sha: string; state: string; description: string }>,
    calls: { branchHead: [] as string[], mergeBase: 0, tree: [] as string[], compare: [] as Array<[string, string]>, writes: [] as string[], blobs: [] as string[] },
    faults: new Set<string>(),
    onPr: null as null | (() => void),
  }
  const crash = (k: string) => { if (g.faults.delete(k)) throw new Error(`crash:${k}`) }
  const github: FinishDeps['github'] = {
    branchHead: async (r, branch, t) => { tick(Math.min(callMs, t)); g.repos.add(r); g.calls.branchHead.push(branch); return g.branches.get(branch) ?? null },
    mergeBase: async (r, _b, _h, t) => { tick(Math.min(callMs, t)); g.repos.add(r); g.calls.mergeBase++; return g.mergeBase },
    blob: async (r, sha, t) => {
      tick(Math.min(callMs, t)); g.repos.add(r); g.calls.blobs.push(sha)
      const b = g.blobs.get(sha)
      if (!b) throw new GitHubHttpError(404, 'no such blob')
      return b
    },
    tree: async (r, sha, ms) => {
      tick(Math.min(callMs, ms)); g.repos.add(r); g.calls.tree.push(sha)
      const t = g.trees.get(sha)
      if (!t) throw new Error(`fake: no tree for ${sha}`)
      return t
    },
    compareDiff: async (r, base, head, t) => {
      tick(Math.min(callMs, t)); g.repos.add(r); g.calls.compare.push([base, head]); crash('compare')
      if (g.diff instanceof Error) throw g.diff
      return g.diff
    },
    pulls: async (r, branch, t) => { tick(Math.min(callMs, t)); g.repos.add(r); return g.prs.filter(p => p.head_ref === branch) },
    write: async (op: any, ctx: any, t: number) => {
      tick(Math.min(callMs, t)); g.repos.add(ctx.repo); g.calls.writes.push(op.kind)
      const rb = reviewBranchFor(ctx.requestId)
      if (op.kind === 'create_ref') {
        if (g.branches.has(rb)) throw new GitHubHttpError(422, 'Reference already exists')
        g.branches.set(rb, ctx.rowHeadSha)
        crash('create_ref:after')
        return { status: 201 }
      }
      if (op.kind === 'set_status') { g.statuses.push({ sha: op.sha, state: op.state, description: op.description }); return { status: 201 } }
      g.onPr?.()
      const n = g.prs.length + 1
      g.prs.push({
        number: n, html_url: `https://github.com/${REPO}/pull/${n}`, state: 'open', merged: false, draft: true, base_ref: 'main', head_ref: rb,
        head_sha: ctx.rowHeadSha, head_repo: REPO, base_repo: REPO, title: op.title, body: op.body,
      } as PullInfo)
      crash('pr:after')
      return { status: 201, url: `https://github.com/${REPO}/pull/${n}`, number: n }
    },
  }

  // QC, Telegram
  const qc = {
    calls: [] as any[],
    impl: (async () => ({ verdict: 'SHIP', notes: 'looks fine' })) as (a: any) => Promise<any>,
  }
  const sent: string[] = []
  const tg = { ok: true }
  // Task completion (the review -> done transition): records each call; completes once per task, like the real one.
  const completions: any[] = []
  const completed = new Set<string>()
  let n = 0
  const deps = (over: Partial<FinishDeps> = {}): FinishDeps => ({
    api, supabase: x.db, github, env: x.env, now: () => clock.t, uuid: () => `lease-${++n}`,
    qc: async a => { qc.calls.push(a); tick(Math.min(callMs, a.timeoutMs)); return qc.impl(a) },
    completeTask: async a => { completions.push(a); const first = !completed.has(a.taskId); completed.add(a.taskId); return { completed: first } },
    telegram: async (text, t) => { tick(Math.min(callMs, t)); sent.push(text); return tg.ok },
    ...over,
  })

  // A build that is finished and waiting to be finished: idle session, marker set, nothing pinned.
  const seedBuild = (k = 1, over: Row = {}, session: Row = {}): { id: string; sid: string } => {
    const id = uid(k)
    const sid = `sess_${k}`
    tables.mc_requests.push({
      id, title: `Build ${k}`, request_text: 'SECRET-REQUEST-TEXT @everyone', plan: 'SECRET-PLAN', project_id: 'p1', task_id: 't1', status: 'in_progress',
      cloud_start_claimed_at: iso(T0 - 600_000), cloud_repo: REPO, cloud_session_id: sid, cloud_branch: `mc-build-${id}`, cloud_head_sha: null, cloud_base_sha: null,
      cloud_finish_requested_at: iso(T0 - 1000), cloud_finish_lease_id: null, cloud_finish_lease_at: null, cloud_probed_at: null,
      cloud_paths_checked_at: null, cloud_paths: null, cloud_qc: null, cloud_pr_url: null, cloud_notified_at: null, cloud_outcome: null,
      blocker: null, result_summary: null,
      ...over,
    })
    tables.cloud_sessions.push({ session_id: sid, request_id: id, discovered_at: iso(T0 - 600_000), session_created_at: iso(T0 - 600_000), last_attempt_at: null, ended_at: null, cost_recorded_at: null, cost_cents: null })
    sessions.set(sid, {
      id: sid, status: 'idle', archived_at: null, agent: { model: { id: 'claude-sonnet-5-5' } },
      usage: { input_tokens: 100, output_tokens: 50, list_cost: { amount: '150', currency: 'USD' } },
      final: { stopReason: 'end_turn', text: summaryText() }, ...session,
    })
    g.branches.set(`mc-build-${id}`, HEAD)
    return { id, sid }
  }

  const row = (id: string): Row => tables.mc_requests.find(r => r.id === id)!
  const costRows = () => tables.model_costs

  Object.assign(x, {
    sessions, calls, hooks, api, g, github, qc, sent, tg, deps, seedBuild, row, costRows, completions,
    setList: (f: typeof listImpl) => { listImpl = f },
  })
  return x as {
    clock: { t: number }; tick: (ms: number) => void; tables: Record<string, Row[]>; env: Record<string, string | undefined>; fault: Fault | null; hang: null | ((t: string, m: string, p: any) => boolean); db: any; dbMs: number
    sessions: Map<string, any>; calls: typeof calls; hooks: typeof hooks; api: CloudApi; g: typeof g; github: FinishDeps['github']; qc: typeof qc
    sent: string[]; tg: { ok: boolean }; deps: (over?: Partial<FinishDeps>) => FinishDeps; completions: any[]
    seedBuild: (k?: number, over?: Row, session?: Row) => { id: string; sid: string }
    row: (id: string) => Row; costRows: () => Row[]; setList: (f: typeof listImpl) => void
  }
}
