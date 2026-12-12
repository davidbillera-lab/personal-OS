import { describe, expect, it } from 'vitest'
import { applyHunks, EMPTY_BLOB_SHA, gitBlobSha, verifyReviewInput, MAX_TEXT_PROOF_BYTES, type ReviewChange } from '@/lib/review-diff'

const sha = (t: string) => gitBlobSha(Buffer.from(t, 'utf8'))
const lines = (n: number, tag = 'l') => Array.from({ length: n }, (_, i) => `${tag}${i + 1}`)
const text = (ls: string[]) => `${ls.join('\n')}\n`
const header = (a: string, b = a) => `diff --git a/${a} b/${b}\nindex 1..2 100644\n--- a/${a}\n+++ b/${b}\n`

// A blob store keyed by sha, so the proof reads exactly what the "base" held.
const store = (...contents: string[]) => {
  const m = new Map(contents.map(c => [sha(c), Buffer.from(c, 'utf8')]))
  return async (s: string) => { const b = m.get(s); if (!b) throw new Error(`no blob ${s}`); return b }
}
const mod = (path: string, from: string, to: string): ReviewChange => ({ path, old_sha: sha(from), new_sha: sha(to), old_mode: '100644', new_mode: '100644' })
const add = (path: string, to: string): ReviewChange => ({ path, old_sha: null, new_sha: sha(to), old_mode: null, new_mode: '100644' })
const del = (path: string, from: string): ReviewChange => ({ path, old_sha: sha(from), new_sha: null, old_mode: '100644', new_mode: null })
const addHeader = (p: string) => `diff --git a/${p} b/${p}\nnew file mode 100644\nindex 0000000..1\n--- /dev/null\n+++ b/${p}\n`
const delHeader = (p: string) => `diff --git a/${p} b/${p}\ndeleted file mode 100644\nindex 1..0000000\n--- a/${p}\n+++ /dev/null\n`

// 20 lines, with lines 2 and 18 changed: two hunks with 3 lines of context.
const base20 = text(lines(20))
const head20 = text(lines(20).map((l, i) => (i === 1 || i === 17 ? l.toUpperCase() : l)))
const hunk1 = '@@ -1,5 +1,5 @@\n l1\n-l2\n+L2\n l3\n l4\n l5\n'
const hunk2 = '@@ -15,6 +15,6 @@\n l15\n l16\n l17\n-l18\n+L18\n l19\n l20\n'

