import { createHash } from 'node:crypto'

// Proof that the diff sent to the reviewer is the whole change (spec § step 6). For every changed path: take the base
// blob (empty for an added file), apply that file's hunks from the exact diff text, hash the result the way git does,
// and compare with the head tree's blob sha, and check each block's mode headers against the tree modes. Pure: blobs
// come in through `readBlob`.
// Fail-closed by design (each returns a reason, never a pass): binary files (no hunk text), copies, paths git quotes
// (tabs, quotes, non-ASCII) or that contain " b/", non-UTF-8 content (decoded lossily, so the hash cannot match), and
// any file GitHub cut short. Binary and non-UTF-8 files will block ordinary builds; spec § Handle during the build.

export const EMPTY_BLOB_SHA = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'

// git's blob id: sha1("blob <byteLength>\0" + content).
export function gitBlobSha(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.byteLength}\0`).update(content).digest('hex')
}

// Modes come from the pinned trees (null = the path does not exist on that side). They are checked too: a mode change
// (an executable bit, say) ships with the commit, so the reviewer must have been shown it.
export type ReviewChange = { path: string; old_sha: string | null; new_sha: string | null; old_mode: string | null; new_mode: string | null }

export type Hunk = { oldStart: number; oldCount: number; lines: Array<{ op: ' ' | '+' | '-'; text: string; noNl: boolean }> }
type Fail = { ok: false; reason: string }

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

// Splits on '\n' ONLY: a '\r' stays part of its line, so CRLF content survives byte for byte.
function parseHunks(body: string[]): { ok: true; hunks: Hunk[] } | Fail {
  const hunks: Hunk[] = []
  let i = 0
  while (i < body.length && !body[i].startsWith('@@ ')) i++ // file header lines (index, ---, +++, mode lines)
  while (i < body.length) {
    const m = body[i].match(HUNK_RE)
    if (!m) {
      // Only trailing blanks may follow the last hunk. Anything else (e.g. a binary patch) is not something we can prove.
      if (body.slice(i).every(l => l === '')) break
      return { ok: false, reason: 'unparseable hunk header' }
    }
    const oldCount = m[2] === undefined ? 1 : Number(m[2])
    const newCount = m[4] === undefined ? 1 : Number(m[4])
    const h: Hunk = { oldStart: Number(m[1]), oldCount, lines: [] }
    i++
    let o = 0, n = 0
    while (o < oldCount || n < newCount) {
      const l = body[i]
      if (l === undefined || l === '') return { ok: false, reason: 'hunk is shorter than its header says' }
      if (l[0] === '\\') { // "\ No newline at end of file" applies to the line just above it
        if (h.lines.length === 0) return { ok: false, reason: 'unparseable hunk line' }
        h.lines[h.lines.length - 1].noNl = true
        i++
        continue
      }
      const op = l[0]
      if (op === ' ') { o++; n++ } else if (op === '-') o++; else if (op === '+') n++
      else return { ok: false, reason: 'unparseable hunk line' }
      h.lines.push({ op: op as ' ' | '+' | '-', text: l.slice(1), noNl: false })
      i++
    }
    if (o !== oldCount || n !== newCount) return { ok: false, reason: 'hunk line counts do not match its header' }
    if (body[i]?.startsWith('\\')) { h.lines[h.lines.length - 1].noNl = true; i++ } // "\ No newline at end of file"
    hunks.push(h)
  }
  return { ok: true, hunks }
}

// Applies hunks to the base text. Context and removed lines must match the base exactly.
export function applyHunks(base: string, hunks: Hunk[]): { ok: true; content: string } | Fail {
  const hasFinalNl = base === '' || base.endsWith('\n')
  const B = base === '' ? [] : base.split('\n')
  if (base !== '' && hasFinalNl) B.pop()
  const out: string[] = []
  let pos = 0
  let lastNoNl = false // the last line written ends the new file without a newline
  const baseNoNl = (idx: number) => idx === B.length - 1 && !hasFinalNl
  for (const h of hunks) {
    const start = h.oldCount === 0 ? h.oldStart : h.oldStart - 1
    if (start < pos || start > B.length) return { ok: false, reason: 'hunk is out of order or out of range' }
    while (pos < start) { lastNoNl = baseNoNl(pos); out.push(B[pos++]) }
    for (const l of h.lines) {
      if (l.op === '+') {
        out.push(l.text); lastNoNl = l.noNl
        continue
      }
      if (B[pos] !== l.text) return { ok: false, reason: 'hunk does not match the base file' }
      pos++
      // A marker on a context or removed line says the OLD side had no final newline: it must be the last base line.
      if (l.noNl && !(pos === B.length && !hasFinalNl)) return { ok: false, reason: 'no-newline marker does not match the base file' }
      if (l.op === ' ') { out.push(l.text); lastNoNl = l.noNl }
    }
  }
  while (pos < B.length) { lastNoNl = baseNoNl(pos); out.push(B[pos++]) }
  if (out.length === 0) return { ok: true, content: '' }
  return { ok: true, content: out.join('\n') + (lastNoNl ? '' : '\n') }
}

type Block = { a: string; b: string; body: string[] }

// The block's mode headers must say exactly what the trees say: `new file mode` for an added path, `deleted file mode`
// for a removed one, `old mode` + `new mode` for a mode change, and none of them otherwise (where an `index` line that
// carries a mode must carry the unchanged one). Anything missing, extra or different is a reason; null = they agree.
function modeProblem(blk: Block, oldMode: string | null, newMode: string | null): string | null {
  const first = blk.body.findIndex(l => l.startsWith('@@ '))
  const head = first < 0 ? blk.body : blk.body.slice(0, first)
  const one = (prefix: string): string | null | undefined => { // undefined = the header appears more than once
    const hits = head.filter(l => l.startsWith(prefix))
    return hits.length === 0 ? null : hits.length === 1 ? hits[0].slice(prefix.length).trim() : undefined
  }
  const om = one('old mode '), nm = one('new mode '), nf = one('new file mode '), df = one('deleted file mode ')
  const indexMode = head.find(l => l.startsWith('index '))?.match(/^index [0-9a-f]+\.\.[0-9a-f]+ (\d+)$/)?.[1] ?? null
  if (oldMode === null) return nf === newMode && om === null && nm === null && df === null ? null : `expected "new file mode ${newMode}"`
  if (newMode === null) return df === oldMode && om === null && nm === null && nf === null ? null : `expected "deleted file mode ${oldMode}"`
  if (oldMode !== newMode) {
    return om === oldMode && nm === newMode && nf === null && df === null ? null : `expected "old mode ${oldMode}" and "new mode ${newMode}"`
  }
  if (om !== null || nm !== null || nf !== null || df !== null) return `mode headers for a path whose mode (${newMode}) did not change`
  return indexMode === null || indexMode === newMode ? null : `index line mode ${indexMode}, the trees say ${newMode}`
}

function splitBlocks(diff: string): Block[] | null {
  const lines = diff.split('\n')
  const blocks: Block[] = []
  let cur: Block | null = null
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+) b\/(.+)$/)
      if (!m) return null
      cur = { a: m[1], b: m[2], body: [] }
      blocks.push(cur)
    } else if (cur) cur.body.push(line)
  }
  return blocks.length ? blocks : null
}

// readBlob returns the exact bytes of a git blob by sha. A rejection propagates (the caller decides defer vs block).
export async function verifyReviewInput(
  diff: string, changes: ReviewChange[], readBlob: (sha: string) => Promise<Buffer>, opts: { concurrency?: number } = {},
): Promise<{ ok: true } | Fail> {
  const incomplete = (reason: string): Fail => ({ ok: false, reason })
  const blocks = splitBlocks(diff)
  if (!blocks) return incomplete('no file headers in the diff')
  const byPath = new Map(changes.map(c => [c.path, c]))
  const seen = new Set<string>()

  type Job = { block: Block; baseSha: string | null; headSha: string | null; hunks: Hunk[] }
  const jobs: Job[] = []
  for (const blk of blocks) {
    if (blk.body.some(l => l.startsWith('copy from '))) return incomplete(`${blk.b} is a copy, which cannot be verified`)
    if (seen.has(blk.b)) return incomplete(`${blk.b} appears twice in the diff`)
    seen.add(blk.b)
    const parsed = parseHunks(blk.body)
    if (!parsed.ok) return incomplete(`${blk.b}: ${parsed.reason}`)
    const rename = blk.a !== blk.b
    const target = byPath.get(blk.b)
    if (!target) return incomplete(`${blk.b} is not in the change set`)
    const source = rename ? byPath.get(blk.a) : target
    if (!source) return incomplete(`${blk.a} is not in the change set`)
    // A rename's old side is the removed path's base mode; its new side is the added path's head mode.
    const modeWhy = modeProblem(blk, rename ? source.old_mode : target.old_mode, target.new_mode)
    if (modeWhy) return incomplete(`${blk.b}: file mode in the diff does not match the pushed trees (${modeWhy})`)
    jobs.push({
      block: blk,
      baseSha: rename ? source.old_sha : target.old_sha, // null = the file did not exist at base
      headSha: target.new_sha, // null = the file is gone at head
      hunks: parsed.hunks,
    })
  }

  // Every changed path must be a target, or the removed side of a rename shown in the diff.
  const covered = new Set(jobs.flatMap(j => (j.block.a !== j.block.b ? [j.block.a, j.block.b] : [j.block.b])))
  for (const c of changes) if (!covered.has(c.path)) return incomplete(`${c.path} has no entry in the diff`)

  const check = async (j: Job): Promise<Fail | null> => {
    const { block: blk } = j
    let base = ''
    if (j.baseSha && j.baseSha !== EMPTY_BLOB_SHA) {
      if (j.hunks.length === 0) {
        // No hunk: content is unchanged (exact rename, mode-only change), so the blob id must not change.
        return j.headSha === j.baseSha ? null : incomplete(`${blk.b} changed but the diff shows no hunk for it`)
      }
      base = (await readBlob(j.baseSha)).toString('utf8')
    }
    const applied = applyHunks(base, j.hunks)
    if (!applied.ok) return incomplete(`${blk.b}: ${applied.reason}`)
    const result = Buffer.from(applied.content, 'utf8')
    if (j.headSha === null) {
      return result.byteLength === 0 ? null : incomplete(`${blk.b} is deleted but its hunks do not remove everything`)
    }
    return gitBlobSha(result) === j.headSha ? null : incomplete(`${blk.b} does not match the pushed commit once the diff is applied`)
  }

  const width = Math.max(1, Math.min(10, opts.concurrency ?? 10))
  for (let i = 0; i < jobs.length; i += width) {
    const results = await Promise.all(jobs.slice(i, i + width).map(check))
    const bad = results.find(r => r)
    if (bad) return bad
  }
  return { ok: true }
}
