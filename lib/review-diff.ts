import { createHash } from 'node:crypto'

// Proof that the diff sent to the reviewer is the whole change (spec § step 6). For every changed path: take the base
// blob (empty for an added file), apply that file's hunks from the exact diff text, hash the result the way git does,
// and compare with the head tree's blob sha, and check each block's mode headers against the tree modes. Pure: blobs
// come in through `readBlob`.
// Fail-closed by design (each returns a reason, never a pass): binary files (no hunk text) other than the image and font
// allowlist below, copies, paths git quotes (tabs, quotes, non-ASCII) or that contain " b/", non-UTF-8 content (decoded
// lossily, so the hash cannot match), and any file GitHub cut short. Every reason is one plain sentence the card shows as is.
//
// Deliberate boundary (spec § Handle during the build, item 5; decisions.md): image and font binaries are let through by
// extension. They cannot be read as text, so they are NOT reviewed: they are proven by blob id and mode only, and only as regular
// non-executable files (mode 100644; 100755, symlinks and submodules block). The diff's index line must be a prefix of the pushed trees' blob ids and the mode headers must match the trees. The reviewer's
// input and the PR body list each one as "binary, not reviewed". Executable or loadable binaries (wasm, node, so, dll,
// dylib, exe, jar, archives) and anything not on the list still block. What this does not cover: an allowlisted extension
// can carry arbitrary bytes, so nothing may load a file because of its name, and a merge owner reads the binary list.

export const EMPTY_BLOB_SHA = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'

export const REVIEW_BINARY_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'woff', 'woff2', 'ttf', 'otf']
const extOf = (p: string): string => p.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''
export const isReviewBinaryAllowed = (path: string): boolean => REVIEW_BINARY_EXT.includes(extOf(path))

// A path as shown in a refusal reason (the one function every refusal uses). The binary list in the PR body (binaryLine) prints the raw
// path by design and is never clipped; those paths already passed the oddPath / diff-parser gate, which refuses non-ASCII, quoted and
// tab paths. Letters in any script stay; control, bidi-override,
// zero-width, invisible-filler, variation-selector, tag and line-separator characters and lone surrogates (they can disguise a path) are removed. A long path keeps its first directory and its
// filename and drops the middle; a filename too long for that is cut in its middle, which keeps the extension.
export const SHOWN_PATH_MAX = 120
const midCut = (s: string[], n: number): string => (s.length <= n ? s.join('') : `${s.slice(0, Math.ceil((n - 1) / 2)).join('')}…${s.slice(s.length - Math.floor((n - 1) / 2)).join('')}`)
export const shownPath = (p: string): string => {
  const t = Array.from(p.replace(/[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F-\u1160\u200B-\u200F\u2028-\u202E\u2060-\u2069\u2800\u3164\uD800-\uDFFF\uFE00-\uFE0F\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu, ''))
  if (t.length <= SHOWN_PATH_MAX) return t.join('')
  const s = t.join(''), i = s.indexOf('/'), j = s.lastIndexOf('/')
  if (i > 0 && j > i) { const elided = `${s.slice(0, i + 1)}…${s.slice(j)}`; if (Array.from(elided).length <= SHOWN_PATH_MAX) return elided }
  return midCut(t, SHOWN_PATH_MAX)
}
const show = shownPath
const cant = (what: string): string => `${what}, so the reviewer can't check it`
// A path git writes in quotes (non-ASCII, tab, quote, backslash) or that contains " b/" breaks the diff's file headers.
const oddPath = (paths: string[]): string | undefined => paths.find(p => /[^ -~]|["\\]| b\//.test(p))
export const binaryNotAllowedReason = (path: string): string => {
  const e = extOf(path)
  return cant(`File ${show(path)} is a binary file${e ? ` (.${e})` : ''} and only images and fonts (${REVIEW_BINARY_EXT.join(', ')}) are let through`)
}
// For a diff whose headers or file list cannot be matched to the pushed change: name a file whose name is the likely cause.
export function unreadableDiffReason(changePaths: string[], what = "GitHub's diff has a file header the reviewer can't read"): string {
  const odd = oddPath(changePaths)
  return odd ? `File ${show(odd)} has a name the reviewer can't check (non-ASCII, quote, backslash, tab or " b/" in it); rename it` : what
}
const notUtf8 = (path: string): string => cant(`File ${show(path)} is not UTF-8 text`)
// Strict decode: null when the bytes are not valid UTF-8. A leading BOM is kept (git hashes it).
const strictUtf8 = (buf: Buffer): string | null => { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf) } catch { return null } }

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

// A block git printed as binary: no hunks, and a "Binary files ... differ" (or a binary patch) line.
const isBinaryBlock = (blk: Block): boolean => !blk.body.some(l => l.startsWith('@@ ')) && blk.body.some(l => /^Binary files .* differ$/.test(l) || l === 'GIT binary patch')

// A binary's proof: the diff's index line abbreviates the base and head blob ids (all zeros for a side that does not exist).
function binaryIndexProblem(blk: Block, oldSha: string | null, newSha: string | null): string | null {
  const m = blk.body.find(l => l.startsWith('index '))?.match(/^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: \d+)?$/)
  if (!m) return 'its index line is missing'
  const ok = (abbr: string, full: string | null) => abbr.length >= 7 && (full === null ? /^0+$/.test(abbr) : full.startsWith(abbr))
  return ok(m[1], oldSha) && ok(m[2], newSha) ? null : 'its blob ids do not match the pushed commit'
}

