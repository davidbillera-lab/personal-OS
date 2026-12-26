'use server'

import { createAdminSupabaseClient } from '@/lib/supabase'
import { encrypt, decrypt } from '@/lib/crypto'
import { Credential, VaultItem, VaultItemType } from '@/lib/types'
import { revalidatePath } from 'next/cache'
import { embedVaultItem } from '@/lib/vault'
import { requireOwner } from '@/lib/owner'
import { CONFLICT, DEFAULT_STALE, DELETE_STALE, EDIT_STALE, editUpdates, isUuid, isVersion, type CredentialEdit } from '@/lib/credential-write'
import { LOG_FAILED_NOTE } from '@/lib/credential-rules'
import { fetchAllRows } from '@/lib/paginate'
import { logEntry, writeLog } from '@/scripts/lib/credential-audit.mjs'

const unconfirmed = (what: string) => `The database did not answer, so the ${what} is not confirmed. Reload the page and look before trying again.`

export type CredentialListItem = Omit<Credential, 'value'> & { masked_value: string }

export async function listCredentials(): Promise<CredentialListItem[]> {
  await requireOwner()
  const supabase = createAdminSupabaseClient()
  const rows = await fetchAllRows<Omit<CredentialListItem, 'masked_value'>>('credentials', (from, to) => supabase
    .from('credentials')
    .select('id, name, key_name, tier, project_id, is_mcp_accessible, is_default, category, environment, notes, created_at, updated_at')
    .order('tier', { ascending: true })
    .order('name', { ascending: true })
    .order('id')
    .range(from, to)
  ).catch(() => { throw new Error('Could not load credentials') })
  return rows.map(row => ({ ...row, masked_value: '••••••••' }))
}

// What a change to one row answers. `warning`: it happened, but it is not in the activity log.
type Changed = { error?: string; warning?: string }
type LogRow = { id: string; key_name: string; project_id: string | null; environment: string | null }
const LOG_COLUMNS = 'id, key_name, project_id, environment'

// Logs the changed row and refreshes the page. Neither can turn a committed change into a failure.
async function committed(done: string, action: string, userId: string, row: LogRow): Promise<Changed> {
  const logged = await writeLog(createAdminSupabaseClient(), [logEntry(action, `owner:${userId}`, row)])
  try {
    revalidatePath('/vault')
  } catch {}
  return logged ? {} : { warning: `${done}, ${LOG_FAILED_NOTE}` }
}

// version: the updated_at the form or row was opened with.
export async function updateCredential(id: string, version: string, params: CredentialEdit): Promise<Changed> {
  const { userId } = await requireOwner()
  if (!isUuid(id) || !isVersion(version)) return { error: 'That key was not found.' }
  let edit
  try {
    edit = editUpdates(params)
  } catch {
    return { error: 'Could not save the change.' }
  }
  if ('error' in edit) return { error: edit.error }
  let row: LogRow
  try {
    const { data, error } = await createAdminSupabaseClient()
      .from('credentials').update(edit.updates).eq('id', id).eq('updated_at', version).select(LOG_COLUMNS)
    // Without a code the database never replied, and it may have saved first.
    if (error) return { error: error.code === '23505' ? CONFLICT : error.code ? 'Could not save the change.' : unconfirmed('change') }
    // An update that matches no row is not an error to the database.
    if (!data?.length) return { error: EDIT_STALE }
    row = data[0]
  } catch {
    return { error: unconfirmed('change') }
  }
  return committed('Saved', 'edit', userId, row)
}

export async function deleteCredential(id: string, version: string): Promise<Changed> {
  const { userId } = await requireOwner()
  if (!isUuid(id) || !isVersion(version)) return { error: 'That key was not found.' }
  let row: LogRow
  try {
    const { data, error } = await createAdminSupabaseClient()
      .from('credentials').delete().eq('id', id).eq('updated_at', version).select(LOG_COLUMNS)
    if (error) return { error: error.code ? 'Could not delete the key.' : unconfirmed('delete') }
    if (!data?.length) return { error: DELETE_STALE }
    row = data[0]
  } catch {
    return { error: unconfirmed('delete') }
  }
  return committed('Deleted', 'delete', userId, row)
}

// Makes one row the answer to name-only lookups. Agent access is left as it is.
// currentDefault: the default the user was told about, or null for none.
export async function makeDefaultCredential(id: string, version: string, currentDefault: string | null): Promise<Changed> {
  const { userId } = await requireOwner()
  if (!isUuid(id) || !isVersion(version) || (currentDefault !== null && !isUuid(currentDefault))) return { error: 'That key was not found.' }
  const supabase = createAdminSupabaseClient()
  try {
    const { error } = await supabase.rpc('make_default_credential', { p_id: id, p_updated_at: version, p_default_id: currentDefault })
    if (error) {
      if (error.code === 'MC001' || error.code === '23505') return { error: DEFAULT_STALE }
      return { error: error.code ? 'Could not change the default.' : unconfirmed('change') }
    }
  } catch {
    return { error: unconfirmed('change') }
  }
  // The change stands even if the row cannot be read back for the log.
  let row: LogRow = { id, key_name: '', project_id: null, environment: null }
  try {
    const { data } = await supabase.from('credentials').select(LOG_COLUMNS).eq('id', id).maybeSingle()
    if (data) row = data
  } catch {}
  return committed('Default changed', 'make_default', userId, row)
}

