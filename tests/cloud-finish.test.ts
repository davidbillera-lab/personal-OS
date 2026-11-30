/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => { throw new Error('inject a client') } }))

import {
  callTimeout, checkDiffCoversPaths, diffTrees, fenceForGitHub, makeDeadline, parseCloudSummary, parseDiffFiles,
  plainForTelegram, protectedPathReason, timeLeft, uuidV5, type PathChange,
} from '@/lib/cloud-build'
import { cloudReviewWrite } from '@/lib/github'

const SHA = 'a'.repeat(40)
const SHA2 = 'b'.repeat(40)
const ID = '0b7c2b1e-4c1a-4f7e-9d2a-1f3e5a7c9b11'

const block = (over: Record<string, string> = {}) => {
  const f = { HEAD_SHA: SHA, CHANGED: 'lib/a.ts\nlib/b.ts', TESTS_COMMAND: 'npx vitest run', TESTS_RESULT: 'passed', NOTES: 'all good', ...over }
  return `Done.\n## MC-BUILD-SUMMARY\n${Object.entries(f).filter(([, v]) => v !== '__omit__').map(([k, v]) => `${k}: ${v}`).join('\n')}\n## END\n`
}

describe('parseCloudSummary', () => {
  it('parses a good block', () => {
    expect(parseCloudSummary(block())).toEqual({
      ok: true, headSha: SHA, changed: ['lib/a.ts', 'lib/b.ts'], testsCommand: 'npx vitest run', testsResult: 'passed', notes: 'all good',
    })
  })
  it('blocks failed / not_run tests, with the tests reason', () => {
    for (const r of ['failed', 'not_run']) expect(parseCloudSummary(block({ TESTS_RESULT: r }))).toMatchObject({ ok: false, reason: 'tests failed / not run, per agent' })
  })
  it('blocks a missing block, a malformed one, and two blocks', () => {
    expect(parseCloudSummary('no block here')).toMatchObject({ ok: false, reason: 'no valid summary' })
    expect(parseCloudSummary(null)).toMatchObject({ ok: false, reason: 'no valid summary' })
    expect(parseCloudSummary(block({ TESTS_RESULT: 'passed | failed | not_run' }))).toMatchObject({ ok: false, reason: 'no valid summary' })
    expect(parseCloudSummary(block({ TESTS_COMMAND: '__omit__' }))).toMatchObject({ ok: false, reason: 'no valid summary' })
    expect(parseCloudSummary(block() + block())).toMatchObject({ ok: false, reason: 'no valid summary' })
    expect(parseCloudSummary('## MC-BUILD-SUMMARY\nCHANGED: x')).toMatchObject({ ok: false, reason: 'no valid summary' })
  })
  it('blocks CHANGED: none', () => {
    expect(parseCloudSummary(block({ CHANGED: 'none' }))).toMatchObject({ ok: false, reason: 'agent reports no change' })
    expect(parseCloudSummary(block({ CHANGED: '"none"' }))).toMatchObject({ ok: false, reason: 'agent reports no change' })
  })
  it('blocks a missing or non-40-character HEAD_SHA', () => {
    for (const v of ['__omit__', 'abc123', 'z'.repeat(40), `${SHA}0`]) {
      expect(parseCloudSummary(block({ HEAD_SHA: v }))).toMatchObject({ ok: false, reason: 'the tested commit is not the pushed commit' })
    }
  })
  it('accepts an upper-case sha and CRLF, and lowercases it', () => {
    const r = parseCloudSummary(block({ HEAD_SHA: SHA.toUpperCase() }).replace(/\n/g, '\r\n'))
    expect(r).toMatchObject({ ok: true, headSha: SHA })
  })
})

describe('per-destination escaping of agent text', () => {
  const nasty = 'notes ``` closing fence\n````\n@someone [link](http://x.test) *bold* _it_ `code`'
  it('GitHub: the fence is longer than any backtick run, and the cap applies before fencing', () => {
    const out = fenceForGitHub(nasty)
    const fence = out.split('\n')[0]
    expect(fence.length).toBe(5) // the text contains a 4-backtick run
    expect(out.endsWith(fence)).toBe(true)
    const inner = out.split('\n').slice(1, -1).join('\n')
    expect(inner.includes(fence)).toBe(false) // nothing inside can close it
    const long = fenceForGitHub('`'.repeat(3000))
    expect(long.split('\n')[0].length).toBeLessThanOrEqual(2001) // capped to 2000 chars first, then fenced one longer
    expect(long.split('\n')[1].length).toBeLessThanOrEqual(2000)
  })
  it('GitHub: a plain text gets a three-backtick fence', () => {
    expect(fenceForGitHub('hello')).toBe('```\nhello\n```')
  })
  it('Telegram: plain text, capped, control characters dropped, formatting characters untouched', () => {
    expect(plainForTelegram(nasty)).toBe(nasty.replace('@someone', '@‍someone')) // only the @ of the @name is defused
    expect(plainForTelegram('a\u0000b\u0007c\nd')).toBe('abc\nd')
    expect(plainForTelegram('x'.repeat(5000)).length).toBe(2000)
  })
})

