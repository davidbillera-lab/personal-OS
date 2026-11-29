import { describe, expect, it } from 'vitest'
import { applyHunks, EMPTY_BLOB_SHA, gitBlobSha, verifyReviewInput, type ReviewChange } from '@/lib/review-diff'

const sha = (t: string) => gitBlobSha(Buffer.from(t, 'utf8'))
const lines = (n: number, tag = 'l') => Array.from({ length: n }, (_, i) => `${tag}${i + 1}`)
const text = (ls: string[]) => `${ls.join('\n')}\n`
const header = (a: string, b = a) => `diff --git a/${a} b/${b}\nindex 1..2 100644\n--- a/${a}\n+++ b/${b}\n`

// A blob store keyed by sha, so the proof reads exactly what the "base" held.
const store = (...contents: string[]) => {
  const m = new Map(contents.map(c => [sha(c), Buffer.from(c, 'utf8')]))
  return async (s: string) => { const b = m.get(s); if (!b) throw new Error(`no blob ${s}`); return b }
}
const mod = (path: string, from: string, to: string): ReviewChange => ({ path, old_sha: sha(from), new_sha: sha(to) })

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
    const diff = `${header('lib/new.ts')}@@ -0,0 +1,2 @@\n+x\n+y\n`
    const read = async () => { throw new Error('must not read a base') }
    expect(await verifyReviewInput(diff, [{ path: 'lib/new.ts', old_sha: null, new_sha: sha(added) }], read)).toEqual({ ok: true })
    // and an added file whose diff adds something else is caught
    const wrong = `${header('lib/new.ts')}@@ -0,0 +1,2 @@\n+x\n+z\n`
    expect(await verifyReviewInput(wrong, [{ path: 'lib/new.ts', old_sha: null, new_sha: sha(added) }], read)).toMatchObject({ ok: false })
  })

  it('an empty added file has no hunk and still verifies', async () => {
    const diff = 'diff --git a/e.txt b/e.txt\nnew file mode 100644\nindex 0000000..e69de29\n'
    expect(await verifyReviewInput(diff, [{ path: 'e.txt', old_sha: null, new_sha: EMPTY_BLOB_SHA }], store())).toEqual({ ok: true })
  })

  it('a deleted file reconstructs to empty; one whose hunks leave content behind is blocked', async () => {
    const old = 'a\nb\n'
    const change: ReviewChange = { path: 'gone.ts', old_sha: sha(old), new_sha: null }
    const full = `${header('gone.ts')}@@ -1,2 +0,0 @@\n-a\n-b\n`
    expect(await verifyReviewInput(full, [change], store(old))).toEqual({ ok: true })
    const partial = `${header('gone.ts')}@@ -1 +0,0 @@\n-a\n` // claims the deletion but only removes one line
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
    const pair: ReviewChange[] = [{ path: 'old.ts', old_sha: sha(body), new_sha: null }, { path: 'new.ts', old_sha: null, new_sha: sha(body) }]
    expect(await verifyReviewInput(exact, pair, store(body))).toEqual({ ok: true })
    const edited = 'same\nmore\n'
    const diff = 'diff --git a/old.ts b/new.ts\nsimilarity index 80%\nrename from old.ts\nrename to new.ts\n--- a/old.ts\n+++ b/new.ts\n@@ -1 +1,2 @@\n same\n+more\n'
    const pair2: ReviewChange[] = [{ path: 'old.ts', old_sha: sha(body), new_sha: null }, { path: 'new.ts', old_sha: null, new_sha: sha(edited) }]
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
    expect(await verifyReviewInput(copy, [{ path: 'b.ts', old_sha: null, new_sha: sha('a\n') }], read)).toMatchObject({ ok: false })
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

describe('applyHunks', () => {
  it('rejects hunks that overlap or run backwards', () => {
    const h = (oldStart: number) => ({ oldStart, oldCount: 1, lines: [{ op: ' ' as const, text: 'l1', noNl: false }] })
    expect(applyHunks(text(lines(3)), [h(2), h(1)])).toMatchObject({ ok: false })
  })
})
