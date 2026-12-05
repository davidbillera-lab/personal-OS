import { describe, expect, it } from 'vitest'
import { cloudCardView, fixRoundNote, CONSOLE_SESSIONS_URL } from '@/lib/cloud-card'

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

  it('a checked file shown as text is not counted as not reviewed', () => {
    const v = cloudCardView({ ...base, status: 'awaiting_approval', cloud_session_id: 'sesn_abc', cloud_qc: { verdict: 'SHIP', binaries: [{ path: 'a.png' }, { path: 'b.png', as_text: true }] } })!
    expect(v.binaryLine).toBe('1 binary file not reviewed; the complete list is in the PR description')
    const only = cloudCardView({ ...base, status: 'awaiting_approval', cloud_session_id: 'sesn_abc', cloud_qc: { verdict: 'SHIP', binaries: [{ path: 'b.png', as_text: true }] } })!
    expect(only.binaryLine).toBeNull()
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

  it('blocked: the asset read failure text reaches the card unchanged', () => {
    const reason = "File public/logo.png could not be read from GitHub (the file may be missing at the head of the branch, or the pipeline's GitHub access may not cover it). Check both, then start a new request."
    expect(cloudCardView({ ...base, status: 'blocked', cloud_outcome: { status: 'blocked', reason } })!.reason).toBe(reason)
  })

  it('failed: the reason and the cost are both shown', () => {
    const v = cloudCardView({ ...base, status: 'failed', cloud_outcome: { status: 'failed', reason: 'The agent session ended with an error.' }, cloud_cost_cents: 88 })!
    expect(v.reason).toBe('The agent session ended with an error.')
    expect(v.cost).toBe('$0.88')
  })
})

describe('fixRoundNote (outcome of Send fixes back, from the child alone)', () => {
  const fix = { fix_of_request_id: 'p1' }
  it('is null for a request that is not a fix round', () => {
    expect(fixRoundNote({ status: 'submitted' })).toBeNull()
  })
  it('created but not started: tells the owner to approve it', () => {
    expect(fixRoundNote({ ...fix, status: 'submitted' })).toMatch(/not started.*Approve/)
  })
  it('started: session saved', () => {
    expect(fixRoundNote({ ...fix, ...base, status: 'in_progress', cloud_session_id: 's1' })).toBe('Fix round started.')
  })
  it('start pending: claim saved, no session, no outcome', () => {
    expect(fixRoundNote({ ...fix, ...base, status: 'in_progress' })).toMatch(/pending confirmation/)
  })
  it('start failed: shows the reason and that a new request is needed', () => {
    const n = fixRoundNote({ ...fix, ...base, status: 'blocked', cloud_outcome: { reason: 'no approved repo' } })
    expect(n).toMatch(/did not start: no approved repo/)
    expect(n).toMatch(/close this request on the Queue page, then start a new request from the task/)
  })
})
