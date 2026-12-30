// Server only. The one way the importer, the single add and the edit form check and store credentials.
// Every message returned here names keys at most: never a value, ciphertext or database text.

import { randomUUID } from 'node:crypto'
import type { createAdminSupabaseClient } from './supabase'
import { encrypt, decrypt } from './crypto'
import { CATEGORIES, suggestCategory, type Category } from './env-categories'
import { fetchAllRows } from './paginate'
import {
  ENVIRONMENTS, MAX_NOTES, MAX_ROWS, isKeyName, movedAway, needsSaying, standing, tooBigToSend,
  type Environment, type Moved, type NameRow, type PreviewRow, type SaveCounts, type Standing, type StoredVersion,
} from './credential-rules'
import type { Credential } from './types'
import { logEntry, writeLog } from '@/scripts/lib/credential-audit.mjs'
import { valueProblem } from '@/scripts/lib/credential-rules.mjs'

type Db = ReturnType<typeof createAdminSupabaseClient>
// stale: the stored rows are not what the user approved. `current` is the row that appeared.
type Failure = { error: string; stale?: boolean; current?: StoredVersion }
export type Target = { project_id: string | null; environment: Environment }
// stored: the version the user agreed to replace, or null for a new key.
export type WriteRow = { key_name: string; value: string; category: Category | null; notes: string | null; stored: StoredVersion | null }
type Meta = Pick<Credential, 'id' | 'key_name' | 'environment' | 'updated_at'>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?(Z|[+-]\d\d(:?\d\d)?)$/
const NAMES_PER_QUERY = 50 // keeps the .in() list well inside URL limits
const META = 'id, key_name, environment, updated_at' // never the value
const FOLLOW_UP_MS = 5000 // the save is already committed: a slow database must not hold its answer

const READ_FAILED = 'Could not read the database. Nothing was changed.'
const WRITE_FAILED = 'Could not save to the database. Nothing was changed.'
export const UNCONFIRMED = 'The database did not answer, so the save is not confirmed. Check what is stored (refresh the preview, or reload the page) before trying again.'
const REFRESH = 'The stored keys changed since the preview. Refresh the preview and try again. Nothing was saved.'
export const CONFLICT = 'A key with this name and environment is already stored there.'
export const EDIT_STALE = 'That key has changed or is gone, so nothing was saved. Reload the page.'
export const DELETE_STALE = 'That key has changed or is gone, so nothing was deleted. Reload the page.'
export const DEFAULT_STALE = 'That key or the current default has changed or is gone, so nothing was changed. Reload the page.'
const secondCopy = (name: string) =>
  `${name} is already stored under another project or environment, and the database cannot hold a second copy of a name until its upgrade is finished. Nothing was saved.`

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)
export const isVersion = (v: unknown): v is string => typeof v === 'string' && TIMESTAMP.test(v)
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isCategory = (v: unknown): v is Category => (CATEGORIES as readonly unknown[]).includes(v)
const isEnvironment = (v: unknown): v is Environment => (ENVIRONMENTS as readonly unknown[]).includes(v)

function parseTarget(input: unknown): Target | Failure {
  if (!isRecord(input)) return { error: 'The request was not understood.' }
  const { project_id, environment } = input
  if (project_id !== null && !isUuid(project_id)) return { error: 'Choose a project or Global.' }
  if (!isEnvironment(environment)) return { error: 'Choose Development, Live or Both.' }
  return { project_id: project_id === null ? null : project_id.toLowerCase(), environment }
}

function parseNames(names: unknown): string[] | Failure {
  if (!Array.isArray(names) || names.length === 0) return { error: 'There are no keys to check.' }
  if (names.length > MAX_ROWS) return { error: `Too many keys at once (the limit is ${MAX_ROWS}).` }
  const bad = names.findIndex(n => !isKeyName(n))
  if (bad >= 0) return { error: `Row ${bad + 1}: the key name is not valid.` }
  const twice = names.find((n, i) => names.indexOf(n) !== i)
  if (twice) return { error: `${twice} is listed twice.` }
  return names as string[]
}

function parseRows(rows: unknown): WriteRow[] | Failure {
  if (!Array.isArray(rows)) return { error: 'The request was not understood.' }
  const names = parseNames(rows.map(r => (isRecord(r) ? r.key_name : null)))
  if (!Array.isArray(names)) return names
  const parsed: WriteRow[] = []
  for (const [i, row] of (rows as Record<string, unknown>[]).entries()) {
    const key_name = names[i]
    const problem = valueProblem(row.value)
    if (problem) return { error: `${key_name}: ${problem}.` }
    if (row.category !== null && !isCategory(row.category)) return { error: `${key_name}: the category is not in the list.` }
    const stored = row.stored
    if (stored !== null && !(isRecord(stored) && isUuid(stored.id) && isVersion(stored.updated_at))) return { error: 'The request was not understood.' }
    const notes = row.notes ?? null
    if (notes !== null && (typeof notes !== 'string' || notes.length > MAX_NOTES)) return { error: `${key_name}: the notes are too long.` }
    parsed.push({ key_name, value: row.value as string, category: row.category, notes: notes?.trim() || null, stored: stored as StoredVersion | null })
  }
  return parsed
}

