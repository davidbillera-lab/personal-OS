// Rules and screen logic for saving credentials. Runs in the browser and on the server: nothing secret, no node imports.

import { environmentWarning, type EnvProblem, type EnvWarning, type parseEnv } from './env-parse'
import { isPublicName, type Category } from './env-categories'

export const ENVIRONMENTS = ['development', 'live', 'both'] as const
export type Environment = (typeof ENVIRONMENTS)[number]
export const ENVIRONMENT_LABELS: Record<Environment, string> = { development: 'Development', live: 'Live', both: 'Both' }

export const MAX_ROWS = 200
export const MAX_EXAMPLES = 20 // rejected lines listed on screen; the rest are counted
export const MAX_VALUE_BYTES = 64 * 1024
export const MAX_NOTES = 10_000
// Under the 1 MB server action body limit (next/dist/docs serverActions.md), leaving room for the request wrapper.
export const MAX_REQUEST_BYTES = 900_000

// Narrower than what parseEnv reads, on purpose: a broken paste turns pieces of a secret into "names".
// A run of 40+ letters and digits with no underscore is taken to be such a piece.
const KEY_NAME = /^(?!.*[A-Za-z0-9]{40})[A-Za-z_][A-Za-z0-9_]{0,99}$/
export const isKeyName = (name: unknown): name is string => typeof name === 'string' && KEY_NAME.test(name)

export const byteLength = (text: string) => new TextEncoder().encode(text).length
export const tooBigToSend = (request: unknown) => byteLength(JSON.stringify(request)) > MAX_REQUEST_BYTES

// Asks browsers and extensions not to store the text or send it to a cloud spellchecker. Requests, not guarantees.
export const SECRET_INPUT_PROPS = {
  spellCheck: false,
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  'data-gramm': 'false',
  'data-gramm_editor': 'false',
  'data-enable-grammarly': 'false',
}

// The version of a stored row the user was shown: updated_at exactly as the database wrote it, never through a Date.
export type StoredVersion = { id: string; updated_at: string }
export type PreviewRow = { key_name: string; status: 'new' | 'existing'; category: Category; others: (Environment | null)[]; stored: StoredVersion | null }
export type SaveCounts = { added: number; updated: number; unchanged: number; logFailed?: boolean }

// The two keys the ebay-sold-comps function loads by name, from the default rows.
export const EBAY_COMPS_KEYS = ['EBAY_COMPS_SERVICE_TOKEN', 'APIFY_API_TOKEN']
export const LOG_FAILED_NOTE = 'but the activity log entry failed.'

// Said before moving the name-only default. `from` is where the current default lives, if there is one.
export function makeDefaultText(key: string, to: string, from: string | null, agentsCanRead: boolean): string {
  return [
    `Make this the default for ${key}?`,
    `Agents asking for ${key} by name only will get the ${to} value${from ? ` instead of the ${from} one` : ''}.`,
    agentsCanRead ? '' : 'Agent access is off on this row, so those requests will be refused until you turn it on.',
    EBAY_COMPS_KEYS.includes(key) ? 'eBay comps will use this value too.' : '',
  ].filter(Boolean).join('\n\n')
}

export function deleteText(row: { name: string; key_name: string; is_default: boolean }): string {
  return [
    `Delete "${row.name}"? This cannot be undone.`,
    row.is_default ? `This is the default: agent requests for ${row.key_name} by name only will stop working or get a different value.` : '',
    row.is_default && EBAY_COMPS_KEYS.includes(row.key_name) ? 'eBay comps stops working until another row is made default.' : '',
  ].filter(Boolean).join('\n\n')
}

export type Candidate = { key: string; value: string; warnings: EnvWarning[] }
export type ImportRow = Candidate & {
  status: 'new' | 'existing'
  stored: StoredVersion | null
  category: Category
  note: string
  isPublic: boolean
  ticked: boolean
  tooBig: boolean // over the size limit: cannot be ticked, the rest of the batch still saves
  changed?: boolean // differs from the last preview, so its tick was dropped
}

