/* eslint-disable @typescript-eslint/no-explicit-any -- loose fakes in tests */
import { createHmac } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ afters: [] as Array<() => Promise<void>>, finish: vi.fn(), db: null as any }))
vi.mock('next/server', async orig => ({ ...(await orig<any>()), after: (f: () => Promise<void>) => { h.afters.push(f) } }))
vi.mock('@/lib/supabase', () => ({ createAdminSupabaseClient: () => h.db }))
vi.mock('@/lib/cloud-build', async orig => ({
  ...(await orig<any>()), defaultFinishDeps: () => ({}), finishCloudBuild: (...a: unknown[]) => h.finish(...a),
}))

import { POST } from '@/app/api/cloud-builds/webhook/route'
import { memDb, type Row } from './helpers/cloud-rig'

const KEY = Buffer.from('test-signing-key-0123456789').toString('base64') // standard-webhooks keys are base64
const OLD = '2026-11-28T10:00:00.000Z'
let tables: Record<string, Row[]>
let fault: ((t: string, m: string) => string | null) | null

const event = (over: { id?: string; session?: string | null; type?: string } = {}) => JSON.stringify({
  id: over.id ?? 'evt_1', created_at: '2026-11-28T12:00:00Z', type: 'event',
  data: { id: over.session === undefined ? 'sess_1' : over.session, type: over.type ?? 'session.status_idled', organization_id: 'o', workspace_id: 'w' },
})
const sign = (body: string, o: { key?: string; ageSec?: number; msgId?: string } = {}) => {
  const ts = String(Math.floor(Date.now() / 1000) - (o.ageSec ?? 0))
  const id = o.msgId ?? 'msg_1'
  const sig = createHmac('sha256', Buffer.from(o.key ?? KEY, 'base64')).update(`${id}.${ts}.${body}`).digest('base64')
  return { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` }
}
const post = (body: string, headers: Record<string, string> = sign(body)) =>
  POST(new NextRequest('http://localhost/api/cloud-builds/webhook', { method: 'POST', body, headers }))
const flush = async () => { for (const f of h.afters.splice(0)) await f() }

beforeEach(() => {
  h.afters.length = 0
  h.finish.mockReset().mockResolvedValue({ state: 'not_claimed' })
  fault = null
  tables = {
    mc_requests: [
      { id: 'req_1', status: 'in_progress', cloud_session_id: 'sess_1', cloud_finish_requested_at: OLD },
      { id: 'req_done', status: 'blocked', cloud_session_id: 'sess_done', cloud_finish_requested_at: null },
    ],
    cloud_build_events: [],
  }
  h.db = memDb(tables, { fault: (t, m) => fault?.(t, m) ?? null })
  vi.stubEnv('CLOUD_BUILD_WEBHOOK_SECRET', KEY)
})
afterEach(() => vi.unstubAllEnvs())

describe('webhook signature', () => {
  it('a good signature is accepted, the event recorded, the marker set, and finishing started after the response', async () => {
    const body = event()
    const res = await post(body)
    expect(res.status).toBe(200)
    expect(tables.cloud_build_events).toEqual([{ event_id: 'evt_1', session_id: 'sess_1' }])
    expect(tables.mc_requests[0].cloud_finish_requested_at! > OLD).toBe(true)
    expect(h.finish).not.toHaveBeenCalled() // nothing runs before the response
    await flush()
    expect(h.finish).toHaveBeenCalledTimes(1)
    expect(h.finish.mock.calls[0][0]).toBe('req_1')
  })

  it('a bad signature is 401 and writes nothing', async () => {
    const body = event()
    const res = await post(body, sign(body, { key: Buffer.from('some-other-key-entirely-0000').toString('base64') }))
    expect(res.status).toBe(401)
    expect(tables.cloud_build_events).toEqual([])
    expect(tables.mc_requests[0].cloud_finish_requested_at).toBe(OLD)
    await flush()
    expect(h.finish).not.toHaveBeenCalled()
  })

  it('a tampered body is 401', async () => {
    const res = await post(event({ session: 'sess_other' }), sign(event()))
    expect(res.status).toBe(401)
  })

  it('missing signature headers are 401', async () => {
    expect((await post(event(), {})).status).toBe(401)
  })

  it('a missing secret fails closed with 401, even for an otherwise valid request', async () => {
    vi.stubEnv('CLOUD_BUILD_WEBHOOK_SECRET', '')
    const res = await post(event())
    expect(res.status).toBe(401)
    expect(tables.cloud_build_events).toEqual([])
  })

  it('a timestamp more than 5 minutes old is 401', async () => {
    const body = event()
    expect((await post(body, sign(body, { ageSec: 10 * 60 }))).status).toBe(401)
    expect((await post(body, sign(body, { ageSec: 60 }))).status).toBe(200) // within tolerance
  })
})

describe('webhook writes', () => {
  it('a duplicate event id still sets the marker', async () => {
    tables.cloud_build_events.push({ event_id: 'evt_1', session_id: 'sess_1' })
    const res = await post(event())
    expect(res.status).toBe(200)
    expect(tables.cloud_build_events).toHaveLength(1)
    expect(tables.mc_requests[0].cloud_finish_requested_at! > OLD).toBe(true)
  })

  it('every idle signal bumps the marker (it is not a coalesce)', async () => {
    await post(event({ id: 'evt_1' }))
    const first = tables.mc_requests[0].cloud_finish_requested_at!
    await new Promise(r => setTimeout(r, 5))
    await post(event({ id: 'evt_2' }))
    expect(tables.mc_requests[0].cloud_finish_requested_at! > first).toBe(true)
  })

  it('a failed marker write returns 500 so Anthropic retries, and finishing is not started', async () => {
    fault = (t, m) => (t === 'mc_requests' && m === 'update' ? 'db down' : null)
    const res = await post(event())
    expect(res.status).toBe(500)
    await flush()
    expect(h.finish).not.toHaveBeenCalled()
  })

  it('a failed event write returns 500 and sets no marker', async () => {
    fault = t => (t === 'cloud_build_events' ? 'db down' : null)
    const res = await post(event())
    expect(res.status).toBe(500)
    expect(tables.mc_requests[0].cloud_finish_requested_at).toBe(OLD)
  })

  it('an unknown session id is 2xx: the event is recorded and no row changes', async () => {
    const before = structuredClone(tables.mc_requests)
    const res = await post(event({ session: 'sess_unknown' }))
    expect(res.status).toBe(200)
    expect(tables.cloud_build_events).toEqual([{ event_id: 'evt_1', session_id: 'sess_unknown' }])
    expect(tables.mc_requests).toEqual(before)
    await flush()
    expect(h.finish).not.toHaveBeenCalled()
  })

  it('only rows still in_progress are touched', async () => {
    const res = await post(event({ session: 'sess_done' }))
    expect(res.status).toBe(200)
    expect(tables.mc_requests[1].cloud_finish_requested_at).toBeNull()
    await flush()
    expect(h.finish).not.toHaveBeenCalled()
  })

  it('an event that is not a finish signal is recorded and acknowledged without a marker', async () => {
    const res = await post(event({ type: 'session.status_running' }))
    expect(res.status).toBe(200)
    expect(tables.cloud_build_events).toHaveLength(1)
    expect(tables.mc_requests[0].cloud_finish_requested_at).toBe(OLD)
  })

  it('runs with CLOUD_BUILD_ENABLED off: that flag gates new approvals only', async () => {
    vi.stubEnv('CLOUD_BUILD_ENABLED', 'false')
    expect((await post(event())).status).toBe(200)
    await flush()
    expect(h.finish).toHaveBeenCalledTimes(1)
  })

  it('a finish that throws after the response is contained', async () => {
    h.finish.mockRejectedValue(new Error('boom'))
    expect((await post(event())).status).toBe(200)
    await expect(flush()).resolves.toBeUndefined()
  })
})
