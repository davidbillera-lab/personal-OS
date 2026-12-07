import { afterEach, describe, expect, it, vi } from 'vitest'

const { st } = vi.hoisted(() => ({ st: { user: null as { id: string } | null } }))
vi.mock('@supabase/ssr', () => ({ createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: st.user } }) } }) }))

import { NextRequest } from 'next/server'
import { proxy } from '../proxy'

const hit = (path: string) => proxy(new NextRequest(`http://localhost${path}`))
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('proxy owner boundary', () => {
  it('lets the owner through', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', 'owner'); st.user = { id: 'owner' }
    expect((await hit('/projects')).status).toBe(200)
  })
  it('returns 404 for a signed-in non-owner', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', 'owner'); st.user = { id: 'other' }
    expect((await hit('/projects')).status).toBe(404)
  })
  it('returns 404 and logs when the owner id is not configured', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', ''); st.user = { id: 'owner' }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await hit('/projects')).status).toBe(404)
    expect(err).toHaveBeenCalled()
  })
  it('leaves /login alone (signed out sees it; no 404 redirect loop)', async () => {
    vi.stubEnv('MC_OWNER_USER_ID', 'owner'); st.user = null
    expect((await hit('/login')).status).toBe(200)
  })
})
