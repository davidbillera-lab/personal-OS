import { beforeEach, describe, it, expect, vi } from 'vitest'
import { createHash } from 'crypto'
import { NextRequest } from 'next/server'

// Small in-memory table store. select() returns only the columns asked for, so a
// handler that selects a withheld column fails the leak test.
type Row = Record<string, unknown>
const { db } = vi.hoisted(() => ({ db: {} as Record<string, Record<string, unknown>[]> }))

vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    const rows = (db[table] ??= [])
    const filters: ((r: Row) => boolean)[] = []
    let cols: string[] | null = null
    let patch: Row | null = null
    let inserted: Row | null = null
    let max = Infinity
    const run = () => {
      if (inserted) return [inserted]
      const hit = rows.filter(r => filters.every(f => f(r))).slice(0, max)
      if (patch) hit.forEach(r => Object.assign(r, patch))
      return hit.map(r => (cols ? Object.fromEntries(cols.map(c => [c, r[c] ?? null])) : r))
    }
    const where = (f: (r: Row) => boolean) => { filters.push(f); return q }
    const q = {
      select: (c: string) => { cols = c.split(',').map(s => s.trim()); return q },
      insert: (r: Row) => { inserted = { issued_at: new Date().toISOString(), ...r }; rows.push(inserted); return q },
      update: (r: Row) => { patch = r; return q },
      delete: () => ({ lt: async () => ({ error: null }) }),
      eq: (c: string, v: unknown) => where(r => r[c] === v),
      in: (c: string, v: unknown[]) => where(r => v.includes(r[c])),
      is: (c: string, v: unknown) => where(r => (r[c] ?? null) === v),
      gt: (c: string, v: string) => where(r => String(r[c]) > v),
      not: () => q,
      order: () => q,
      limit: (n: number) => { max = n; return q },
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      single: async () => ({ data: run()[0] ?? null, error: null }),
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: run(), error: null }).then(ok),
    }
    return q
  }
  return { createAdminSupabaseClient: () => ({ from, rpc: async () => ({ data: true, error: null }) }) }
})

const ISSUER = 'https://mc.example.test'
const RESOURCE = `${ISSUER}/api/mcp-liaison`
const PASS = 'p'.repeat(16)
process.env.OAUTH_ISSUER = ISSUER
process.env.MCP_RESOURCE_URL = RESOURCE
process.env.OAUTH_JWT_SECRET = 's'.repeat(32)
process.env.OAUTH_CONSENT_PASSCODE = PASS

import {
  CONNECTOR_GRANTS, GROK_REDIRECT_URI, connectorForRedirects, getOAuthConfig, isRegistrableRedirectUri, signAccessToken,
} from '@/lib/oauth'
import { GROK_TOOLS, MCP_TOOLS, isToolAllowed, toolsForScope } from '@/lib/mcp-tools'
import { GROK_PROJECT_IDS, GROK_REFUSAL } from '@/lib/grok-tools'
import { POST as register } from '@/app/oauth/register/route'
import { GET as authorizePage, POST as authorize } from '@/app/oauth/authorize/route'
import { POST as token } from '@/app/oauth/token/route'
import { POST as mcp } from '@/app/api/mcp-liaison/route'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const VERIFIER = 'v'.repeat(50)
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')

const registerWith = (redirect_uris: string[]) =>
  register(new NextRequest(`${ISSUER}/oauth/register`, { method: 'POST', body: JSON.stringify({ redirect_uris }) }))
const tokenWith = (fields: Record<string, string>) =>
  token(new NextRequest(`${ISSUER}/oauth/token`, { method: 'POST', body: new URLSearchParams(fields).toString() }))