describe('deadline helpers', () => {
  it('callTimeout is min(cap, remaining - 10 s)', () => {
    const d = makeDeadline(1_000_000, 280_000)
    expect(timeLeft(d, 1_000_000)).toBe(280_000)
    expect(callTimeout(d, 20_000, 1_000_000)).toBe(20_000)
    expect(callTimeout(d, 120_000, 1_000_000)).toBe(120_000)
    expect(callTimeout(d, 120_000, 1_000_000 + 200_000)).toBe(70_000)
    expect(callTimeout(d, 20_000, 1_000_000 + 275_000)).toBeLessThanOrEqual(0)
  })
})

describe('uuidV5', () => {
  it('matches the RFC 4122 DNS example and is stable per session id', () => {
    expect(uuidV5('python.org', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('886313e1-3b8a-5372-9b90-0c9aee199e5d')
    expect(uuidV5('sesn_1')).toBe(uuidV5('sesn_1'))
    expect(uuidV5('sesn_1')).not.toBe(uuidV5('sesn_2'))
  })
})

describe('tree diff and protected paths', () => {
  const e = (path: string, sha: string, mode = '100644', type = 'blob') => ({ path, sha, mode, type })
  it('returns added, modified and removed paths (a rename is both sides) and skips tree entries', () => {
    const base = [e('src', 't1', '040000', 'tree'), e('a.txt', '1'), e('old.txt', '2'), e('same.txt', '3')]
    const head = [e('src', 't2', '040000', 'tree'), e('a.txt', '9'), e('new.txt', '2'), e('same.txt', '3')]
    expect(diffTrees(base, head).map(c => `${c.status}:${c.path}`)).toEqual(['modified:a.txt', 'added:new.txt', 'removed:old.txt'])
  })
  it('refuses protected, submodule, symlink and .gitmodules changes', () => {
    const ch = (path: string, new_mode = '100644'): PathChange => ({ path, status: 'added', old_sha: null, new_sha: '1', old_mode: null, new_mode })
    expect(protectedPathReason([ch('lib/a.ts')])).toBeNull()
    expect(protectedPathReason([ch('package.json')])).toContain('package.json')
    expect(protectedPathReason([ch('.github/workflows/x.yml')])).toContain('.github/workflows/x.yml')
    expect(protectedPathReason([ch('vendor/sub', '160000')])).toContain('submodule')
    expect(protectedPathReason([ch('link', '120000')])).toContain('symlink')
    expect(protectedPathReason([ch('.gitmodules')])).toContain('.gitmodules')
  })
})

describe('diff vs cloud_paths', () => {
  const hunk = (path: string) => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`
  const mod = (path: string): PathChange => ({ path, status: 'modified', old_sha: '1', new_sha: '2', old_mode: '100644', new_mode: '100644' })

  it('passes when the paths match and each changed blob has a hunk', () => {
    expect(checkDiffCoversPaths(hunk('a.ts') + hunk('b.ts'), [mod('a.ts'), mod('b.ts')])).toEqual({ ok: true })
  })
  it('blocks a path set mismatch in either direction', () => {
    expect(checkDiffCoversPaths(hunk('a.ts'), [mod('a.ts'), mod('b.ts')])).toMatchObject({ ok: false })
    expect(checkDiffCoversPaths(hunk('a.ts') + hunk('b.ts'), [mod('a.ts')])).toMatchObject({ ok: false })
  })
  it('blocks a binary change and a changed blob with no hunk', () => {
    // an image passes this pre-filter (proven later by blob id and mode); an executable or loadable binary does not
    const bin = 'diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n'
    expect(checkDiffCoversPaths(bin, [mod('i.png')])).toEqual({ ok: true })
    const wasm = 'diff --git a/m.wasm b/m.wasm\nindex 1..2 100644\nBinary files a/m.wasm and b/m.wasm differ\n'
    expect(checkDiffCoversPaths(wasm, [mod('m.wasm')])).toMatchObject({ ok: false, reason: expect.stringMatching(/binary file \(\.wasm\)/) })
    const empty = 'diff --git a/a.ts b/a.ts\nindex 1..2 100644\n'
    expect(checkDiffCoversPaths(empty, [mod('a.ts')])).toMatchObject({ ok: false })
  })
  it('allows a mode-only change and an exact rename, requires both sides of a rename', () => {
    const modeOnly = 'diff --git a/s.sh b/s.sh\nold mode 100644\nnew mode 100755\n'
    expect(checkDiffCoversPaths(modeOnly, [{ ...mod('s.sh'), old_sha: '1', new_sha: '1', new_mode: '100755' }])).toEqual({ ok: true })
    const rename = 'diff --git a/o.ts b/n.ts\nsimilarity index 100%\nrename from o.ts\nrename to n.ts\n'
    const changes: PathChange[] = [
      { path: 'n.ts', status: 'added', old_sha: null, new_sha: '5', old_mode: null, new_mode: '100644' },
      { path: 'o.ts', status: 'removed', old_sha: '5', new_sha: null, old_mode: '100644', new_mode: null },
    ]
    expect(checkDiffCoversPaths(rename, changes)).toEqual({ ok: true })
    expect(checkDiffCoversPaths(rename, [changes[0]])).toMatchObject({ ok: false }) // old path is in the diff but not the set
    const edited = 'diff --git a/o.ts b/n.ts\nsimilarity index 80%\nrename from o.ts\nrename to n.ts\n'
    expect(checkDiffCoversPaths(edited, changes)).toMatchObject({ ok: false }) // content changed, no hunk
  })
  it('blocks an unparseable header', () => {
    expect(parseDiffFiles('diff --git "a/x y" "b/x y"\n')).toMatchObject({ ok: false })
    expect(parseDiffFiles('diff --git a/x b/y\n')).toMatchObject({ ok: false }) // sides differ with no rename lines
    expect(parseDiffFiles('')).toMatchObject({ ok: false })
  })
})

describe('cloudReviewWrite refusals and shape', () => {
  const ctx = { repo: 'davidbillera-lab/personal-OS', allowedRepos: ['davidbillera-lab/personal-OS'], rowHeadSha: SHA, requestId: ID }
  const okFetch = () => vi.fn(async () => new Response(JSON.stringify({ html_url: 'https://github.com/x/y/pull/1', number: 1 }), { status: 201 }))
  const o = (f: ReturnType<typeof okFetch>) => ({ token: 't', fetchImpl: f as unknown as typeof fetch })

  it('creates only refs/heads/mc-review-<row id> at the row head sha', async () => {
    const f = okFetch()
    await cloudReviewWrite({ kind: 'create_ref' }, ctx, o(f))
    const [url, init] = f.mock.calls[0] as unknown as [string, any]
    expect(url).toBe('https://api.github.com/repos/davidbillera-lab/personal-OS/git/refs')
    expect(JSON.parse(init.body)).toEqual({ ref: `refs/heads/mc-review-${ID}`, sha: SHA })
    expect(init.method).toBe('POST')
  })
  it('opens only a draft PR from the review ref into main', async () => {
    const f = okFetch()
    const r = await cloudReviewWrite({ kind: 'open_draft_pr', title: 'T', body: 'B' }, ctx, o(f))
    expect(r.url).toBe('https://github.com/x/y/pull/1')
    expect(JSON.parse((f.mock.calls[0] as any)[1].body)).toMatchObject({ head: `mc-review-${ID}`, base: 'main', draft: true })
  })
  it('sets only mc/codex-qc, only on the row head sha', async () => {
    const f = okFetch()
    await cloudReviewWrite({ kind: 'set_status', sha: SHA, state: 'success', description: 'ok' }, ctx, o(f))
    expect((f.mock.calls[0] as any)[0]).toContain(`/statuses/${SHA}`)
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).context).toBe('mc/codex-qc')
    await expect(cloudReviewWrite({ kind: 'set_status', sha: SHA2, state: 'success', description: 'x' }, ctx, o(f))).rejects.toThrow(/row head sha/)
    await expect(cloudReviewWrite({ kind: 'set_status', sha: SHA, state: 'error' as never, description: 'x' }, ctx, o(f))).rejects.toThrow(/bad status/)
  })
  it('refuses a repo off the allowlist, a non-uuid id, a missing head sha and an unknown operation', async () => {
    const f = okFetch()
    await expect(cloudReviewWrite({ kind: 'create_ref' }, { ...ctx, repo: 'someone/else' }, o(f))).rejects.toThrow(/allowlisted/)
    await expect(cloudReviewWrite({ kind: 'create_ref' }, { ...ctx, requestId: 'main' }, o(f))).rejects.toThrow(/uuid/)
    await expect(cloudReviewWrite({ kind: 'create_ref' }, { ...ctx, rowHeadSha: 'abc' }, o(f))).rejects.toThrow(/head sha/)
    await expect(cloudReviewWrite({ kind: 'delete_ref' } as never, ctx, o(f))).rejects.toThrow(/unknown operation/)
    await expect(cloudReviewWrite({ kind: 'merge' } as never, ctx, o(f))).rejects.toThrow(/unknown operation/)
    expect(f).not.toHaveBeenCalled()
  })
})
