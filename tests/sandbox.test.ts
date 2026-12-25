import { createCipheriv } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createAdminSupabaseClient } from '@/lib/supabase'
import { assertSandboxUrl, isLoopbackUrl } from '../scripts/lib/sandbox-guard.mjs'
import {
  canDecrypt, childEnv, chooseEncryptionKey, envFileText, firewallRuleProblem, firewallStateProblem, placeProblem, planProjectImport,
  projectImportSql, readProjectList, readSettings, sandboxSettings, settingsProblem,
} from '../scripts/lib/sandbox.mjs'

const KEY = 'ab'.repeat(32)
const OTHER_KEY = 'cd'.repeat(32)
const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`

describe('loopback guard', () => {
  it.each(['http://127.0.0.1:44321', 'http://localhost:44321', 'http://[::1]:44321', 'https://127.0.0.1'])('accepts %s', (url) => {
    expect(isLoopbackUrl(url)).toBe(true)
    expect(() => assertSandboxUrl('1', url)).not.toThrow()
  })
  it.each([
    'https://fake-project.supabase.co', 'http://127.0.0.1.evil.com', 'http://localhost.evil.com', 'http://127.0.0.1@evil.com',
    'http://127.0.0.1:44321@evil.com', 'http://user@127.0.0.1', 'http://evil.com#127.0.0.1', 'http://192.168.1.5:44321', 'http://0.0.0.0:44321',
    'ftp://127.0.0.1', '127.0.0.1:44321', '', undefined,
  ])('refuses %s', (url) => {
    expect(() => assertSandboxUrl('1', url)).toThrow('Refusing to run')
  })
  it('does nothing without the flag', () => {
    for (const flag of [undefined, '', '0']) expect(() => assertSandboxUrl(flag, 'https://fake-project.supabase.co')).not.toThrow()
  })
  it('stops the admin client too', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fake-project.supabase.co')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fake')
    try {
      expect(() => createAdminSupabaseClient()).not.toThrow()
      vi.stubEnv('MC_SANDBOX', '1')
      expect(() => createAdminSupabaseClient()).toThrow('Refusing to run')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('where it may run', () => {
  const ok = { cwd: 'C:\\x\\mc-sandbox', top: 'C:/x/mc-sandbox', gitDir: 'C:/x/personal-os/.git/worktrees/mc-sandbox', commonDir: 'C:/x/personal-os/.git' }
  it('accepts only the top of a separate worktree named mc-sandbox', () => {
    expect(placeProblem(ok)).toBeNull()
    expect(placeProblem({ ...ok, cwd: 'C:/x/personal-os', top: 'C:/x/personal-os' })).toMatch(/top of the mc-sandbox/)
    expect(placeProblem({ ...ok, cwd: 'C:/x/repo/mc-sandbox', top: 'C:/x/repo' })).toMatch(/top of the mc-sandbox/)
    expect(placeProblem({ ...ok, gitDir: 'C:/x/mc-sandbox/.git', commonDir: 'C:/x/mc-sandbox/.git' })).toMatch(/full checkout/)
  })
})

const RULE = `
Rule Name:                            MC-Sandbox-Block
----------------------------------------------------------------------
Enabled:                              Yes
Direction:                            In
Profiles:                             Domain,Private,Public
Grouping:
LocalIP:                              Any
RemoteIP:                             Any
Protocol:                             TCP
LocalPort:                            44320-44339
RemotePort:                           Any
Edge traversal:                       No
Action:                               Block
Ok.
`
describe('firewall output', () => {
  it('accepts the real rule, with Windows line ends, split ranges, or beside a useless one', () => {
    expect(firewallRuleProblem(RULE)).toBeNull()
    expect(firewallRuleProblem(RULE.replace(/\n/g, '\r\n'))).toBeNull()
    expect(firewallRuleProblem(RULE.replace('44320-44339', '80,44320-44330,44331-45000'))).toBeNull()
    expect(firewallRuleProblem(RULE.replace('Yes', 'No') + RULE)).toBeNull()
  })
  it.each([
    ['missing', '\nNo rules match the specified criteria.\n', 'missing'],
    ['empty', '', 'missing'],
    ['disabled', RULE.replace('Yes', 'No'), 'disabled'],
    ['allow', RULE.replace('Block\nOk', 'Allow\nOk'), 'does not block'],
    ['outbound', RULE.replace('In\n', 'Out\n'), 'inbound'],
    ['one profile', RULE.replace('Domain,Private,Public', 'Private'), 'every network profile'],
    ['wrong ports', RULE.replace('44320-44339', '44320-44329'), 'does not cover TCP ports'],
    ['no ports', RULE.replace('44320-44339', ''), 'does not cover TCP ports'],
    ['UDP', RULE.replace('TCP', 'UDP'), 'does not cover TCP ports'],
    ['some addresses', RULE.replace('RemoteIP:                             Any', 'RemoteIP:                             LocalSubnet'), 'some addresses'],
  ])('refuses: %s', (_name, output, reason) => {
    expect(firewallRuleProblem(output)).toContain(reason)
  })
  it('needs the firewall itself to be on', () => {
    const state = (a: string, b: string, c: string) => [a, b, c].map(s => `X Profile Settings: \n---\nState                                 ${s}\n`).join('\n')
    expect(firewallStateProblem(state('ON', 'ON', 'ON'))).toBeNull()
    expect(firewallStateProblem(state('ON', 'OFF', 'ON'))).toMatch(/not on/)
    expect(firewallStateProblem('')).toMatch(/not on/)
  })
})

describe('env', () => {
  it('passes only system names to child processes', () => {
    const env = childEnv({ Path: 'p', SystemRoot: 's', TEMP: 't', OPENAI_API_KEY: 'fake', SUPABASE_ACCESS_TOKEN: 'fake', NODE_OPTIONS: 'fake', MC_SANDBOX: 'fake' })
    expect(Object.keys(env).sort()).toEqual(['DO_NOT_TRACK', 'NEXT_TELEMETRY_DISABLED', 'Path', 'SystemRoot', 'TEMP'])
  })

  const settings = sandboxSettings({ url: 'http://127.0.0.1:44321', anonKey: 'fake-anon', serverKey: 'fake-server', encryptionKey: KEY, ownerId: ID(1) })
  it('holds only what the app needs, and reads back the same', () => {
    expect(Object.keys(settings)).toEqual([
      'MC_SANDBOX', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'CREDENTIAL_ENCRYPTION_KEY', 'MC_OWNER_USER_ID',
    ])
    expect(readSettings(envFileText(settings))).toEqual(settings)
    expect(settingsProblem(settings)).toBeNull()
  })
  it('refuses to start with another URL, no flag, a damaged key or a missing owner', () => {
    expect(settingsProblem({ ...settings, NEXT_PUBLIC_SUPABASE_URL: 'https://fake-project.supabase.co' })).toMatch(/not on this PC/)
    expect(settingsProblem({ ...settings, MC_SANDBOX: '' })).toMatch(/MC_SANDBOX/)
    expect(settingsProblem({ ...settings, CREDENTIAL_ENCRYPTION_KEY: 'abc' })).toMatch(/encryption key/)
    expect(settingsProblem({ ...settings, MC_OWNER_USER_ID: '' })).toMatch(/not complete/)
  })

  const never = () => { throw new Error('made a new key') }
  it('never replaces an existing encryption key', () => {
    expect(chooseEncryptionKey(envFileText(settings), 0, never)).toBe(KEY)
    expect(chooseEncryptionKey(envFileText(settings), 5, never)).toBe(KEY)
    expect(chooseEncryptionKey(`MC_SANDBOX=1\r\nCREDENTIAL_ENCRYPTION_KEY=${KEY}\r\n`, 5, never)).toBe(KEY)
  })
  it('makes one only when nothing is stored', () => {
    expect(chooseEncryptionKey(null, 0, () => OTHER_KEY)).toBe(OTHER_KEY)
    expect(() => chooseEncryptionKey(null, 3, never)).toThrow('already holds 3 stored keys')
    expect(() => chooseEncryptionKey('MC_SANDBOX=1\n', 3, never)).toThrow('already holds 3 stored keys')
  })
  it('refuses an env file that is not the sandbox one, and never repeats its content', () => {
    const attempt = () => chooseEncryptionKey(`OTHER=made-up-value\nCREDENTIAL_ENCRYPTION_KEY=${KEY}\n`, 0, never)
    expect(attempt).toThrow('not a sandbox env file')
    expect(attempt).not.toThrow(/made-up-value|abab/)
  })
  it('can tell whether a key reads a stored value', () => {
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(KEY, 'hex'), Buffer.alloc(12, 1))
    const body = Buffer.concat([cipher.update('made up'), cipher.final()])
    const stored = Buffer.alloc(12, 1).toString('hex') + cipher.getAuthTag().toString('hex') + body.toString('hex')
    expect(canDecrypt(stored, KEY)).toBe(true)
    expect(canDecrypt(stored, OTHER_KEY)).toBe(false)
  })
})

describe('project import', () => {
  const project = (n: number, extra = {}) => ({ id: ID(n), name: `Fixture ${n}`, slug: `fixture-${n}`, tier: 2, protected: false, stage: 'idea', ...extra })
  it('keeps only the known fields and refuses a bad list', () => {
    expect(readProjectList(JSON.stringify([project(1, { notes: 'dropped' })]))).toEqual([project(1)])
    for (const bad of ['', '{}', '[]', JSON.stringify([project(1, { tier: 9 })]), JSON.stringify([project(1, { id: 'x' })]), JSON.stringify([project(1), project(1, { slug: 'b' })]), JSON.stringify([project(1), project(2, { slug: 'fixture-1' })])]) {
      expect(() => readProjectList(bad)).toThrow()
    }
  })
  it('replaces rows that are not in the list, and changes nothing the second time', () => {
    const list = [project(1), project(2)]
    const seeded = project(9, { slug: 'fixture-1' })
    expect(planProjectImport(list, [seeded], [])).toEqual({ blocked: [], remove: [ID(9)], write: list })
    expect(planProjectImport(list, list, [ID(1)])).toEqual({ blocked: [], remove: [], write: [] })
    expect(planProjectImport(list, [project(1, { name: 'Old' }), project(2)], []).write).toEqual([project(1)])
  })
  it('names a project that stored keys point at instead of deleting it', () => {
    expect(planProjectImport([project(1)], [project(9)], [ID(9)]).blocked).toEqual([project(9)])
  })
  it('escapes text and runs as one transaction', () => {
    const sql = projectImportSql({ remove: [ID(9)], write: [project(1, { name: "O'Fixture'; DROP TABLE x; --" })] })
    expect(sql).toContain("O''Fixture''; DROP TABLE x; --")
    expect(sql.startsWith('BEGIN;')).toBe(true)
    expect(sql.trimEnd().endsWith('COMMIT;')).toBe(true)
  })
})
