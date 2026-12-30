// Pure rules for scripts/sandbox.mjs. Nothing here touches files, processes or the network.
import { createDecipheriv, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'

// Never a folder name: without a config file the Supabase CLI names a project after its folder, so `supabase db reset`
// in a config-less folder of the same name would hit this stack.
export const SANDBOX = { projectId: 'mc-sandbox-local-stack', oldProjectId: 'mc-sandbox', apiPort: 44321, dbPort: 44322, appPort: 44330 }
export const API_URL = `http://127.0.0.1:${SANDBOX.apiPort}`
export const TESTED_CLI = '2.117.0'
export const OWNER_EMAIL = 'owner@sandbox.local'
export const RULE_NAME = 'MC-Sandbox-Block'
const PORTS = [44320, 44339]
export const ADD_RULE = `netsh advfirewall firewall add rule name=${RULE_NAME} dir=in action=block protocol=TCP localport=${PORTS.join('-')} profile=any`

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const KEY_HEX = /^[0-9a-f]{64}$/i
const lastPart = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop().toLowerCase()

/** Paths must be real paths (links resolved). Returns the reason to refuse, or null. */
export function placeProblem({ cwd, top, gitDir, commonDir }) {
  const same = (a, b) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
  if (lastPart(cwd) !== 'mc-sandbox' || !same(cwd, top)) return 'Run this from the top of the mc-sandbox folder.'
  if (same(gitDir, commonDir)) return 'This folder is a full checkout, not a separate git worktree.'
  return null
}

/**
 * A sandbox's own API secrets. The CLI's defaults are the same on every PC, and a web page open in this PC's
 * browser can call the local API, so with those it could read and change the sandbox.
 */
export function makeApiSecrets() {
  const random = () => randomBytes(32).toString('base64url')
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })
  return {
    jwtSecret: random(),
    publishableKey: `sb_publishable_${random()}`,
    secretKey: `sb_secret_${random()}`,
    signingKey: { ...jwk, kid: randomUUID(), alg: 'ES256', use: 'sig', key_ops: ['sign', 'verify'], ext: true },
  }
}

/** config.toml with those secrets set. The signing key is read from signing_keys.json beside it. */
export function withApiSecrets(config, { jwtSecret, publishableKey, secretKey }) {
  const lines = [`jwt_secret = "${jwtSecret}"`, `publishable_key = "${publishableKey}"`, `secret_key = "${secretKey}"`, 'signing_keys_path = "./signing_keys.json"']
  const out = config.replace(/^\[auth\][ \t]*$/m, (header) => [header, ...lines].join('\n'))
  if (out === config) throw new Error('sandbox/config.toml has no [auth] section.')
  return out
}

/** True only if the running API signs with this sandbox's key and no other. */
export const signsWith = (jwks, kid) => Array.isArray(jwks?.keys) && jwks.keys.length > 0 && jwks.keys.every((k) => k.kid === kid)

/**
 * Sandbox only, run after every migration pass: the app reads no data as `anon` (sign-in goes through the auth API,
 * data through the server key), so a request that arrives with no key or a public one gets nothing. Never for live.
 * Functions are also executable through PUBLIC, hence the grant to service_role before that is taken away.
 * The check at the end fails the whole step if anything of ours is still open.
 * The PUBLIC default is taken away for every schema, not just `public`: Postgres ignores a per-schema revoke of a
 * global default. So in the sandbox a function a later migration creates in another schema is not executable by
 * other roles without an explicit grant.
 */
export const ANON_LOCK_SQL = `BEGIN;
GRANT USAGE ON SCHEMA public TO authenticated, service_role;
GRANT EXECUTE ON ALL ROUTINES IN SCHEMA public TO service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM anon, PUBLIC;
REVOKE USAGE ON SCHEMA public FROM anon, PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role;
DO $$ BEGIN
  IF has_schema_privilege('anon', 'public', 'USAGE')
    OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE'))
    OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND has_function_privilege('anon', p.oid, 'EXECUTE')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e'))
  THEN RAISE EXCEPTION 'anon can still reach the public schema';
  END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
`

/** Whether a key (a JWT) names this signing key. It reads the header only: the database checks the signature. */
export function signedBy(token, kid) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[0], 'base64url').toString()).kid === kid
  } catch {
    return false
  }
}

