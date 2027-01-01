import { beforeEach, describe, it, expect, vi } from 'vitest'
import { createHash } from 'crypto'
import { NextRequest } from 'next/server'

// Small in-memory table store.
type Row = Record<string, unknown>
const { db } = vi.hoisted(() => ({ db: {} as Record<string, Record<string, unknown>[]> }))

vi.mock('@/lib/vault', () => ({
  captureToVault: vi.fn(),
  queryVaultContext: async () => [
    { id: 'v1', type: 'decision', title: 'how we work', content: 'open', tags: [] },
    { id: 'v2', type: 'credential', title: 'a login', content: 'SECRET', tags: [] },
  ],
}))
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
  CONNECTOR_GRANTS, GROK_LOCAL_REDIRECT_URI, GROK_REDIRECT_URI, connectorForRedirects, getOAuthConfig, isRegistrableRedirectUri, signAccessToken,
} from '@/lib/oauth'
import { MCP_TOOLS, isToolAllowed } from '@/lib/mcp-tools'
import { POST as register } from '@/app/oauth/register/route'
import { GET as authorizePage, POST as authorize } from '@/app/oauth/authorize/route'
import { POST as token } from '@/app/oauth/token/route'
import { POST as mcp } from '@/app/api/mcp-liaison/route'

const READS = MCP_TOOLS.filter(t => t.scope === 'read').map(t => t.name).sort()
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const VERIFIER = 'v'.repeat(50)
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')

const registerWith = (redirect_uris: string[]) =>
  register(new NextRequest(`${ISSUER}/oauth/register`, { method: 'POST', body: JSON.stringify({ redirect_uris }) }))
const tokenWith = (fields: Record<string, string>) =>
  token(new NextRequest(`${ISSUER}/oauth/token`, { method: 'POST', body: new URLSearchParams(fields).toString() }))
const authParams = (client_id: string, redirect_uri = GROK_REDIRECT_URI) => ({
  response_type: 'code', client_id, redirect_uri, scope: 'liaison sync grok offline_access',
  state: 's', code_challenge: CHALLENGE, code_challenge_method: 'S256', resource: RESOURCE,
})
async function call(bearer: string, method: string, params?: object) {
  const res = await mcp(new NextRequest(RESOURCE, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }))
  return { status: res.status, body: await res.json() }
}
const grokToken = () => signAccessToken(getOAuthConfig(), CONNECTOR_GRANTS.grok).token

async function signIn(redirect_uri = GROK_REDIRECT_URI) {
  const { client_id } = await (await registerWith([redirect_uri])).json()
  const form = new FormData()
  for (const [k, v] of Object.entries({ ...authParams(client_id, redirect_uri), passcode: PASS })) form.set(k, v)
  const res = await authorize(new NextRequest(`${ISSUER}/oauth/authorize`, { method: 'POST', body: form }))
  // A page that navigates by itself, not a form redirect (form-action would block it).
  expect(res.status).toBe(200)
  const next = new URL((await res.text()).match(/http-equiv="refresh" content="0;url=([^"]+)"/)![1].replace(/&amp;/g, '&'))
  expect(next.origin + next.pathname).toBe(redirect_uri)
  expect([next.searchParams.get('state'), next.searchParams.get('iss')]).toEqual(['s', ISSUER])
  const code = next.searchParams.get('code')!
  const tokens = await (await tokenWith({
    grant_type: 'authorization_code', code, client_id, redirect_uri, code_verifier: VERIFIER,
  })).json()
  return { client_id, code, tokens }
}

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k]
  db.projects = ['p1', 'p2'].map(id => ({ id, name: `name-${id}` }))
  db.mc_requests = [{ id: 'r1', project_id: 'p1', title: 't', status: 'completed', result_summary: 'what shipped' }]
})

