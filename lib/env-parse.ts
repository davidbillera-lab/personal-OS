// Reads pasted env text for the browser. It follows @next/env 16.2.6 (dotenv 16.3.1 plus its expand step) for the
// syntax covered in tests/env-parse.test.ts; that is not a claim of full compatibility.
// Hand-written instead of dotenv's regex: that one backtracks quadratically on blank lines and open quotes.
// Nothing here may put a value, or any part of a line's text, into a message.

export type EnvWarningCode = 'duplicate' | 'dollar' | 'unterminated_quote' | 'cut_at_hash' | 'placeholder' | 'wrong_environment' | 'too_big'
export type EnvWarning = { code: EnvWarningCode; message: string; untick: boolean }
// quoted: the value was wrapped in quotes, so it is what was meant, not a stray piece of a line.
export type EnvEntry = { key: string; value: string; quoted: boolean; line: number; warnings: EnvWarning[] }
export type EnvProblem = { line: number; reason: string }

// cutAtHash: an unquoted value stopped at a `#` with no space before it.
type Value = { raw: string; end: number; cutAtHash?: boolean }
type Match = Value & { keyAt: number; key: string }
type Quotes = { unescaped: number[]; closable: number[] }

const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c)
const isKeyChar = (c: string | undefined) => c !== undefined && /[\w.-]/.test(c)
const isBreak = (c: string | undefined) => c === '\n' || c === '\u2028' || c === '\u2029'

// How many items of the sorted list are <= n.
function countUpTo(list: number[], n: number): number {
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (list[mid] <= n) lo = mid + 1
    else hi = mid
  }
  return lo
}

function scanner(s: string) {
  const skip = (i: number) => {
    while (isSpace(s[i])) i++
    return i
  }
  const lineEnd = (i: number) => {
    while (i < s.length && !isBreak(s[i])) i++
    return i
  }

  // Can a value end just before t? Only if nothing but space or a comment is left on that line.
  const canEndAt = (t: number) => {
    const m = skip(t)
    if (m === s.length || s[m] === '#') return true
    for (let x = t; x < m; x++) if (isBreak(s[x])) return true
    return false
  }

  // Where the match stops when its value ends just before t (canEndAt(t) is true).
  const tail = (t: number) => {
    const m = skip(t)
    if (m === s.length) return m
    if (s[m] === '#') return lineEnd(m)
    let x = m - 1
    while (x > t && !isBreak(s[x])) x--
    return x
  }

  const cache = new Map<string, Quotes>()
  const quotes = (q: string) => {
    let found = cache.get(q)
    if (!found) {
      found = { unescaped: [], closable: [] }
      for (let x = s.indexOf(q); x !== -1; x = s.indexOf(q, x + 1)) {
        if (s[x - 1] !== '\\') found.unescaped.push(x)
        if (canEndAt(x + 1)) found.closable.push(x)
      }
      cache.set(q, found)
    }
    return found
  }

  const value = (from: number): Value => {
    const j = skip(from)
    const q = s[j]
    if (q === '"' || q === "'" || q === '`') {
      const { unescaped, closable } = quotes(q)
      // The furthest quote that can close, not looking past the first quote without a backslash.
      const hard = unescaped[countUpTo(unescaped, j)] ?? s.length
      const close = closable[countUpTo(closable, hard) - 1]
      if (close !== undefined && close > j) return { raw: s.slice(from, close + 1), end: tail(close + 1) }
    }
    let e = from
    while (e < s.length && s[e] !== '#' && s[e] !== '\n') e++
    const cutAtHash = s[e] === '#' && !isSpace(s[e - 1])
    return { raw: s.slice(from, e), end: tail(e), cutAtHash }
  }

  const assignment = (keyAt: number): Match | null => {
    let k = keyAt
    while (isKeyChar(s[k])) k++
    if (k === keyAt) return null
    const m = skip(k)
    let from: number
    if (s[m] === '=') from = m + 1
    else if (s[k] === ':' && isSpace(s[k + 1])) from = k + 2
    else return null
    return { keyAt, key: s.slice(keyAt, k), ...value(from) }
  }

  const match = (i: number) =>
    (s.startsWith('export', i) && isSpace(s[i + 6]) ? assignment(skip(i + 6)) : null) ?? assignment(i)

  return { skip, lineEnd, match }
}

// Next expands only from the last `$` that has no backslash before it, and only if a name follows.
function nextWouldExpand(v: string): boolean {
  let r = v.lastIndexOf('$')
  while (r > 0 && v[r - 1] === '\\') r = v.lastIndexOf('$', r - 1)
  if (r < 0 || v[r - 1] === '\\') return false
  return /^\$\{?\w/.test(v.slice(r, r + 3))
}

const PLACEHOLDERS = [
  /^(your|my)[-_ ].*(here|key|token|secret|password|id|url)$/,
  /^(change|replace|insert|add|put|set)[-_ ]?(me|this|with|your)([-_ ].*)?$/,
  /^([a-z0-9]+[-_])*x{3,}$/,
  /^<[^<>]*>$/,
  /^\[(your|insert)[^\]]*\]$/,
  /^(todo|tbd|fixme|placeholder)([-_: ].*)?$/,
  /^[a-z0-9_-]{0,12}(\.{3}|…)$/,
  /^[*•]+$/,
  /^https?:\/\/(your[-_]|<|xxx)/,
]

function isPlaceholder(value: string): boolean {
  if (value.length > 200) return false
  const v = value.trim().toLowerCase()
  return PLACEHOLDERS.some(p => p.test(v))
}

