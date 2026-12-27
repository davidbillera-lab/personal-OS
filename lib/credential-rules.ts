// Rules and screen logic for saving credentials. Runs in the browser and on the server: nothing secret, no node imports.

import { environmentWarning, type EnvProblem, type EnvWarning, type parseEnv } from './env-parse'
import { isPublicName, type Category } from './env-categories'
import type { CredentialTier } from './types'
import { EBAY_COMPS_KEYS, KEY_NAME_LIMITS, MAX_VALUE_BYTES, byteLength, isKeyName } from '@/scripts/lib/credential-rules.mjs'

export { EBAY_COMPS_KEYS, KEY_NAME_LIMITS, MAX_VALUE_BYTES, byteLength, isKeyName }

export const ENVIRONMENTS = ['development', 'live', 'both'] as const
export type Environment = (typeof ENVIRONMENTS)[number]
export const ENVIRONMENT_LABELS: Record<Environment, string> = { development: 'Development', live: 'Live', both: 'Both' }

export const MAX_ROWS = 200
export const MAX_EXAMPLES = 20 // rejected lines listed on screen; the rest are counted
export const MAX_NOTES = 10_000
// Under the 1 MB server action body limit (next/dist/docs serverActions.md), leaving room for the request wrapper.
export const MAX_REQUEST_BYTES = 900_000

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
// choose: who will be asked for development or live once this copy is added (lookup rule in credential-lookup.mjs).
export type Choose = 'project' | 'global' | 'global_no_default'
export type Place = { project_id: string | null; tier: CredentialTier; environment: Environment | null }
// kept: where the name's default is, when it is not the row this would write.
export type PreviewRow = { key_name: string; status: 'new' | 'existing'; category: Category; others: (Environment | null)[]; stored: StoredVersion | null; choose?: Choose; kept?: Place }
// A saved value that requests by name only will not get, and where the default they get is.
export type Kept = Place & { key_name: string }
export type SaveCounts = { added: number; updated: number; unchanged: number; logFailed?: boolean; kept?: Kept[] }
// What a saved change says at page level, where no filter or closed dialog can hide it.
export type Saved = { ok: string; warning: string; kept?: string }

type ProjectName = { id: string; name: string }

export const projectName = (place: Pick<Place, 'project_id' | 'tier'>, projects: ProjectName[]) =>
  place.project_id ? projects.find(p => p.id === place.project_id)?.name ?? 'Unknown project' : place.tier === 'global' ? 'Global' : 'Project deleted'

export const placeName = (place: Place, projects: ProjectName[]) =>
  `${projectName(place, projects)}, ${place.environment ? ENVIRONMENT_LABELS[place.environment] : 'unlabeled'}`

const NAMED_KEPT = 5

// The page-level line after a value was added or changed on a row that is not its name's default.
export function keptText(kept: Kept[] | undefined, projects: ProjectName[]): string {
  if (!kept?.length) return ''
  const named = kept.slice(0, NAMED_KEPT).map(k => `${k.key_name} (${placeName(k, projects)}${EBAY_COMPS_KEYS.includes(k.key_name) ? '; eBay comps too' : ''})`)
  const more = kept.length > NAMED_KEPT ? ` and ${kept.length - NAMED_KEPT} more` : ''
  return `Requests by key name only still go to the stored default, not the value just saved, for ${named.join(', ')}${more}. Edit that row or use Make default to change that.`
}

export const LOG_FAILED_NOTE = 'but the activity log entry failed.'

// Said before moving the name-only default. `from` is where the current default lives, if there is one.
export function makeDefaultText(key: string, to: string, from: string | null, agentsCanRead: boolean): string {
  return [
    `Make this the default for ${key}?`,
    `Agents asking for ${key} by name only will get the ${to} value${from ? ` instead of the ${from} one` : ''}.`,
    agentsCanRead ? '' : 'Agent access is off on this row, so those requests will be refused until you turn it on.',
    EBAY_COMPS_KEYS.includes(key) ? 'eBay comps will use this value too, within 5 minutes.' : '',
  ].filter(Boolean).join('\n\n')
}