// Binary files in the diff, as the reviewer and the PR body list them. Call after the proof passed (or was checkpointed).
// kind/width/height/bytes: what the pipeline's own check read (inspectBinary). Absent on notes saved before that check existed.
export type BinaryNote = { path: string; mode: string | null; old_blob: string | null; new_blob: string | null; kind?: string; width?: number; height?: number; bytes?: number; as_text?: true }
export function listBinaries(diff: string, changes: ReviewChange[]): BinaryNote[] {
  const byPath = new Map(changes.map(c => [c.path, c]))
  return (splitBlocks(diff) ?? []).filter(isBinaryBlock).flatMap(b => {
    const c = byPath.get(b.b)
    const src = b.a !== b.b ? byPath.get(b.a) : c
    return c ? [{ path: c.path, mode: c.new_mode ?? c.old_mode, old_blob: src?.old_sha ?? null, new_blob: c.new_sha }] : []
  }).sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
}
// Complete on purpose: the merge owner relies on this list, so the path and both blob ids are never shortened or clipped (the size budget is BINARY_LIST_MAX in lib/cloud-build.ts, which blocks instead).
// What the pipeline's check does and does not prove. Every place that describes the check uses this text.
export const BINARY_CHECK_SCOPE = 'file signature matches its extension, image size read, the header fields and the specific lengths the pipeline reads (listed per format in the spec) fit inside the file; other chunks, segments, tables and payloads are not checked; not a full validation (image and font data are not decoded), so look at the file in the PR'
// Notes the reviewer did not see (binary in the diff) versus checked files whose text hunks it did see (as_text). Old saved notes have no as_text.
export const notReviewedNotes = (bs: BinaryNote[]): BinaryNote[] => bs.filter(b => !b.as_text)
export const asTextNotes = (bs: BinaryNote[]): BinaryNote[] => bs.filter(b => b.as_text)
export const binaryChecked = (b: BinaryNote): boolean => typeof b.kind === 'string' && b.kind !== ''
const checkedDetail = (b: BinaryNote): string => [b.kind, b.width && b.height ? `${b.width}x${b.height}` : null, typeof b.bytes === 'number' ? `${b.bytes.toLocaleString('en-US')} bytes` : null].filter(Boolean).join(', ')
export const binaryLine = (b: BinaryNote): string => `${b.as_text ? `shown as text in the diff, also header-checked by the pipeline (${checkedDetail(b)}): ` : `binary, ${binaryChecked(b) ? `header-checked by the pipeline (${checkedDetail(b)}), ` : ''}not reviewed: `}${b.path}, mode ${b.mode ?? 'none'}, base blob ${b.old_blob ?? 'none'} -> head blob ${b.new_blob ?? 'none'}`