// Only keys returned as candidates may be sent to the server or shown.
// At most MAX_ROWS candidates and MAX_EXAMPLES problems are kept; `total` and `problemCount` count all of them.
export function buildCandidates(parsed: ReturnType<typeof parseEnv>, environment: Environment) {
  const candidates: Candidate[] = []
  const found: EnvProblem[] = []
  let total = 0
  let problemCount = parsed.problemCount
  const problem = (line: number, reason: string) => {
    problemCount++
    if (found.length < MAX_EXAMPLES) found.push({ line, reason })
  }
  for (const { key, value, line, warnings } of parsed.entries) {
    if (!isKeyName(key)) {
      problem(line, 'the name is not a valid key name, ignored (it may be part of a longer value)')
      continue
    }
    if (/^=+$/.test(value)) {
      problem(line, 'looks like a broken piece of a longer value, ignored')
      continue
    }
    if (++total > MAX_ROWS) continue
    const extra: EnvWarning[] = []
    const wrong = environmentWarning(value, environment)
    if (wrong) extra.push(wrong)
    if (byteLength(value) > MAX_VALUE_BYTES) extra.push({ code: 'too_big', message: 'Larger than 64 KB, so it cannot be saved', untick: true })
    candidates.push({ key, value, warnings: extra.length ? [...warnings, ...extra] : warnings })
  }
  const problems = [...parsed.problems, ...found].sort((a, b) => a.line - b.line).slice(0, MAX_EXAMPLES)
  return { candidates, total, problems, problemCount }
}

export function noteText(row: Pick<PreviewRow, 'status' | 'others'>, environment: Environment): string {
  if (row.status !== 'new' || row.others.length === 0) return ''
  const stored = row.others.map(o => (o ? ENVIRONMENT_LABELS[o] : 'unlabeled')).join(' and ')
  const adds = `This adds a ${ENVIRONMENT_LABELS[environment]} copy.`
  if (row.others.length > 1) return `${stored} copies are already stored and are left alone. ${adds}`
  const article = stored.startsWith('u') ? 'An' : 'A'
  return `${article} ${stored} copy is already stored and is left alone. ${adds}`
}

const startsTicked = (status: 'new' | 'existing', warnings: EnvWarning[]) => status === 'new' && !warnings.some(w => w.untick)

// Flagged and already-stored rows are only ever ticked one at a time.
export const selectAllNew = (rows: ImportRow[]) => rows.map(r => ({ ...r, ticked: r.ticked || startsTicked(r.status, r.warnings) }))

// A refreshed preview keeps the user's ticks and categories, except on rows that are stored differently now.
export function mergeRefresh(previous: ImportRow[], next: ImportRow[]): ImportRow[] {
  const before = new Map(previous.map(r => [r.key, r]))
  return next.map(row => {
    const old = before.get(row.key)
    if (!old) return row
    const changed = old.status !== row.status || old.stored?.id !== row.stored?.id || old.stored?.updated_at !== row.stored?.updated_at
    return changed ? { ...row, category: old.category, ticked: false, changed: true } : { ...row, category: old.category, ticked: old.ticked }
  })
}

export function buildImportRows(candidates: Candidate[], preview: PreviewRow[], environment: Environment): ImportRow[] {
  const byName = new Map(preview.map(p => [p.key_name, p]))
  return candidates.map(c => {
    const found = byName.get(c.key)!
    return {
      ...c,
      status: found.status,
      stored: found.stored,
      category: found.category,
      note: noteText(found, environment),
      isPublic: isPublicName(c.key),
      ticked: startsTicked(found.status, c.warnings),
      tooBig: c.warnings.some(w => w.code === 'too_big'),
    }
  })
}

export const toSaveRows = (rows: ImportRow[]) =>
  rows.filter(r => r.ticked && !r.tooBig).map(r => ({ key_name: r.key, value: r.value, category: r.category, stored: r.stored }))

export const resultText = ({ added, updated, unchanged }: SaveCounts) => `${added} added, ${updated} updated, ${unchanged} unchanged`

export const REQUEST_FAILED = 'The request failed, so nothing is confirmed saved. Check your connection, reload the page and look before trying again.'

// A server action can reject (signed out, offline, new deployment). That must end as a message on screen.
export async function settle<T>(call: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await call()
  } catch {
    return { error: REQUEST_FAILED }
  }
}
