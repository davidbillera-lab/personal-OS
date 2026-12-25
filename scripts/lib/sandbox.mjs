// Pure rules for scripts/sandbox.mjs. Nothing here touches files, processes or the network.
import { createDecipheriv } from 'node:crypto'
import { isLoopbackUrl } from './sandbox-guard.mjs'

export const SANDBOX = { projectId: 'mc-sandbox', apiPort: 44321, dbPort: 44322, appPort: 44330 }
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

function coversPorts(text) {
  const ranges = text.split(',').map((part) => part.trim().split('-').map(Number))
  for (let port = PORTS[0]; port <= PORTS[1]; port++) {
    if (!ranges.some(([from, to = from]) => port >= from && port <= to)) return false
  }
  return true
}

/** Reads `netsh advfirewall firewall show rule name=...` output. One fully matching rule is enough: a block beats any allow. */
export function firewallRuleProblem(output) {
  const rules = output.split(/^Rule Name:/m).slice(1).map((block) =>
    Object.fromEntries(block.split('\n').flatMap((line) => {
      const m = /^([A-Za-z ]+):\s+(.*?)\s*$/.exec(line)
      return m ? [[m[1], m[2]]] : []
    })))
  if (!rules.length) return 'the rule is missing'
  const problems = rules.map((r) => {
    const profiles = (r.Profiles ?? '').split(',').map((p) => p.trim())
    if (r.Enabled !== 'Yes') return 'the rule is disabled'
    if (r.Action !== 'Block') return 'the rule does not block'
    if (r.Direction !== 'In') return 'the rule is not for inbound traffic'
    if (!['Domain', 'Private', 'Public'].every((p) => profiles.includes(p))) return 'the rule does not cover every network profile'
    if (r.Protocol !== 'TCP' || !coversPorts(r.LocalPort ?? '')) return `the rule does not cover TCP ports ${PORTS.join('-')}`
    if (r.LocalIP !== 'Any' || r.RemoteIP !== 'Any' || r.RemotePort !== 'Any') return 'the rule covers only some addresses'
    return null
  })
  return problems.includes(null) ? null : problems[0]
}

/** Reads `netsh advfirewall show allprofiles state` output: a rule does nothing while the firewall is off. */
export function firewallStateProblem(output) {
  const states = [...output.matchAll(/^State\s+(\S+)/gm)].map((m) => m[1])
  return states.length === 3 && states.every((s) => s === 'ON') ? null : 'Windows Firewall is not on for every network profile'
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
      'so nothing was changed. Restore the encryption key from your password manager (see "Lost env file" in docs/runbooks/sandbox.md).')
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
  if (!isLoopbackUrl(settings.NEXT_PUBLIC_SUPABASE_URL)) return 'its Supabase URL is not on this PC'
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
    list = JSON.parse(text)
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

/** Makes the projects table match the list. A project that stored keys point at is never deleted. */
export function planProjectImport(list, current, projectIdsWithKeys) {
  const wanted = new Set(list.map((p) => p.id))
  const byId = new Map(current.map((p) => [p.id, p]))
  const extra = current.filter((p) => !wanted.has(p.id))
  return {
    blocked: extra.filter((p) => projectIdsWithKeys.includes(p.id)),
    remove: extra.map((p) => p.id),
    write: list.filter((p) => {
      const old = byId.get(p.id)
      return !old || FIELDS.some((f) => old[f] !== p[f])
    }),
  }
}

const literal = (text) => `'${text.replace(/'/g, "''")}'`

/** One transaction. It checks for stored keys again itself, so nothing can slip in after the plan was made. */
export function projectImportSql({ remove, write }) {
  const ids = `(SELECT jsonb_array_elements_text(${literal(JSON.stringify(remove))}::jsonb)::uuid)`
  const set = FIELDS.slice(1).map((f) => `${f} = excluded.${f}`).join(', ')
  return `BEGIN;
LOCK TABLE credentials, projects IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM credentials WHERE project_id IN ${ids}) THEN RAISE EXCEPTION 'stored keys point at a project that would be removed'; END IF;
END $$;
DELETE FROM projects WHERE id IN ${ids};
INSERT INTO projects (${FIELDS.join(', ')})
SELECT ${FIELDS.join(', ')} FROM jsonb_to_recordset(${literal(JSON.stringify(write))}::jsonb)
  AS p(id uuid, name text, slug text, tier int, protected boolean, stage text)
ON CONFLICT (id) DO UPDATE SET ${set};
COMMIT;
`
}
