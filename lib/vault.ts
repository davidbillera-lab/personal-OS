import OpenAI from 'openai'
import { createAdminSupabaseClient } from '@/lib/supabase'
import { encrypt } from '@/lib/crypto'
import { cleanEnv } from '@/lib/env-clean'
import type { VaultItem, VaultItemType } from '@/lib/types'

let _openai: OpenAI | null = null
function openaiClient() {
  if (!_openai) _openai = new OpenAI({ apiKey: cleanEnv(process.env.OPENAI_API_KEY) })
  return _openai
}

// For encrypted items, embed title only — content never sent to OpenAI
export async function embedVaultItem(title: string, content: string, isEncrypted: boolean): Promise<number[]> {
  const input = isEncrypted ? title : `${title} ${content}`
  const res = await openaiClient().embeddings.create({
    model: 'text-embedding-3-small',
    input,
  })
  return res.data[0].embedding
}

// MCP semantic search: returns only is_mcp_accessible items, excludes encrypted + personal
export async function queryVaultContext(query: string, limit = 8): Promise<Omit<VaultItem, 'embedding'>[]> {
  const supabase = createAdminSupabaseClient()
  const queryEmbedding = await embedVaultItem(query, '', false)

  const { data, error } = await supabase.rpc('match_vault_items', {
    query_embedding: queryEmbedding,
    match_count: limit,
  })

  if (error) throw new Error(error.message)
  return (data ?? []) as Omit<VaultItem, 'embedding'>[]
}

export async function captureToVault(params: {
  type: VaultItemType
  title: string
  content: string
  project_id?: string | null
  source_table?: string
  source_id?: string
  capture_source: string
  tags?: string[]
  metadata?: Record<string, unknown>
  encrypted?: boolean
}): Promise<boolean> {
  try {
    const supabase = createAdminSupabaseClient()
    const {
      type, title, content, project_id = null,
      source_table, source_id, capture_source,
      tags = [], metadata = {}, encrypted = false,
    } = params

    const storedContent = encrypted ? encrypt(content) : content

    const { data, error } = await supabase
      .from('vault_items')
      .insert({
        type,
        title,
        content: storedContent,
        encrypted,
        tags,
        project_id,
        source_table: source_table ?? null,
        source_id: source_id ?? null,
        is_mcp_accessible: false,
        metadata,
        capture_source,
      })
      .select('id')
      .single()

    if (error || !data) {
      console.error('[captureToVault] insert failed:', error?.message ?? 'no data returned', { type: params.type, title: params.title, capture_source: params.capture_source })
      return false
    }

    try {
      const embedding = await embedVaultItem(title, encrypted ? '' : content, encrypted)
      await supabase
        .from('vault_items')
        .update({ embedding })
        .eq('id', data.id)
    } catch (embErr) {
      console.error('[captureToVault] embedding failed (non-fatal):', embErr)
    }
    return true
  } catch (err) {
    console.error('[captureToVault] unexpected error:', err)
    return false
  }
}

// One-time seed: copy existing credentials table rows into vault_items
export async function seedCredentialsToVault(): Promise<{ seeded: number; skipped: number }> {
  const supabase = createAdminSupabaseClient()

  const { data: existing } = await supabase
    .from('vault_items')
    .select('source_id')
    .eq('source_table', 'credentials')
    .eq('type', 'credential')

  const existingSourceIds = new Set((existing ?? []).map(r => r.source_id))

  const { data: creds, error } = await supabase
    .from('credentials')
    .select('id, name, key_name, notes, tier, is_mcp_accessible')

  if (error) throw new Error(error.message)

  let seeded = 0
  let skipped = 0

  for (const cred of (creds ?? [])) {
    if (existingSourceIds.has(cred.id)) { skipped++; continue }

    const title = cred.name
    const content = encrypt(`key_name: ${cred.key_name}`)
    const embedding = await embedVaultItem(title, '', true)

    await supabase.from('vault_items').insert({
      type: 'credential' as const,
      title,
      content,
      encrypted: true,
      is_mcp_accessible: false,
      source_table: 'credentials',
      source_id: cred.id,
      metadata: { key_name: cred.key_name, notes: cred.notes ?? null, tier: cred.tier },
      embedding,
    })
    seeded++
  }

  return { seeded, skipped }
}
