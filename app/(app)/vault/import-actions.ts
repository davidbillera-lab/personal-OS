'use server'

// Expected failures are returned, never thrown: Next logs thrown errors.

import { revalidatePath } from 'next/cache'
import { createAdminSupabaseClient } from '@/lib/supabase'
import { requireOwner } from '@/lib/owner'
import { previewCredentials, writeCredentials } from '@/lib/credential-write'
import type { Environment, PreviewRow, SaveCounts } from '@/lib/credential-rules'
import type { Category } from '@/lib/env-categories'

const FAILED = 'Something went wrong on the server. Nothing was saved.'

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
  rows: { key_name: string; value: string; category: Category; existing: boolean }[]
}): Promise<Partial<SaveCounts> & { error?: string }> {
  await requireOwner()
  try {
    const result = await writeCredentials(createAdminSupabaseClient(), input)
    if ('error' in result) return { error: result.error }
    revalidatePath('/vault')
    return result
  } catch {
    return { error: FAILED }
  }
}

export async function saveCredential(input: {
  project_id: string | null
  environment: Environment
  key_name: string
  value: string
  category: Category | null
  notes: string
  replace: boolean
}): Promise<{ result?: 'added' | 'updated' | 'unchanged'; exists?: boolean; error?: string }> {
  await requireOwner()
  try {
    const { project_id, environment, key_name, value, category, notes, replace } = input
    if (typeof value === 'string' && !value.trim()) return { error: 'The value is empty.' }
    const result = await writeCredentials(createAdminSupabaseClient(), {
      project_id,
      environment,
      // A pasted key often brings a stray space or line break at the ends; line breaks inside are kept.
      rows: [{ key_name, value: typeof value === 'string' ? value.trim() : value, category, notes, existing: replace === true }],
    })
    if ('error' in result) {
      return result.stale === 'appeared' && replace !== true ? { exists: true } : { error: result.error }
    }
    revalidatePath('/vault')
    return { result: result.added ? 'added' : result.updated ? 'updated' : 'unchanged' }
  } catch {
    return { error: FAILED }
  }
}
