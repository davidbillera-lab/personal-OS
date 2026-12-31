import { NextRequest, NextResponse } from 'next/server'
import { getOAuthConfig, getOAuthClient, insertAuthCode, safeEqual, checkRateLimit, rateKey, grantForClientScope, KNOWN_REQUEST_SCOPES, type OAuthConfig, type OAuthClient, type OAuthTokenScope } from '@/lib/oauth'
import { createAdminSupabaseClient } from '@/lib/supabase'

function clientIp(req: NextRequest): string {
  return req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
}

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Authorization endpoint (OAuth 2.1 auth-code + PKCE).
//   GET  → validate params, render the consent screen (with operator passcode field).
//   POST → verify the operator passcode, then mint a single-use code and redirect.
// The passcode is the resource-owner gate: without it, ANY caller who reaches this
// public endpoint could mint a liaison token (the auth code is otherwise scrapeable
// off the redirect). PKCE S256 is mandatory; the RFC 8707 `resource` (if sent) must
// match our MCP resource; redirect_uri is validated EXACTLY against the registered client.

// Deny framing — an approval page must not be clickjackable. form-action allows
// 'self' (the POST) AND the connector hosts, because approval 302-redirects the
// auth code back to the connector's callback; a bare 'self' silently blocks that
// cross-origin redirect (the browser spins and the flow dies). The check covers every
// hop: www.cursor.com 308s to cursor.com, so both are listed.
const SECURITY_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com https://claude.ai https://claude.com https://www.cursor.com https://cursor.com http://localhost:8787; frame-ancestors 'none'",
}

// Consent-screen wording per connector grant.
const CONSENT_COPY: Record<OAuthTokenScope, { title: string; can: string[] }> = {
  liaison: {
    title: 'Authorize ChatGPT liaison',
    can: [
      "Read Mission Control status (recent requests, what's stalled, results)",
      'Submit requests into the queue for a worker to pick up',
    ],
  },
  sync: {
    title: 'Authorize Claude (Mission Control sync)',
    can: [
      'Read Mission Control (projects, tasks, queue, vault knowledge)',
      'Claim and complete tasks, and update project status',
    ],
  },
  grok: {
    title: 'Authorize Grok Bot (read-only)',
    can: [
      'Read Mission Control: every project, task, request and result, plus vault knowledge and skills',
      'Read only. It cannot change anything',
      'The sign-in returns to cursor.com or to the computer this browser runs on. Approve only if you just started this from Grok',
    ],
  },
}

interface AuthParams {
  response_type: string
  client_id: string
  redirect_uri: string
  scope: string
  state: string
  code_challenge: string
  code_challenge_method: string
  resource: string
}

