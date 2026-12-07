import { afterEach, describe, expect, it, vi } from 'vitest'

const { st } = vi.hoisted(() => ({ st: { user: null as { id: string } | null, signOutThrows: false, signOutError: false, signOuts: 0, scopes: [] as unknown[] } }))
vi.mock('@supabase/ssr', () => ({
  createServerClient: (_u: string, _k: string, o: { cookies: { setAll: (c: { name: string; value: string; options: object }[]) => void } }) => ({
    auth: {
      getUser: async () => ({ data: { user: st.user } }),
      signOut: async (opts?: { scope?: string }) => {
        st.signOuts++; st.scopes.push(opts?.scope)
        if (st.signOutError) return { error: new Error('outage') }
        if (st.signOutThrows) throw new Error('boom')
        o.cookies.setAll([{ name: 'sb-test-auth-token', value: '', options: { maxAge: 0, path: '/' } }])
        return { error: null }
      },
    },
  }),
}))

import { NextRequest } from 'next/server'
import { proxy } from '../proxy'

const hit = (path: string) => proxy(new NextRequest(`http://localhost${path}`))
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); Object.assign(st, { signOutThrows: false, signOutError: false, signOuts: 0, scopes: [] }) })

describe('proxy owner boundary', () => {
  it('lets the owner through', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', '11111111-1111-4111-8111-111111111111'); st.user = { id: '11111111-1111-4111-8111-111111111111' }
    expect((await hit('/projects')).status).toBe(200)
  })
  it('signs a signed-in non-owner out and redirects to /login?error=not_owner with cleared cookies', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', '11111111-1111-4111-8111-111111111111'); st.user = { id: '22222222-2222-4222-8222-222222222222' }
    const res = await hit('/projects')
    expect(res.status).toBe(307)
    const loc = new URL(res.headers.get('location')!)
    expect(loc.pathname + loc.search).toBe('/login?error=not_owner')
    expect(st.signOuts).toBe(1)
    expect(res.cookies.get('sb-test-auth-token')?.value).toBe('')
  })
  it('returns 404 (no redirect) when the non-owner sign-out throws', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', '11111111-1111-4111-8111-111111111111'); st.user = { id: '22222222-2222-4222-8222-222222222222' }; st.signOutThrows = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await hit('/projects')).status).toBe(404)
  })
  it('returns 404 (no redirect loop) when sign-out resolves with an error and leaves the cookies', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', '11111111-1111-4111-8111-111111111111'); st.user = { id: '22222222-2222-4222-8222-222222222222' }; st.signOutError = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await hit('/projects')
    expect(res.status).toBe(404)
    expect(res.headers.get('location')).toBeNull()
  })
  it('signs out with local scope only', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', '11111111-1111-4111-8111-111111111111'); st.user = { id: '22222222-2222-4222-8222-222222222222' }
    await hit('/projects')
    expect(st.scopes).toEqual(['local'])
  })
  it('lets the owner through when the env id is padded and uppercase, without signing out', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', '  AAAAAAAA-1111-4111-8111-111111111111\n'); st.user = { id: 'aaaaaaaa-1111-4111-8111-111111111111' }
    expect((await hit('/projects')).status).toBe(200)
    expect(st.signOuts).toBe(0)
  })
  it('treats a non-UUID owner id as unconfigured: 404, logs, no sign-out', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', 'owner'); st.user = { id: '11111111-1111-4111-8111-111111111111' }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await hit('/projects')).status).toBe(404)
    expect(err).toHaveBeenCalled()
    expect(st.signOuts).toBe(0)
  })
  it('returns 404, logs and signs nobody out when the owner id is not configured', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', ''); st.user = { id: '11111111-1111-4111-8111-111111111111' }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await hit('/projects')).status).toBe(404)
    expect(err).toHaveBeenCalled()
    expect(st.signOuts).toBe(0)
  })
  it('leaves /login alone (signed out sees it; no 404 redirect loop)', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', '11111111-1111-4111-8111-111111111111'); st.user = null
    expect((await hit('/login')).status).toBe(200)
  })
})