describe('registration', () => {
  it('accepts only the two exact Grok callbacks', () => {
    const cfg = getOAuthConfig()
    for (const uri of [GROK_REDIRECT_URI, GROK_LOCAL_REDIRECT_URI]) expect(isRegistrableRedirectUri(uri, cfg)).toBe(true)
    for (const uri of [
      `${GROK_REDIRECT_URI}/`, `${GROK_REDIRECT_URI}?a=1`, GROK_REDIRECT_URI.replace('www.', ''),
      GROK_REDIRECT_URI.replace('https', 'http'), 'http://localhost:8788/callback', 'http://localhost:8787/callback/x', 'http://127.0.0.1:8787/callback', 'https://www.cursor.com.evil.com/agents/mcp/oauth/callback',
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
    expect(page.headers.get('content-security-policy')).toContain('https://www.cursor.com https://cursor.com http://localhost:8787;')
  })

  it('gives the localhost callback the same read-only grant', async () => {
    const { tokens } = await signIn(GROK_LOCAL_REDIRECT_URI)
    expect(tokens.scope).toBe('grok')
  })

  it('issues only the grok grant, on sign-in and on refresh, whatever scope is asked for', async () => {
    const { client_id, tokens } = await signIn()
    expect(tokens.scope).toBe('grok')
    const refreshed = await (await tokenWith({
      grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id, scope: 'liaison',
    })).json()
    expect(refreshed.scope).toBe('grok')
    const { body } = await call(refreshed.access_token, 'tools/list')
    expect(body.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(READS)
  })

  it('stores nothing that pre-grok code could match and turn into a liaison token', async () => {
    const { code, tokens } = await signIn()
    expect(db.oauth_clients[0].redirect_uris).not.toContain(GROK_REDIRECT_URI)
    // Pre-grok code looks up sha256 hex of whatever it is sent, so a marked value is out of reach.
    expect(db.oauth_auth_codes[0].code).toBe(`grok:${sha256(`grok-v1:${code}`)}`)
    expect(db.oauth_refresh_tokens[0].token_hash).toBe(`grok:${sha256(`grok-v1:${tokens.refresh_token}`)}`)
  })

  it('keeps an unmarked sign-in working and marks it on the next refresh', async () => {
    const { client_id, tokens } = await signIn()
    const marked = db.oauth_refresh_tokens[0].token_hash as string
    db.oauth_refresh_tokens[0].token_hash = marked.slice('grok:'.length)
    const refresh = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id }
    expect((await tokenWith(refresh)).status).toBe(200)
    expect(db.oauth_refresh_tokens[0].token_hash).toBe(marked)
    expect((await tokenWith(refresh)).status).toBe(200)
  })

  it('stops refreshing once Grok refresh tokens are revoked', async () => {
    const { client_id, tokens } = await signIn()
    expect(db.oauth_refresh_tokens[0].scope).toBe('grok')
    db.oauth_refresh_tokens[0].revoked_at = '2026-01-01T00:00:00Z'
    expect((await tokenWith({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id })).status).toBe(400)
  })
})

describe('tool access', () => {
  it('refuses every tool that writes or returns credentials, and changes nothing', async () => {
    const others = MCP_TOOLS.filter(t => t.scope !== 'read').map(t => t.name)
    expect(others).toEqual(expect.arrayContaining(['mc_submit_request', 'mc_write_vault', 'mc_get_credential', 'mc_update_project_status']))
    const before = JSON.stringify([db.mc_requests, db.projects])
    for (const name of others) {
      expect(isToolAllowed(name, 'grok')).toBe(false)
      expect((await call(grokToken(), 'tools/call', { name, arguments: {} })).status).toBe(403)
    }
    expect(JSON.stringify([db.mc_requests, db.projects])).toBe(before)
  })

  it('reads every project, full results and vault knowledge, but never a credential entry', async () => {
    const read = async (name: string, args: object = {}) =>
      (await call(grokToken(), 'tools/call', { name, arguments: args })).body.result.content[0].text
    const projects = await read('mc_list_projects')
    for (const id of ['p1', 'p2']) expect(projects).toContain(id)
    expect(await read('mc_get_result', { request_id: 'r1' })).toContain('what shipped')
    const vault = await read('mc_get_vault_context', { query: 'x' })
    expect(vault).toContain('how we work')
    expect(vault).not.toContain('SECRET')
  })

  it('leaves the ChatGPT connector on its own tools', async () => {
    const { body } = await call(signAccessToken(getOAuthConfig()).token, 'tools/list')
    expect(body.result.tools).toHaveLength(17)
  })
})
