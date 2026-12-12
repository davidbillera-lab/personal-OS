/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
// Step 3 piece 3a: the spec's "Handle during the build" items 2, 5, 6, 7 and 8 (the Docker test for 8 is in
// tests/cloud-ledger-sweep-pg.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real task completer (lib/codex-qc.ts) reads through createAdminSupabaseClient: point it at the rig's tables.
const h = vi.hoisted(() => ({ tables: null as any, route: vi.fn() }))
vi.mock('@/lib/supabase', async () => {
  const { memDb } = await import('./helpers/cloud-rig')
  return { createAdminSupabaseClient: () => { if (!h.tables) throw new Error('inject a client'); return memDb(h.tables) } }
})
vi.mock('@/lib/models/router', () => ({ routeTask: (...a: unknown[]) => h.route(...a) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import {
  BINARY_LIST_MAX, BINARY_READ_CONCURRENCY, INSPECT_VERSION, binaryListTooLong, boundedDb, checkBinaries, checkDiffCoversPaths, defaultFinishDeps, fenceForGitHub, finishCloudBuild, makeDeadline, plainForTelegram, reconcileCloudBuilds,
} from '@/lib/cloud-build'
import { EMPTY_BLOB_SHA, gitBlobSha, verifyReviewInput, type ReviewChange } from '@/lib/review-diff'
import { GitHubHttpError } from '@/lib/github'
import { gifBytes, pngBytes } from './helpers/binary-bytes'
import { A1, A2, BASE, baseTree, ENV, HEAD, REPO, T0, headTree, diffOf, ent, iso, rig, summaryText, uid, type Rig } from './helpers/cloud-rig'

const proof = (d: string, c: ReviewChange[], r: (s: string) => Promise<Buffer>) => verifyReviewInput(d, c, r, { sizes: new Map(c.flatMap(x => [x.old_sha, x.new_sha]).filter((x): x is string => !!x).map(x => [x, 10] as const)) }) // a small size for every blob
const ID = uid(1)
const HOUR = 3_600_000
const fin = (r: Rig, deps = r.deps(), deadline = makeDeadline(r.clock.t)) => finishCloudBuild(ID, { deadline, deps })
const reconcile = (r: Rig, deadline = makeDeadline(r.clock.t)) => reconcileCloudBuilds({ deadline, deps: r.deps() })
const setHead = (r: Rig, entries: any[]) => r.g.trees.set(HEAD, { entries, truncated: false })
const boardCalls = () => h.route.mock.calls.filter(c => (c[0] as any).purpose === 'ship_advisory_board')

beforeEach(() => { h.tables = null; h.route.mockReset() })
afterEach(() => vi.restoreAllMocks())

// ---- item 2: agent text is inert at each destination ---------------------------------------------------------------------

describe('item 2: NOTES with a closing fence, an @name, a link and Telegram formatting is literal text in both destinations', () => {
  const notes = 'done ``` closing fence\n````\n@someone @team-x [click](http://evil.test) *bold* _it_ `code` <b>x</b> &amp;'

  it('GitHub: the fence cannot be closed from inside, no @name can notify, the link stays inside the fence', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    r.sessions.get(sid).final = { text: summaryText({ notes }) }
    await fin(r)
    const lines = r.g.prs[0].body!.split('\n')
    const open = lines.findIndex(l => /^`{3,}$/.test(l) && lines.some((m, i) => i > lines.indexOf(l) && m === l))
    const fence = lines[open]
    const close = lines.indexOf(fence, open + 1)
    expect(fence.length).toBeGreaterThan(4) // longer than the 4-backtick run in the text
    const inner = lines.slice(open + 1, close).join('\n')
    expect(inner).toContain('````')
    expect(inner).toContain('[click](http://evil.test)')
    expect(inner).not.toMatch(/@[a-z]/) // every @name has a zero-width joiner after the @
    expect(inner).toContain('@\u200dsomeone')
    const outer = [...lines.slice(0, open), ...lines.slice(close + 1)].join('\n')
    expect(outer).not.toMatch(/evil\.test|someone|team-x|closing fence/)
  })

  it('Telegram: plain text, the formatting characters untouched, and the send carries no parse_mode', async () => {
    const r = rig()
    const { sid } = r.seedBuild()
    r.sessions.get(sid).final = { text: summaryText({ notes }) }
    await fin(r)
    // plain text, the formatting characters untouched; only the @ of each @name gets a zero-width joiner
    const defused = notes.replace(/@(?=[a-z])/g, '@\u200d')
    expect(defused).not.toBe(notes)
    expect(r.sent[0]).toContain(defused)
    expect(r.sent[0]).not.toMatch(/@[a-z]/)
    expect(plainForTelegram(notes)).toBe(defused)
    const fetchFn = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchFn)
    const d = defaultFinishDeps({ ...r.deps(), telegram: undefined, env: { ...ENV, TELEGRAM_BOT_TOKEN: 'tg', TELEGRAM_CHAT_ID: '42' } })
    expect(await d.telegram(r.sent[0], 5000)).toBe(true)
    const sentBody = JSON.parse((fetchFn.mock.calls[0] as any)[1].body)
    expect(sentBody).not.toHaveProperty('parse_mode')
    // the boundary itself neutralises @ (whatever text reaches it), and leaves a bare URL alone (accepted, see spec item 2)
    expect(await d.telegram('Why: file @scope/x.png changed http://example.test/a @bob', 5000)).toBe(true)
    const t2 = JSON.parse((fetchFn.mock.calls[1] as any)[1].body).text as string
    expect(t2).toBe('Why: file @\u200dscope/x.png changed http://example.test/a @\u200dbob')
    vi.unstubAllGlobals()
  })

  it('a text with no @ or backticks is only fenced', () => {
    expect(fenceForGitHub('plain')).toBe('```\nplain\n```')
    expect(fenceForGitHub('mail me at a@b.test')).toContain('a@\u200db.test')
  })
})

// ---- item 5: review-input cases ------------------------------------------------------------------------------------------

describe('item 5: binaries and text the reviewer cannot check', () => {
  // A header-valid PNG (IHDR with its CRC, an IDAT carrying `tail`, an IEND), built from bytes: global git excludes drop fixture files.
  const pngOf = (w = 180, h = 180, tail = Buffer.alloc(9)) => pngBytes(w, h, tail)
  const PNG = pngOf()
  const addBinary = (r: Rig, path: string, bytes: Buffer) => {
    const sha = gitBlobSha(bytes)
    r.g.blobs.set(sha, bytes)
    setHead(r, [...headTree(), ent(path, sha)])
    r.g.diff = diffOf(['lib/a.ts']) + `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..${sha.slice(0, 7)}\nBinary files /dev/null and b/${path} differ\n`
    return sha
  }

  it('a build that adds one PNG reaches the reviewer with the PNG listed, and the PR body and card say so', async () => {
    const r = rig()
    r.seedBuild()
    const sha = addBinary(r, 'public/logo.png', PNG)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    const line = `binary, header-checked by the pipeline (PNG, 180x180, ${PNG.length} bytes), not reviewed: public/logo.png, mode 100644, base blob none -> head blob ${sha}`
    expect(r.qc.calls).toHaveLength(1)
    expect(r.qc.calls[0].diff).toContain(line)
    expect(r.qc.calls[0].diff).toContain('NOT reviewed')
    expect(r.qc.calls[0].diff).toContain('header-checked by the pipeline')
    // the appendix heading says what the PR heading says: blob id and mode for all, the pipeline's check only for files with contents
    expect(r.qc.calls[0].diff).toContain('They are checked by blob id and mode, and each one with contents at the head was also header-checked by the pipeline (file signature matches its extension, image size read, the header fields and the specific lengths the pipeline reads (listed per format in the spec) fit inside the file; other chunks, segments, tables and payloads are not checked; not a full validation (image and font data are not decoded), so look at the file in the PR); a deleted file has no contents to check:')
    expect(r.qc.calls[0].checkedBinaries).toBe(1) // a count only, for the reviewer's trusted prompt
    expect(r.qc.calls[0].diff.startsWith(r.g.diff as string)).toBe(true) // the real diff is untouched; the list is appended
    const body = r.g.prs[0].body!
    expect(body).toContain('Binary files NOT reviewed (1)')
    expect(body).toContain(line)
    expect(body).toContain('also header-checked by the pipeline (file signature matches its extension, image size read, the header fields and the specific lengths the pipeline reads (listed per format in the spec) fit inside the file; other chunks, segments, tables and payloads are not checked; not a full validation (image and font data are not decoded), so look at the file in the PR)')
    expect(r.row(ID).cloud_qc.binaries).toEqual([{ path: 'public/logo.png', mode: '100644', old_blob: null, new_blob: sha, kind: 'PNG', width: 180, height: 180, bytes: PNG.length }])
    // the card and the ping carry the count and a pointer (never a clipped list); the full list is in the PR and cloud_qc
    expect(r.row(ID).result_summary).toContain('Binary files not reviewed (1); the complete list is in the PR description.')
    expect(r.sent[0]).toContain('Binary files not reviewed (1); the complete list is in the PR description.')
    expect(r.g.calls.blobs).toContain(sha) // read once for the pipeline's own type and size check
  })

  it('an image whose bytes are not what its name says is blocked with the file named, and the reviewer is not paid for', async () => {
    const r = rig()
    r.seedBuild()
    addBinary(r, 'public/logo.png', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe('File public/logo.png has a .png name but its contents are not a PNG image. Rename it to match its real type or re-export it as PNG.')
    expect(r.qc.calls).toEqual([])
    expect(r.g.prs).toEqual([])
  })

  it('an image with a side over 16,384 pixels is blocked with its measured size and what to do', async () => {
    const r = rig()
    r.seedBuild()
    addBinary(r, 'public/wide.png', pngOf(20_000, 300))
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe('File public/wide.png is 20000x300 pixels; the pipeline accepts at most 16,384 on a side. Resize it.')
    expect(r.qc.calls).toEqual([])
  })

  it('an empty file named .png is not a binary block in the diff but is still checked, and blocks', async () => {
    const r = rig()
    r.seedBuild()
    setHead(r, [...headTree(), ent('public/empty.png', EMPTY_BLOB_SHA)])
    r.g.blobs.set(EMPTY_BLOB_SHA, Buffer.alloc(0))
    r.g.diff = diffOf(['lib/a.ts']) + `diff --git a/public/empty.png b/public/empty.png\nnew file mode 100644\nindex 0000000..e69de29\n`
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe('File public/empty.png has a .png name but its contents are not a PNG image. Rename it to match its real type or re-export it as PNG.')
    expect(r.qc.calls).toEqual([])
  })

  it('more than 20 images blocks before any is read; an image over 5 MB with no recorded tree size blocks after its read', async () => {
    const r = rig()
    r.seedBuild()
    const ents = addMany(r, Array.from({ length: 21 }, (_, i) => `public/i${i}.png`))
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe('This change adds or changes 21 binary files; the pipeline checks at most 20. Split it into smaller requests.')
    expect(ents.some(e => r.g.calls.blobs.includes(e.sha))).toBe(false) // none of the images was read
    expect(r.g.calls.blobs).toEqual([]) // and no blob at all: the limit is applied before the text proof's reads too
    expect(r.qc.calls).toEqual([])

    const r2 = rig()
    r2.seedBuild()
    addBinary(r2, 'public/big.png', pngOf(10, 10, Buffer.alloc(5 * 1024 * 1024)))
    expect(await fin(r2)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r2.row(ID).cloud_outcome.reason).toBe('File public/big.png is 5.1 MB; the limit is 5 MB per file. Compress or resize it, or keep it out of the repo.')
    expect(r2.qc.calls).toEqual([])
  })

  it('a failed image read defers the run; it never blocks, and the reviewer is not paid for', async () => {
    const r = rig()
    r.seedBuild()
    const sha = addBinary(r, 'public/logo.png', PNG)
    const blob = r.github.blob
    // only the ASSET read fails: the text proof's reads succeed, so the run reaches the binary check
    let tried = 0
    r.github.blob = async (repo: string, s: string, t: number) => { if (s === sha) { tried++; throw new Error('github down') } return blob(repo, s, t) }
    expect(await fin(r)).toMatchObject({ state: 'deferred' })
    expect(tried).toBeGreaterThan(0) // it got as far as the asset read
    expect(r.row(ID).cloud_outcome).toBeNull()
    expect(r.qc.calls).toEqual([])
    r.github.blob = blob
    r.tick(60_000)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
  })

  it('a deleted image is disclosed but never counted or described as checked: the reviewer count equals the checked notes', async () => {
    const r = rig()
    r.seedBuild()
    const gone = pngOf(5, 5)
    const goneSha = gitBlobSha(gone)
    r.g.blobs.set(goneSha, gone)
    r.g.trees.set(BASE, { entries: [...baseTree(), ent('public/old.png', goneSha)], truncated: false })
    addBinary(r, 'public/new.png', PNG)
    r.g.diff += `diff --git a/public/old.png b/public/old.png\ndeleted file mode 100644\nindex ${goneSha.slice(0, 7)}..0000000\nBinary files a/public/old.png and /dev/null differ\n`
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    const notes = r.row(ID).cloud_qc.binaries
    expect(notes.map((n: any) => n.path)).toEqual(['public/new.png', 'public/old.png'])
    expect(notes[1].kind).toBeUndefined() // the deleted file has no head blob and was not checked
    expect(r.qc.calls[0].checkedBinaries).toBe(1) // 2 disclosed, 1 checked
    expect(r.qc.calls[0].checkedBinaries).toBe(notes.filter((n: any) => n.kind).length)
    expect(r.qc.calls[0].diff).toContain('binary, not reviewed: public/old.png, mode 100644')
    expect(r.qc.calls[0].diff).not.toContain('header-checked by the pipeline (PNG, 5x5')
    expect(r.g.calls.blobs).not.toContain(goneSha) // nothing was read for the deleted side
    expect(r.g.prs[0].body).toContain('Binary files NOT reviewed (2)')
  })

  it('checkBinaries: a checked image that git did not print as binary still gets a note, so the count equals the disclosed checked notes', async () => {
    const c = { path: 'p/odd.png', status: 'added' as const, old_sha: null, new_sha: 'a'.repeat(40), old_mode: null, new_mode: '100644', new_size: 100 }
    const out = await checkBinaries([c], [], async () => PNG)
    expect(out).toMatchObject({ ok: true, checked: 1 })
    expect((out as any).binaries).toEqual([{ path: 'p/odd.png', mode: '100644', old_blob: null, new_blob: 'a'.repeat(40), as_text: true, kind: 'PNG', width: 180, height: 180, bytes: PNG.length }])
  })

  it('a throttled GitHub answer (403, rate limit exhausted) on the asset read defers; it never blocks, and the next run goes on to the reviewer', async () => {
    const r = rig()
    r.seedBuild()
    const sha = addBinary(r, 'public/logo.png', PNG)
    const blob = r.github.blob
    let throttled = 0
    r.github.blob = async (repo: string, s: string, t: number) => {
      if (s === sha) { throttled++; throw new GitHubHttpError(403, 'API rate limit exceeded', { remaining: '0', retryAfter: null, secondary: false }) }
      return blob(repo, s, t)
    }
    expect(await fin(r)).toMatchObject({ state: 'deferred' })
    expect(throttled).toBeGreaterThan(0)
    expect(r.row(ID).cloud_outcome).toBeNull()
    expect(r.qc.calls).toEqual([])
    expect(r.g.prs).toEqual([])
    r.github.blob = blob // the read now succeeds
    r.tick(60_000)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.qc.calls).toHaveLength(1)
  })

  it('a definite GitHub answer about a binary (a blob that is permanently 404) blocks with the file named; the reviewer is not paid for', async () => {
    const r = rig()
    r.seedBuild()
    const sha = addBinary(r, 'public/logo.png', PNG)
    const blob = r.github.blob
    r.github.blob = async (repo: string, s: string, t: number) => { if (s === sha) throw new GitHubHttpError(404, 'Not Found'); return blob(repo, s, t) }
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe("File public/logo.png could not be read from GitHub (the file may be missing at the head of the branch, or the pipeline's GitHub access may not cover it). Check both, then start a new request.")
    expect(r.qc.calls).toEqual([])
  })

  it('an image over 5 MB by its tree size blocks without being downloaded', async () => {
    const r = rig()
    r.seedBuild()
    const sha = gitBlobSha(PNG)
    r.g.blobs.set(sha, PNG)
    setHead(r, [...headTree(), ent('public/big.png', sha, '100644', 'blob', 5 * 1024 * 1024 + 1)])
    r.g.diff = diffOf(['lib/a.ts']) + `diff --git a/public/big.png b/public/big.png
new file mode 100644
index 0000000..${sha.slice(0, 7)}
Binary files /dev/null and b/public/big.png differ
`
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe('File public/big.png is 5.1 MB; the limit is 5 MB per file. Compress or resize it, or keep it out of the repo.')
    expect(r.g.calls.blobs).toEqual([]) // no download of any kind: the tree size is checked before the text proof
    expect(r.qc.calls).toEqual([])
  })

  // A checkpoint saved before sizes were recorded: cloud_paths entries have no new_size. The tree is the only place the size is known.
  const legacy = (treeSize: number | undefined) => {
    const r = rig()
    const sha = gitBlobSha(PNG)
    r.g.blobs.set(sha, PNG)
    setHead(r, [...headTree(), ent('public/big.png', sha, '100644', 'blob', treeSize ?? null)])
    r.g.diff = diffOf(['lib/a.ts']) + `diff --git a/public/big.png b/public/big.png
new file mode 100644
index 0000000..${sha.slice(0, 7)}
Binary files /dev/null and b/public/big.png differ
`
    r.seedBuild(1, {
      cloud_head_sha: HEAD, cloud_base_sha: BASE, cloud_paths_checked_at: iso(T0 - 5000),
      cloud_paths: [{ path: 'lib/a.ts', status: 'modified', old_sha: A1, new_sha: A2, old_mode: '100644', new_mode: '100644' }, { path: 'public/big.png', status: 'added', old_sha: null, new_sha: sha, old_mode: null, new_mode: '100644' }],
    })
    return { r, sha }
  }
  it('a saved path with no new_size whose blob is over 5 MB in the tree is refused without the blob being read', async () => {
    const { r } = legacy(5 * 1024 * 1024 + 1)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe('File public/big.png is 5.1 MB; the limit is 5 MB per file. Compress or resize it, or keep it out of the repo.')
    expect(r.g.calls.blobs).toEqual([]) // not one blob read, the text proof's included
    expect(r.qc.calls).toEqual([])
  })
  it('a saved path with no new_size is sized from the tree and then checked as usual; one the tree cannot size is refused unread', async () => {
    const ok = legacy(PNG.length)
    expect(await fin(ok.r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(ok.r.g.calls.blobs).toContain(ok.sha)
    const none = legacy(undefined)
    expect(await fin(none.r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(none.r.row(ID).cloud_outcome.reason).toBe('File public/big.png has no recorded size, so it was not downloaded. Start a new request.')
    expect(none.r.g.calls.blobs).toEqual([])
  })

  // The text proof's own reads: base blobs (and non-allowlisted head blobs) are sized from the trees before any download.
  const textRow = (baseSize: number | null, saved: boolean) => {
    const r = rig()
    r.g.trees.set(BASE, { entries: [ent('lib/a.ts', A1, '100644', 'blob', baseSize), ent('package.json', 'p1'), ent('vercel.json', 'v1')], truncated: false })
    r.seedBuild(1, saved ? {
      cloud_head_sha: HEAD, cloud_base_sha: BASE, cloud_paths_checked_at: iso(T0 - 5000),
      cloud_paths: [{ path: 'lib/a.ts', status: 'modified', old_sha: A1, new_sha: A2, old_mode: '100644', new_mode: '100644', new_size: 2 }], // no old_size: saved before the field
    } : {})
    return r
  }
  it('a base blob over the text cap by the base tree is refused unread: blocked, no blob read, reviewer not paid for', async () => {
    const r = textRow(5 * 1024 * 1024 + 1, true)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe("File lib/a.ts is 5.1 MB; the pipeline reads at most 5 MB of a text file to prove what the reviewer sees. Split or shrink it, or keep it out of the change, so the reviewer can't check it")
    expect(r.g.calls.blobs).toEqual([])
    expect(r.qc.calls).toEqual([])
  })
  it('a saved path with no old_size is sized from the base tree and then proven as usual; a base the tree cannot size is refused unread', async () => {
    const ok = textRow(2, true)
    expect(await fin(ok)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(ok.g.calls.blobs).toContain(A1)
    const none = textRow(null, true)
    expect(await fin(none)).toEqual({ state: 'finished', status: 'blocked' })
    expect(none.row(ID).cloud_outcome.reason).toMatch(/File lib\/a\.ts has no recorded size, so it was not downloaded/)
    expect(none.g.calls.blobs).toEqual([])
  })
  it('a base blob read that fails defers the run; it never blocks and is never read as proven text', async () => {
    const r = textRow(2, true)
    const blob = r.github.blob
    r.github.blob = async (repo: string, s: string, t: number) => { if (s === A1) throw new Error('github down'); return blob(repo, s, t) }
    expect(await fin(r)).toMatchObject({ state: 'deferred' })
    expect(r.row(ID).cloud_outcome).toBeNull()
    expect(r.qc.calls).toEqual([])
  })

  it('a re-entry after a deferred run reuses the saved check: no binary is read again and the notes are the same', async () => {
    const r = rig()
    r.seedBuild()
    const sha = addBinary(r, 'public/logo.png', PNG)
    r.qc.impl = async () => ({ error: 'provider 503', transient: true })
    expect(await fin(r)).toMatchObject({ state: 'deferred' })
    expect(r.g.calls.blobs.filter((b: string) => b === sha)).toHaveLength(1)
    expect(r.row(ID).cloud_review_input.binaries).toEqual([{ v: INSPECT_VERSION, path: 'public/logo.png', sha, kind: 'PNG', width: 180, height: 180, bytes: PNG.length }])
    r.qc.impl = async () => ({ verdict: 'SHIP', notes: 'looks fine' })
    r.tick(60_000)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.g.calls.blobs.filter((b: string) => b === sha)).toHaveLength(1) // still the one read
    expect(r.row(ID).cloud_qc.binaries).toEqual([{ path: 'public/logo.png', mode: '100644', old_blob: null, new_blob: sha, kind: 'PNG', width: 180, height: 180, bytes: PNG.length }])
    // a checkpoint for a different blob at the same path is not trusted: the file is read again
    const r2 = rig()
    r2.seedBuild()
    const sha2 = addBinary(r2, 'public/logo.png', PNG)
    r2.qc.impl = async () => ({ error: 'provider 503', transient: true })
    expect(await fin(r2)).toMatchObject({ state: 'deferred' })
    r2.row(ID).cloud_review_input.binaries[0].sha = 'f'.repeat(40)
    r2.qc.impl = async () => ({ verdict: 'SHIP', notes: 'looks fine' })
    r2.tick(60_000)
    expect(await fin(r2)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r2.g.calls.blobs.filter((b: string) => b === sha2)).toHaveLength(2)
  })

  it('a saved check made by an older inspector (no version, or another one) is not reused: the file is read again', async () => {
    for (const stale of [undefined, INSPECT_VERSION - 1]) {
      const r = rig()
      r.seedBuild()
      const sha = addBinary(r, 'public/logo.png', PNG)
      r.qc.impl = async () => ({ error: 'provider 503', transient: true })
      expect(await fin(r)).toMatchObject({ state: 'deferred' })
      expect(r.g.calls.blobs.filter((b: string) => b === sha)).toHaveLength(1)
      const saved = r.row(ID).cloud_review_input.binaries[0]
      if (stale === undefined) delete saved.v; else saved.v = stale
      r.qc.impl = async () => ({ verdict: 'SHIP', notes: 'looks fine' })
      r.tick(60_000)
      expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
      expect(r.g.calls.blobs.filter((b: string) => b === sha)).toHaveLength(2)
    }
  })

  describe('checkBinaries', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `p/i${String(i).padStart(2, '0')}.png`, status: 'added' as const, old_sha: null, new_sha: String(i).padStart(40, 'a'), old_mode: null, new_mode: '100644', new_size: 100 }))
    it('once one read fails, no further read starts (at most the reads already in flight), and what was checked is returned for saving', async () => {
      let calls = 0
      const out = await checkBinaries(many(12), [], async () => { calls++; throw new Error('github down') })
      expect(calls).toBeLessThanOrEqual(BINARY_READ_CONCURRENCY)
      expect(out).toMatchObject({ ok: false, deferred: expect.any(Error), results: [] })
      let n = 0
      const part = await checkBinaries(many(12), [], async () => { if (++n > 2) throw new Error('timeout'); return PNG })
      expect(part).toMatchObject({ ok: false, deferred: expect.any(Error) })
      expect((part as any).results.length).toBe(2)
      expect(n).toBeLessThanOrEqual(2 + BINARY_READ_CONCURRENCY)
    })
    it('a file refused stops further reads too', async () => {
      let calls = 0
      const out = await checkBinaries(many(12), [], async () => { calls++; return Buffer.from('not an image') })
      expect(out).toMatchObject({ ok: false, reason: expect.stringContaining('p/i00.png has a .png name') })
      expect(calls).toBeLessThanOrEqual(BINARY_READ_CONCURRENCY)
    })
  })

  it('an old saved review whose binary notes have no type or size still lists them and opens the PR the old way', async () => {
    const r = rig()
    r.seedBuild()
    addBinary(r, 'public/logo.png', PNG)
    const write = r.github.write
    r.github.write = async (op: any, ctx: any, t: number) => { if (op.kind === 'open_draft_pr') throw new Error('github down'); return write(op, ctx, t) }
    expect(await fin(r)).toMatchObject({ state: 'deferred' })
    r.github.write = write
    // strip the new fields from the saved note, as a review saved before this check would have
    const qc = r.row(ID).cloud_qc
    qc.binaries = qc.binaries.map((b: any) => ({ path: b.path, mode: b.mode, old_blob: b.old_blob, new_blob: b.new_blob }))
    r.tick(60_000)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    const body = r.g.prs[0].body!
    expect(body).toContain('checked by blob id and mode only')
    expect(body).toContain('binary, not reviewed: public/logo.png')
    expect(body).not.toContain('header-checked by the pipeline')
  })

  it('a checked allowlisted file whose text the reviewer DOES see is listed as shown as text and is not in the count of files it cannot see', async () => {
    // A real text-rendered asset reaches decide(): an ASCII-only GIF with a text hunk in GitHub's diff passes the text proof, the
    // pipeline's own check, and then the reviewer sees its text. (Git itself would print a NUL-bearing file as binary; the rig's diff is hand-made.)
    const r = rig()
    r.seedBuild()
    const gif = Buffer.from(gifBytes(4, 4)) // 'GIF89a', small ASCII/NUL bytes, one line, no newline
    const sha = gitBlobSha(gif)
    r.g.blobs.set(sha, gif)
    setHead(r, [...headTree(), ent('public/t.gif', sha)])
    r.g.diff = diffOf(['lib/a.ts']) + `diff --git a/public/t.gif b/public/t.gif
new file mode 100644
index 0000000..${sha.slice(0, 7)}
--- /dev/null
+++ b/public/t.gif
@@ -0,0 +1 @@
+${gif.toString('latin1')}
${String.fromCharCode(92)} No newline at end of file
`
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.row(ID).cloud_qc.binaries).toEqual([expect.objectContaining({ path: 'public/t.gif', kind: 'GIF', as_text: true })])
    expect(r.qc.calls[0].checkedBinaries).toBe(0) // nothing the reviewer could not see
    expect(r.qc.calls[0].diff).toContain('Shown as text in the diff above and also header-checked by the pipeline (1):')
    expect(r.qc.calls[0].diff).not.toContain('NOT reviewed')
    expect(r.g.prs[0].body).not.toContain('Binary files NOT reviewed')
    expect(r.g.prs[0].body).toContain('Shown as text in the diff and also header-checked by the pipeline (1):')
  })

  it('a checked image shown as text is listed under its own heading and left out of the not-reviewed count, the card and the ping', async () => {
    const r = rig()
    r.seedBuild()
    addBinary(r, 'public/logo.png', PNG)
    const write = r.github.write
    r.github.write = async (op: any, ctx: any, t: number) => { if (op.kind === 'open_draft_pr') throw new Error('github down'); return write(op, ctx, t) }
    expect(await fin(r)).toMatchObject({ state: 'deferred' })
    r.github.write = write
    r.row(ID).cloud_qc.binaries.push({ path: 'public/shown.png', mode: '100644', old_blob: null, new_blob: 'b'.repeat(40), as_text: true, kind: 'PNG', width: 1, height: 1, bytes: 70 })
    r.tick(60_000)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    const body = r.g.prs[0].body!
    expect(body).toContain('Binary files NOT reviewed (1)')
    expect(body).toContain('Shown as text in the diff and also header-checked by the pipeline (1):')
    expect(body).toContain('shown as text in the diff, also header-checked by the pipeline (PNG, 1x1, 70 bytes): public/shown.png')
    expect(body).not.toContain('binary, header-checked by the pipeline (PNG, 1x1')
    expect(r.row(ID).result_summary).toContain('Binary files not reviewed (1);')
    expect(r.sent[r.sent.length - 1]).toContain('Binary files not reviewed (1);')
  })

  it('a replay after the verdict (PR written later) still lists the binary, from the saved review', async () => {
    const r = rig()
    r.seedBuild()
    addBinary(r, 'public/logo.png', PNG)
    const write = r.github.write
    r.github.write = async (op: any, ctx: any, t: number) => { if (op.kind === 'open_draft_pr') throw new Error('github down'); return write(op, ctx, t) }
    expect(await fin(r)).toMatchObject({ state: 'deferred' })
    r.github.write = write
    r.tick(60_000)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.qc.calls).toHaveLength(1) // the reviewer ran once
    expect(r.g.prs[0].body).toContain(`binary, header-checked by the pipeline (PNG, 180x180, ${PNG.length} bytes), not reviewed: public/logo.png`)
  })

  // B1 (CodexQC round 1 on #57): the disclosure is complete, never clipped, or the build blocks.
  const addMany = (r: Rig, paths: string[]) => {
    const ents: any[] = []
    let diff = diffOf(['lib/a.ts'])
    paths.forEach((path, i) => {
      const bytes = pngOf(10 + i, 10, Buffer.from([i & 255, i >> 8, 0, 0, 0, 0, 0, 0, 0]))
      const sha = gitBlobSha(bytes)
      r.g.blobs.set(sha, bytes)
      ents.push(ent(path, sha))
      diff += `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..${sha.slice(0, 7)}\nBinary files /dev/null and b/${path} differ\n`
    })
    setHead(r, [...headTree(), ...ents])
    r.g.diff = diff
    return ents
  }

  it('B1: enough binaries to pass 2,000 characters: the PR body, the reviewer and cloud_qc carry every entry, the last one in full', async () => {
    const r = rig()
    r.seedBuild()
    const paths = Array.from({ length: 20 }, (_, i) => `public/images/generated/banner-large-${String(i).padStart(3, '0')}.png`)
    const ents = addMany(r, paths)
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
    const lastLine = `binary, header-checked by the pipeline (PNG, 29x10, ${pngOf(29, 10, Buffer.from([19, 0, 0, 0, 0, 0, 0, 0, 0])).length} bytes), not reviewed: ${paths[19]}, mode 100644, base blob none -> head blob ${ents[19].sha}`
    const body = r.g.prs[0].body!
    expect(body).toContain('Binary files NOT reviewed (20)')
    expect(body).toContain(lastLine)
    expect(body.length).toBeLessThan(65_536)
    expect(r.qc.calls[0].diff).toContain(lastLine)
    expect(r.row(ID).cloud_qc.binaries).toHaveLength(20)
    expect(r.row(ID).result_summary).toContain('Binary files not reviewed (20); the complete list is in the PR description.') // a count and a pointer, no clipped list
  })

  it('B1: a list too long to show in full blocks with a plain reason, before the reviewer is paid and before any PR', async () => {
    const r = rig()
    r.seedBuild()
    const long = 'x'.repeat(2100)
    addMany(r, Array.from({ length: 20 }, (_, i) => `public/${long}-${i}.png`))
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    const reason = r.row(ID).cloud_outcome.reason
    expect(reason).toMatch(/^This change adds or changes 20 binary files and the list of them is too long to show in full in the pull request \(.*, limit 40,000\), so the merge owner could not see every one; split it into smaller requests$/)
    expect(BINARY_LIST_MAX).toBe(40_000)
    expect(r.qc.calls).toEqual([])
    expect(r.g.prs).toEqual([])
  })

  it('B1: a list that fits before the type and size of each file are added but not after blocks, before the reviewer is paid and before any PR', async () => {
    const r = rig()
    r.seedBuild()
    const name = 'y'.repeat(1880 - 7 - 7)
    addMany(r, Array.from({ length: 20 }, (_, i) => `public/${name}-${String(i).padStart(2, '0')}.png`))
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toMatch(/^This change adds or changes 20 binary files and the list of them is too long to show in full in the pull request \(.*, limit 40,000\)/)
    expect(r.g.calls.blobs.length).toBeGreaterThan(0) // the files WERE read: the raw list passed the first check
    expect(r.qc.calls).toEqual([])
    expect(r.g.prs).toEqual([])
  })

  it('B1: binaryListTooLong is applied to the enriched list: the same 20 notes pass bare and fail once kind and size are added', () => {
    const name = 'y'.repeat(1880 - 7 - 7)
    const bare = Array.from({ length: 20 }, (_, i) => ({ path: `public/${name}-${String(i).padStart(2, '0')}.png`, mode: '100644', old_blob: null, new_blob: 'a'.repeat(40) }))
    expect(binaryListTooLong(bare)).toBeNull()
    expect(binaryListTooLong(bare.map(b => ({ ...b, kind: 'PNG', width: 10, height: 10, bytes: 66 })))).toMatch(/too long to show in full/)
  })

  it('B2: an allowlisted binary with a matching executable mode (diff and tree both 100755) blocks with a plain reason', async () => {
    const r = rig()
    r.seedBuild()
    const sha = gitBlobSha(PNG)
    r.g.blobs.set(sha, PNG)
    setHead(r, [...headTree(), ent('public/run.png', sha, '100755')])
    r.g.diff = diffOf(['lib/a.ts']) + `diff --git a/public/run.png b/public/run.png\nnew file mode 100755\nindex 0000000..${sha.slice(0, 7)}\nBinary files /dev/null and b/public/run.png differ\n`
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe("File public/run.png is a binary file with file mode 100755, and only regular non-executable files (mode 100644) are let through, so the reviewer can't check it")
    expect(r.qc.calls).toEqual([])
    expect(r.g.prs).toEqual([])
  })

  it('a build that adds a .wasm ends blocked with a plain reason, before the reviewer', async () => {
    const r = rig()
    r.seedBuild()
    addBinary(r, 'src/engine.wasm', Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    const reason = r.row(ID).cloud_outcome.reason
    expect(reason).toBe("File src/engine.wasm is a binary file (.wasm) and only images and fonts (png, jpg, jpeg, gif, webp, ico, bmp, woff, woff2, ttf, otf) are let through, so the reviewer can't check it")
    expect(r.row(ID).blocker).toBe(reason)
    expect(r.qc.calls).toEqual([])
    expect(r.g.prs).toEqual([])
    expect(r.g.statuses).toEqual([])
  })

  it('a text file that is not UTF-8 ends blocked with a plain reason, before the reviewer', async () => {
    const r = rig()
    r.seedBuild()
    const latin1 = Buffer.from('caf\xe9\n', 'latin1')
    const sha = gitBlobSha(latin1)
    r.g.blobs.set(sha, latin1)
    setHead(r, [...headTree(), ent('docs/notes.txt', sha)])
    // GitHub's diff is text: the bad byte comes back as U+FFFD.
    r.g.diff = diffOf(['lib/a.ts']) + `diff --git a/docs/notes.txt b/docs/notes.txt\nnew file mode 100644\nindex 0000000..${sha.slice(0, 7)}\n--- /dev/null\n+++ b/docs/notes.txt\n@@ -0,0 +1 @@\n+caf\uFFFD\n`
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe("File docs/notes.txt is not UTF-8 text, so the reviewer can't check it")
    expect(r.qc.calls).toEqual([])
    expect(r.g.prs).toEqual([])
  })

  it('a file with U+FFFD that really is in the UTF-8 blob still verifies (the check is on the blob, not on the character)', async () => {
    const r = rig()
    r.seedBuild()
    const ok = Buffer.from('caf\uFFFD\n', 'utf8')
    const sha = gitBlobSha(ok)
    r.g.blobs.set(sha, ok)
    setHead(r, [...headTree(), ent('docs/notes.txt', sha)])
    r.g.diff = diffOf(['lib/a.ts']) + `diff --git a/docs/notes.txt b/docs/notes.txt\nnew file mode 100644\nindex 0000000..${sha.slice(0, 7)}\n--- /dev/null\n+++ b/docs/notes.txt\n@@ -0,0 +1 @@\n+caf\uFFFD\n`
    expect(await fin(r)).toEqual({ state: 'finished', status: 'awaiting_approval' })
  })

  it('every other fail-closed case names the file or the cause in one plain sentence', async () => {
    const r = rig()
    r.seedBuild()
    setHead(r, [...headTree(), ent('docs/café.md', 'e1')])
    r.g.diff = diffOf(['lib/a.ts']) + 'diff --git "a/docs/caf\\303\\251.md" "b/docs/caf\\303\\251.md"\nnew file mode 100644\n'
    expect(await fin(r)).toEqual({ state: 'finished', status: 'blocked' })
    expect(r.row(ID).cloud_outcome.reason).toBe(`File docs/café.md has a name the reviewer can't check (non-ASCII, quote, backslash, tab or " b/" in it); rename it`)
  })

  describe('verifyReviewInput on binaries', () => {
    const add = (path: string, bytes: Buffer): ReviewChange => ({ path, old_sha: null, new_sha: gitBlobSha(bytes), old_mode: null, new_mode: '100644' })
    const blk = (path: string, sha: string) => `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..${sha.slice(0, 7)}\nBinary files /dev/null and b/${path} differ\n`
    const noRead = async () => { throw new Error('no blob read expected') }

    it('an allowlisted binary passes on its blob id and mode alone (no blob read); a wrong blob id, a wrong mode or an extra extension does not', async () => {
      const c = add('a/i.PNG', PNG)
      expect(await proof(blk('a/i.PNG', c.new_sha!), [c], noRead)).toEqual({ ok: true })
      expect(await proof(blk('a/i.PNG', 'f'.repeat(40)), [c], noRead)).toMatchObject({ ok: false, reason: expect.stringMatching(/blob ids do not match/) })
      // a tree mode that differs from the diff's header is a mismatch (consistency; the policy test is below)
      const exec = { ...c, new_mode: '100755' }
      expect(await proof(blk('a/i.PNG', c.new_sha!), [exec], noRead)).toMatchObject({ ok: false, reason: expect.stringMatching(/file mode in the diff does not match/) })
      const jar = add('a/x.jar', PNG)
      expect(await proof(blk('a/x.jar', jar.new_sha!), [jar], noRead)).toMatchObject({ ok: false, reason: expect.stringMatching(/binary file \(\.jar\)/) })
      const noExt = add('a/Makefile2', PNG)
      expect(await proof(blk('a/Makefile2', noExt.new_sha!), [noExt], noRead)).toMatchObject({ ok: false, reason: expect.stringMatching(/binary file and only images/) })
    })

    it('policy, not just consistency: diff and tree agreeing on 100755, 120000 or 160000 is still refused; so is an old side that is not regular', async () => {
      for (const mode of ['100755', '120000', '160000', '100664']) {
        const c = { ...add('a/i.png', PNG), new_mode: mode }
        const diff = blk('a/i.png', c.new_sha!).replace('new file mode 100644', `new file mode ${mode}`)
        expect(await proof(diff, [c], noRead)).toEqual({ ok: false, reason: `File a/i.png is a binary file with file mode ${mode}, and only regular non-executable files (mode 100644) are let through, so the reviewer can't check it` })
      }
      // a binary removed from an executable mode (old side) is refused too
      const old = Buffer.from('old')
      const gone: ReviewChange = { path: 'a/g.png', old_sha: gitBlobSha(old), new_sha: null, old_mode: '100755', new_mode: null }
      const delDiff = `diff --git a/a/g.png b/a/g.png\ndeleted file mode 100755\nindex ${gone.old_sha!.slice(0, 7)}..0000000\nBinary files a/a/g.png and /dev/null differ\n`
      expect(await proof(delDiff, [gone], noRead)).toMatchObject({ ok: false, reason: expect.stringMatching(/file mode 100755/) })
      // the regular case still passes, as a delete too
      const ok = { ...gone, old_mode: '100644' }
      expect(await proof(delDiff.replace('100755', '100644'), [ok], noRead)).toEqual({ ok: true })
    })

    it('the cheap pre-filter applies the same policy', () => {
      const c = { path: 'a/i.png', status: 'added' as const, old_sha: null, new_sha: gitBlobSha(PNG), old_mode: null, new_mode: '100755' }
      const diff = blk('a/i.png', c.new_sha).replace('new file mode 100644', 'new file mode 100755')
      expect(checkDiffCoversPaths(diff, [c])).toEqual({ ok: false, reason: expect.stringMatching(/file mode 100755/) })
      expect(checkDiffCoversPaths(blk('a/i.png', c.new_sha), [{ ...c, new_mode: '100644' }])).toEqual({ ok: true })
    })

    it('a modified binary needs both blob ids to match its index line', async () => {
      const oldB = Buffer.from('old-bytes-\x00')
      const newB = Buffer.from('new-bytes-\x00')
      const c: ReviewChange = { path: 'f/x.woff2', old_sha: gitBlobSha(oldB), new_sha: gitBlobSha(newB), old_mode: '100644', new_mode: '100644' }
      const diff = `diff --git a/f/x.woff2 b/f/x.woff2\nindex ${c.old_sha!.slice(0, 7)}..${c.new_sha!.slice(0, 7)} 100644\nBinary files a/f/x.woff2 and b/f/x.woff2 differ\n`
      expect(await proof(diff, [c], noRead)).toEqual({ ok: true })
      expect(await proof(diff.replace(c.old_sha!.slice(0, 7), '1234567'), [c], noRead)).toMatchObject({ ok: false })
    })

    it('a non-UTF-8 base file is named as that', async () => {
      const base = Buffer.from('caf\xe9\n', 'latin1')
      const c: ReviewChange = { path: 't.txt', old_sha: gitBlobSha(base), new_sha: gitBlobSha(Buffer.from('x\n')), old_mode: '100644', new_mode: '100644' }
      const diff = 'diff --git a/t.txt b/t.txt\nindex 1..2 100644\n--- a/t.txt\n+++ b/t.txt\n@@ -1 +1 @@\n-caf\uFFFD\n+x\n'
      expect(await proof(diff, [c], async () => base)).toEqual({ ok: false, reason: "File t.txt is not UTF-8 text, so the reviewer can't check it" })
    })
  })
})

// ---- item 6: a stall decided on a stale read ------------------------------------------------------------------------------

describe('item 6: the stall tail re-reads the session', () => {
  const stalled = (r: Rig) => r.seedBuild(1, { cloud_finish_requested_at: null, cloud_start_claimed_at: iso(T0 - 3 * HOUR) }, { status: 'running' })

  it('the session turns idle between the probe and the tail: the outcome comes from the summary, never "stalled"', async () => {
    const r = rig()
    const { id, sid } = stalled(r)
    // read 1 is the probe (running), read 2 is the tail's re-read (now idle)
    r.hooks.onGet = i => { if (i === sid && r.calls.get.filter(x => x === sid).length === 2) r.sessions.get(sid).status = 'idle' }
    const out = await reconcile(r)
    expect(out.stalled).toEqual([])
    expect(r.row(id).status).toBe('awaiting_approval')
    expect(r.row(id).cloud_outcome.reason).not.toMatch(/stalled/)
    expect(r.g.prs).toHaveLength(1)
    expect(r.calls.interrupt).toEqual([]) // an idle session is never interrupted
    expect(r.sent.some(t => /stalled/.test(t))).toBe(false)
  })

  it('still running at the re-read: stalled as before', async () => {
    const r = rig()
    const { id } = stalled(r)
    const out = await reconcile(r)
    expect(out.stalled).toEqual([id])
    expect(r.row(id).cloud_outcome.reason).toBe('cloud build stalled')
  })

  it('a re-read that fails is never a stall outcome: a finding, the row untouched', async () => {
    const r = rig()
    const { id, sid } = stalled(r)
    r.hooks.onGet = i => { if (i === sid && r.calls.get.filter(x => x === sid).length === 2) r.hooks.failGet.add(sid) }
    const out = await reconcile(r)
    expect(out.stalled).toEqual([])
    expect(r.row(id)).toMatchObject({ status: 'in_progress', cloud_outcome: null })
    expect(out.findings.join('\n')).toMatch(/session check failed for request/)
    expect(r.calls.interrupt).toEqual([])
  })

  it('the same through the finisher: a stale marker, "running" at the claim, idle by the re-read', async () => {
    const r = rig()
    const { id, sid } = r.seedBuild(1, { cloud_finish_requested_at: iso(T0 - HOUR), cloud_start_claimed_at: iso(T0 - 3 * HOUR) }, { status: 'running' })
    // read 1: probe-less path starts in finishing (running), read 2: the tail's re-read (idle)
    r.hooks.onGet = i => { if (i === sid && r.calls.get.filter(x => x === sid).length === 2) r.sessions.get(sid).status = 'idle' }
    const out = await reconcile(r)
    expect(out.stalled).toEqual([])
    expect(r.row(id).status).toBe('awaiting_approval')
  })
})

// ---- item 7: the skipped ship board is visible -----------------------------------------------------------------------------

describe('item 7: a ship board skipped for lack of time is logged and recorded on the request', () => {
  function replayWorld() {
    const r = rig()
    h.tables = r.tables
    r.tables.tasks = [{ id: 't1', project_id: 'p1', title: 'T', generated_spec: 's', status: 'review', codex_qc_status: 'passed', codex_qc_notes: null, codex_qc_run_id: 'run1' }]
    r.tables.agent_handoffs = [{ id: 'h1', task_id: 't1', status: 'in_progress' }]
    r.seedBuild(1, {
      cloud_head_sha: HEAD, cloud_base_sha: BASE,
      cloud_qc: { repo: REPO, base_sha: BASE, head_sha: HEAD, verdict: 'SHIP', notes: 'ok', qc_run_id: 'run1' },
      cloud_pr_url: `https://github.com/${REPO}/pull/1`, cloud_notified_at: iso(T0),
      cloud_outcome: {
        status: 'awaiting_approval', reason: 'QC: SHIP; draft PR open', verdict: 'SHIP', pr_url: `https://github.com/${REPO}/pull/1`,
        summary: `Draft PR ready for review: https://github.com/${REPO}/pull/1 (CodexQC SHIP; tests agent-reported: passed)`, ping_text: 'ping',
      },
    })
    const real = defaultFinishDeps({ supabase: r.db, env: r.env })
    return { r, deps: () => r.deps({ completeTask: real.completeTask }) }
  }

  it('with under 1 s of board time left: the task is done, the request is awaiting_approval, the skip is logged and on the card', async () => {
    const { r, deps } = replayWorld()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    // 45 s left: enough to claim (30 s) and finish, but the board gets 45 - 2 x 20 - 10 < 0 s
    expect(await fin(r, deps(), makeDeadline(r.clock.t, 45_000))).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.tables.tasks[0].status).toBe('done')
    expect(boardCalls()).toHaveLength(0)
    expect(r.row(ID).status).toBe('awaiting_approval')
    expect(r.row(ID).result_summary).toContain('Ship board skipped: out of time.')
    expect(log.mock.calls.some(c => String(c[0]).includes('ship board skipped'))).toBe(true)
  })

  it('with time for the board it runs and nothing is said', async () => {
    const { r, deps } = replayWorld()
    h.route.mockResolvedValue({ text: '{"verdict":"keep","reasoning":"ready"}', model: 'm', cost_usd: 0 })
    expect(await fin(r, deps())).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(boardCalls()).toHaveLength(1)
    expect(r.row(ID).result_summary).not.toContain('Ship board skipped')
  })

  it('a board that fails is said too', async () => {
    const { r, deps } = replayWorld()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.route.mockRejectedValue(new Error('model down'))
    expect(await fin(r, deps())).toEqual({ state: 'finished', status: 'awaiting_approval' })
    expect(r.row(ID).result_summary).toContain('Ship board skipped: it failed.')
  })
})

// ---- item 8: the call site (the SQL itself is tested in tests/cloud-ledger-sweep-pg.test.ts) ------------------------------------

describe('item 8: the sweep reads its eligible rows through the stored function', () => {
  it('250 in-flight requests holding open adopted sessions and one eligible ended request: the eligible row is swept in one run', async () => {
    const r = rig()
    for (let k = 1; k <= 250; k++) {
      const id = uid(1000 + k)
      const sid = `adopted_${k}`
      r.tables.mc_requests.push({ id, status: 'in_progress', cloud_start_claimed_at: iso(T0 - 1000), cloud_session_id: sid, project_id: 'p1', task_id: 't1' })
      r.tables.cloud_sessions.push({ session_id: sid, request_id: id, discovered_at: iso(T0), last_attempt_at: null, ended_at: null, cost_recorded_at: null })
      r.sessions.set(sid, { id: sid, status: 'running', archived_at: null })
    }
    const { sid } = r.seedBuild(1, { status: 'blocked', cloud_finish_requested_at: null }, { status: 'running' })
    r.tables.cloud_sessions.find(l => l.session_id === sid)!.last_attempt_at = iso(T0) // tried more recently: a naive 200-row read would never reach it
    const out = await reconcile(r)
    expect(out.swept).toBe(1)
    expect(r.calls.archive).toEqual([sid])
  })

  it('the call is bounded by the deadline like every other database call, and a failure is a finding, not a skipped sweep', async () => {
    const timeouts: number[] = []
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => { timeouts.push(ms); return new AbortController().signal })
    const r = rig()
    boundedDb(r.db, makeDeadline(T0 - 280_000 + 100_000), () => T0).rpc('cloud_ledger_sweep_rows', { p_limit: 200 })
    expect(timeouts).toEqual([20_000])
    vi.restoreAllMocks()

    r.seedBuild(1, { status: 'blocked', cloud_finish_requested_at: null }, { status: 'running' })
    r.fault = (t) => (t === 'rpc:cloud_ledger_sweep_rows' ? 'function does not exist' : null)
    const out = await reconcile(r)
    expect(out.findings.join('\n')).toMatch(/ledger sweep failed: ledger read failed: function does not exist/)
    expect(out.swept).toBe(0)
  })
})
