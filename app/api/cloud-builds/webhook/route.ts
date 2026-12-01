import Anthropic from '@anthropic-ai/sdk'
import { after, NextRequest, NextResponse } from 'next/server'
import { createAdminSupabaseClient } from '@/lib/supabase'
import { cleanEnv } from '@/lib/env-clean'
import { defaultFinishDeps, finishCloudBuild, makeDeadline } from '@/lib/cloud-build'

export const runtime = 'nodejs'
export const maxDuration = 300

// Anthropic Managed Agents webhook for cloud builds. Publicly reachable (proxy.ts excludes /api) and gated only by
// the signature. Spec: specs/2026-11-24-mc-step3-cloud-builds.md, "Piece 2: the webhook".
// It runs regardless of CLOUD_BUILD_ENABLED: that flag gates NEW approvals only, never finishing.

// Only these set the finish marker. Every other event is recorded and acknowledged.
const FINISH_EVENTS = new Set(['session.status_idled', 'session.status_terminated', 'session.requires_action'])

// The client is only used for its signature check; no API call is ever made with it.
const verifier = new Anthropic({ apiKey: 'webhook-verify-only' })

export async function POST(req: NextRequest) {
  const startedAt = Date.now()
  const key = cleanEnv(process.env.CLOUD_BUILD_WEBHOOK_SECRET)
  if (!key) return NextResponse.json({ error: 'unauthorized' }, { status: 401 }) // fail closed

  const body = await req.text()
  let event: ReturnType<typeof verifier.beta.webhooks.unwrap>
  try {
    // Checks the signature and rejects a timestamp more than 5 minutes off.
    event = verifier.beta.webhooks.unwrap(body, { headers: Object.fromEntries(req.headers.entries()), key })
  } catch {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  const data = event.data as { id?: unknown; type?: unknown } | undefined
  const sessionId = typeof data?.id === 'string' ? data.id : null
  const supabase = createAdminSupabaseClient()

  // Persist before acknowledging: the event id (a conflict is a duplicate and is fine), then the marker.
  const { error: eventErr } = await supabase.from('cloud_build_events')
    .upsert({ event_id: event.id, session_id: sessionId }, { onConflict: 'event_id', ignoreDuplicates: true })
  if (eventErr) {
    console.error('[cloud-builds/webhook] event write failed:', eventErr.message)
    return NextResponse.json({ error: 'persist failed' }, { status: 500 }) // 5xx so Anthropic retries; never a 3xx
  }

  if (!sessionId || typeof data?.type !== 'string' || !FINISH_EVENTS.has(data.type)) return NextResponse.json({ ok: true })

  // Deliberately not a coalesce: every signal bumps the marker, so a finisher that saw an older one cannot erase it.
  const { data: matched, error: markErr } = await supabase.from('mc_requests')
    .update({ cloud_finish_requested_at: new Date().toISOString() })
    .eq('cloud_session_id', sessionId).eq('status', 'in_progress')
    .select('id')
  if (markErr) {
    console.error('[cloud-builds/webhook] marker write failed:', markErr.message)
    return NextResponse.json({ error: 'persist failed' }, { status: 500 })
  }

  // No matching row (session id not written back yet, or an extra session): 2xx; recovery and the sweep pick it up.
  for (const row of (matched as Array<{ id: string }> | null) ?? []) {
    // Best effort after the response: the saved marker is what makes finishing durable.
    after(async () => {
      try {
        await finishCloudBuild(row.id, { deadline: makeDeadline(startedAt), deps: defaultFinishDeps({ supabase }) })
      } catch (err) {
        console.error('[cloud-builds/webhook] finish failed:', err instanceof Error ? err.message : err)
      }
    })
  }
  return NextResponse.json({ ok: true })
}