function coversPorts(parts) {
  const ranges = parts.map((part) => String(part).trim().split('-').map(Number))
  for (let port = PORTS[0]; port <= PORTS[1]; port++) {
    if (!ranges.some(([from, to = from]) => port >= from && port <= to)) return false
  }
  return true
}

// Asked of Windows as data: the enum names and 'Any' are the same in every Windows language, unlike netsh's text.
// Readable without administrator rights. Single quotes only, so it survives being passed as one argument.
export const FIREWALL_QUERY = [
  `$ErrorActionPreference='Stop'`,
  `$rules=@(Get-NetFirewallRule -PolicyStore ActiveStore | Where-Object { $_.DisplayName -eq '${RULE_NAME}' } | ForEach-Object {`
  + ` $p=$_ | Get-NetFirewallPortFilter; $a=$_ | Get-NetFirewallAddressFilter;`
  + ` @{ enabled=[string]$_.Enabled; direction=[string]$_.Direction; action=[string]$_.Action; profile=[string]$_.Profile;`
  + ` protocol=[string]$p.Protocol; localPort=@($p.LocalPort); remotePort=@($p.RemotePort);`
  + ` localAddress=@($a.LocalAddress); remoteAddress=@($a.RemoteAddress);`
  + ` program=[string]($_ | Get-NetFirewallApplicationFilter).Program; service=[string]($_ | Get-NetFirewallServiceFilter).Service;`
  + ` interfaceType=[string]($_ | Get-NetFirewallInterfaceTypeFilter).InterfaceType;`
  + ` interfaceAlias=($_ | Get-NetFirewallInterfaceFilter).InterfaceAlias } })`,
  `$profiles=@(Get-NetFirewallProfile -PolicyStore ActiveStore | ForEach-Object { @{ name=[string]$_.Name; enabled=[string]$_.Enabled } })`,
  `ConvertTo-Json -Compress -Depth 4 @{ rules=$rules; profiles=$profiles }`,
].join('; ')

/**
 * Reads the output of FIREWALL_QUERY. One fully matching rule is enough: a block beats any allow.
 * It checks settings only. That other devices really cannot connect is shown by trying from one.
 */
export function firewallProblem(output) {
  let data
  try {
    data = JSON.parse(output)
  } catch {
    data = null
  }
  if (!Array.isArray(data?.rules) || !Array.isArray(data?.profiles)) return 'its settings could not be read, so nothing can be assumed'
  const on = new Set(data.profiles.filter((p) => p.enabled === 'True').map((p) => p.name))
  if (!['Domain', 'Private', 'Public'].every((name) => on.has(name))) return 'Windows Firewall is not on for every network profile'
  if (!data.rules.length) return 'the rule is missing'
  const any = (list) => [list].flat().join() === 'Any'
  const problems = data.rules.map((r) => {
    const profiles = String(r.profile).split(',').map((p) => p.trim())
    if (r.enabled !== 'True') return 'the rule is disabled'
    if (r.action !== 'Block') return 'the rule does not block'
    if (r.direction !== 'Inbound') return 'the rule is not for inbound traffic'
    if (!profiles.includes('Any') && !['Domain', 'Private', 'Public'].every((p) => profiles.includes(p))) return 'the rule does not cover every network profile'
    if (r.protocol !== 'TCP' || !coversPorts([r.localPort ?? []].flat())) return `the rule does not cover TCP ports ${PORTS.join('-')}`
    if (![r.localAddress, r.remoteAddress, r.remotePort].every(any)) return 'the rule covers only some addresses'
    if (![r.program, r.service, r.interfaceType].every(any)) return 'the rule covers only one program, service or network adapter type'
    // Exactly the text Windows gives for no restriction: a list of adapters or a missing answer is not that.
    if (r.interfaceAlias !== 'Any') return 'the rule covers only some network adapters, or which ones could not be read'
    return null
  })
  return problems.includes(null) ? null : problems[0]
}

/** Only a Docker engine on this PC: a remote one would receive the real keys, and the firewall check would mean nothing. */
export function dockerEndpointProblem(endpoint) {
  const value = String(endpoint ?? '').trim()
  const local = /^npipe:\/{4}\.\/pipe\/[^/\\]+$/i.test(value) || /^unix:\/\/\/[^/]/.test(value)
    || /^tcp:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/i.test(value)
  return local ? null : 'Docker is pointed at an engine that is not on this PC. Unset DOCKER_HOST and DOCKER_CONTEXT, then run: docker context use desktop-linux'
}

