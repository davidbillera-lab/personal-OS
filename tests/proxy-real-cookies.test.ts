import { afterEach, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { proxy } from '../proxy'

// Real @supabase/ssr + auth-js with only fetch mocked: proves the redirect carries the clearing Set-Cookie.
const OWNER = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

it('a non-owner redirect carries a maxAge-0 Set-Cookie for the auth cookie', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'fake-anon-for-test')
  vi.stubEnv('MC_OWNER_USER_ID', OWNER)
  const user = { id: OTHER, aud: 'authenticated', role: 'authenticated', email: 'x@example.com', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' }
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    String(url).includes('/logout') ? new Response(null, { status: 204 }) : new Response(JSON.stringify(user), { status: 200, headers: { 'content-type': 'application/json' } })))
  const session = { access_token: 'fake.jwt.value', refresh_token: 'fake-refresh', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user }
  const cookie = `sb-localhost-auth-token=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`
  const res = await proxy(new NextRequest('http://localhost/projects', { headers: { cookie } }))
  expect(res.status).toBe(307)
  expect(new URL(res.headers.get('location')!).search).toBe('?error=not_owner')
  const set = res.headers.getSetCookie().find(c => c.startsWith('sb-localhost-auth-token'))
  expect(set).toBeDefined()
  expect(set).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i)
})