// How many problems and line numbers are listed; the rest are only counted.
const EXAMPLES = 20

const listed = (lines: number[], total: number) =>
  total > lines.length ? `${lines.join(', ')} and ${total - lines.length} more` : lines.join(', ')

// A chosen file's text, or null unless it is UTF-8, or UTF-16 with a byte-order mark (PowerShell 5.1 writes that).
// Never a best guess: a swapped-in replacement character would be saved as part of a value.
export function decodeEnvFile(bytes: Uint8Array): string | null {
  const le = bytes[0] === 0xff && bytes[1] === 0xfe
  const be = bytes[0] === 0xfe && bytes[1] === 0xff
  let data = bytes
  if (be) {
    if (bytes.length % 2) return null
    data = new Uint8Array(bytes)
    for (let i = 0; i < data.length; i += 2) [data[i], data[i + 1]] = [data[i + 1], data[i]]
  }
  try {
    const text = new TextDecoder(le || be ? 'utf-16le' : 'utf-8', { fatal: true }).decode(data)
    // A NUL means another encoding (UTF-16 without a mark, UTF-32) or not a text file at all.
    return text.includes('\0') ? null : text
  } catch {
    return null
  }
}

export function parseEnv(text: string): { entries: EnvEntry[]; problems: EnvProblem[]; problemCount: number } {
  const s = text.replace(/\r\n?/g, '\n')
  const { skip, lineEnd, match } = scanner(s)
  const breaks: number[] = []
  for (let x = s.indexOf('\n'); x !== -1; x = s.indexOf('\n', x + 1)) breaks.push(x)
  const lineOf = (i: number) => countUpTo(breaks, i - 1) + 1

  const skipped: EnvProblem[] = []
  const empty: EnvProblem[] = []
  let problemCount = 0
  // Per key: the winning value, its line, how often it was set, and the first lines that set it.
  const found = new Map<string, { raw: string; cutAtHash?: boolean; line: number; count: number; first: number[] }>()
  for (let p = 0; p < s.length; ) {
    const i = skip(p)
    if (i >= s.length) break
    const m = match(i)
    if (m) {
      const before = found.get(m.key)
      const line = lineOf(m.keyAt)
      const first = before?.first ?? []
      if (first.length < EXAMPLES) first.push(line)
      found.delete(m.key) // re-insert so entries follow the line that wins
      found.set(m.key, { raw: m.raw, cutAtHash: m.cutAtHash, line, count: (before?.count ?? 0) + 1, first })
    } else if (s[i] !== '#') {
      problemCount++
      if (skipped.length < EXAMPLES) skipped.push({ line: lineOf(i), reason: 'not a KEY=value line, ignored' })
    }
    const end = m ? m.end : lineEnd(i)
    p = isBreak(s[end]) ? end + 1 : end
  }

  const entries: EnvEntry[] = []
  for (const [key, { raw, cutAtHash, line, count, first }] of found) {
    // minimal: Next also strips quotes around an inner U+2028 line of an unquoted value; we leave that value as is.
    let v = raw.trim()
    const quote = v[0] === '"' || v[0] === "'" || v[0] === '`' ? v[0] : ''
    const enclosed = quote !== '' && v.length > 1 && v.endsWith(quote)
    if (enclosed) v = v.slice(1, -1)
    if (quote === '"') v = v.replace(/\\n/g, '\n').replace(/\\r/g, '\r')

    if (v === '') {
      problemCount++
      if (empty.length >= EXAMPLES) continue
      const earlier = first.filter(n => n !== line)
      let reason = 'empty value, skipped'
      if (cutAtHash) reason += ': the text after = was read as a comment (quote the value if # is part of it)'
      if (count > 1) reason += ` (it also overrides line ${listed(earlier, count - 1)})`
      empty.push({ line, reason })
      continue
    }

    const warnings: EnvWarning[] = []
    if (count > 1) {
      warnings.push({ code: 'duplicate', message: `${key} is set on lines ${listed(first, count)}; line ${line} is used`, untick: false })
    }
    if (quote && !enclosed) {
      warnings.push({ code: 'unterminated_quote', message: 'Quote is not closed properly; the value may be cut off', untick: true })
    }
    if (cutAtHash && !quote) {
      warnings.push({ code: 'cut_at_hash', message: 'Everything from # on was treated as a comment; put the value in quotes if # is part of it', untick: true })
    }
    if (nextWouldExpand(v)) {
      warnings.push({ code: 'dollar', message: 'Contains $NAME: stored exactly as written, not expanded', untick: true })
    } else {
      v = v.replace(/\\\$/g, '$')
    }
    if (isPlaceholder(v)) {
      warnings.push({ code: 'placeholder', message: 'Looks like a placeholder, not a real value', untick: true })
    }
    entries.push({ key, value: v, quoted: enclosed, line, warnings })
  }

  const problems = [...skipped, ...empty].sort((a, b) => a.line - b.line).slice(0, EXAMPLES)
  return { entries, problems, problemCount }
}

export function environmentWarning(value: string, environment: 'development' | 'live' | 'both'): EnvWarning | null {
  const stripe = /^\s*(?:sk|rk|pk)_(test|live)_/.exec(value)?.[1]
  if (!stripe) return null
  if (stripe === 'test' ? environment === 'development' : environment === 'live') return null
  return {
    code: 'wrong_environment',
    message: `This is a Stripe ${stripe} key, being saved as ${environment === 'both' ? 'Both' : environment === 'live' ? 'Live' : 'Development'}`,
    untick: true,
  }
}
