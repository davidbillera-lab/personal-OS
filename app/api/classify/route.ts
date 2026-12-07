import { NextResponse } from 'next/server'
import { createAdminSupabaseClient } from '@/lib/supabase'
import { bearerToken, requireUserOrBearer } from '@/lib/api-auth'
import { requireOwner } from '@/lib/owner'
import { classifyBrainDump } from '@/lib/classify'

export async function POST(req: Request) {
  const denied = await requireUserOrBearer(req)
  if (denied) return denied
  // Session callers must be the owner (a signed-in non-owner must not spend credits or write). A full-scope key was already decided above.
  if (!bearerToken(req)) {
    try { await requireOwner() } catch { return NextResponse.json({ error: 'Owner only' }, { status: 403 }) }
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const { id, raw_text } = body as Record<string, unknown>

  if (!id || !raw_text) {
    return NextResponse.json({ error: 'id and raw_text are required' }, { status: 400 })
  }

  try {
    const supabase = createAdminSupabaseClient()
    await classifyBrainDump(id as string, raw_text as string, supabase)
    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('[classify]', err)
    return NextResponse.json({ error: 'Classification failed' }, { status: 500 })
  }
}