async function projectExists(db: Db, id: string | null): Promise<Failure | null> {
  if (id === null) return null
  const { data, error } = await db.from('projects').select('id').eq('id', id).maybeSingle()
  if (error) return { error: READ_FAILED }
  return data ? null : { error: 'That project no longer exists.' }
}

const batches = (names: string[]) =>
  Array.from({ length: Math.ceil(names.length / NAMES_PER_QUERY) }, (_, i) => names.slice(i * NAMES_PER_QUERY, (i + 1) * NAMES_PER_QUERY))

// The stored rows for these names in this project (or global): one environment's, or every one if none is given.
async function storedRows<T = Meta>(db: Db, project_id: string | null, names: string[], columns: string = META, environment?: Environment): Promise<T[]> {
  const all: T[] = []
  for (const batch of batches(names)) {
    all.push(...await fetchAllRows<T>('credentials', (from, to) => {
      let query = db.from('credentials').select(columns).in('key_name', batch)
      query = project_id === null ? query.eq('tier', 'global') : query.eq('project_id', project_id)
      if (environment) query = query.eq('environment', environment)
      return query.order('id').range(from, to) as unknown as PromiseLike<{ data: T[] | null; error: { message: string } | null }>
    }))
  }
  return all
}

const NAME_COLUMNS = 'id, key_name, project_id, tier, environment, is_default, is_mcp_accessible'

// Every row that can answer a request by name only: the default, in any project, and the global ones.
// One query, so the default and the global rows are of one moment.
async function nameRows(db: Db, names: string[], signal?: AbortSignal): Promise<Map<string, NameRow[]>> {
  const found = new Map<string, NameRow[]>()
  const reads = batches(names).map(async batch => {
    let query = db.from('credentials').select(NAME_COLUMNS).in('key_name', batch).or('is_default.eq.true,tier.eq.global')
    if (signal) query = query.abortSignal(signal)
    const { data, error } = await query
    if (error) throw new Error('read failed (credential defaults)')
    return (data ?? []) as (NameRow & { key_name: string })[]
  })
  for (const row of (await Promise.all(reads)).flat()) found.set(row.key_name, [...(found.get(row.key_name) ?? []), row])
  return found
}

type SavedRow = { key_name: string; id: string }

/** Asked after a save, so that it tells of the names as they are now. Never fails: the save is done. */
export async function followUp(db: Db, saved: SavedRow[]): Promise<{ kept?: Standing[]; unchecked?: boolean }> {
  try {
    const rows = await nameRows(db, saved.map(r => r.key_name), AbortSignal.timeout(FOLLOW_UP_MS))
    const kept = saved.map(({ key_name, id }) => standing(key_name, id, rows.get(key_name) ?? [])).filter(needsSaying)
    return kept.length ? { kept } : {}
  } catch {
    return { unchecked: true }
  }
}

/** Who answers the name now, after a delete or a default move of `row`. Never fails. */
export async function answersNow(db: Db, { key_name, id }: SavedRow): Promise<{ now?: Standing; unchecked?: boolean }> {
  if (!key_name) return { unchecked: true }
  try {
    const rows = (await nameRows(db, [key_name], AbortSignal.timeout(FOLLOW_UP_MS))).get(key_name) ?? []
    const now = standing(key_name, id, rows)
    const off = now.answer === 'this' && rows.some(r => r.id === id && !r.is_mcp_accessible)
    return { now: off ? { ...now, off } : now }
  } catch {
    return { unchecked: true }
  }
}

/** After a label change: the requests naming an environment that no longer get this row. Never fails. */
export async function labelMoves(
  db: Db,
  row: { id: string; key_name: string; project_id: string | null },
  was: Environment | null,
): Promise<{ moved?: Moved[]; movesUnchecked?: boolean }> {
  try {
    let query = db.from('credentials').select(NAME_COLUMNS).eq('key_name', row.key_name)
    query = row.project_id ? query.or(`tier.eq.global,project_id.eq.${row.project_id}`) : query.eq('tier', 'global')
    const { data, error } = await query.abortSignal(AbortSignal.timeout(FOLLOW_UP_MS))
    if (error) return { movesUnchecked: true }
    const moved = movedAway((data ?? []) as NameRow[], row, was)
    return moved.length ? { moved } : {}
  } catch {
    return { movesUnchecked: true }
  }
}