// The binary exception is for regular, non-executable files only: mode 100644 on every side that exists. Executable
// (100755), symlink (120000), submodule (160000) or any other mode fails closed, even when the diff and the trees agree.
export const BINARY_OK_MODE = '100644'
export const binaryModeReason = (path: string, oldMode: string | null, newMode: string | null): string | null => {
  const bad = [oldMode, newMode].find(m => m !== null && m !== BINARY_OK_MODE)
  return bad === undefined ? null : cant(`File ${show(path)} is a binary file with file mode ${bad}, and only regular non-executable files (mode ${BINARY_OK_MODE}) are let through`)
}

// The pipeline's own screening of an allowlisted binary: the file signature matches the extension, the header fields and (for
// images) the size are read, and the specific lengths it reads (listed per format in the spec) fit inside the file; other chunks,
// segments, tables and payloads are not checked. It is NOT a full validation: image and
// font data are never decoded or parsed (out of scope by decision: JPEG scans, PNG palettes, WebP sub-chunks, ICO payload type,
// WOFF metadata), so it does not prove the picture is right or that the file carries nothing else. The extension allowlist,
// mode 100644 and "nothing loads a file by its name" stay the safety boundary. Fails closed: anything unreadable is a refusal.
export const MAX_IMAGE_SIDE = 16_384
export type BinaryInspection = { ok: true; kind: string; width?: number; height?: number; bytes: number } | Fail
// What a header check returns: the image's [width, height], 'none' for a font (no size), or null when a header field or declared length fails.
type Dims = [number, number] | 'none' | null
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 } return t })()
const crc32 = (b: Buffer): number => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const latin = (b: Buffer, from: number, to: number): string => b.toString('latin1', from, to)

// Any sfnt font starts with one of three tags whatever its extension: 00 01 00 00 (TrueType outlines), 'true' (Apple) or 'OTTO' (CFF outlines);
// .ttf and .otf files in the wild carry either kind of outline, so both extensions take all three and the kind reported is the DETECTED one.
const isSfnt = (b: Buffer): boolean => b.length >= 4 && (b.readUInt32BE(0) === 0x00010000 || latin(b, 0, 4) === 'true' || latin(b, 0, 4) === 'OTTO')
const sfntKind = (b: Buffer): string => (latin(b, 0, 4) === 'OTTO' ? 'OpenType (CFF)' : 'TrueType')

// PNG: IHDR first (length 13, CRC matches, depth and colour type are a permitted pair), then chunks by their length to an IEND, with an IDAT before it (a long APNG is fine).
const PNG_DEPTHS: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
function pngCheck(b: Buffer): Dims {
  if (b.length < 33 || b.readUInt32BE(8) !== 13 || latin(b, 12, 16) !== 'IHDR') return null
  if (crc32(b.subarray(12, 29)) !== b.readUInt32BE(29)) return null
  if (!PNG_DEPTHS[b[25]]?.includes(b[24]) || b[26] !== 0 || b[27] !== 0 || b[28] > 1) return null // depth/colour pair, compression, filter, interlace
  let pos = 33
  let idat = false
  while (pos + 12 <= b.length) { // every chunk is at least 12 bytes, so this walk is bounded by the file length
    const len = b.readUInt32BE(pos)
    const type = latin(b, pos + 4, pos + 8)
    if (pos + 12 + len > b.length) return null
    if (type === 'IDAT') idat = true
    if (type === 'IEND') return len === 0 && idat ? [b.readUInt32BE(16), b.readUInt32BE(20)] : null
    pos += 12 + len
  }
  return null
}

