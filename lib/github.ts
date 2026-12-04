import { cleanEnv } from '@/lib/env-clean'
import { gitBlobSha } from '@/lib/review-diff'

export async function fetchGitHubDiff(commitUrl: string): Promise<string> {
  const match = commitUrl.match(/github\.com\/([^/]+)\/([^/]+)\/commit\/([a-f0-9]+)/i)
  if (!match) throw new Error(`Invalid GitHub commit URL: ${commitUrl}`)
  const [, owner, repo, sha] = match
  return fetchDiff(`https://api.github.com/repos/${owner}/${repo}/commits/${sha}`)
}

export function parsePrUrl(prUrl: string): { owner: string; repo: string; number: number } | null {
  const match = prUrl.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/)
  return match ? { owner: match[1], repo: match[2], number: Number(match[3]) } : null
}

// Pinned to the PR's current head: diffs base...head by SHA, so later pushes cannot change what was reviewed.
export async function fetchGitHubPrDiff(prUrl: string): Promise<{ diff: string; headSha: string }> {
  const pr = parsePrUrl(prUrl)
  if (!pr) throw new Error(`Invalid GitHub pull request URL: ${prUrl}`)
  const repo = `https://api.github.com/repos/${pr.owner}/${pr.repo}`
  const meta = JSON.parse(await fetchDiff(`${repo}/pulls/${pr.number}`, 'application/vnd.github+json')) as {
    base?: { sha?: string }; head?: { sha?: string }
  }
  const baseSha = meta.base?.sha
  const headSha = meta.head?.sha
  if (!baseSha || !headSha) throw new Error(`GitHub returned no base/head SHA for ${prUrl}`)
  return { diff: await fetchDiff(`${repo}/compare/${baseSha}...${headSha}`), headSha }
}

async function fetchDiff(apiUrl: string, accept = 'application/vnd.github.diff'): Promise<string> {
  const pat = process.env.GITHUB_PAT
  if (!pat) throw new Error('GITHUB_PAT not configured')
  const res = await fetch(
    apiUrl,
    {
      headers: {
        Accept: accept,
        Authorization: `token ${pat}`,
      },
    }
  )
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`GitHub API error ${res.status}: ${body}`)
  }
  return res.text()
}

// ---- cloud builds (step 3, piece 2) ------------------------------------------------------------
// Reads use GITHUB_PAT. The only writes are in cloudReviewWrite below, which uses the review token.

// `throttled`: GitHub's answer was a rate limit, not a verdict on the request. GitHub uses 429 and also 403 for this
// (primary limit: x-ratelimit-remaining 0; secondary limit: retry-after and/or a "secondary rate limit" message).
// A throttled error is always transient: callers defer, never turn it into an outcome.
export class GitHubHttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public rateLimit: { remaining: string | null; retryAfter: string | null; secondary: boolean } = { remaining: null, retryAfter: null, secondary: false },
  ) {
    super(message)
  }

  get throttled(): boolean {
    if (this.status === 429) return true
    return this.status === 403 && (this.rateLimit.remaining === '0' || this.rateLimit.retryAfter !== null || this.rateLimit.secondary)
  }
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA_RE = /^[0-9a-f]{40}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type GhOpts = { timeoutMs?: number; token?: string; fetchImpl?: typeof fetch }

function assertRepo(repo: string): void {
  if (!REPO_RE.test(repo)) throw new Error(`Invalid repo: ${repo}`)
}

async function ghRequest(path: string, accept: string, opts: GhOpts, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const token = opts.token ?? cleanEnv(process.env.GITHUB_PAT)
  if (!token) throw new Error('GitHub token not configured')
  const f = opts.fetchImpl ?? fetch
  return f(`https://api.github.com${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Accept: accept,
      Authorization: `token ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined,
  })
}

async function httpError(res: Response): Promise<GitHubHttpError> {
  const body = await res.text().catch(() => '')
  return new GitHubHttpError(res.status, `GitHub API error ${res.status}: ${body.slice(0, 200)}`, {
    remaining: res.headers.get('x-ratelimit-remaining'),
    retryAfter: res.headers.get('retry-after'),
    secondary: /secondary rate limit/i.test(body),
  })
}