// The category last saved for each name, in any project. The database picks it (migration 041): one row a name.
async function rememberedCategories(db: Db, names: string[]): Promise<Map<string, Category>> {
  const found = new Map<string, Category>()
  if (!names.length) return found
  const { data, error } = await db.rpc('latest_credential_categories', { p_names: names })
  if (error) throw new Error('read failed (credential categories)')
  for (const row of (data ?? []) as { key_name: string; category: string }[]) {
    if (isCategory(row.category)) found.set(row.key_name, row.category)
  }
  return found
}

const versionOf = (row: Meta | undefined) => (row ? { id: row.id, updated_at: row.updated_at } : null)

export async function previewCredentials(db: Db, input: unknown): Promise<{ rows: PreviewRow[] } | Failure> {
  const target = parseTarget(input)
  if ('error' in target) return target
  const names = parseNames((input as Record<string, unknown>).key_names)
  if (!Array.isArray(names)) return names
  const [missing, stored, remembered, answering] = await Promise.all([
    projectExists(db, target.project_id),
    storedRows<Meta & { category: string | null }>(db, target.project_id, names, `${META}, category`),
    rememberedCategories(db, names),
    nameRows(db, names),
  ])
  if (missing) return missing
  const tier = target.project_id ? 'project' as const : 'global' as const
  return {
    rows: names.map(key_name => {
      const mine = stored.filter(r => r.key_name === key_name)
      const own = mine.find(r => r.environment === target.environment)
      const others = mine.filter(r => r.environment !== target.environment).map(r => r.environment)
      const rows = answering.get(key_name) ?? []
      // A second copy in the slot makes a lookup without an environment ambiguous; a global default still answers the bare name.
      const choose = own || !others.length ? undefined : target.project_id ? 'project' as const : rows.some(r => r.is_default) ? 'global' as const : 'global_no_default' as const
      // The names as they will be once this row is saved.
      const added = { id: '', ...target, tier, is_default: false, is_mcp_accessible: false }
      const after = standing(key_name, own?.id ?? '', own ? rows : [...rows, added])
      return {
        key_name,
        status: own ? 'existing' as const : 'new' as const,
        // A stored row keeps its own category; the one remembered from elsewhere is only for new rows.
        category: isCategory(own?.category) ? own.category : remembered.get(key_name) ?? suggestCategory(key_name),
        others,
        stored: versionOf(own),
        ...(choose ? { choose } : {}),
        ...(needsSaying(after) ? { standing: after } : {}),
      }
    }),
  }
}

function sameAsStored(stored: Pick<Credential, 'value'>, row: WriteRow): boolean {
  try {
    return decrypt(stored.value) === row.value
  } catch {
    return false // unreadable: the tick on an existing row already allows replacing it
  }
}

// A duplicate refused the batch. Which one it was is told from the rows that exist, not from constraint names.
async function duplicate(db: Db, target: Target, added: string[]): Promise<Failure> {
  const appeared = (await storedRows(db, target.project_id, added)).find(r => r.environment === target.environment)
  if (appeared) return { error: REFRESH, stale: true, current: versionOf(appeared)! }
  for (const batch of batches(added)) {
    const { data, error } = await db.from('credentials').select('key_name').in('key_name', batch).limit(1)
    if (error) break
    if (data?.length) return { error: secondCopy(data[0].key_name) }
  }
  return { error: WRITE_FAILED }
}

type Written = { key_name: string; id: string; action: string }