describe('verifyReviewInput: rebuilds each file from its base blob and the exact diff', () => {
  it('a correct multi-hunk diff passes', async () => {
    const diff = header('lib/a.ts') + hunk1 + hunk2
    expect(await verifyReviewInput(diff, [mod('lib/a.ts', base20, head20)], store(base20))).toEqual({ ok: true })
  })

  it('a file present in the diff but MISSING one of its hunks is blocked (the CodexQC regression)', async () => {
    const diff = header('lib/a.ts') + hunk1 // hunk 2 is gone, but the path and a hunk are still there
    const res = await verifyReviewInput(diff, [mod('lib/a.ts', base20, head20)], store(base20))
    expect(res).toMatchObject({ ok: false, reason: expect.stringMatching(/does not match the pushed commit/) })
  })

  it('an added file reconstructs from an empty base (no base read)', async () => {
    const added = 'x\ny\n'
    const diff = `${addHeader('lib/new.ts')}@@ -0,0 +1,2 @@\n+x\n+y\n`
    const read = async () => { throw new Error('must not read a base') }
    expect(await verifyReviewInput(diff, [add('lib/new.ts', added)], read)).toEqual({ ok: true })
    // and an added file whose diff adds something else is caught
    const wrong = `${addHeader('lib/new.ts')}@@ -0,0 +1,2 @@\n+x\n+z\n`
    expect(await verifyReviewInput(wrong, [add('lib/new.ts', added)], read)).toMatchObject({ ok: false })
  })

  it('an empty added file has no hunk and still verifies', async () => {
    const diff = 'diff --git a/e.txt b/e.txt\nnew file mode 100644\nindex 0000000..e69de29\n'
    expect(await verifyReviewInput(diff, [{ path: 'e.txt', old_sha: null, new_sha: EMPTY_BLOB_SHA, old_mode: null, new_mode: '100644' }], store())).toEqual({ ok: true })
  })

  it('a deleted file reconstructs to empty; one whose hunks leave content behind is blocked', async () => {
    const old = 'a\nb\n'
    const change = del('gone.ts', old)
    const full = `${delHeader('gone.ts')}@@ -1,2 +0,0 @@\n-a\n-b\n`
    expect(await verifyReviewInput(full, [change], store(old))).toEqual({ ok: true })
    const partial = `${delHeader('gone.ts')}@@ -1 +0,0 @@\n-a\n` // claims the deletion but only removes one line
    expect(await verifyReviewInput(partial, [change], store(old))).toMatchObject({ ok: false })
  })

  it('a file with no trailing newline reconstructs (marker on the old and new side)', async () => {
    const from = 'a\nb'
    const to = 'a\nc'
    const diff = `${header('f.txt')}@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n`
    expect(await verifyReviewInput(diff, [mod('f.txt', from, to)], store(from))).toEqual({ ok: true })
    // adding the final newline
    const nl = `${header('g.txt')}@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n`
    expect(await verifyReviewInput(nl, [mod('g.txt', 'a', 'a\n')], store('a'))).toEqual({ ok: true })
    // an edit above an untouched last line that lacks its newline keeps the missing newline
    const keep = `${header('h.txt')}@@ -1,2 +1,2 @@\n-a\n+A\n b\n\\ No newline at end of file\n`
    expect(await verifyReviewInput(keep, [mod('h.txt', 'a\nb', 'A\nb')], store('a\nb'))).toEqual({ ok: true })
    // removing the last line of a file whose last line had no newline leaves a newline-terminated file
    const drop = `${header('i.txt')}@@ -1,2 +1 @@\n a\n-b\n\\ No newline at end of file\n`
    expect(await verifyReviewInput(drop, [mod('i.txt', 'a\nb', 'a\n')], store('a\nb'))).toEqual({ ok: true })
  })

  it('CRLF content is compared byte for byte', async () => {
    const from = 'a\r\nb\r\n'
    const to = 'a\r\nB\r\n'
    const diff = `${header('w.txt')}@@ -1,2 +1,2 @@\n a\r\n-b\r\n+B\r\n`
    expect(await verifyReviewInput(diff, [mod('w.txt', from, to)], store(from))).toEqual({ ok: true })
    // the same diff with the carriage returns stripped does not rebuild the CRLF file
    const stripped = `${header('w.txt')}@@ -1,2 +1,2 @@\n a\n-b\n+B\n`
    expect(await verifyReviewInput(stripped, [mod('w.txt', from, to)], store(from))).toMatchObject({ ok: false })
  })

  it('an exact rename needs no hunk; a rename with edits is rebuilt from the OLD path', async () => {
    const body = 'same\n'
    const exact = 'diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts\n'
    const pair: ReviewChange[] = [del('old.ts', body), add('new.ts', body)]
    expect(await verifyReviewInput(exact, pair, store(body))).toEqual({ ok: true })
    const edited = 'same\nmore\n'
    const diff = 'diff --git a/old.ts b/new.ts\nsimilarity index 80%\nrename from old.ts\nrename to new.ts\n--- a/old.ts\n+++ b/new.ts\n@@ -1 +1,2 @@\n same\n+more\n'
    const pair2: ReviewChange[] = [del('old.ts', body), add('new.ts', edited)]
    expect(await verifyReviewInput(diff, pair2, store(body))).toEqual({ ok: true })
  })

  it('a binary change (no hunk, blob changed), a count mismatch, a bad hunk and a copy are all blocked', async () => {
    const read = store('a\n', 'b\n')
    const bin = 'diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n'
    expect(await verifyReviewInput(bin, [mod('i.png', 'a\n', 'b\n')], read)).toMatchObject({ ok: false })
    const shortHunk = `${header('f.ts')}@@ -1,3 +1,3 @@\n a\n-b\n+c\n` // header says 3 lines each side, only 2 are there
    expect(await verifyReviewInput(shortHunk, [mod('f.ts', 'a\nb\n', 'a\nc\n')], store('a\nb\n'))).toMatchObject({ ok: false, reason: expect.stringMatching(/shorter|counts/) })
    const wrongCtx = `${header('f.ts')}@@ -1,2 +1,2 @@\n z\n-b\n+c\n` // context line does not match the base
    expect(await verifyReviewInput(wrongCtx, [mod('f.ts', 'a\nb\n', 'a\nc\n')], store('a\nb\n'))).toMatchObject({ ok: false, reason: expect.stringMatching(/does not match the base/) })
    const copy = 'diff --git a/a.ts b/b.ts\nsimilarity index 100%\ncopy from a.ts\ncopy to b.ts\n'
    expect(await verifyReviewInput(copy, [add('b.ts', 'a\n')], read)).toMatchObject({ ok: false })
  })

  it('a base blob that cannot be read rejects (the caller decides block or defer)', async () => {
    const diff = header('lib/a.ts') + hunk1 + hunk2
    await expect(verifyReviewInput(diff, [mod('lib/a.ts', base20, head20)], store())).rejects.toThrow(/no blob/)
  })

  it('reads at most 10 base blobs at a time', async () => {
    const files = Array.from({ length: 25 }, (_, i) => ({ path: `f${i}.txt`, from: `a${i}\n`, to: `b${i}\n` }))
    const diff = files.map(f => `${header(f.path)}@@ -1 +1 @@\n-${f.from.trim()}\n+${f.to.trim()}\n`).join('')
    const blobs = new Map(files.map(f => [sha(f.from), Buffer.from(f.from)]))
    let live = 0, peak = 0
    const read = async (s: string) => { live++; peak = Math.max(peak, live); await new Promise(r => setTimeout(r, 2)); live--; return blobs.get(s)! }
    expect(await verifyReviewInput(diff, files.map(f => mod(f.path, f.from, f.to)), read)).toEqual({ ok: true })
    expect(peak).toBeLessThanOrEqual(10)
    expect(peak).toBeGreaterThan(1)
  })
})

