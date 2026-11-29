import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ reconcile: vi.fn(), dbDown: false }))
vi.mock('@/lib/supabase', async () => {
  const { memDb } = await import('./helpers/cloud-rig')
  return { createAdminSupabaseClient: () => { if (h.dbDown) throw new Error('db down'); return memDb({ mc_requests: [] }) } }
})
vi.mock('@/lib/cloud-build', () => ({ reconcileOnCron: (...a: unknown[]) => h.reconcile(...a) }))

import { GET } from '@/app/api/alerts/stuck-jobs/route'

const call = async () => {
  const res = await GET(new NextRequest('http://localhost/api/alerts/stuck-jobs', { headers: { authorization: 'Bearer cron-test' } }))
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  h.reconcile.mockReset()
  h.dbDown = false
  vi.stubEnv('CRON_SECRET', 'cron-test')
  vi.stubEnv('TELEGRAM_BOT_TOKEN', 'tg')
  vi.stubEnv('TELEGRAM_CHAT_ID', '1')
})
afterEach(() => vi.unstubAllEnvs())

describe('stuck-jobs calls reconcile after its alert work', () => {
  it('a reconcile throw does not change the response', async () => {
    h.reconcile.mockResolvedValue(null)
    const normal = await call()
    h.reconcile.mockRejectedValue(new Error('reconcile exploded'))
    const thrown = await call()
    expect(thrown).toEqual(normal)
    expect(normal).toEqual({ status: 200, body: { sent: false, reason: 'all_clear' } })
    expect(h.reconcile).toHaveBeenCalledTimes(2)
    expect(typeof h.reconcile.mock.calls[0][0]).toBe('number') // the handler's start time: the deadline counts the alert work
  })

  it('still reconciles when the alert work cannot send (Telegram not configured)', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', '')
    h.reconcile.mockResolvedValue(null)
    const res = await call()
    expect(res.status).toBe(503)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
  })

  it('an alert-work failure (a database or Telegram outage) is a 500 for the alerts only: reconcile still runs', async () => {
    h.dbDown = true
    h.reconcile.mockResolvedValue(null)
    const res = await call()
    expect(res).toEqual({ status: 500, body: { error: 'alert work failed' } })
    expect(h.reconcile).toHaveBeenCalledTimes(1)
  })

  it('an unauthorized call reconciles nothing', async () => {
    const res = await GET(new NextRequest('http://localhost/api/alerts/stuck-jobs', { headers: { authorization: 'Bearer nope' } }))
    expect(res.status).toBe(401)
    expect(h.reconcile).not.toHaveBeenCalled()
  })
})
