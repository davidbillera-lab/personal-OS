import { describe, expect, it, vi } from 'vitest'

const { st } = vi.hoisted(() => ({ st: { owner: true } }))
vi.mock('@/lib/owner', () => ({ requireOwner: async () => { if (!st.owner) throw new Error('Not authorized'); return { actor: 'owner', userId: 'o' } } }))
vi.mock('@/components/Nav', () => ({ default: () => null }))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND') } }))

import AppLayout from '../app/(app)/layout'

describe('dashboard layout owner gate', () => {
  it('calls notFound for a signed-in non-owner', async () => {
    st.owner = false
    await expect(AppLayout({ children: null })).rejects.toThrow('NEXT_NOT_FOUND')
  })
  it('renders for the owner', async () => {
    st.owner = true
    await expect(AppLayout({ children: null })).resolves.toBeTruthy()
  })
})
