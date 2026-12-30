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
// standing: what requests by name only will select once this row is saved, when that needs saying.
export type PreviewRow = { key_name: string; status: 'new' | 'existing'; category: Category; others: (Environment | null)[]; stored: StoredVersion | null; choose?: Choose; standing?: Standing }
export type NameRow = Place & { id: string; is_default: boolean; is_mcp_accessible: boolean }
// Who answers a request by name only, seen from one row (lookup rule in credential-lookup.mjs): the default,
// else the only global row. 'choose': several global rows, so it is refused. 'none': nothing is found.
export type Standing = {
  key_name: string
  answer: 'this' | 'other' | 'choose' | 'none'
  noDefault: boolean // eBay comps reads the default only, so for its names this means no key at all
  at?: Place // the other row that answers
  off?: boolean // agent access is off on it
}
export type SaveCounts = { added: number; updated: number; unchanged: number; logFailed?: boolean; kept?: Standing[]; unchecked?: boolean }
// What a saved change says at page level, where no filter or closed dialog can hide it.
export type Saved = { ok: string; warning: string; kept?: string }

type ProjectName = { id: string; name: string }

export const projectName = (place: Pick<Place, 'project_id' | 'tier'>, projects: ProjectName[]) =>
  place.project_id ? projects.find(p => p.id === place.project_id)?.name ?? 'Unknown project' : place.tier === 'global' ? 'Global' : 'Project deleted'

export const placeName = (place: Place, projects: ProjectName[]) =>
  `${projectName(place, projects)}, ${place.environment ? ENVIRONMENT_LABELS[place.environment] : 'unlabeled'}`

const isEbay = (key: string) => EBAY_COMPS_KEYS.includes(key)

/** `rows`: the rows of this name; the default and the global ones are enough. */
export function standing(key_name: string, id: string, rows: NameRow[]): Standing {
  const chosen = rows.find(r => r.is_default)
  const global = rows.filter(r => r.tier === 'global')
  const noDefault = !chosen
  const row = chosen ?? (global.length === 1 ? global[0] : undefined)
  if (!row) return { key_name, noDefault, answer: global.length ? 'choose' : 'none' }
  if (row.id === id) return { key_name, noDefault, answer: 'this' }
  const { project_id, tier, environment } = row
  return { key_name, noDefault, answer: 'other', at: { project_id, tier, environment }, off: !row.is_mcp_accessible }
}

export const needsSaying = (s: Standing) => s.answer !== 'this' || (s.noDefault && isEbay(s.key_name))

const NAMED_KEPT = 5
const listed = (items: string[], between = ', ') =>
  `${items.slice(0, NAMED_KEPT).join(between)}${items.length > NAMED_KEPT ? ` and ${items.length - NAMED_KEPT} more` : ''}`

// One line however many keys there are.
export const unfoundText = (names: string[]) => {
  const other = names.filter(n => !isEbay(n)) // eBay names get their own line about the default
  return other.length ? `Not found by key name alone, so a request has to name the project: ${listed(other)}. Use Make default on a row to change that.` : ''
}

// The page-level lines after values were added or changed. `unchecked`: the database could not be asked.
export function keptText(kept: Standing[] | undefined, projects: ProjectName[], unchecked?: boolean): string {
  if (unchecked) return 'Saved, but who now gets these values by key name only could not be checked. Look in the Vault for the Default badge, or a single Global copy.'
  if (!kept?.length) return ''
  const other = kept.filter(k => k.answer === 'other').map(k =>
    `${k.key_name} (${k.noDefault ? 'the only global row' : 'stored default'}: ${placeName(k.at!, projects)}${k.off ? '; agent access is off there' : ''}${!k.noDefault && isEbay(k.key_name) ? '; eBay comps too' : ''})`)
  const choose = kept.filter(k => k.answer === 'choose').map(k => k.key_name)
  const unfound = kept.filter(k => k.answer === 'none').map(k => k.key_name)
  const ebay = kept.filter(k => k.noDefault && isEbay(k.key_name)).map(k => k.key_name)
  return [
    other.length ? `Requests by key name only still select another row, not the value just saved, for ${listed(other)}. Edit that row or use Make default to change that.` : '',
    choose.length ? `Requests by key name only are refused until they name an environment, for ${listed(choose)}. Use Make default to change that.` : '',
    unfoundText(unfound),
    ebay.length ? `eBay comps has no key to use for ${ebay.join(' and ')} until you press Make default on a row.` : '',
  ].filter(Boolean).join(' ')
}

// Said in a confirmation: it was worked out in the browser, and another tab may have changed things since.
const AS_LOADED = 'This goes by the keys as this page last loaded them. What answers by name is checked again afterwards.'