// JPEG: marker segments by their length up to the first frame header (SOF), which must be complete; an EOI must follow it.
function jpegCheck(b: Buffer): Dims {
  let i = 2
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null
    const m = b[i + 1]
    if (m === 0xff) { i++; continue } // fill byte
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue } // standalone markers
    if (m === 0x00 || m === 0xd8 || m === 0xd9 || m === 0xda) return null // not valid before a frame header
    const len = b.readUInt16BE(i + 2)
    if (len < 2 || i + 2 + len > b.length) return null
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (len < 8) return null
      const [precision, h, w, nf] = [b[i + 4], b.readUInt16BE(i + 5), b.readUInt16BE(i + 7), b[i + 9]]
      if (precision < 2 || precision > 16 || h === 0 || w === 0 || nf < 1 || len < 8 + 3 * nf) return null // height 0 (DNL) is refused: fail closed
      return b.indexOf(Buffer.from([0xff, 0xd9]), i + 2 + len) === -1 ? null : [w, h]
    }
    i += 2 + len
  }
  return null
}

// WebP: the RIFF size must fit in the file (bytes after it are allowed: real files carry them); the first chunk must fit in the RIFF.
function webpCheck(b: Buffer): Dims {
  if (b.length < 30) return null
  const total = b.readUInt32LE(4) + 8
  if (total < 20 || total > b.length) return null
  const c = latin(b, 12, 16)
  const size = b.readUInt32LE(16)
  if (20 + size > total) return null
  if (c === 'VP8 ') return size >= 10 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a ? [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff] : null
  if (c === 'VP8L') { if (size < 5 || b[20] !== 0x2f) return null; const v = b.readUInt32LE(21); return [(v & 0x3fff) + 1, ((v >>> 14) & 0x3fff) + 1] }
  if (c === 'VP8X') return size >= 10 ? [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1] : null
  return null
}

// ICO: at least one entry; the whole directory is in the file and every entry has data that starts after it and ends inside the file.
// GIF: header, logical screen descriptor, global colour table if flagged, then blocks to the trailer: extensions (0x21), image
// descriptors (0x2C, local colour table if flagged, LZW size byte, data sub-blocks) and 0x3B ends. Every length must be in the
// file and at least one image must be present. Bytes after the trailer are allowed (real files carry them).
function gifCheck(b: Buffer): Dims {
  if (b.length < 14) return null
  const colours = (flags: number) => (flags & 0x80 ? 3 * (1 << ((flags & 7) + 1)) : 0)
  const subBlocks = (from: number): number => { // position after the 0x00 terminator, or -1 when a block runs past the end
    let p = from
    while (p < b.length) { if (b[p] === 0) return p + 1; p += 1 + b[p] }
    return -1
  }
  let pos = 13 + colours(b[10])
  let images = 0
  while (pos < b.length) {
    const t = b[pos]
    if (t === 0x3b) return images ? [b.readUInt16LE(6), b.readUInt16LE(8)] : null
    if (t === 0x21) pos = subBlocks(pos + 2)
    else if (t === 0x2c) {
      if (pos + 11 > b.length) return null
      pos = subBlocks(pos + 10 + colours(b[pos + 9]) + 1)
      images++
    } else return null
    if (pos < 0) return null
  }
  return null
}

function icoCheck(b: Buffer): Dims {
  const n = b.readUInt16LE(4)
  const dir = 6 + 16 * n
  if (n < 1 || dir > b.length) return null
  for (let i = 0; i < n; i++) {
    const size = b.readUInt32LE(6 + 16 * i + 8)
    const off = b.readUInt32LE(6 + 16 * i + 12)
    if (size < 1 || off < dir || off + size > b.length) return null
  }
  return [b[6] || 256, b[7] || 256]
}

