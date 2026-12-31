import { spawn } from 'node:child_process'
import { createCipheriv, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { createAdminSupabaseClient } from '@/lib/supabase'
import { publishSettings, readListFile, stopWorkdir } from '../scripts/sandbox.mjs'
import { assertSandboxStart, assertSandboxUrl, isLoopbackUrl } from '../scripts/lib/sandbox-guard.mjs'
import {
  SANDBOX, TESTED_CLI, appExitProblem, canDecrypt, childEnv, chooseEncryptionKey, cliVersion, dockerEndpointProblem, envFileText,
  firewallProblem, noDatabaseProblem, oldStackProblem,placeProblem, planProjectImport, projectImportSql, readProjectList, readSettings, sandboxSettings,
  settingsProblem, makeApiSecrets, signedBy, signsWith, withApiSecrets, IMPORTED_MARK, removalLines, stopOnFailure, API_URL, linkCountSql,
} from '../scripts/lib/sandbox.mjs'
import { lockName } from '../scripts/lib/sandbox-lock.mjs'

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
  it('refuses a sandbox started or built without the sandbox script', () => {
    expect(() => assertSandboxStart('1', undefined)).toThrow('npm run sandbox:start')
    expect(() => assertSandboxStart('1', '1')).not.toThrow()
    expect(() => assertSandboxStart(undefined, undefined)).not.toThrow()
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

describe('the sandbox\'s own API keys', () => {
  it('are new each time and set in the [auth] section, whatever the line endings', () => {
    const [one, two] = [makeApiSecrets(), makeApiSecrets()]
    for (const field of ['jwtSecret', 'publishableKey', 'secretKey'] as const) expect(one[field]).not.toBe(two[field])
    expect(one.signingKey).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', kid: expect.any(String), d: expect.any(String) })
    const config = readFileSync('sandbox/config.toml', 'utf8')
    for (const text of [config.replace(/\r\n/g, '\n'), config.replace(/\r?\n/g, '\r\n')]) {
      const auth = withApiSecrets(text, one).split(/^\[auth\]/m)[1].split(/^\[/m)[0]
      for (const value of [one.jwtSecret, one.publishableKey, one.secretKey, './signing_keys.json']) expect(auth).toContain(`"${value}"`)
    }
    expect(() => withApiSecrets('[api]\nport = 1\n', one)).toThrow('[auth]')
  })
  it('knows its own keys by the signing key they name', () => {
    const token = (header: object) => `${Buffer.from(JSON.stringify(header)).toString('base64url')}.made.up`
    expect(signedBy(token({ alg: 'ES256', kid: 'mine' }), 'mine')).toBe(true)
    for (const other of [token({ alg: 'HS256' }), token({ kid: 'other' }), 'sb_secret_made_up', '', undefined]) {
      expect(signedBy(other, 'mine')).toBe(false)
    }
  })
  it('accepts a running API only if it signs with this key and no other', () => {
    expect(signsWith({ keys: [{ kid: 'mine' }] }, 'mine')).toBe(true)
    for (const jwks of [null, {}, { keys: [] }, { keys: [{ kid: 'other' }] }, { keys: [{ kid: 'mine' }, { kid: 'other' }] }]) {
      expect(signsWith(jwks, 'mine')).toBe(false)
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

const rule = (extra = {}) => ({
  enabled: 'True', direction: 'Inbound', action: 'Block', profile: 'Any', protocol: 'TCP', localPort: ['44320-44339'], remotePort: ['Any'],
  localAddress: ['Any'], remoteAddress: ['Any'], program: 'Any', service: 'Any', interfaceType: 'Any', interfaceAlias: 'Any', ...extra,
})
const profiles = (off?: string) => ['Domain', 'Private', 'Public'].map((name) => ({ name, enabled: name === off ? 'False' : 'True' }))
const firewall = (rules: object[], off?: string) => JSON.stringify({ rules, profiles: profiles(off) })

describe('firewall settings', () => {
  it('accepts the rule, split ranges, named profiles, or a good rule beside a useless one', () => {
    expect(firewallProblem(firewall([rule()]))).toBeNull()
    expect(firewallProblem(firewall([rule({ profile: 'Domain, Private, Public' })]))).toBeNull()
    expect(firewallProblem(firewall([rule({ localPort: ['80', '44320-44330', '44331-45000'] })]))).toBeNull()
    expect(firewallProblem(firewall([rule({ enabled: 'False' }), rule()]))).toBeNull()
  })
  it.each([
    ['disabled', { enabled: 'False' }, 'disabled'],
    ['allow', { action: 'Allow' }, 'does not block'],
    ['outbound', { direction: 'Outbound' }, 'inbound'],
    ['one profile', { profile: 'Private' }, 'every network profile'],
    ['wrong ports', { localPort: ['44320-44329'] }, 'does not cover TCP ports'],
    ['no ports', { localPort: [] }, 'does not cover TCP ports'],
    ['UDP', { protocol: 'UDP' }, 'does not cover TCP ports'],
    ['some addresses', { remoteAddress: ['LocalSubnet'] }, 'some addresses'],
    ['one program', { program: 'C:\\made-up.exe' }, 'only one program'],
    ['one adapter type', { interfaceType: 'Wireless' }, 'only one program'],
    ['one adapter', { interfaceAlias: 'Wi-Fi' }, 'some network adapters'],
    ['a list of adapters', { interfaceAlias: ['Any'] }, 'some network adapters'],
    ['no adapter answer', { interfaceAlias: undefined }, 'some network adapters'],
  ])('refuses: %s', (_name, change, reason) => {
    expect(firewallProblem(firewall([rule(change)]))).toContain(reason)
  })
  it('fails closed: no rule, firewall off, or settings it cannot read', () => {
    expect(firewallProblem(firewall([]))).toContain('missing')
    expect(firewallProblem(firewall([rule()], 'Private'))).toMatch(/not on/)
    for (const bad of ['', 'Access is denied.', '{}', 'null']) expect(firewallProblem(bad)).toContain('could not be read')
  })
})

describe('Docker engine', () => {
  it.each(['npipe:////./pipe/docker_engine', 'npipe:////./pipe/dockerDesktopLinuxEngine\r\n', 'unix:///var/run/docker.sock', 'tcp://127.0.0.1:2375', 'tcp://localhost:2375', 'tcp://[::1]:2375'])('accepts %s', (endpoint) => {
    expect(dockerEndpointProblem(endpoint)).toBeNull()
  })
  it.each(['', undefined, 'ssh://someone@made-up-host', 'tcp://192.168.1.9:2375', 'tcp://0.0.0.0:2375', 'tcp://127.0.0.1.made-up.test:2375', 'tcp://127.0.0.1@made-up.test:2375', 'npipe:////made-up-server/pipe/docker_engine', 'unix://made-up-host/x', 'https://made-up.test'])('refuses %s', (endpoint) => {
    expect(dockerEndpointProblem(endpoint)).toContain('not on this PC')
  })
})

describe('Supabase CLI version', () => {
  it('accepts the tested one, refuses older or unreadable, warns on newer', () => {
    expect(cliVersion(`${TESTED_CLI}\r\n`)).toEqual({})
    for (const older of ['2.116.9', '1.200.0']) expect(cliVersion(older).problem).toContain('older than')
    for (const newer of ['2.117.1', '2.1000.0', '3.8.0']) expect(cliVersion(newer)).toEqual({ warning: expect.stringContaining(newer) })
    for (const bad of ['', 'not found']) expect(cliVersion(bad).problem).toContain('did not report')
  })
})

describe('stack name and stopping', () => {
  it('is not a folder name, matches the config, and no config sits where the CLI looks', () => {
    expect(SANDBOX.projectId).not.toBe('mc-sandbox')
    expect(readFileSync('sandbox/config.toml', 'utf8')).toContain(`project_id = "${SANDBOX.projectId}"`)
    expect(existsSync('supabase/config.toml')).toBe(false)
  })
  it('names the stop command while the old stack is running', () => {
    expect(oldStackProblem('\n')).toBeNull()
    expect(oldStackProblem('supabase_db_mc-sandbox\n')).toContain('supabase stop --project-id mc-sandbox\n')
  })
  it('sends start to setup instead of creating an empty database, and names the step for a missing list', () => {
    expect(noDatabaseProblem(`other\r\nsupabase_db_${SANDBOX.projectId}\r\n`, SANDBOX.projectId)).toBeNull()
    for (const volumes of ['', `supabase_db_${SANDBOX.oldProjectId}\n`]) {
      expect(noDatabaseProblem(volumes, SANDBOX.projectId)).toContain('npm run sandbox:setup')
    }
    for (const path of [undefined, 'no-such-folder/mc-projects.json']) expect(() => readListFile(path)).toThrow(/step 4 of docs\/runbooks\/sandbox\.md/)
    expect(() => readListFile('no-such-folder/mc-projects.json')).not.toThrow(/ENOENT/)
  })
  it('treats Ctrl+C as a stop and anything else as a failure', () => {
    for (const [code, signal, interrupted] of [[0, null, false], [1, null, true], [130, null, false], [0xC000013A, null, false], [null, 'SIGINT', false]] as const) {
      expect(appExitProblem(code, signal, interrupted)).toBeNull()
    }
    expect(appExitProblem(1, null, false)).toContain('exit code 1')
    expect(appExitProblem(null, 'SIGKILL', false)).toContain('SIGKILL')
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
    // Local is not enough: it must be this sandbox's own address and API port.
    expect(API_URL).toBe(settings.NEXT_PUBLIC_SUPABASE_URL)
    for (const url of ['https://fake-project.supabase.co', 'http://127.0.0.1:54321', 'http://localhost:44321']) {
      expect(settingsProblem({ ...settings, NEXT_PUBLIC_SUPABASE_URL: url })).toContain(API_URL)
    }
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
  it('reads a list saved with a byte order mark', () => {
    expect(readProjectList(`\uFEFF${JSON.stringify([project(1)])}`)).toEqual([project(1)])
  })
  it('adds and updates, keeping projects that are not in the list', () => {
    const list = [project(1), project(2)]
    expect(planProjectImport(list, [project(9)], [])).toEqual({ blocked: [], remove: [], keep: [project(9)], clash: [], write: list })
    expect(planProjectImport(list, list, [ID(1)])).toEqual({ blocked: [], remove: [], keep: [], clash: [], write: [] })
    expect(planProjectImport(list, [project(1, { name: 'Old' }), project(2)], []).write).toEqual([project(1)])
  })
  it('removes them only when asked', () => {
    const seeded = project(9, { slug: 'fixture-1' })
    expect(planProjectImport([project(1)], [seeded], [], true)).toEqual({ blocked: [], remove: [seeded], keep: [], clash: [], write: [project(1)] })
  })
  it('says which kept project takes a listed slug', () => {
    const seeded = project(9, { slug: 'fixture-1' })
    expect(planProjectImport([project(1)], [seeded], []).clash).toEqual([seeded])
  })
  it('names a project that stored keys point at instead of deleting it', () => {
    expect(planProjectImport([project(1)], [project(9)], [ID(9)], true).blocked).toEqual([project(9)])
    expect(planProjectImport([project(1)], [project(9)], [ID(9)]).blocked).toEqual([])
  })
  it('marks the database as imported inside the same transaction', () => {
    const sql = projectImportSql({ remove: [], write: [] })
    expect(sql.indexOf(`COMMENT ON TABLE projects IS '${IMPORTED_MARK}'`)).toBeGreaterThan(sql.indexOf('BEGIN;'))
    expect(sql.indexOf(IMPORTED_MARK)).toBeLessThan(sql.indexOf('COMMIT;'))
  })
  it('says what goes and what loses its link with each removed project', () => {
    const rows = [
      { id: ID(1), tbl: 'tasks', rule: 'c', n: 3 }, { id: ID(1), tbl: 'decisions', rule: 'c', n: 1 },
      { id: ID(1), tbl: 'vault_items', rule: 'n', n: 2 }, { id: ID(2), tbl: 'tasks', rule: 'c', n: 9 },
    ]
    expect(removalLines([project(1), project(3)], rows)).toEqual([
      '  Fixture 1\n    also deleted: decisions 1, tasks 3\n    kept, but no longer linked to a project: vault items 2',
      '  Fixture 3\n    nothing else is linked to it',
      expect.stringMatching(/direct links only.*may be deleted or changed too/),
    ])
  })
  it('counts again, with those tables locked, inside the removal transaction', () => {
    const links = [{ tbl: 'tasks', col: 'project_id', rule: 'c' }]
    const sql = projectImportSql({ remove: [project(9)], write: [] }, links, [{ tbl: 'tasks', rule: 'c', id: ID(9), n: 3 }])
    expect(sql).toContain('LOCK TABLE credentials, projects, tasks IN SHARE ROW EXCLUSIVE MODE;')
    expect(sql).toContain(linkCountSql(links, [ID(9)]))
    expect(sql).toContain('"n":3')
    expect(sql.indexOf('changed after they were shown')).toBeLessThan(sql.indexOf('DELETE FROM projects'))
    expect(projectImportSql({ remove: [], write: [] }, links)).not.toContain('tasks')
  })
  it('escapes text and runs as one transaction', () => {
    const sql = projectImportSql({ remove: [project(9)], write: [project(1, { name: "O'Fixture'; DROP TABLE x; --" })] })
    expect(sql).toContain("O''Fixture''; DROP TABLE x; --")
    expect(sql.startsWith('BEGIN;')).toBe(true)
    expect(sql.trimEnd().endsWith('COMMIT;')).toBe(true)
  })
})

describe('one setup or start at a time', () => {
  it('locks on the sandbox\'s Docker project, which every folder shares', () => {
    for (const platform of ['win32', 'linux'] as const) expect(lockName('one', platform)).not.toBe(lockName('two', platform))
    expect(readFileSync('scripts/sandbox.mjs', 'utf8')).toContain('await takeLock(SANDBOX.projectId)')
  })

  // Real processes: each says "held" and stays, or says why it was refused.
  const holder = (projectId: string, cwd?: string) => {
    const code = `import(${JSON.stringify(pathToFileURL(resolve('scripts/lib/sandbox-lock.mjs')).href)}).then((m) => m.takeLock(process.argv[1]))`
      + `.then(() => { console.log('held'); setInterval(() => {}, 1000) }, (e) => console.log(e.message))`
    const child = spawn(process.execPath, ['-e', code, projectId], { cwd })
    return { child, said: new Promise<string>((done) => child.stdout.once('data', (d) => done(String(d).trim()))) }
  }

  it('refuses a second process, and frees the lock when the first is killed', async () => {
    const id = `made-up-${randomUUID()}`
    const running = [holder(id)]
    try {
      expect(await running[0].said).toBe('held')
      running.push(holder(id))
      expect(await running[1].said).toContain('already running')
      const closed = new Promise((done) => running[0].child.once('close', done))
      running[0].child.kill('SIGKILL')
      await closed
      running.push(holder(id))
      expect(await running[2].said).toBe('held')
    } finally {
      for (const { child } of running) child.kill('SIGKILL')
    }
  }, 30_000)

  it('refuses a second folder while the first holds it', async () => {
    const id = `made-up-${randomUUID()}`
    const folders = [1, 2].map(() => mkdtempSync(join(tmpdir(), 'mc-lock-')))
    const running: ReturnType<typeof holder>[] = []
    try {
      running.push(holder(id, folders[0]))
      expect(await running[0].said).toBe('held')
      running.push(holder(id, folders[1]))
      expect(await running[1].said).toContain('for this folder or another one')
    } finally {
      await Promise.all(running.map(({ child }) => new Promise((done) => (child.exitCode === null ? child.once('close', done).kill('SIGKILL') : done(null)))))
      for (const folder of folders) rmSync(folder, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('a failed isolation check', () => {
  const failing = async () => { throw new Error('Check failed.') }
  it('stops the stack this command started, and only that one', async () => {
    const stop = vi.fn()
    await expect(stopOnFailure(() => true, stop, failing)).rejects.toThrow(/Check failed\.\n.*has been stopped again/)
    expect(stop).toHaveBeenCalledOnce()
    stop.mockClear()
    await expect(stopOnFailure(() => false, stop, failing)).rejects.toThrow(/left running[^]*npm run sandbox:stop/)
    await stopOnFailure(() => true, stop, async () => {})
    expect(stop).not.toHaveBeenCalled()
  })
  it('says so if stopping fails as well', async () => {
    const stop = () => { throw new Error('no') }
    await expect(stopOnFailure(() => true, stop, failing)).rejects.toThrow(/failed too[^]*npm run sandbox:stop/)
  })
})

describe('stop', () => {
  it('leaves an existing work folder as it is, so a running setup is not read half-copied', () => {
    const work = mkdtempSync(join(tmpdir(), 'mc-stop-'))
    const migration = join(work, 'supabase', 'migrations', 'kept.sql')
    mkdirSync(join(work, 'supabase', 'migrations'), { recursive: true })
    writeFileSync(join(work, 'supabase', 'config.toml'), 'project_id = "x"\n')
    writeFileSync(migration, '')
    expect(stopWorkdir(join(work, 'no-such-repo'), work)).toBe(work)
    expect(existsSync(migration)).toBe(true)
    rmSync(work, { recursive: true, force: true })
  })
})

describe('publishing the settings file', () => {
  const inTemp = (test: (root: string, path: string) => void) => {
    const root = mkdtempSync(join(tmpdir(), 'mc-publish-'))
    try { test(root, join(root, '.env.local')) } finally { rmSync(root, { recursive: true, force: true }) }
  }

  it('writes it when nothing changed since setup read it, after checking the stored key', () => inTemp((root, path) => {
    const check = vi.fn()
    publishSettings(root, null, 'MADE_UP=first\n', check)
    publishSettings(root, 'MADE_UP=first\n', 'MADE_UP=second\n', check)
    expect(readFileSync(path, 'utf8')).toBe('MADE_UP=second\n')
    expect(check).toHaveBeenCalledTimes(2)
  }))

  it('leaves it alone when it was changed, appeared or disappeared meanwhile', () => inTemp((root, path) => {
    const refused = (before: string | null) => expect(() => publishSettings(root, before, 'MADE_UP=new\n', () => {}))
      .toThrow(/changed, added or removed[^]*npm run sandbox:setup/)
    refused('MADE_UP=old\n') // disappeared
    expect(existsSync(path)).toBe(false)
    writeFileSync(path, 'MADE_UP=edited\n')
    refused('MADE_UP=old\n') // changed
    refused(null) // appeared
    expect(readFileSync(path, 'utf8')).toBe('MADE_UP=edited\n')
  }))

  it('leaves it alone when the key no longer reads what is stored', () => inTemp((root, path) => {
    writeFileSync(path, 'MADE_UP=old\n')
    expect(() => publishSettings(root, 'MADE_UP=old\n', 'MADE_UP=new\n', () => { throw new Error('wrong key') })).toThrow('wrong key')
    expect(readFileSync(path, 'utf8')).toBe('MADE_UP=old\n')
  }))
})