describe('verifyReviewInput: file modes must match the pinned trees (CodexQC round 2 S2)', () => {
  const body = 'run\n'
  const modeOnly: ReviewChange = { path: 'bin/x.sh', old_sha: sha(body), new_sha: sha(body), old_mode: '100644', new_mode: '100755' }

  it('a mode-only change with its old/new mode headers passes', async () => {
    const diff = 'diff --git a/bin/x.sh b/bin/x.sh\nold mode 100644\nnew mode 100755\n'
    expect(await verifyReviewInput(diff, [modeOnly], store(body))).toEqual({ ok: true })
  })

  it('a mode-only change without mode headers, or with headers that disagree, is review input incomplete', async () => {
    const bare = 'diff --git a/bin/x.sh b/bin/x.sh\nindex 1..1\n'
    expect(await verifyReviewInput(bare, [modeOnly], store(body))).toMatchObject({ ok: false, reason: expect.stringMatching(/file mode in the diff does not match/) })
    const wrong = 'diff --git a/bin/x.sh b/bin/x.sh\nold mode 100644\nnew mode 100644\n'
    expect(await verifyReviewInput(wrong, [modeOnly], store(body))).toMatchObject({ ok: false, reason: expect.stringMatching(/old mode 100644.*new mode 100755/) })
    // and a content change whose diff hides a mode change on its index line
    const edit: ReviewChange = { path: 'f.ts', old_sha: sha('a\n'), new_sha: sha('b\n'), old_mode: '100644', new_mode: '100755' }
    const hidden = `${header('f.ts')}@@ -1 +1 @@\n-a\n+b\n`
    expect(await verifyReviewInput(hidden, [edit], store('a\n'))).toMatchObject({ ok: false })
  })

  it('an added file with the wrong "new file mode" is blocked; the right one passes', async () => {
    const exec: ReviewChange = { path: 'tool.sh', old_sha: null, new_sha: sha('x\n'), old_mode: null, new_mode: '100755' }
    const diff = (mode: string) => `diff --git a/tool.sh b/tool.sh\nnew file mode ${mode}\nindex 0000000..1\n--- /dev/null\n+++ b/tool.sh\n@@ -0,0 +1 @@\n+x\n`
    expect(await verifyReviewInput(diff('100644'), [exec], store())).toMatchObject({ ok: false, reason: expect.stringMatching(/new file mode 100755/) })
    expect(await verifyReviewInput(diff('100755'), [exec], store())).toEqual({ ok: true })
  })

  it('an unchanged mode with a stray mode header, or an index line naming another mode, is blocked', async () => {
    const stray = `diff --git a/f.ts b/f.ts\nold mode 100644\nnew mode 100644\nindex 1..2\n--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-a\n+b\n`
    expect(await verifyReviewInput(stray, [mod('f.ts', 'a\n', 'b\n')], store('a\n'))).toMatchObject({ ok: false })
    const otherIndex = `diff --git a/f.ts b/f.ts\nindex 1..2 100755\n--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-a\n+b\n`
    expect(await verifyReviewInput(otherIndex, [mod('f.ts', 'a\n', 'b\n')], store('a\n'))).toMatchObject({ ok: false, reason: expect.stringMatching(/index line mode/) })
  })
})

describe('applyHunks', () => {
  it('rejects hunks that overlap or run backwards', () => {
    const h = (oldStart: number) => ({ oldStart, oldCount: 1, lines: [{ op: ' ' as const, text: 'l1', noNl: false }] })
    expect(applyHunks(text(lines(3)), [h(2), h(1)])).toMatchObject({ ok: false })
  })
})