// The checked batch, ready for save_credentials (migration 041).
async function plan(db: Db, target: Target, rows: WriteRow[], via: 'add' | 'import') {
  const names = rows.map(r => r.key_name)
  // Ciphertext is read for the exact slot being written, never for another environment's copy.
  const stored = await storedRows<Credential>(db, target.project_id, names, `${META}, value, category, notes`, target.environment)
  const match = new Map(stored.map(r => [r.key_name, r]))
  for (const row of rows) {
    const old = match.get(row.key_name)
    if (old?.id !== row.stored?.id || old?.updated_at !== row.stored?.updated_at) {
      return { error: REFRESH, stale: true, current: row.stored ? undefined : versionOf(old)! } satisfies Failure
    }
  }

  const remembered = await rememberedCategories(db, rows.filter(r => !r.category && !match.has(r.key_name)).map(r => r.key_name))
  const counts: SaveCounts = { added: 0, updated: 0, unchanged: 0 }
  const inserts: Partial<Credential>[] = []
  const updates: Partial<Credential>[] = []
  const checks: StoredVersion[] = []
  const written: Written[] = []
  const newValues: SavedRow[] = [] // added, or replaced with another value
  for (const row of rows) {
    const old = match.get(row.key_name)
    const category = row.category ?? old?.category ?? remembered.get(row.key_name) ?? suggestCategory(row.key_name)
    if (!old) {
      const id = randomUUID()
      counts.added++
      written.push({ key_name: row.key_name, id, action: via })
      newValues.push({ key_name: row.key_name, id })
      inserts.push({
        id, name: row.key_name, key_name: row.key_name, value: encrypt(row.value),
        tier: target.project_id ? 'project' : 'global', project_id: target.project_id, notes: row.notes,
        category, environment: target.environment,
      })
      continue
    }
    const sameValue = sameAsStored(old, row)
    if (sameValue && old.category === category && (row.notes === null || row.notes === old.notes)) {
      counts.unchanged++
      checks.push(row.stored!)
      continue
    }
    counts.updated++
    written.push({ key_name: row.key_name, id: old.id, action: 'replace' })
    if (!sameValue) newValues.push({ key_name: row.key_name, id: old.id })
    updates.push({ ...row.stored!, value: sameValue ? old.value : encrypt(row.value), category, notes: row.notes ?? old.notes })
  }
  return { counts, inserts, updates, checks, written, newValues }
}

// All or nothing: one database function, one transaction.
export async function writeCredentials(
  db: Db,
  input: unknown,
  by: { actor: string; via: 'add' | 'import' },
): Promise<SaveCounts | Failure> {
  const target = parseTarget(input)
  if ('error' in target) return target
  if (tooBigToSend(input)) return { error: 'This is too much to save at once. Save fewer keys at a time.' }
  const rows = parseRows((input as Record<string, unknown>).rows)
  if (!Array.isArray(rows)) return rows

  let planned
  try {
    const missing = await projectExists(db, target.project_id)
    if (missing) return missing
    planned = await plan(db, target, rows, by.via)
  } catch {
    return { error: READ_FAILED }
  }
  if ('error' in planned) return planned as Failure
  const { counts, inserts, updates, checks, written, newValues } = planned
  // A batch with nothing to write still goes through: the database checks the versions it was told are unchanged.
  const { error } = await db.rpc('save_credentials', { p_inserts: inserts, p_updates: updates, p_checks: checks })
  if (error?.code === 'MC001') return { error: REFRESH, stale: true }
  if (error?.code === '23505') {
    try {
      return await duplicate(db, target, inserts.map(r => r.key_name!))
    } catch {
      return { error: WRITE_FAILED }
    }
  }
  // Without a code the database never replied, and it may have saved first.
  if (error) return { error: error.code ? WRITE_FAILED : UNCONFIRMED }
  if (!written.length) return counts

  const [after, logged] = await Promise.all([
    followUp(db, newValues),
    writeLog(db, written.map(w =>
      logEntry(w.action, by.actor, { ...w, project_id: target.project_id, environment: target.environment }))),
  ])
  return { ...counts, ...after, ...(logged ? {} : { logFailed: true }) }
}

export type CredentialEdit = { value?: string; notes?: string | null; environment?: Environment | null; is_mcp_accessible?: boolean }

// Only these four columns can be edited, whatever else the request carries. The database sets updated_at.
export function editUpdates(params: unknown): { updates: Partial<Credential> } | Failure {
  if (!isRecord(params)) return { error: 'The request was not understood.' }
  const updates: Partial<Credential> = {}
  const { value, notes, environment, is_mcp_accessible } = params
  if (is_mcp_accessible !== undefined) {
    if (typeof is_mcp_accessible !== 'boolean') return { error: 'The request was not understood.' }
    updates.is_mcp_accessible = is_mcp_accessible
  }
  if (value !== undefined && value !== '') {
    if (typeof value !== 'string' || !value.trim()) return { error: 'The new value is empty.' }
    const problem = valueProblem(value)
    if (problem) return { error: `Not saved: ${problem}.` }
    updates.value = encrypt(value) // exactly as sent: the form decides about stray spaces
  }
  if (notes !== undefined) {
    if (notes !== null && (typeof notes !== 'string' || notes.length > MAX_NOTES)) return { error: 'The notes are too long.' }
    updates.notes = notes?.trim() || null
  }
  if (environment !== undefined) {
    if (environment !== null && !isEnvironment(environment)) return { error: 'Choose Development, Live, Both or Unlabeled.' }
    updates.environment = environment
  }
  return { updates }
}