const authParams = (client_id: string) => ({
  response_type: 'code', client_id, redirect_uri: GROK_REDIRECT_URI, scope: 'liaison sync grok offline_access',
  state: 's', code_challenge: CHALLENGE, code_challenge_method: 'S256', resource: RESOURCE,
})
async function call(bearer: string, method: string, params?: object) {
  const res = await mcp(new NextRequest(RESOURCE, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }))
  return { status: res.status, body: await res.json() }
}
const grokToken = () => signAccessToken(getOAuthConfig(), CONNECTOR_GRANTS.grok).token

async function signIn() {
  const { client_id } = await (await registerWith([GROK_REDIRECT_URI])).json()
  const form = new FormData()
  for (const [k, v] of Object.entries({ ...authParams(client_id), passcode: PASS })) form.set(k, v)
  const res = await authorize(new NextRequest(`${ISSUER}/oauth/authorize`, { method: 'POST', body: form }))
  const code = new URL(res.headers.get('location')!).searchParams.get('code')!
  const tokens = await (await tokenWith({
    grant_type: 'authorization_code', code, client_id, redirect_uri: GROK_REDIRECT_URI, code_verifier: VERIFIER,
  })).json()
  return { client_id, code, tokens }
}

const OPEN = GROK_PROJECT_IDS[0]
const HIDDEN = '00000000-0000-4000-8000-000000000001'
const request = (id: string, project_id: string | null) => ({
  id, project_id, title: `title-${id}`, status: 'awaiting_approval', priority: 'high', assigned_to: 'claude', phase: 'planned',
  approval_required: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', completed_at: null,
  request_text: 'SECRET', plan: 'SECRET', plan_by: 'SECRET', latest_progress: 'SECRET', blocker: 'SECRET',
  result_summary: 'SECRET', artifact_refs: ['SECRET'], reviewed_sha: 'SECRET', approved_by: 'SECRET',
})

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k]
  db.projects = [OPEN, HIDDEN].map(id => ({
    id, name: `name-${id}`, stage: 'build', status: 'live', next_action: 'n', blockers: 'b', last_update: 'd',
    description: 'SECRET', repo_url: 'SECRET', lead_model: 'SECRET',
  }))
  db.mc_requests = [request('r-open', OPEN), request('r-hidden', HIDDEN), request('r-none', null)]
  db.tasks = [OPEN, HIDDEN].map(project_id => ({
    id: `t-${project_id}`, project_id, title: 't', status: 'todo', created_at: 'd', description: 'SECRET', generated_spec: 'SECRET',
  }))
})

describe('registration', () => {
  it('accepts only the exact Cursor callback', () => {
    const cfg = getOAuthConfig()
    expect(isRegistrableRedirectUri(GROK_REDIRECT_URI, cfg)).toBe(true)
    for (const uri of [
      `${GROK_REDIRECT_URI}/`, `${GROK_REDIRECT_URI}?a=1`, GROK_REDIRECT_URI.replace('www.', ''),
      GROK_REDIRECT_URI.replace('https', 'http'), 'http://localhost:8787/callback', 'https://www.cursor.com.evil.com/agents/mcp/oauth/callback',
    ]) expect(isRegistrableRedirectUri(uri, cfg)).toBe(false)
  })

  it('rejects sets that mix connectors', async () => {
    const claude = 'https://claude.ai/api/mcp/auth_callback'
    expect(connectorForRedirects([GROK_REDIRECT_URI])).toBe('grok')
    expect(connectorForRedirects([GROK_REDIRECT_URI, 'https://chatgpt.com/connector/oauth/x'])).toBeNull()
    expect((await registerWith([GROK_REDIRECT_URI, claude])).status).toBe(400)
    expect(db.oauth_clients ?? []).toHaveLength(0)
  })
})

