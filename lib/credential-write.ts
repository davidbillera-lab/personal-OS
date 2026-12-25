// Server only. The one way the importer, the single add and the edit form check and store credentials.
// Every message returned here names keys at most: never a value, ciphertext or database text.

import { randomUUID } from 'node:crypto'
import type { createAdminSupabaseClient } from './supabase'
import { encrypt, decrypt } from './crypto'
import { CATEGORIES, suggestCategory, type Category } from './env-categories'
import { fetchAllRows } from './paginate'
import {
  ENVIRONMENTS, MAX_NOTES, MAX_ROWS, MAX_VALUE_BYTES, byteLength, isKeyName, tooBigToSend,
  type Environment, type PreviewRow, type SaveCounts,
} from './credential-rules'
import type { Credential } from './types'

type Db = ReturnType<typeof createAdminSupabaseClient>
type Failure = { error: string; stale?: 'appeared' | 'vanished' }
export type Target = { project_id: string | null; environment: Environment }
export type WriteRow = { key_name: string; value: string; category: Category | null; notes: string | null; existing: boolean }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NAMES_PER_QUERY = 50 // keeps the .in() list well inside URL limits

const READ_FAILED = 'Could not read the database. Nothing was changed.'
const WRITE_FAILED = 'Could not save to the database. Nothing was changed.'
const UNCONFIRMED = 'The database did not answer, so the save is not confirmed. Refresh the preview to see what is stored before trying again.'
const REFRESH = 'The stored keys changed since the preview. Refresh the preview and try again. Nothing was saved.'
export const CONFLICT = 'A key with this name and environment is already stored there.'

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)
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

function valueProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return 'the value is empty'
  if (byteLength(value) > MAX_VALUE_BYTES) return 'the value is larger than 64 KB'
  return null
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
    if (typeof row.existing !== 'boolean') return { error: 'The request was not understood.' }
    const notes = row.notes ?? null
    if (notes !== null && (typeof notes !== 'string' || notes.length > MAX_NOTES)) return { error: `${key_name}: the notes are too long.` }
    parsed.push({ key_name, value: row.value as string, category: row.category, notes: notes?.trim() || null, existing: row.existing })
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

// Every stored row for these names in this project (or global), in any environment.
async function storedRows(db: Db, project_id: string | null, names: string[]): Promise<Credential[]> {
  const all: Credential[] = []
  for (const batch of batches(names)) {
    all.push(...await fetchAllRows<Credential>('credentials', (from, to) => {
      const query = db.from('credentials').select('*').in('key_name', batch)
      return (project_id === null ? query.eq('tier', 'global') : query.eq('project_id', project_id)).order('id').range(from, to)
    }))
  }
  return all
}

// The category last saved for each name, in any project.
async function rememberedCategories(db: Db, names: string[]): Promise<Map<string, Category>> {
  const found = new Map<string, Category>()
  for (const batch of batches(names)) {
    const rows = await fetchAllRows<{ key_name: string; category: string | null }>('credential categories', (from, to) =>
      db.from('credentials').select('key_name, category').in('key_name', batch).not('category', 'is', null)
        .order('updated_at', { ascending: false }).order('id').range(from, to))
    for (const row of rows) {
      if (!found.has(row.key_name) && isCategory(row.category)) found.set(row.key_name, row.category)
    }
  }
  return found
}

export async function previewCredentials(db: Db, input: unknown): Promise<{ rows: PreviewRow[] } | Failure> {
  const target = parseTarget(input)
  if ('error' in target) return target
  const names = parseNames((input as Record<string, unknown>).key_names)
  if (!Array.isArray(names)) return names
  const missing = await projectExists(db, target.project_id)
  if (missing) return missing

  const stored = await storedRows(db, target.project_id, names)
  const remembered = await rememberedCategories(db, names)
  return {
    rows: names.map(key_name => {
      const mine = stored.filter(r => r.key_name === key_name)
      return {
        key_name,
        status: mine.some(r => r.environment === target.environment) ? 'existing' as const : 'new' as const,
        category: remembered.get(key_name) ?? suggestCategory(key_name),
        others: mine.filter(r => r.environment !== target.environment).map(r => r.environment),
      }
    }),
  }
}