// BMP: a known DIB header size, the file-size field no bigger than the file, pixel data starting after the headers and inside the file.
const BMP_DIB = [12, 40, 52, 56, 108, 124]
function bmpCheck(b: Buffer): Dims {
  if (b.length < 26) return null
  const dib = b.readUInt32LE(14)
  if (!BMP_DIB.includes(dib) || 14 + dib > b.length || b.readUInt32LE(2) > b.length) return null
  const off = b.readUInt32LE(10)
  if (off < 14 + dib || off >= b.length) return null
  const [w, h] = dib === 12 ? [b.readUInt16LE(18), b.readUInt16LE(20)] : [Math.abs(b.readInt32LE(18)), Math.abs(b.readInt32LE(22))]
  const bpp = b.readUInt16LE(dib === 12 ? 24 : 28)
  const comp = dib === 12 ? 0 : b.readUInt32LE(30)
  if (comp === 3 && dib === 40 && off < 14 + 40 + 12) return null // bit fields: the three 4-byte masks follow the 40-byte header
  // Uncompressed pixels (compression 0, or 3/6 bit fields with 16 or 32 bits) must fit in full: offset + row stride x rows.
  if (comp === 0 || ((comp === 3 || comp === 6) && (bpp === 16 || bpp === 32))) {
    if (![1, 4, 8, 16, 24, 32].includes(bpp)) return null
    return off + Math.ceil((w * bpp) / 32) * 4 * h <= b.length ? [w, h] : null
  }
  // minimal: RLE (1, 2) and embedded JPEG/PNG (4, 5) data have no fixed size, so for those only the pixel offset inside the file is proven.
  return comp === 1 || comp === 2 || comp === 4 || comp === 5 ? [w, h] : null
}

// sfnt (TrueType/OpenType): a sane table count, the whole table directory in the file and every table inside the file.
function sfntCheck(b: Buffer): Dims {
  const n = b.readUInt16BE(4)
  if (n < 1 || n > 512 || 12 + 16 * n > b.length) return null
  for (let i = 0; i < n; i++) if (b.readUInt32BE(12 + 16 * i + 8) + b.readUInt32BE(12 + 16 * i + 12) > b.length) return null
  return 'none'
}
// WOFF: the length field is the file length, and the whole table directory and every table are in the file. WOFF2: length field and table count.
function woffCheck(b: Buffer): Dims {
  if (b.length < 44 || b.readUInt32BE(8) !== b.length) return null
  const n = b.readUInt16BE(12)
  if (n < 1 || 44 + 20 * n > b.length) return null
  for (let i = 0; i < n; i++) if (b.readUInt32BE(44 + 20 * i + 4) + b.readUInt32BE(44 + 20 * i + 8) > b.length) return null
  return 'none'
}
// WOFF2: length field == file length, numTables >= 1, reserved == 0, and the variable-length table directory is walked (flag byte,
// a 4-byte tag when the tag index is 63, UIntBase128 original length, and the transform length when the table is transformed)
// with every read inside the file; the directory plus totalCompressedSize (> 0) must then fit. The compressed data itself is not parsed.
function woff2Check(b: Buffer): Dims {
  if (b.length < 48 || b.readUInt32BE(8) !== b.length || b.readUInt16BE(14) !== 0) return null
  const n = b.readUInt16BE(12)
  const compressed = b.readUInt32BE(20)
  if (n < 1 || compressed < 1) return null
  let pos = 48
  const base128 = (): boolean => { // a UIntBase128 value: at most 5 bytes, no leading 0x80, ends on a byte without the high bit
    let acc = 0
    for (let i = 0; i < 5; i++) {
      if (pos >= b.length) return false
      const x = b[pos++]
      if (i === 0 && x === 0x80) return false
      if (acc >= 0x2000000) return false // overflow: (acc & 0xFE000000) != 0 before the next shift, per the WOFF2 spec
      acc = acc * 128 + (x & 0x7f)
      if (!(x & 0x80)) return true
    }
    return false
  }
  for (let i = 0; i < n; i++) {
    if (pos >= b.length) return null
    const flags = b[pos++]
    const idx = flags & 0x3f
    const version = flags >> 6
    let tag = ''
    if (idx === 63) { if (pos + 4 > b.length) return null; tag = latin(b, pos, pos + 4); pos += 4 }
    if (!base128()) return null
    const glyfOrLoca = idx === 10 || idx === 11 || tag === 'glyf' || tag === 'loca'
    if ((glyfOrLoca ? version !== 3 : version !== 0) && !base128()) return null
  }
  return pos + compressed <= b.length ? 'none' : null
}

