// Rules and screen logic for saving credentials. Runs in the browser and on the server: nothing secret, no node imports.

import { environmentWarning, type EnvProblem, type EnvWarning, type parseEnv } from './env-parse'
import { isPublicName, type Category } from './env-categories'

export const ENVIRONMENTS = ['development', 'live', 'both'] as const
export type Environment = (typeof ENVIRONMENTS)[number]
export const ENVIRONMENT_LABELS: Record<Environment, string> = { development: 'Development', live: 'Live', both: 'Both' }

export const MAX_ROWS = 200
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

// Keeps browsers and extensions from storing the text or sending it to a cloud spellchecker.
export const SECRET_INPUT_PROPS = {
  spellCheck: false,
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  'data-gramm': 'false',
  'data-gramm_editor': 'false',
  'data-enable-grammarly': 'false',
}

export type PreviewRow = { key_name: string; status: 'new' | 'existing'; category: Category; others: (Environment | null)[] }
export type SaveCounts = { added: number; updated: number; unchanged: number }

export type Candidate = { key: string; value: string; warnings: EnvWarning[] }
export type ImportRow = Candidate & {
  status: 'new' | 'existing'
  category: Category
  note: string
  isPublic: boolean
  ticked: boolean
}

// Only keys returned as candidates may be sent to the server or shown.
export function buildCandidates(parsed: ReturnType<typeof parseEnv>, environment: Environment) {
  const candidates: Candidate[] = []
  const problems: EnvProblem[] = [...parsed.problems]
  for (const { key, value, line, warnings } of parsed.entries) {
    if (!isKeyName(key)) {
      problems.push({ line, reason: 'the name is not a valid key name, ignored (it may be part of a longer value)' })
      continue
    }
    if (/^=+$/.test(value)) {
      problems.push({ line, reason: 'looks like a broken piece of a longer value, ignored' })
      continue
    }
    const wrong = environmentWarning(value, environment)
    candidates.push({ key, value, warnings: wrong ? [...warnings, wrong] : warnings })
  }
  problems.sort((a, b) => a.line - b.line)
  return { candidates, problems }
}

export function noteText(row: Pick<PreviewRow, 'status' | 'others'>, environment: Environment): string {
  if (row.status !== 'new' || row.others.length === 0) return ''
  const stored = row.others.map(o => (o ? ENVIRONMENT_LABELS[o] : 'unlabeled')).join(' and ')
  const article = stored.startsWith('u') ? 'An' : 'A'
  return `${article} ${stored} copy is already stored and is left alone. This adds a ${ENVIRONMENT_LABELS[environment]} copy.`
}

export function buildImportRows(candidates: Candidate[], preview: PreviewRow[], environment: Environment): ImportRow[] {
  const byName = new Map(preview.map(p => [p.key_name, p]))
  return candidates.map(c => {
    const found = byName.get(c.key)!
    return {
      ...c,
      status: found.status,
      category: found.category,
      note: noteText(found, environment),
      isPublic: isPublicName(c.key),
      ticked: found.status === 'new' && !c.warnings.some(w => w.untick),
    }
  })
}

export const toSaveRows = (rows: ImportRow[]) =>
  rows.filter(r => r.ticked).map(r => ({ key_name: r.key, value: r.value, category: r.category, existing: r.status === 'existing' }))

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