export async function revealCredential(id: string): Promise<{ value?: string; error?: string; warning?: string }> {
  const { userId } = await requireOwner()
  if (!isUuid(id)) return { error: 'That key was not found.' }
  const supabase = createAdminSupabaseClient()
  const { data, error } = await supabase
    .from('credentials')
    .select(`value, ${LOG_COLUMNS}`)
    .eq('id', id)
    .single()
  if (error || !data) return { error: 'That key was not found.' }

  const logged = await writeLog(supabase, [logEntry('reveal', `owner:${userId}`, data)])

  try {
    return { value: decrypt(data.value), ...(logged ? {} : { warning: `Shown, ${LOG_FAILED_NOTE}` }) }
  } catch {
    return { error: 'Decryption failed — check CREDENTIAL_ENCRYPTION_KEY' }
  }
}

// ─── Vault Items ──────────────────────────────────────────────

export type VaultItemListItem = Omit<VaultItem, 'embedding'>

export async function listVaultItems(params?: {
  type?: VaultItemType | 'all'
  search?: string
}): Promise<VaultItemListItem[]> {
  await requireOwner()
  const supabase = createAdminSupabaseClient()
  let query = supabase
    .from('vault_items')
    .select('id, type, title, content, encrypted, tags, project_id, source_table, source_id, is_mcp_accessible, metadata, created_at, updated_at')
    .order('created_at', { ascending: false })

  if (params?.type && params.type !== 'all') {
    query = query.eq('type', params.type)
  }
  if (params?.search) {
    query = query.ilike('title', `%${params.search}%`)
  }

  const { data, error } = await query
  if (error) throw new Error(error.message)
  return (data ?? []) as VaultItemListItem[]
}

export async function createVaultItem(params: {
  type: VaultItemType
  title: string
  content: string
  tags?: string[]
  project_id?: string | null
  is_mcp_accessible?: boolean
  metadata?: Record<string, unknown>
}): Promise<{ id?: string; error?: string }> {
  await requireOwner()
  // Credentials live in the credentials table only; the form sends them to saveCredential.
  if (params.type === 'credential') return { error: 'Save credentials with the Credential form.' }
  const supabase = createAdminSupabaseClient()

  const isEncrypted = params.type === 'personal'
  const isMcpAccessible = isEncrypted ? false : (params.is_mcp_accessible ?? false)

  let storedContent = params.content
  if (isEncrypted) {
    storedContent = encrypt(params.content)
  }

  let embedding: number[] | null = null
  try {
    embedding = await embedVaultItem(params.title, params.content, isEncrypted)
  } catch {
    // Non-fatal: item saves without embedding; search will skip it
  }

  const { data, error } = await supabase
    .from('vault_items')
    .insert({
      type: params.type,
      title: params.title,
      content: storedContent,
      encrypted: isEncrypted,
      tags: params.tags ?? [],
      project_id: params.project_id ?? null,
      is_mcp_accessible: isMcpAccessible,
      metadata: params.metadata ?? {},
      embedding,
    })
    .select('id')
    .single()

  if (error) return { error: error.message }
  revalidatePath('/vault')
  return { id: data.id }
}

export async function updateVaultItem(
  id: string,
  params: {
    title?: string
    content?: string
    tags?: string[]
    project_id?: string | null
    is_mcp_accessible?: boolean
    metadata?: Record<string, unknown>
  }
): Promise<{ error?: string }> {
  await requireOwner()
  const supabase = createAdminSupabaseClient()

  const { data: existing } = await supabase
    .from('vault_items')
    .select('type, encrypted, title, content')
    .eq('id', id)
    .single()

  if (!existing) return { error: 'Item not found' }

  const updates: Record<string, unknown> = { ...params, updated_at: new Date().toISOString() }

  if (params.content) {
    if (existing.encrypted) {
      updates.content = encrypt(params.content)
    }
    try {
      const newTitle = params.title ?? existing.title
      updates.embedding = await embedVaultItem(newTitle, params.content, existing.encrypted)
    } catch {
      // Non-fatal
    }
  } else if (params.title) {
    if (existing.encrypted) {
      try {
        updates.embedding = await embedVaultItem(params.title, '', true)
      } catch {
        // Non-fatal
      }
    }
  }

  if (existing.encrypted) {
    updates.is_mcp_accessible = false
  }

  const { error } = await supabase.from('vault_items').update(updates).eq('id', id)
  if (error) return { error: error.message }
  revalidatePath('/vault')
  return {}
}

export async function deleteVaultItem(id: string): Promise<{ error?: string }> {
  await requireOwner()
  const supabase = createAdminSupabaseClient()
  const { error } = await supabase.from('vault_items').delete().eq('id', id)
  if (error) return { error: error.message }
  revalidatePath('/vault')
  return {}
}

export async function revealVaultItemContent(id: string): Promise<{ content?: string; error?: string }> {
  await requireOwner()
  const supabase = createAdminSupabaseClient()
  const { data, error } = await supabase
    .from('vault_items')
    .select('content, encrypted')
    .eq('id', id)
    .single()

  if (error || !data) return { error: error?.message ?? 'Not found' }
  if (!data.encrypted) return { content: data.content }

  try {
    return { content: decrypt(data.content) }
  } catch {
    return { error: 'Decryption failed' }
  }
}

export async function listProjectNames(): Promise<{ id: string; name: string }[]> {
  await requireOwner()
  const supabase = createAdminSupabaseClient()
  const { data } = await supabase.from('projects').select('id, name').order('name')
  return (data ?? []) as { id: string; name: string }[]
}

export async function getRelatedVaultItems(id: string): Promise<VaultItemListItem[]> {
  await requireOwner()
  const supabase = createAdminSupabaseClient()
  const { data, error } = await supabase.rpc('match_vault_items_by_id', {
    source_item_id: id,
    match_count: 3,
  })
  if (error) return []
  return (data ?? []) as VaultItemListItem[]
}
