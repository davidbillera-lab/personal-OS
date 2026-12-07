import { afterEach, describe, expect, it, vi } from 'vitest'

const { st } = vi.hoisted(() => ({ st: { user: null as { id: string } | null, signOutThrows: false, signOuts: 0 } }))
vi.mock('@supabase/ssr', () => ({
  createServerClient: (_u: string, _k: string, o: { cookies: { setAll: (c: { name: string; value: string; options: object }[]) => void } }) => ({
    auth: {
      getUser: async () => ({ data: { user: st.user } }),
      signOut: async () => {
        st.signOuts++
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
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); Object.assign(st, { signOutThrows: false, signOuts: 0 }) })

describe('proxy owner boundary', () => {
  it('lets the owner through', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', 'owner'); st.user = { id: 'owner' }
    expect((await hit('/projects')).status).toBe(200)
  })
  it('signs a signed-in non-owner out and redirects to /login?error=not_owner with cleared cookies', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', 'owner'); st.user = { id: 'other' }
    const res = await hit('/projects')
    expect(res.status).toBe(307)
    const loc = new URL(res.headers.get('location')!)
    expect(loc.pathname + loc.search).toBe('/login?error=not_owner')
    expect(st.signOuts).toBe(1)
    expect(res.cookies.get('sb-test-auth-token')?.value).toBe('')
  })
  it('returns 404 (no redirect) when the non-owner sign-out throws', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', 'owner'); st.user = { id: 'other' }; st.signOutThrows = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await hit('/projects')).status).toBe(404)
  })
  it('returns 404, logs and signs nobody out when the owner id is not configured', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', ''); st.user = { id: 'owner' }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await hit('/projects')).status).toBe(404)
    expect(err).toHaveBeenCalled()
    expect(st.signOuts).toBe(0)
  })
  it('leaves /login alone (signed out sees it; no 404 redirect loop)', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', 'owner'); st.user = null
    expect((await hit('/login')).status).toBe(200)
  })
})