async function ghJson<T>(path: string, opts: GhOpts, allow404 = false): Promise<T | null> {
  const res = await ghRequest(path, 'application/vnd.github+json', opts)
  if (allow404 && res.status === 404) return null
  if (!res.ok) throw await httpError(res)
  return (await res.json()) as T
}

// Diff of base...head by SHA. A diff GitHub refuses as too large throws (the caller counts that as a reviewer error).
export async function fetchGitHubCompareDiff(repo: string, base: string, head: string, opts: GhOpts = {}): Promise<string> {
  assertRepo(repo)
  if (!SHA_RE.test(base) || !SHA_RE.test(head)) throw new Error('compare needs full 40-character shas')
  const res = await ghRequest(`/repos/${repo}/compare/${base}...${head}`, 'application/vnd.github.diff', opts)
  if (!res.ok) throw await httpError(res)
  return res.text()
}

// Head sha of a branch, or null when the branch does not exist.
export async function readBranchHead(repo: string, branch: string, opts: GhOpts = {}): Promise<string | null> {
  assertRepo(repo)
  const ref = await ghJson<{ object?: { sha?: string } }>(`/repos/${repo}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, opts, true)
  return ref?.object?.sha ?? null
}

// merge-base of a base branch (main) and a head sha, or null when they share no history.
export async function readMergeBase(repo: string, base: string, head: string, opts: GhOpts = {}): Promise<string | null> {
  assertRepo(repo)
  if (!SHA_RE.test(head)) throw new Error('merge-base needs a full 40-character head sha')
  const cmp = await ghJson<{ merge_base_commit?: { sha?: string } }>(
    `/repos/${repo}/compare/${encodeURIComponent(base)}...${head}?per_page=1`, opts, true)
  return cmp?.merge_base_commit?.sha ?? null
}

// Exact bytes of a git blob by sha (base64 body). Checks the byte length and re-hashes the bytes, so a wrong or
// truncated body throws instead of being trusted. Used to prove the reviewer's diff (lib/review-diff.ts).
export async function readBlob(repo: string, sha: string, opts: GhOpts = {}): Promise<Buffer> {
  assertRepo(repo)
  if (!SHA_RE.test(sha)) throw new Error('blob read needs a full 40-character sha')
  const b = await ghJson<{ content?: string; encoding?: string; size?: number }>(`/repos/${repo}/git/blobs/${sha}`, opts)
  if (!b || b.encoding !== 'base64' || typeof b.content !== 'string') throw new GitHubHttpError(422, 'GitHub returned a blob in an unexpected form')
  const bytes = Buffer.from(b.content, 'base64')
  if ((typeof b.size === 'number' && b.size !== bytes.byteLength) || gitBlobSha(bytes) !== sha) {
    throw new GitHubHttpError(422, 'GitHub returned a blob that does not match its sha')
  }
  return bytes
}

// size: bytes of a blob entry, from GitHub's recursive tree (absent on trees and on entries saved before this field).
export type GitTreeEntry = { path: string; mode: string; type: string; sha: string; size?: number }

export async function readTree(repo: string, sha: string, opts: GhOpts = {}): Promise<{ entries: GitTreeEntry[]; truncated: boolean }> {
  assertRepo(repo)
  if (!SHA_RE.test(sha)) throw new Error('tree read needs a full 40-character sha')
  const t = await ghJson<{ tree?: GitTreeEntry[]; truncated?: boolean }>(`/repos/${repo}/git/trees/${sha}?recursive=1`, opts)
  // A body without a tree is not an empty tree: read as empty, every base path would look removed. Throw (transient).
  const tree = t?.tree
  if (!Array.isArray(tree)) throw new Error('GitHub returned a tree in an unexpected form')
  return { entries: tree, truncated: t?.truncated === true }
}

export type PullInfo = {
  number: number; html_url: string; state: string; merged: boolean; draft: boolean
  base_ref: string; head_ref: string; head_sha: string; head_repo: string | null; base_repo: string | null
}

// Every PR (any state) whose head is `<owner>:<branch>` on this repo.
export async function listPullsForHead(repo: string, branch: string, opts: GhOpts = {}): Promise<PullInfo[]> {
  assertRepo(repo)
  const owner = repo.split('/')[0]
  const rows = await ghJson<Array<{
    number: number; html_url: string; state: string; merged_at: string | null; draft: boolean
    base: { ref: string; repo?: { full_name?: string } | null }; head: { ref: string; sha: string; repo?: { full_name?: string } | null }
  }>>(`/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=5`, opts)
  return (rows ?? []).map(p => ({
    number: p.number, html_url: p.html_url, state: p.state, merged: p.merged_at !== null, draft: p.draft,
    base_ref: p.base.ref, head_ref: p.head.ref, head_sha: p.head.sha,
    head_repo: p.head.repo?.full_name ?? null, base_repo: p.base.repo?.full_name ?? null,
  }))
}

// ---- the single write helper (spec § Git containment item 6) -----------------------------------
// The ref name is built from the row's uuid here, never from the caller's strings; the PR is a draft into main of
// an allowlisted repo; the status is mc/codex-qc on the row's head sha only. No update, delete or merge exists in
// this file. Anything else throws.

export type ReviewWrite =
  | { kind: 'create_ref' }
  | { kind: 'open_draft_pr'; title: string; body: string }
  | { kind: 'set_status'; sha: string; state: 'success' | 'failure'; description: string }

export type ReviewWriteCtx = {
  repo: string
  allowedRepos: string[]   // parsed from the allowlist setting
  rowHeadSha: string       // the row's cloud_head_sha
  requestId: string        // the row id
}

export const REVIEW_STATUS_CONTEXT = 'mc/codex-qc'
export const reviewBranchFor = (requestId: string) => `mc-review-${requestId.toLowerCase()}`

export async function cloudReviewWrite(op: ReviewWrite, ctx: ReviewWriteCtx, opts: GhOpts = {}): Promise<{ status: number; url?: string; number?: number }> {
  assertRepo(ctx.repo)
  if (!ctx.allowedRepos.map(r => r.trim().toLowerCase()).includes(ctx.repo.toLowerCase())) throw new Error('Review write refused: repo is not allowlisted')
  if (!UUID_RE.test(ctx.requestId)) throw new Error('Review write refused: request id is not a uuid')
  if (!SHA_RE.test(ctx.rowHeadSha)) throw new Error('Review write refused: row has no pinned head sha')
  const token = opts.token ?? cleanEnv(process.env.CLOUD_BUILD_REVIEW_TOKEN)
  if (!token) throw new Error('Review write refused: review token not configured')
  const wopts = { ...opts, token }
  const branch = reviewBranchFor(ctx.requestId)

  switch (op.kind) {
    case 'create_ref': {
      const res = await ghRequest(`/repos/${ctx.repo}/git/refs`, 'application/vnd.github+json', wopts,
        { method: 'POST', body: { ref: `refs/heads/${branch}`, sha: ctx.rowHeadSha } })
      if (!res.ok) throw await httpError(res)
      return { status: res.status }
    }
    case 'open_draft_pr': {
      const res = await ghRequest(`/repos/${ctx.repo}/pulls`, 'application/vnd.github+json', wopts,
        { method: 'POST', body: { title: op.title.slice(0, 200), head: branch, base: 'main', body: op.body, draft: true } })
      if (!res.ok) throw await httpError(res)
      const pr = (await res.json()) as { html_url?: string; number?: number }
      return { status: res.status, url: pr.html_url, number: pr.number }
    }
    case 'set_status': {
      if (op.sha !== ctx.rowHeadSha) throw new Error('Review write refused: status goes only on the row head sha')
      if (op.state !== 'success' && op.state !== 'failure') throw new Error('Review write refused: bad status state')
      const res = await ghRequest(`/repos/${ctx.repo}/statuses/${op.sha}`, 'application/vnd.github+json', wopts,
        { method: 'POST', body: { state: op.state, context: REVIEW_STATUS_CONTEXT, description: op.description.slice(0, 140) } })
      if (!res.ok) throw await httpError(res)
      return { status: res.status }
    }
    default:
      throw new Error('Review write refused: unknown operation')
  }
}