/** `supabase --version` against the tested one: older is refused, anything newer only warned about. */
export function cliVersion(output) {
  const found = /^v?(\d+)\.(\d+)\.(\d+)\s*$/m.exec(String(output ?? ''))
  if (!found) return { problem: `The Supabase CLI did not report its version. Version ${TESTED_CLI} or newer is needed.` }
  const version = found.slice(1).map(Number)
  const text = version.join('.')
  const tested = TESTED_CLI.split('.').map(Number)
  const at = tested.findIndex((part, i) => part !== version[i])
  if (at === -1) return {}
  if (version[at] < tested[at]) return { problem: `Supabase CLI ${text} is older than ${TESTED_CLI}, the oldest the sandbox was tested with. Update it first.` }
  return { warning: `Note: Supabase CLI ${text} is installed; the sandbox was tested with ${TESTED_CLI}.` }
}

/** Running containers of the stack's old name hold the same ports. */
export function oldStackProblem(containerNames) {
  if (!containerNames.trim()) return null
  return `The old sandbox database is still running and holds the ports. Stop it (its data is kept), then run this again:\n\n  supabase stop --project-id ${SANDBOX.oldProjectId}\n`
}

/** `start` must not create an empty database: after a rename or an erase, setup is what makes one. */
export function noDatabaseProblem(volumeNames, projectId) {
  if (volumeNames.split(/\r?\n/).includes(`supabase_db_${projectId}`)) return null
  return 'This PC has no database for this version of the sandbox yet. Nothing was started. Run this next:\n\n' +
    '  npm run sandbox:setup "$HOME\\Documents\\mc-projects.json"\n\n' +
    'If that file does not exist, make it first (step 4 of docs/runbooks/sandbox.md). Your encryption key is kept; you will be asked to choose a password.'
}

/** Ctrl+C is how the app is meant to be stopped; anything else that is not 0 is a failure. */
export function appExitProblem(code, signal, interrupted) {
  if (interrupted || code === 0 || code === 130 || code === 0xC000013A || signal === 'SIGINT') return null
  return `The app stopped with an error (${signal ?? `exit code ${code}`}). The messages above say why. The database is still running and the data is safe.`
}

const ENV_ALLOWED = new Set([
  'PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG',
])

/** The only environment a child process gets. The Windows user may have live tokens set. */
export function childEnv(ambient) {
  const allowed = Object.entries(ambient).filter(([name]) => ENV_ALLOWED.has(name.toUpperCase()))
  return { ...Object.fromEntries(allowed), NEXT_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1' }
}

/** For the lines `KEY=value` or `KEY="value"` that this script and the Supabase CLI write. */
export function readSettings(text) {
  return Object.fromEntries(text.split(/\r?\n/).flatMap((line) => {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/.exec(line)
    return m ? [[m[1], m[2]]] : []
  }))
}

/**
 * The encryption key is made once. A new one would make every stored key unreadable.
 * @param {string | null} existing text of the env file, null if there is none
 */
export function chooseEncryptionKey(existing, storedCredentials, makeKey) {
  if (existing !== null) {
    const settings = readSettings(existing)
    if (settings.MC_SANDBOX !== '1') throw new Error('The env file here is not a sandbox env file (it has no MC_SANDBOX=1). It was left alone.')
    if (KEY_HEX.test(settings.CREDENTIAL_ENCRYPTION_KEY ?? '')) return settings.CREDENTIAL_ENCRYPTION_KEY
  }
  if (storedCredentials > 0) {
    throw new Error(
      `The sandbox already holds ${storedCredentials} stored keys, but their encryption key is not in the env file. A new key could never read them, ` +
      'so nothing was changed. Restore the encryption key from your password manager (see "Lost or wrong env file" in docs/runbooks/sandbox.md).')
  }
  return makeKey()
}

/** Same format as lib/crypto.ts, which reads its key when it loads and so cannot check another one. */
export function canDecrypt(stored, keyHex) {
  try {
    const part = (from, to) => Buffer.from(stored.slice(from, to), 'hex')
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), part(0, 24))
    decipher.setAuthTag(part(24, 56))
    decipher.update(part(56))
    decipher.final()
    return true
  } catch {
    return false
  }
}