// After a delete or a default move: `now` is what the database says answers the name. null: it could not be asked.
export function nowText(key: string, now: Standing | null, projects: ProjectName[]): string {
  if (!now) return `Done, but who now answers requests for ${key} by key name only could not be checked. Look in the Vault for the Default badge, or a single Global copy.`
  const off = now.off ? ', where agent access is off, so they are refused' : ''
  const who = now.answer === 'this' ? `select this row${off}`
    : now.answer === 'other' ? `select the ${placeName(now.at!, projects)} value${off}`
    : now.answer === 'choose' ? 'are refused until they name an environment'
    : 'find nothing'
  const ebay = !isEbay(key) ? ''
    : now.noDefault ? ' eBay comps has no key to use until a row is made the default (add one first if none is left, then press Make default).'
    : ' eBay comps uses the default too, within 5 minutes.'
  return `As stored now, requests for ${key} by key name only ${who}.${ebay}`
}

type ScopedEnvironment = 'development' | 'live'
// A request that names an environment used to get the edited row and now does not. `at`: what it gets instead.
export type Moved = { environment: ScopedEnvironment; at?: Place; off?: boolean }

// The lookup rule of credential-lookup.mjs for a request that names an environment.
function scopedAnswer(rows: NameRow[], project_id: string | null, environment: ScopedEnvironment): NameRow | undefined {
  const global = rows.filter(r => r.tier === 'global')
  for (const set of project_id ? [rows.filter(r => r.project_id === project_id), global] : [global]) {
    const match = set.find(r => r.environment === environment) ?? set.find(r => r.environment === 'both')
    if (match) return match
  }
}

/** `rows`: this name's global rows and its project's, as stored now. `was`: the row's label before the edit. */
export function movedAway(rows: NameRow[], row: { id: string; project_id: string | null }, was: Environment | null): Moved[] {
  const before = rows.map(r => (r.id === row.id ? { ...r, environment: was } : r))
  return (['development', 'live'] as const).flatMap(environment => {
    if (scopedAnswer(before, row.project_id, environment)?.id !== row.id) return []
    const next = scopedAnswer(rows, row.project_id, environment)
    if (next?.id === row.id) return []
    if (!next) return [{ environment }]
    const { project_id, tier } = next
    return [{ environment, at: { project_id, tier, environment: next.environment }, off: !next.is_mcp_accessible }]
  })
}

export function movedText(key: string, moved: Moved[] | undefined, project_id: string | null, projects: ProjectName[], unchecked?: boolean): string {
  if (unchecked) return `Saved, but what requests naming an environment now get for ${key} could not be checked.`
  const who = project_id ? `the project ${projectName({ project_id, tier: 'project' }, projects)}` : 'no project (or one with no copy of its own)'
  return (moved ?? []).map(m => {
    const gets = m.at ? `gets the ${placeName(m.at, projects)} value${m.off ? ', where agent access is off, so it is refused' : ''}` : 'finds nothing'
    return `Because the label changed, a request for ${key} naming ${who} and ${ENVIRONMENT_LABELS[m.environment]} no longer gets this row: it ${gets}.`
  }).join(' ')
}

// After a timeout the entry may or may not have landed, so this does not say it failed.
export const LOG_FAILED_NOTE = 'but the activity log entry could not be confirmed.'

export type Draft = { value: string; notes: string; environment: Environment | ''; access: boolean }
// Whether an edit form holds something that closing it would lose. `opened`: as the form started.
export const draftChanged = (draft: Draft, opened: Draft) =>
  draft.value !== '' || draft.notes !== opened.notes || draft.environment !== opened.environment || draft.access !== opened.access

export const DRAFT_LOST = 'The unsaved changes in the open edit form will be lost.'

// Said before moving the name-only default. `from` is the row that answers by name now, if there is one.
export function makeDefaultText(key: string, to: string, from: string | null, agentsCanRead: boolean, losesDraft = false): string {
  return [
    `Make this the default for ${key}?`,
    `Agents asking for ${key} by name only will select the ${to} value${from ? ` instead of the ${from} one` : ''}.`,
    agentsCanRead ? '' : 'Agent access is off on this row, so those requests will be refused until you turn it on.',
    isEbay(key) ? 'eBay comps will use this value too, within 5 minutes.' : '',
    losesDraft ? DRAFT_LOST : '',
    AS_LOADED,
  ].filter(Boolean).join('\n\n')
}