type Family = { kind: string; noun: 'image' | 'font'; magic: (b: Buffer) => boolean; check: (b: Buffer) => Dims; kindOf?: (b: Buffer) => string }
const FAMILY: Record<string, Family> = {
  png: { kind: 'PNG', noun: 'image', magic: b => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), check: pngCheck },
  jpg: { kind: 'JPEG', noun: 'image', magic: b => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, check: jpegCheck },
  gif: { kind: 'GIF', noun: 'image', magic: b => b.length >= 6 && /^GIF8[79]a$/.test(latin(b, 0, 6)), check: gifCheck },
  webp: { kind: 'WebP', noun: 'image', magic: b => b.length >= 12 && latin(b, 0, 4) === 'RIFF' && latin(b, 8, 12) === 'WEBP', check: webpCheck },
  ico: { kind: 'ICO', noun: 'image', magic: b => b.length >= 4 && b.readUInt32BE(0) === 0x00000100, check: icoCheck },
  bmp: { kind: 'BMP', noun: 'image', magic: b => b.length >= 2 && latin(b, 0, 2) === 'BM', check: bmpCheck },
  woff: { kind: 'WOFF', noun: 'font', magic: b => b.length >= 4 && latin(b, 0, 4) === 'wOFF', check: woffCheck },
  woff2: { kind: 'WOFF2', noun: 'font', magic: b => b.length >= 4 && latin(b, 0, 4) === 'wOF2', check: woff2Check },
  ttf: { kind: 'TrueType', noun: 'font', magic: isSfnt, check: sfntCheck, kindOf: sfntKind },
  otf: { kind: 'OpenType', noun: 'font', magic: isSfnt, check: sfntCheck, kindOf: sfntKind },
}
FAMILY.jpeg = FAMILY.jpg
export function inspectBinary(path: string, bytes: Buffer): BinaryInspection {
  const ext = extOf(path)
  const f = Object.hasOwn(FAMILY, ext) ? FAMILY[ext] : undefined // hasOwn: a name ending .constructor must not find Object's own members
  if (!f) return { ok: false, reason: `File ${show(path)} is not an image or font type the pipeline can check` }
  if (!f.magic(bytes)) return { ok: false, reason: `File ${show(path)} has a .${ext} name but its contents are not ${f.noun === 'font' ? `a ${f.kind} font` : `a${/^[AEIOU]/.test(f.kind) ? 'n' : ''} ${f.kind} image`}. Rename it to match its real type or re-export it as ${f.kind.replace(/ .*/, '')}.` }
  let s: Dims
  try { s = f.check(bytes) } catch { s = null } // a read past the end of a short file is a malformed file
  const kind = f.kindOf ? f.kindOf(bytes) : f.kind
  const bad: Fail = { ok: false, reason: `File ${show(path)} failed the pipeline's header check (it may be damaged, incomplete or an unusual variant). Re-export or replace it.` }
  if (s === null) return bad
  if (s === 'none') return { ok: true, kind, bytes: bytes.length }
  if (s[0] < 1 || s[1] < 1) return bad
  if (s[0] > MAX_IMAGE_SIDE || s[1] > MAX_IMAGE_SIDE) return { ok: false, reason: `File ${show(path)} is ${s[0]}x${s[1]} pixels; the pipeline accepts at most ${MAX_IMAGE_SIDE.toLocaleString('en-US')} on a side. Resize it.` }
  return { ok: true, kind, width: s[0], height: s[1], bytes: bytes.length }
}