/** Everything the app needs locally and nothing else: no AI, GitHub, Vercel, Telegram or live Supabase settings. */
export function sandboxSettings({ url, anonKey, serverKey, encryptionKey, ownerId }) {
  return {
    MC_SANDBOX: '1',
    NEXT_PUBLIC_SUPABASE_URL: url,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey,
    SUPABASE_SERVICE_ROLE_KEY: serverKey,
    CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
    MC_OWNER_USER_ID: ownerId,
  }
}

export function settingsProblem(settings) {
  if (settings.MC_SANDBOX !== '1') return 'it has no MC_SANDBOX=1'
  if (settings.NEXT_PUBLIC_SUPABASE_URL !== API_URL) return `its Supabase URL is not the sandbox's own (${API_URL})`
  if (!KEY_HEX.test(settings.CREDENTIAL_ENCRYPTION_KEY ?? '')) return 'its encryption key is missing or damaged'
  if (!settings.NEXT_PUBLIC_SUPABASE_ANON_KEY || !settings.SUPABASE_SERVICE_ROLE_KEY || !UUID.test(settings.MC_OWNER_USER_ID ?? '')) return 'it is not complete'
  return null
}

export function envFileText(settings) {
  return ['# Mission Control sandbox. Written by npm run sandbox:setup. Back up CREDENTIAL_ENCRYPTION_KEY.',
    ...Object.entries(settings).map(([name, value]) => `${name}=${value}`), ''].join('\n')
}

const FIELDS = ['id', 'name', 'slug', 'tier', 'protected', 'stage']
const STAGES = ['idea', 'spec', 'build', 'ship', 'scale', 'kill']

/** Checks the project list and keeps only the non-secret fields. */
export function readProjectList(text) {
  let list
  try {
    list = JSON.parse(text.replace(/^\uFEFF/, '')) // Windows PowerShell saves UTF-8 with a byte order mark
  } catch {
    throw new Error('The project list is not valid JSON.')
  }
  if (!Array.isArray(list) || !list.length) throw new Error('The project list is empty or not a list.')
  const rows = list.map((p, i) => {
    const row = { ...p, id: String(p?.id).toLowerCase(), protected: p?.protected ?? false }
    const ok = UUID.test(row.id) && typeof row.name === 'string' && row.name && typeof row.slug === 'string' && row.slug
      && [1, 2, 3].includes(row.tier) && typeof row.protected === 'boolean' && STAGES.includes(row.stage)
    if (!ok) throw new Error(`Project ${i + 1} in the list has a missing or wrong field.`)
    return Object.fromEntries(FIELDS.map((f) => [f, row[f]]))
  })
  for (const field of ['id', 'slug']) {
    if (new Set(rows.map((r) => r[field])).size !== rows.length) throw new Error(`Two projects in the list have the same ${field}.`)
  }
  return rows
}

/**
 * Adds and updates from the list. Projects that are not in it are kept unless `removeMissing`,
 * and one that stored keys point at is never deleted.
 */
export function planProjectImport(list, current, projectIdsWithKeys, removeMissing = false) {
  const wanted = new Set(list.map((p) => p.id))
  const byId = new Map(current.map((p) => [p.id, p]))
  const extra = current.filter((p) => !wanted.has(p.id))
  const slugs = new Set(list.map((p) => p.slug))
  return {
    blocked: removeMissing ? extra.filter((p) => projectIdsWithKeys.includes(p.id)) : [],
    remove: removeMissing ? extra : [],
    keep: removeMissing ? [] : extra,
    // A kept project with a listed slug would make the database refuse the whole import.
    clash: removeMissing ? [] : extra.filter((p) => slugs.has(p.slug)),
    write: list.filter((p) => {
      const old = byId.get(p.id)
      return !old || FIELDS.some((f) => old[f] !== p[f])
    }),
  }
}

const literal = (text) => `'${text.replace(/'/g, "''")}'`

/**
 * Left on the projects table by the import, in its transaction. Without it, a setup stopped before the login was made
 * would look like a new database, and the next run would delete the imported projects as placeholders.
 */
export const IMPORTED_MARK = 'mc-sandbox: project list imported'