// `rows`: every row of this name, the one being deleted included.
export function deleteText(row: { id: string; name: string; key_name: string; is_default: boolean; is_mcp_accessible: boolean }, rows: NameRow[], projects: ProjectName[] = []): string {
  const key = row.key_name
  const before = standing(key, row.id, rows)
  const after = standing(key, row.id, rows.filter(r => r.id !== row.id))
  const then = after.at && `select the ${placeName(after.at, projects)} value${after.off ? ', where agent access is off, so they will be refused' : ''}`
  let effect = ''
  if (before.answer === 'this') {
    const lead = before.noDefault ? `This is the only global copy, so requests for ${key} by name only select it.` : `This is the default for ${key}.`
    const off = !row.is_mcp_accessible
    effect = `${lead}${off ? ' Agent access is off on it, so agents asking by name only are refused now.' : ''} ${then ? `Requests by key name only will then ${then}.`
      : after.answer === 'choose' ? 'Requests by key name only will then be refused until they name an environment.'
      : off ? 'After this, requests by key name only will find nothing.'
      : 'Requests by key name only will stop working.'}`
  } else if (before.answer === 'choose' && then) {
    effect = `Requests for ${key} by name only are refused now. After this they will ${then}.`
  }
  return [
    `Delete "${row.name}"? This cannot be undone.`,
    effect,
    row.is_default && isEbay(key) ? 'eBay comps stops within 5 minutes and stays stopped until you use Make default on another row, adding one first if there is none. Nothing else fills it.' : '',
    AS_LOADED,
  ].filter(Boolean).join('\n\n')
}

// Revealed values (null: asked for, no answer yet) are held only for the row versions on screen.
// `changes` counts the writes this page has made: after one, nothing revealed before it stands, reloaded or not.
export const revealKey = (changes: number, row: { id: string; updated_at: string }) => `${changes} ${row.id} ${row.updated_at}`
/** @returns a function that starts a load and answers whether it is still the newest one */
export function newest() {
  let last = 0
  return () => {
    const mine = ++last
    return () => mine === last
  }
}
/** @returns `held` itself when nothing has to go */
export function keepOnly<T>(held: Record<string, T>, keys: string[]): Record<string, T> {
  const stay = Object.keys(held).filter(k => keys.includes(k))
  return stay.length === Object.keys(held).length ? held : Object.fromEntries(stay.map(k => [k, held[k]]))
}
// An answer for a value nobody is waiting for any more is dropped.
export const landReveal = (held: Record<string, string | null>, key: string, value: string | null) =>
  !(key in held) ? held : value === null ? keepOnly(held, Object.keys(held).filter(k => k !== key)) : { ...held, [key]: value }

export type Candidate = { key: string; value: string; warnings: EnvWarning[] }
export type ImportRow = Candidate & {
  status: 'new' | 'existing'
  stored: StoredVersion | null
  category: Category
  note: string
  isPublic: boolean
  ticked: boolean
  tooBig: boolean // over the size limit: cannot be ticked, the rest of the batch still saves
  unfound: boolean // once saved, a request by name alone will not find it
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
  for (const { key, value, line, warnings, quoted } of parsed.entries) {
    if (!isKeyName(key)) {
      problem(line, 'the name is not a valid key name, ignored (it may be part of a longer value)')
      continue
    }
    if (!quoted && /^=+$/.test(value)) {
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
  row: Pick<PreviewRow, 'status' | 'others' | 'choose' | 'standing'>,
  environment: Environment,
  projects: ProjectName[] = [],
): string {
  const s = row.standing
  let rest = ''
  if (s?.answer === 'other') {
    const who = s.noDefault ? 'the only global row' : 'the stored default'
    rest = `requests by key name only${!s.noDefault && isEbay(s.key_name) ? ' and eBay comps' : ''} still select ${who} (${placeName(s.at!, projects)}${s.off ? ', agent access off' : ''}), not this one, until you edit that row or use Make default.`
  } else if (s?.answer === 'choose' && row.choose !== 'global_no_default') {
    rest = 'requests by key name only are refused until they name an environment, unless you use Make default.'
  }
  const ebay = s?.noDefault && isEbay(s.key_name) ? 'eBay comps has no key to use until you press Make default on a row.' : ''
  const withEbay = (text: string) => [text, ebay].filter(Boolean).join(' ')
  if (row.status === 'existing') return withEbay(rest && `This row is not the default. If you replace its value, ${rest}`)
  if (row.others.length === 0 && !rest) return ebay
  const keeps = rest ? `; ${rest}` : '.'
  const adds = `This adds a ${ENVIRONMENT_LABELS[environment]} copy${keeps}${row.choose ? ` ${CHOOSE_TEXT[row.choose]}` : ''}`
  if (row.others.length === 0) return withEbay(adds)
  const stored = row.others.map(o => (o ? ENVIRONMENT_LABELS[o] : 'unlabeled')).join(' and ')
  // With another row to talk about, "left alone" would only repeat it.
  if (row.others.length > 1) return withEbay(`${stored} copies are already stored${rest ? '' : ' and are left alone'}. ${adds}`)
  const article = stored.startsWith('u') ? 'An' : 'A'
  return withEbay(`${article} ${stored} copy is already stored${rest ? '' : ' and is left alone'}. ${adds}`)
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
      unfound: found.standing?.answer === 'none' && !isEbay(c.key),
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
