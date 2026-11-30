import { describe, expect, it } from 'vitest'
import { cloudCardView, CONSOLE_SESSIONS_URL } from '@/lib/cloud-card'

const base = { cloud_start_claimed_at: '2026-11-29T10:00:00Z' }

describe('cloudCardView', () => {
  it('is null for a request that is not a cloud build', () => {
    expect(cloudCardView({ status: 'in_progress' })).toBeNull()
  })

  it('in progress: headline, session id as text, Console list link', () => {
    const v = cloudCardView({ ...base, status: 'in_progress', cloud_session_id: 'sesn_abc' })!
    expect(v.headline).toBe('Building in the cloud')
    expect(v.sessionId).toBe('sesn_abc')
    expect(v.consoleUrl).toBe(CONSOLE_SESSIONS_URL)
    expect(v.prUrl).toBeNull()
  })

  it('shipped: PR, cost, verdict, binary count with a pointer, no headline', () => {
    const v = cloudCardView({
      ...base, status: 'awaiting_approval', cloud_session_id: 'sesn_abc',
      cloud_pr_url: 'https://github.com/o/r/pull/12',
      cloud_qc: { verdict: 'SHIP', binaries: [{ path: 'a.png' }, { path: 'b.png' }] },
      cloud_outcome: { status: 'awaiting_approval', reason: '' },
      cloud_cost_cents: 137,
    })!
    expect(v.headline).toBeNull()
    expect(v.consoleUrl).toBeNull()
    expect(v.prUrl).toBe('https://github.com/o/r/pull/12')
    expect(v.cost).toBe('$1.37')
    expect(v.verdict).toBe('SHIP')
    expect(v.binaryLine).toBe('2 binary files not reviewed; the complete list is in the PR description')
    expect(v.reason).toBeNull()
  })

  it('cost still being recorded says pending, not a partial number', () => {
    const v = cloudCardView({ ...base, status: 'failed', cloud_cost_cents: 50, cloud_cost_open: true })!
    expect(v.cost).toMatch(/^pending/)
  })

  it('blocked: the reason is returned as literal text, never markup or a link', () => {
    const reason = 'File <script>alert(1)</script> [click](https://evil.example) is not UTF-8 text'
    const v = cloudCardView({ ...base, status: 'blocked', cloud_outcome: { status: 'blocked', reason } })!
    expect(v.reason).toBe(reason)
    expect(v.prUrl).toBeNull()
    expect(v.consoleUrl).toBeNull()
  })

  it('a PR url that is not a github.com pull URL is dropped', () => {
    for (const bad of ['javascript:alert(1)', 'http://github.com/o/r/pull/1', 'https://evil.example/o/r/pull/1', 'https://github.com/o/r/pull/1/../x', 'https://github.com/o/r/pull/1?x=<script>']) {
      expect(cloudCardView({ ...base, status: 'awaiting_approval', cloud_pr_url: bad })!.prUrl).toBeNull()
    }
  })

  it('failed: the reason and the cost are both shown', () => {
    const v = cloudCardView({ ...base, status: 'failed', cloud_outcome: { status: 'failed', reason: 'The agent session ended with an error.' }, cloud_cost_cents: 88 })!
    expect(v.reason).toBe('The agent session ended with an error.')
    expect(v.cost).toBe('$0.88')
  })
})