export function deleteText(row: { name: string; key_name: string; is_default: boolean }): string {
  return [
    `Delete "${row.name}"? This cannot be undone.`,
    row.is_default ? `This is the default: agent requests for ${row.key_name} by name only will stop working or get a different value.` : '',
    row.is_default && EBAY_COMPS_KEYS.includes(row.key_name) ? 'eBay comps stops within 5 minutes and stays stopped until you use Make default on another row. Nothing else fills it.' : '',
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
  picked?: boolean // the category was chosen by hand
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
    if (!value.trim()) {
      problem(line, 'the value is only spaces, skipped')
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

const CHOOSE_TEXT: Record<Choose, string> = {
  project: 'Agents that name this project without saying development or live will then be asked to choose one.',
  global: 'Agents that name a project with no copy of its own, without saying development or live, will then be asked to choose one.',
  global_no_default: 'Agents that give only the key name, or a project with no copy of its own, without saying development or live, will then be asked to choose one.',
}

export function noteText(
  row: Pick<PreviewRow, 'status' | 'others' | 'choose' | 'kept'> & { key_name?: string },
  environment: Environment,
  projects: ProjectName[] = [],
): string {
  const rest = row.kept
    ? `requests by key name only${EBAY_COMPS_KEYS.includes(row.key_name ?? '') ? ' and eBay comps' : ''} still go to the stored default (${placeName(row.kept, projects)}), not this one, until you edit that row or use Make default.`
    : ''
  if (row.status === 'existing') return rest && `This row is not the default. If you replace its value, ${rest}`
  if (row.others.length === 0 && !row.kept) return ''
  const keeps = rest ? `; ${rest}` : '.'
  const adds = `This adds a ${ENVIRONMENT_LABELS[environment]} copy${keeps}${row.choose ? ` ${CHOOSE_TEXT[row.choose]}` : ''}`
  if (row.others.length === 0) return adds
  const stored = row.others.map(o => (o ? ENVIRONMENT_LABELS[o] : 'unlabeled')).join(' and ')
  // With a default to talk about, "left alone" would only repeat it.
  if (row.others.length > 1) return `${stored} copies are already stored${row.kept ? '' : ' and are left alone'}. ${adds}`
  const article = stored.startsWith('u') ? 'An' : 'A'
  return `${article} ${stored} copy is already stored${row.kept ? '' : ' and is left alone'}. ${adds}`
}

const startsTicked = (status: 'new' | 'existing', warnings: EnvWarning[]) => status === 'new' && !warnings.some(w => w.untick)

// Flagged, changed and already-stored rows are only ever ticked one at a time.
export const selectAllNew = (rows: ImportRow[]) => rows.map(r => ({ ...r, ticked: r.ticked || (!r.changed && startsTicked(r.status, r.warnings)) }))

// The user's own tick on one row. Ticking it is the review that clears "changed".
export const tickRow = (row: ImportRow, ticked: boolean): ImportRow => ({ ...row, ticked, changed: ticked ? false : row.changed })

// A refreshed preview keeps the user's ticks and categories. A row stored differently now is unticked, and
// shows its own stored category unless one was picked by hand. It stays flagged until the user ticks it.
export function mergeRefresh(previous: ImportRow[], next: ImportRow[]): ImportRow[] {
  const before = new Map(previous.map(r => [r.key, r]))
  return next.map(row => {
    const old = before.get(row.key)
    if (!old) return row
    const moved = old.status !== row.status || old.stored?.id !== row.stored?.id || old.stored?.updated_at !== row.stored?.updated_at
    const kept = { ...row, category: moved && row.status === 'existing' && !old.picked ? row.category : old.category, picked: old.picked }
    if (moved) return { ...kept, ticked: false, changed: true }
    return old.changed ? { ...kept, ticked: old.ticked, changed: true } : { ...kept, ticked: old.ticked }
  })
}

export function buildImportRows(candidates: Candidate[], preview: PreviewRow[], environment: Environment, projects: ProjectName[] = []): ImportRow[] {
  const byName = new Map(preview.map(p => [p.key_name, p]))
  return candidates.map(c => {
    const found = byName.get(c.key)!
    return {
      ...c,
      status: found.status,
      stored: found.stored,
      category: found.category,
      note: noteText(found, environment, projects),
      isPublic: isPublicName(c.key),
      ticked: startsTicked(found.status, c.warnings),
      tooBig: c.warnings.some(w => w.code === 'too_big'),
    }
  })
}

export const toSaveRows = (rows: ImportRow[]) =>
  rows.filter(r => r.ticked && !r.tooBig).map(r => ({ key_name: r.key, value: r.value, category: r.category, stored: r.stored }))

export const resultText = ({ added, updated, unchanged }: SaveCounts) => `${added} added, ${updated} updated, ${unchanged} unchanged`

// What a typed value is stored as. A blank one is left as typed, so it is refused and never read as "keep the old one".
export const valueToSend = (value: string, trim: boolean) => (trim && value.trim() ? value.trim() : value)

export async function copyValue(value: string, write = (text: string) => navigator.clipboard.writeText(text)) {
  try {
    await write(value)
    return 'Copied'
  } catch {
    return 'Could not copy'
  }
}

// One screen's requests in flight: one at a time, late answers dropped, and no closing over a save.
export type Flight = { running: 'preview' | 'save' | null; request: number; file: number }
export const newFlight = (): Flight => ({ running: null, request: 0, file: 0 })
/** @returns the request's ticket, or null while another is running */
export function startFlight(flight: Flight, kind: 'preview' | 'save'): number | null {
  if (flight.running) return null
  flight.running = kind
  return ++flight.request
}
/** @returns false for an answer nobody is waiting for any more */
export function landFlight(flight: Flight, ticket: number): boolean {
  if (ticket !== flight.request) return false
  flight.running = null
  return true
}
/** Closing: drops a pending preview. @returns false while a save is in flight, whose result has to be seen */
export function dropFlight(flight: Flight): boolean {
  if (flight.running === 'save') return false
  flight.request++
  flight.running = null
  return true
}

export const REQUEST_FAILED = 'The request failed, so nothing is confirmed saved. Check your connection, reload the page and look before trying again.'

// A server action can reject (signed out, offline, new deployment). That must end as a message on screen.
export async function settle<T>(call: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await call()
  } catch {
    return { error: REQUEST_FAILED }
  }
}
