'use server'

// Expected failures are returned, never thrown: Next logs thrown errors.

import { revalidatePath } from 'next/cache'
import { createAdminSupabaseClient } from '@/lib/supabase'
import { requireOwner } from '@/lib/owner'
import { previewCredentials, writeCredentials, UNCONFIRMED } from '@/lib/credential-write'
import type { Environment, PreviewRow, SaveCounts, StoredVersion } from '@/lib/credential-rules'
import type { Category } from '@/lib/env-categories'

const FAILED = 'Something went wrong on the server. Nothing was saved.'
const CHANGED = 'The stored key changed or is gone since you were asked, so nothing was saved. Press Save to check again.'

// The save already happened: a failed page refresh must not turn it into an error.
function refreshVault() {
  try {
    revalidatePath('/vault')
  } catch {}
}

export async function previewEnvImport(input: {
  project_id: string | null
  environment: Environment
  key_names: string[]
}): Promise<{ rows?: PreviewRow[]; error?: string }> {
  await requireOwner()
  try {
    return await previewCredentials(createAdminSupabaseClient(), input)
  } catch {
    return { error: FAILED }
  }
}

export async function saveEnvImport(input: {
  project_id: string | null
  environment: Environment
  rows: { key_name: string; value: string; category: Category; stored: StoredVersion | null }[]
}): Promise<Partial<SaveCounts> & { error?: string }> {
  const { userId } = await requireOwner()
  try {
    const result = await writeCredentials(createAdminSupabaseClient(), input, { actor: `owner:${userId}`, via: 'import' })
    if ('error' in result) return { error: result.error }
    refreshVault()
    return result
  } catch {
    return { error: UNCONFIRMED }
  }
}

export async function saveCredential(input: {
  project_id: string | null
  environment: Environment
  key_name: string
  value: string
  category: Category | null
  notes: string
  replace: StoredVersion | null // what the user was asked about and agreed to replace
}): Promise<{ result?: 'added' | 'updated' | 'unchanged'; exists?: StoredVersion; stale?: boolean; logFailed?: boolean; error?: string }> {
  const { userId } = await requireOwner()
  try {
    const { project_id, environment, key_name, value, category, notes, replace } = input
    if (typeof value === 'string' && !value.trim()) return { error: 'The value is empty.' }
    const result = await writeCredentials(createAdminSupabaseClient(), {
      project_id,
      environment,
      // A pasted key often brings a stray space or line break at the ends; the form says they are removed.
      rows: [{ key_name, value: typeof value === 'string' ? value.trim() : value, category, notes, stored: replace ?? null }],
    }, { actor: `owner:${userId}`, via: 'add' })
    if ('error' in result) {
      if (!result.stale) return { error: result.error }
      if (!replace && result.current) return { exists: result.current }
      return { error: CHANGED, stale: true }
    }
    refreshVault()
    return { result: result.added ? 'added' : result.updated ? 'updated' : 'unchanged', logFailed: result.logFailed }
  } catch {
    return { error: UNCONFIRMED }
  }
}