function sameAsStored(stored: Credential, row: WriteRow): boolean {
  try {
    return decrypt(stored.value) === row.value
  } catch {
    return false // unreadable: the tick on an existing row already allows replacing it
  }
}

// All or nothing: one upsert on id.
export async function writeCredentials(db: Db, input: unknown): Promise<SaveCounts | Failure> {
  const target = parseTarget(input)
  if ('error' in target) return target
  if (tooBigToSend(input)) return { error: 'This is too much to save at once. Save fewer keys at a time.' }
  const rows = parseRows((input as Record<string, unknown>).rows)
  if (!Array.isArray(rows)) return rows
  const missing = await projectExists(db, target.project_id)
  if (missing) return missing

  const names = rows.map(r => r.key_name)
  const stored = (await storedRows(db, target.project_id, names)).filter(r => r.environment === target.environment)
  const match = new Map(stored.map(r => [r.key_name, r]))
  const changed = rows.filter(r => r.existing !== match.has(r.key_name))
  if (changed.length) return { error: REFRESH, stale: changed[0].existing ? 'vanished' : 'appeared' }

  const remembered = await rememberedCategories(db, rows.filter(r => !r.category && !match.has(r.key_name)).map(r => r.key_name))
  const now = new Date().toISOString()
  const counts: SaveCounts = { added: 0, updated: 0, unchanged: 0 }
  // Every object needs the same keys: PostgREST fills a column missing from one row with null.
  const writes: Credential[] = []
  for (const row of rows) {
    const old = match.get(row.key_name)
    const category = row.category ?? old?.category ?? remembered.get(row.key_name) ?? suggestCategory(row.key_name)
    const sameValue = old ? sameAsStored(old, row) : false
    if (old && sameValue && old.category === category && (row.notes === null || row.notes === old.notes)) {
      counts.unchanged++
      continue
    }
    if (old) counts.updated++
    else counts.added++
    writes.push({
      id: old?.id ?? randomUUID(),
      name: old?.name ?? row.key_name,
      key_name: row.key_name,
      value: old && sameValue ? old.value : encrypt(row.value),
      tier: old?.tier ?? (target.project_id ? 'project' : 'global'),
      project_id: old ? old.project_id : target.project_id,
      is_default: old?.is_default ?? false,
      is_mcp_accessible: old?.is_mcp_accessible ?? false,
      notes: row.notes ?? old?.notes ?? null,
      category,
      environment: old ? old.environment : target.environment,
      created_at: old?.created_at ?? now,
      updated_at: now,
    })
  }
  if (!writes.length) return counts

  const { error } = await db.from('credentials').upsert(writes, { onConflict: 'id' })
  if (error?.code === '23505') return { error: REFRESH, stale: 'appeared' }
  // Without a code the database never replied, and it may have saved first.
  if (error) return { error: error.code ? WRITE_FAILED : UNCONFIRMED }

  try {
    // A failed log entry must not report a save that happened as failed.
    await db.from('credential_access_log').insert(writes.map(w => ({ key_name: w.key_name, accessed_by: 'ui-import' })))
  } catch {}
  return counts
}

export type CredentialEdit = { value?: string; notes?: string | null; environment?: Environment | null }

// Only these three columns can be edited, whatever else the request carries.
export function editUpdates(params: unknown): { updates: Partial<Credential> } | Failure {
  if (!isRecord(params)) return { error: 'The request was not understood.' }
  const updates: Partial<Credential> = { updated_at: new Date().toISOString() }
  const { value, notes, environment } = params
  if (value !== undefined && value !== '') {
    if (typeof value !== 'string' || !value.trim()) return { error: 'The new value is empty.' }
    const problem = valueProblem(value)
    if (problem) return { error: `Not saved: ${problem}.` }
    updates.value = encrypt(value.trim()) // a stray space or line break at the ends breaks a pasted key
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