describe('verifyReviewInput: every text-proof read is bounded by size before it and by length after it', () => {
  const CAP = MAX_TEXT_PROOF_BYTES
  const spy = (inner: (s: string) => Promise<Buffer>) => { const calls: string[] = []; return { calls, read: async (s: string) => { calls.push(s); return inner(s) } } }
  const diff = header('lib/a.ts') + hunk1 + hunk2
  const change = mod('lib/a.ts', base20, head20)

  it('an over-cap base blob is refused unread, naming the file, as a block', async () => {
    const s = spy(store(base20))
    const res = await verifyReviewInput(diff, [change], s.read, { sizes: new Map([[change.old_sha!, CAP + 1], [change.new_sha!, 10]]) })
    expect(res).toEqual({ ok: false, reason: "File lib/a.ts is 5.1 MB; the pipeline reads at most 5 MB of a text file to prove what the reviewer sees. Split or shrink it, or keep it out of the change, so the reviewer can't check it" })
    expect(s.calls).toEqual([])
  })

  it('a base blob with no recorded size is refused unread, never treated as proven text', async () => {
    const s = spy(store(base20))
    const res = await verifyReviewInput(diff, [change], s.read, { sizes: new Map() })
    expect(res).toMatchObject({ ok: false, reason: expect.stringMatching(/has no recorded size, so it was not downloaded/) })
    expect(s.calls).toEqual([])
  })

  it('an over-cap non-allowlisted head blob is refused unread when the proof has to read it', async () => {
    // GitHub's diff shows U+FFFD; the applied result does not hash to the pushed blob, so the head blob is read to name the cause.
    const latin1 = Buffer.from('caf\xe9\n', 'latin1')
    const headSha = gitBlobSha(latin1)
    const c: ReviewChange = { path: 'docs/n.txt', old_sha: null, new_sha: headSha, old_mode: null, new_mode: '100644' }
    const d = `${addHeader('docs/n.txt')}@@ -0,0 +1 @@\n+caf�\n`
    const s = spy(async () => latin1)
    const res = await verifyReviewInput(d, [c], s.read, { sizes: new Map([[headSha, CAP + 1]]) })
    expect(res).toMatchObject({ ok: false, reason: expect.stringMatching(/is 5\.1 MB; the pipeline reads at most 5 MB/) })
    expect(s.calls).toEqual([])
    const under = await verifyReviewInput(d, [c], s.read, { sizes: new Map([[headSha, latin1.length]]) })
    expect(under).toMatchObject({ ok: false, reason: expect.stringMatching(/not UTF-8 text/) }) // under the cap it is read and named as before
    expect(s.calls).toEqual([headSha])
  })

  it('a blob whose recorded size was wrong (or absent) is caught by the length after the read', async () => {
    const big = Buffer.alloc(CAP + 1, 0x61)
    const oldSha = gitBlobSha(big)
    const c: ReviewChange = { path: 'lib/a.ts', old_sha: oldSha, new_sha: sha('x\n'), old_mode: '100644', new_mode: '100644' }
    const d = header('lib/a.ts') + '@@ -1 +1 @@\n-a\n+x\n'
    const lied = spy(async () => big)
    expect(await verifyReviewInput(d, [c], lied.read, { sizes: new Map([[oldSha, 10]]) })).toMatchObject({ ok: false, reason: expect.stringMatching(/is 5\.1 MB; the pipeline reads at most 5 MB/) })
    expect(lied.calls).toEqual([oldSha]) // it was read (the size was wrong), then refused
    // no size map at all (a caller that has no sizes): the same backstop
    expect(await verifyReviewInput(d, [c], lied.read)).toMatchObject({ ok: false, reason: expect.stringMatching(/at most 5 MB/) })
  })

  it('an under-cap text file still passes with sizes supplied', async () => {
    const s = spy(store(base20))
    const res = await verifyReviewInput(diff, [change], s.read, { sizes: new Map([[change.old_sha!, Buffer.byteLength(base20)], [change.new_sha!, Buffer.byteLength(head20)]]) })
    expect(res).toEqual({ ok: true })
    expect(s.calls).toEqual([change.old_sha])
  })

  it('a read that throws still rejects (the caller defers or blocks by the error), it is never read as a pass', async () => {
    const boom = new Error('github down')
    await expect(verifyReviewInput(diff, [change], async () => { throw boom }, { sizes: new Map([[change.old_sha!, 10]]) })).rejects.toBe(boom)
  })
})