// The text proof rebuilds each file from its WHOLE base blob, so a text blob over this is refused, not read in part.
export const MAX_TEXT_PROOF_BYTES = 5 * 1024 * 1024
class OverCap extends Error {}
const textOverReason = (p: string, bytes: number) => cant(`File ${show(p)} is ${(Math.ceil((bytes / 1_048_576) * 10) / 10).toFixed(1)} MB; the pipeline reads at most ${MAX_TEXT_PROOF_BYTES / 1_048_576} MB of a text file to prove what the reviewer sees. Split or shrink it, or keep it out of the change`)

// readBlob returns the exact bytes of a git blob by sha. A rejection propagates (the caller decides defer vs block).
// opts.sizes (blob sha -> bytes, from the git trees) bounds every read BEFORE it: over the cap, or a sha with no size, is refused
// unread. The length of what was read is checked after as a backstop (also when sizes is absent).
export async function verifyReviewInput(
  diff: string, changes: ReviewChange[], rawRead: (sha: string) => Promise<Buffer>, opts: { concurrency?: number; sizes?: ReadonlyMap<string, number> } = {},
): Promise<{ ok: true } | Fail> {
  const incomplete = (reason: string): Fail => ({ ok: false, reason })
  const readBlob = async (sha: string, path: string): Promise<Buffer> => {
    if (opts.sizes) {
      const n = opts.sizes.get(sha)
      if (n === undefined) throw new OverCap(cant(`File ${show(path)} has no recorded size, so it was not downloaded. Start a new request`))
      if (n > MAX_TEXT_PROOF_BYTES) throw new OverCap(textOverReason(path, n))
    }
    const bytes = await rawRead(sha)
    if (bytes.length > MAX_TEXT_PROOF_BYTES) throw new OverCap(textOverReason(path, bytes.length))
    return bytes
  }
  const blocks = splitBlocks(diff)
  if (!blocks) return incomplete(unreadableDiffReason(changes.map(c => c.path), "GitHub's diff of this change couldn't be read, so the reviewer can't check it"))
  const byPath = new Map(changes.map(c => [c.path, c]))
  const seen = new Set<string>()

  type Job = { block: Block; baseSha: string | null; headSha: string | null; hunks: Hunk[]; binary: boolean }
  const jobs: Job[] = []
  for (const blk of blocks) {
    if (blk.body.some(l => l.startsWith('copy from '))) return incomplete(cant(`File ${show(blk.b)} is a copy of another file`))
    if (seen.has(blk.b)) return incomplete(cant(`File ${show(blk.b)} appears twice in GitHub's diff`))
    seen.add(blk.b)
    const parsed = parseHunks(blk.body)
    if (!parsed.ok) return incomplete(cant(`GitHub's diff of ${show(blk.b)} is not readable (${parsed.reason})`))
    const rename = blk.a !== blk.b
    const target = byPath.get(blk.b)
    if (!target) return incomplete(cant(`File ${show(blk.b)} is in GitHub's diff but not in the pushed change`))
    const source = rename ? byPath.get(blk.a) : target
    if (!source) return incomplete(cant(`File ${show(blk.a)} is in GitHub's diff but not in the pushed change`))
    // A rename's old side is the removed path's base mode; its new side is the added path's head mode.
    const modeWhy = modeProblem(blk, rename ? source.old_mode : target.old_mode, target.new_mode)
    if (modeWhy) return incomplete(cant(`File ${show(blk.b)}: file mode in the diff does not match the pushed trees (${modeWhy})`))
    const binary = isBinaryBlock(blk)
    const baseSha = rename ? source.old_sha : target.old_sha // null = the file did not exist at base
    if (binary) {
      // Image and font binaries only (extension allowlist, see the header comment); proven by blob id and mode, not by content.
      const refused = (rename ? [blk.a, blk.b] : [blk.b]).find(p => !isReviewBinaryAllowed(p))
      if (refused !== undefined) return incomplete(binaryNotAllowedReason(refused))
      const modePolicy = binaryModeReason(blk.b, rename ? source.old_mode : target.old_mode, target.new_mode)
      if (modePolicy) return incomplete(modePolicy)
      const idxWhy = binaryIndexProblem(blk, baseSha, target.new_sha)
      if (idxWhy) return incomplete(cant(`Binary file ${show(blk.b)}: ${idxWhy}`))
    }
    jobs.push({ block: blk, baseSha, headSha: target.new_sha, hunks: parsed.hunks, binary }) // headSha null = the file is gone at head
  }

  // Every changed path must be a target, or the removed side of a rename shown in the diff.
  const covered = new Set(jobs.flatMap(j => (j.block.a !== j.block.b ? [j.block.a, j.block.b] : [j.block.b])))
  for (const c of changes) if (!covered.has(c.path)) return incomplete(cant(`File ${show(c.path)} is missing from GitHub's diff`))

  const check = async (j: Job): Promise<Fail | null> => {
    const { block: blk } = j
    if (j.binary) return null // checked above by path, mode and blob ids
    // A mismatch caused by text that is not UTF-8 (the diff comes back with U+FFFD in it) is named as that, once the
    // pushed blob itself is confirmed not to be UTF-8. Any other mismatch keeps the generic reason.
    const mismatch = async (generic: string): Promise<Fail> => {
      if (j.headSha && j.headSha !== EMPTY_BLOB_SHA && blk.body.some(l => l.includes('\uFFFD'))) {
        try { if (strictUtf8(await readBlob(j.headSha, blk.b)) === null) return incomplete(notUtf8(blk.b)) } catch (e) { if (e instanceof OverCap) return incomplete(e.message) /* else the generic reason says it */ }
      }
      return incomplete(generic)
    }
    let base = ''
    if (j.baseSha && j.baseSha !== EMPTY_BLOB_SHA) {
      if (j.hunks.length === 0) {
        // No hunk: content is unchanged (exact rename, mode-only change), so the blob id must not change.
        return j.headSha === j.baseSha ? null : incomplete(cant(`GitHub's diff shows no changes for ${show(blk.b)} although it changed (usually a file too large for the diff)`))
      }
      let text: string | null
      try { text = strictUtf8(await readBlob(j.baseSha, blk.a)) } catch (e) { if (e instanceof OverCap) return incomplete(e.message); throw e }
      if (text === null) return incomplete(notUtf8(blk.b))
      base = text
    }
    const applied = applyHunks(base, j.hunks)
    if (!applied.ok) return mismatch(cant(`File ${show(blk.b)}: GitHub's diff does not fit the original file (${applied.reason})`))
    const result = Buffer.from(applied.content, 'utf8')
    if (j.headSha === null) {
      return result.byteLength === 0 ? null : incomplete(cant(`File ${show(blk.b)} is deleted but GitHub's diff does not remove everything in it`))
    }
    return gitBlobSha(result) === j.headSha ? null : mismatch(cant(`File ${show(blk.b)} does not match the pushed commit once GitHub's diff is applied`))
  }

  const width = Math.max(1, Math.min(10, opts.concurrency ?? 10))
  for (let i = 0; i < jobs.length; i += width) {
    const results = await Promise.all(jobs.slice(i, i + width).map(check))
    const bad = results.find(r => r)
    if (bad) return bad
  }
  return { ok: true }
}