function readParams(sp: URLSearchParams): AuthParams {
  return {
    response_type: sp.get('response_type') ?? '',
    client_id: sp.get('client_id') ?? '',
    redirect_uri: sp.get('redirect_uri') ?? '',
    scope: sp.get('scope') ?? '',
    state: sp.get('state') ?? '',
    code_challenge: sp.get('code_challenge') ?? '',
    code_challenge_method: sp.get('code_challenge_method') ?? '',
    resource: sp.get('resource') ?? '',
  }
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// A fatal error that must NOT be sent to the (untrusted) redirect_uri.
function fatalPage(message: string): NextResponse {
  return new NextResponse(
    `<!doctype html><html><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">
     <h1 style="font-size:1.1rem">Authorization error</h1><p>${esc(message)}</p></body></html>`,
    { status: 400, headers: SECURITY_HEADERS }
  )
}

// Grok's callback forwards through hosts we don't control, and form-action blocks a form
// redirect silently at the first unlisted one. A page that navigates on its own is not a
// form redirect, so the rule doesn't apply; the link covers a browser that ignores refresh.
function approvedPage(callbackUrl: string): NextResponse {
  const href = esc(callbackUrl)
  return new NextResponse(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
     <meta http-equiv="refresh" content="0;url=${href}"><title>Approved</title></head>
     <body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">
     <h1 style="font-size:1.1rem">Approved</h1><p>Returning to Grok. If nothing happens, <a href="${href}">continue to Grok</a>.</p></body></html>`,
    { status: 200, headers: { ...SECURITY_HEADERS, 'Referrer-Policy': 'no-referrer' } }
  )
}

// A recoverable error → redirect back to the client with OAuth error params.
// `iss` (RFC 9207) rides on EVERY authorization response, success or error —
// strict clients (ChatGPT's connector) abort a response that omits it.
function redirectError(redirectUri: string, state: string, error: string, description: string, issuer: string): NextResponse {
  const u = new URL(redirectUri)
  u.searchParams.set('error', error)
  u.searchParams.set('error_description', description)
  if (state) u.searchParams.set('state', state)
  u.searchParams.set('iss', issuer)
  return NextResponse.redirect(u.toString(), { status: 302 })
}

// Render the consent screen. All OAuth params ride through as hidden fields so
// the POST approval carries exactly what was validated. `errorMsg` shows a failed
// passcode attempt inline.
function renderConsent(p: AuthParams, cfg: OAuthConfig, clientScope: OAuthTokenScope, status = 200, errorMsg = ''): NextResponse {
  const copy = CONSENT_COPY[clientScope]
  const hidden = (['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'resource'] as const)
    .map(k => `<input type="hidden" name="${k}" value="${esc(p[k])}">`)
    .join('\n')
  const errorBlock = errorMsg
    ? `<p style="color:#b00020;margin:.5rem 0">${esc(errorMsg)}</p>`
    : ''
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(copy.title)}</title></head>
<body style="font-family:system-ui;max-width:34rem;margin:3rem auto;padding:0 1.25rem;color:#1a1a1a">
  <h1 style="font-size:1.25rem;margin-bottom:.25rem">${esc(copy.title)}</h1>
  <p style="color:#555;margin-top:0">Mission Control · ${esc(cfg.issuer)}</p>
  <div style="border:1px solid #e2e2e2;border-radius:10px;padding:1rem 1.25rem;margin:1.25rem 0;background:#fafafa">
    <p style="margin:.25rem 0"><strong>This connection can:</strong></p>
    <ul style="margin:.5rem 0 .25rem;padding-left:1.1rem;line-height:1.6">
      ${copy.can.map(line => `<li>${esc(line)}</li>`).join('\n      ')}
    </ul>
    <p style="margin:.75rem 0 .25rem;color:#777"><strong>It cannot:</strong> run code, deploy, read credentials, or spend money.</p>
  </div>
  <form method="POST" action="/oauth/authorize">
    ${hidden}
    <label style="display:block;margin:.25rem 0 .5rem;color:#333">Operator passcode
      <input type="password" name="passcode" autocomplete="off" required
        style="display:block;width:100%;max-width:20rem;margin-top:.35rem;padding:.55rem .6rem;border:1px solid #ccc;border-radius:8px;font-size:1rem">
    </label>
    ${errorBlock}
    <button type="submit" style="background:#111;color:#fff;border:0;border-radius:8px;padding:.7rem 1.4rem;font-size:1rem;cursor:pointer;margin-top:.5rem">Authorize</button>
  </form>
</body></html>`
  return new NextResponse(html, { status, headers: SECURITY_HEADERS })
}

// Validate hard preconditions (client + redirect) that gate everything else.
async function validateClientAndRedirect(
  p: AuthParams
): Promise<{ ok: true; client: OAuthClient } | { ok: false; page: NextResponse }> {
  if (!p.client_id) return { ok: false, page: fatalPage('missing client_id') }
  const client = await getOAuthClient(p.client_id)
  if (!client) return { ok: false, page: fatalPage('unknown client_id') }
  if (!p.redirect_uri) return { ok: false, page: fatalPage('missing redirect_uri') }
  // Exact match against a registered redirect_uri — no prefix/substring leeway.
  if (!client.redirect_uris.includes(p.redirect_uri)) {
    return { ok: false, page: fatalPage('redirect_uri does not match the registered client') }
  }
  return { ok: true, client }
}

// Validate the remaining OAuth params. Failures here are safe to redirect back.
function validateRequest(p: AuthParams, cfg: OAuthConfig, clientScope: OAuthTokenScope): NextResponse | null {
  if (p.response_type !== 'code') return redirectError(p.redirect_uri, p.state, 'unsupported_response_type', 'only response_type=code is supported', cfg.issuer)
  if (!p.code_challenge) return redirectError(p.redirect_uri, p.state, 'invalid_request', 'code_challenge is required (PKCE)', cfg.issuer)
  if (p.code_challenge_method !== 'S256') return redirectError(p.redirect_uri, p.state, 'invalid_request', 'code_challenge_method must be S256', cfg.issuer)
  // Always validate scope — an empty/omitted scope defaults to the client's own
  // rather than skipping the check (H4: a falsy scope must not bypass validation).
  // Unknown scopes are rejected. Known ones are tolerated because MCP clients
  // request every advertised scope; the token still carries ONLY clientScope.
  const requestedScopes = new Set((p.scope || clientScope).trim().split(/\s+/).filter(Boolean))
  if ([...requestedScopes].some(scope => !KNOWN_REQUEST_SCOPES.has(scope))) {
    return redirectError(p.redirect_uri, p.state, 'invalid_scope', `this client's scopes are ${clientScope} and offline_access`, cfg.issuer)
  }
  if (p.resource && p.resource !== cfg.resource) return redirectError(p.redirect_uri, p.state, 'invalid_target', 'resource does not match this MCP server', cfg.issuer)
  return null
}

export async function GET(req: NextRequest) {
  const cfg = getOAuthConfig()
  // Fail closed: no operator passcode configured → approval is impossible.
  if (!cfg.consentPasscode) return fatalPage('Operator approval is not configured (OAUTH_CONSENT_PASSCODE unset).')

  const p = readParams(req.nextUrl.searchParams)
  const gate = await validateClientAndRedirect(p)
  if (!gate.ok) return gate.page
  const clientScope = grantForClientScope(gate.client.scope).scope
  const paramErr = validateRequest(p, cfg, clientScope)
  if (paramErr) return paramErr

  return renderConsent(p, cfg, clientScope)
}

export async function POST(req: NextRequest) {
  const cfg = getOAuthConfig()
  if (!cfg.consentPasscode) return fatalPage('Operator approval is not configured (OAUTH_CONSENT_PASSCODE unset).')

  // Throttle the approval endpoint — defense in depth on top of the passcode
  // entropy floor (which is what actually makes guessing infeasible). 20/min/IP
  // stops runaway grinding while never impeding a real operator.
  if (!(await checkRateLimit(rateKey('authorize', clientIp(req)), 20, 60))) {
    return fatalPage('Too many attempts. Wait a minute and try again.')
  }

  const form = await req.formData()
  const sp = new URLSearchParams()
  for (const [k, v] of form.entries()) sp.set(k, typeof v === 'string' ? v : '')
  const p = readParams(sp)
  const passcode = sp.get('passcode') ?? ''

  const gate = await validateClientAndRedirect(p)
  if (!gate.ok) return gate.page
  const clientScope = grantForClientScope(gate.client.scope).scope
  const paramErr = validateRequest(p, cfg, clientScope)
  if (paramErr) return paramErr

  // Operator gate — the resource-owner proof. Wrong/missing passcode re-renders
  // the consent screen with an error and mints nothing. Failed attempts are
  // audited so brute-force pressure on the approval endpoint is visible.
  if (!passcode || !safeEqual(passcode, cfg.consentPasscode)) {
    try {
      await createAdminSupabaseClient().from('mcp_audit_log').insert({
        actor: 'oauth-authorize', tool: 'consent_passcode', ok: false,
        error: `failed passcode attempt (client ${p.client_id})`,
      })
    } catch { /* audit is best-effort */ }
    return renderConsent(p, cfg, clientScope, 401, 'Incorrect passcode.')
  }

  // Approved: mint a short-lived, single-use code bound to this client, redirect,
  // PKCE challenge, and resource. /token re-checks all of it.
  const code = await insertAuthCode({
    client_id: p.client_id,
    redirect_uri: p.redirect_uri,
    code_challenge: p.code_challenge,
    resource: p.resource || cfg.resource,
    scope: clientScope,
  })

  const u = new URL(p.redirect_uri)
  u.searchParams.set('code', code)
  if (p.state) u.searchParams.set('state', p.state)
  u.searchParams.set('iss', cfg.issuer) // RFC 9207 — ChatGPT's connector requires it
  if (clientScope === 'grok') return approvedPage(u.toString())
  return NextResponse.redirect(u.toString(), { status: 302 })
}