/** Counts the rows that point straight at these projects. `links`: each foreign key to projects. */
export const linkCountSql = (links, ids) => {
  const wanted = ids.map((id) => `'${id}'`).join(', ') // ids read from the database's own uuid column
  return links.map(({ tbl, col, rule }) =>
    `SELECT '${tbl}' AS tbl, '${rule}' AS rule, ${col} AS id, count(*)::int AS n FROM ${tbl} WHERE ${col} IN (${wanted}) GROUP BY ${col}`).join(' UNION ALL ')
}

/** `rows`: how many rows of each table point at each project, and what the database does to them (confdeltype). */
export function removalLines(projects, rows) {
  const lines = projects.map((p) => {
    const mine = rows.filter((r) => r.id === p.id)
    const part = (rules, label) => {
      const found = mine.filter((r) => rules.includes(r.rule)).map((r) => `${r.tbl.replace(/_/g, ' ')} ${r.n}`)
      return found.length ? [`    ${label}: ${found.sort().join(', ')}`] : []
    }
    const links = [
      ...part(['c'], 'also deleted'),
      ...part(['n', 'd'], 'kept, but no longer linked to a project'),
      ...part(['a', 'r'], 'still linked, so the database will refuse the removal'),
    ]
    return [`  ${p.name}`, ...(links.length ? links : ['    nothing else is linked to it'])].join('\n')
  })
  return [...lines, 'These count direct links only. Records that depend on the ones counted may be deleted or changed too.']
}

/**
 * Runs the steps that make the stack safe to use. If one fails and this command started the stack, it is stopped
 * (data kept). One that was already running is left alone, and the message says how to stop it.
 */
export async function stopOnFailure(startedHere, stop, steps) {
  try {
    return await steps()
  } catch (err) {
    const how = 'npm run sandbox:stop'
    if (!startedHere()) throw new Error(`${err.message}\nThe local Supabase was already running and was left running. Stop it (data is kept):\n\n  ${how}\n`)
    try {
      stop()
    } catch {
      throw new Error(`${err.message}\nStopping the local Supabase failed too, so it may still be running. Stop it (data is kept):\n\n  ${how}\n`)
    }
    throw new Error(`${err.message}\nThe local Supabase that this command started has been stopped again. Its data is kept.`)
  }
}

/** One jsonb array in a fixed order, so that two sets of counts can be compared. */
const sorted = (rows) => `(SELECT coalesce(jsonb_agg(t ORDER BY t::text), '[]'::jsonb) FROM (${rows}) r(t))`

/**
 * One transaction. It checks for stored keys again itself, so nothing can slip in after the plan was made, and that the
 * direct counts are still the `shown` ones, with those tables locked until it ends.
 */
export function projectImportSql({ remove, write }, links = [], shown = []) {
  const ids = `(SELECT jsonb_array_elements_text(${literal(JSON.stringify(remove.map((p) => p.id)))}::jsonb)::uuid)`
  const set = FIELDS.slice(1).map((f) => `${f} = excluded.${f}`).join(', ')
  const checked = remove.length ? links : []
  const tables = [...new Set(['credentials', 'projects', ...checked.map((l) => l.tbl)])].join(', ')
  const unchanged = !checked.length ? '' : `
DO $$ BEGIN
  IF ${sorted(`SELECT to_jsonb(c) FROM (${linkCountSql(checked, remove.map((p) => p.id))}) c`)}
    IS DISTINCT FROM ${sorted(`SELECT jsonb_array_elements(${literal(JSON.stringify(shown))}::jsonb)`)}
  THEN RAISE EXCEPTION 'the records under a project to be removed changed after they were shown';
  END IF;
END $$;`
  return `BEGIN;
LOCK TABLE ${tables} IN SHARE ROW EXCLUSIVE MODE;${unchanged}
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM credentials WHERE project_id IN ${ids}) THEN RAISE EXCEPTION 'stored keys point at a project that would be removed'; END IF;
END $$;
DELETE FROM projects WHERE id IN ${ids};
INSERT INTO projects (${FIELDS.join(', ')})
SELECT ${FIELDS.join(', ')} FROM jsonb_to_recordset(${literal(JSON.stringify(write))}::jsonb)
  AS p(id uuid, name text, slug text, tier int, protected boolean, stage text)
ON CONFLICT (id) DO UPDATE SET ${set};
COMMENT ON TABLE projects IS ${literal(IMPORTED_MARK)};
COMMIT;
`
}