describe('sign-in', () => {
  it('shows the read-only consent and lets the form return to Cursor', async () => {
    const { client_id } = await (await registerWith([GROK_REDIRECT_URI])).json()
    const page = await authorizePage(new NextRequest(`${ISSUER}/oauth/authorize?${new URLSearchParams(authParams(client_id))}`))
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('Authorize Grok Bot (read-only)')
    expect(page.headers.get('content-security-policy')).toContain('https://www.cursor.com')
  })

  it('issues only the grok grant, on sign-in and on refresh, whatever scope is asked for', async () => {
    const { client_id, tokens } = await signIn()
    expect(tokens.scope).toBe('grok')
    const refreshed = await (await tokenWith({
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id, scope: 'liaison',
    })).json()
    expect(refreshed.scope).toBe('grok')
    const { body } = await call(refreshed.access_token, 'tools/list')
    expect(body.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([...GROK_TOOLS].sort())
  })

  it('stores nothing that pre-grok code could match and turn into a liaison token', async () => {
    const { code, tokens } = await signIn()
    expect(db.oauth_clients[0].redirect_uris).not.toContain(GROK_REDIRECT_URI)
    expect(db.oauth_auth_codes[0].code).not.toBe(sha256(code))
    expect(db.oauth_refresh_tokens[0].token_hash).not.toBe(sha256(tokens.refresh_token))
  })

  it('stops refreshing once Grok refresh tokens are revoked', async () => {
    const { client_id, tokens } = await signIn()
    expect(db.oauth_refresh_tokens[0].scope).toBe('grok')
    db.oauth_refresh_tokens[0].revoked_at = '2026-01-01T00:00:00Z'
    expect((await tokenWith({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id })).status).toBe(400)
  })
})

describe('tool access', () => {
  it('allows exactly 14 read tools and refuses every other tool at the endpoint', async () => {
    expect(GROK_TOOLS.size).toBe(14)
    expect(toolsForScope('grok').every(t => t.scope === 'read')).toBe(true)
    const others = MCP_TOOLS.filter(t => !GROK_TOOLS.has(t.name)).map(t => t.name)
    expect(others).toEqual(expect.arrayContaining(['mc_submit_request', 'mc_get_vault_item', 'mc_get_credential', 'mc_get_skill']))
    const before = JSON.stringify(db.mc_requests)
    for (const name of others) {
      expect(isToolAllowed(name, 'grok')).toBe(false)
      expect((await call(grokToken(), 'tools/call', { name, arguments: {} })).status).toBe(403)
    }
    expect(JSON.stringify(db.mc_requests)).toBe(before)
  })

  it('never returns withheld fields or other projects, from any tool', async () => {
    for (const name of GROK_TOOLS) {
      const { body } = await call(grokToken(), 'tools/call', {
        name, arguments: { project_id: OPEN, request_id: 'r-open', workflow_id: 'r-open' },
      })
      const text = body.result.content[0].text
      expect(body.result.isError, name).toBeUndefined()
      for (const leak of ['SECRET', HIDDEN, 'r-hidden', 'r-none']) expect(text, name).not.toContain(leak)
      if (name !== 'mc_list_workers') expect(text, name).toMatch(new RegExp(`${OPEN}|r-open`))
    }
  })

  it('gives the same refusal for a hidden record and a missing one', async () => {
    for (const id of ['r-hidden', 'r-none', 'nope']) {
      const { body } = await call(grokToken(), 'tools/call', { name: 'mc_get_request', arguments: { request_id: id } })
      expect(body.result).toMatchObject({ isError: true, content: [{ text: `Error: ${GROK_REFUSAL}` }] })
    }
    for (const name of ['mc_get_project_summary', 'mc_get_pending_tasks']) {
      const { body } = await call(grokToken(), 'tools/call', { name, arguments: { project_id: HIDDEN } })
      expect(body.result.isError).toBe(true)
    }
  })

  it('leaves the ChatGPT connector on its own tools and full request reads', async () => {
    const liaison = signAccessToken(getOAuthConfig()).token
    const { body } = await call(liaison, 'tools/list')
    expect(body.result.tools).toHaveLength(17)
    const read = await call(liaison, 'tools/call', { name: 'mc_get_workflow_result', arguments: { workflow_id: 'r-hidden' } })
    expect(read.body.result.content[0].text).toContain('SECRET')
  })
})
