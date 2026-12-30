// The one credential lookup and capture rule, shared by lib/mcp-tools.ts and mcp-server.mjs.
// Every message thrown here is safe to show: no values, no raw database text, no other project.

import { EBAY_COMPS_KEYS, KEY_NAME_LIMITS, isKeyName, valueProblem } from './credential-rules.mjs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Never the value: it is fetched only for the row that was chosen and allowed.
const LOOKUP_COLUMNS = 'id, key_name, environment, is_mcp_accessible, is_default, tier, project_id, updated_at'

const given = (v) => (v === undefined || v === null || v === '' ? undefined : v)

function projectId(value) {
  const id = given(value)
  if (id === undefined) return undefined
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new Error('project_id must be a project UUID')
  return id.toLowerCase()
}

function oneOf(value, allowed) {
  const env = given(value)
  if (env !== undefined && !allowed.includes(env)) throw new Error(`environment must be one of: ${allowed.join(', ')}`)
  return env
}

const labels = (rows) => [...new Set(rows.map((r) => r.environment ?? 'unlabeled'))].sort().join(', ')

/** @returns {Promise<{ id: string, key_name: string, project_id: string | null, value: string, environment: string | null }>} the chosen row; value is still encrypted */
export async function resolveCredential(supabase, { key_name, project_id, environment }) {
  if (typeof key_name !== 'string' || !key_name) throw new Error('key_name is required')
  const pid = projectId(project_id)
  const env = oneOf(environment, ['development', 'live'])

  // Only the rows that can answer, never every project's copy of the name (those can pass the row cap).
  // One query, so the choice is made from one state of the table. pid is a checked UUID: safe in filter text.
  const byNameOnly = !pid && !env
  const inPlay = ['tier.eq.global', ...(pid ? [`project_id.eq.${pid}`] : []), ...(byNameOnly ? ['is_default.eq.true'] : [])].join(',')

  // Twice: if the chosen row changes before its value is read, the choice is made again, once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const found = await supabase.from('credentials').select(LOOKUP_COLUMNS).eq('key_name', key_name).or(inPlay)
    if (found.error || !found.data) throw new Error(`Credential lookup failed for ${key_name}: database error`)
    const row = (byNameOnly ? found.data.find((r) => r.is_default === true) : undefined) ?? choose(found.data, key_name, pid, env)
    // Checked after choosing: a blocked row is refused, never swapped for another.
    if (row.is_mcp_accessible !== true) throw new Error(`Credential ${key_name} is not MCP-accessible`)
    const { data, error } = await supabase
      .from('credentials').select('value').eq('id', row.id).eq('updated_at', row.updated_at).eq('is_mcp_accessible', true)
    if (error || !data) throw new Error(`Credential lookup failed for ${key_name}: database error`)
    if (data.length) return { ...row, value: data[0].value }
  }
  throw new Error(`Credential ${key_name} changed while it was being read. Try again.`)
}

function choose(rows, key_name, pid, env) {
  const global = rows.filter((r) => r.tier === 'global')
  const sets = pid ? [rows.filter((r) => r.project_id === pid), global] : [global]
  const where = pid ? 'this project or global' : 'global'

  for (const set of sets) {
    if (env) {
      const match = set.find((r) => r.environment === env) ?? set.find((r) => r.environment === 'both')
      if (match) return match
    } else if (set.length === 1) {
      return set[0]
    } else if (set.length > 1) {
      throw new Error(`Several values for ${key_name} (${labels(set)}). Pass environment (development or live).`)
    }
  }

  const stored = sets.flat()
  if (env && stored.length) {
    throw new Error(`No ${env} value for ${key_name} in ${where}. Stored there: ${labels(stored)}.`)
  }
  throw new Error(`Credential not found: ${key_name} (checked ${where})`)
}

/**
 * Encrypts and stores a value with agent access off. It becomes the name-only default only if
 * nothing answers that name yet: no default, and no global row (which name-only lookups fall back to).
 * Never for the eBay names: there the owner chooses. `note` says when a request by name only gets another
 * row or none, and what to do.
 * @returns {Promise<{ id: string, name: string, key_name: string, project_id: string | null, environment: string | null, note?: string }>}
 */
export async function captureCredential(supabase, { name, value, encrypt, description, project_id, environment }) {
  const pid = projectId(project_id) ?? null
  const env = oneOf(environment, ['development', 'live', 'both']) ?? null
  const key_name = typeof name === 'string' ? name.toUpperCase().replace(/\s+/g, '_') : ''
  // The name is not quoted back: a secret pasted into the wrong field must not reach the transcript.
  if (!isKeyName(key_name)) {
    throw new Error(`name may use only letters, numbers, underscores and spaces (spaces become underscores), ${KEY_NAME_LIMITS}`)
  }
  const problem = valueProblem(value)
  if (problem) throw new Error(`Could not store ${key_name}: ${problem}`)
  const encryptedValue = encrypt(value)

  const rowsWhere = async (column, value) => {
    const found = await supabase.from('credentials').select('environment').eq('key_name', key_name).eq(column, value)
    if (found.error || !found.data) throw new Error(`Could not store ${key_name}: database error`)
    return found.data
  }

  const ownerChooses = EBAY_COMPS_KEYS.includes(key_name)
  // The database decides about the default and inserts in one step (capture_credential, migration 041).
  const { data, error } = await supabase.rpc('capture_credential', {
    p_row: {
      name,
      key_name,
      value: encryptedValue,
      // DB check constraint allows only 'global' | 'project' — derive from scope.
      tier: pid ? 'project' : 'global',
      project_id: pid,
      environment: env,
      notes: description ?? null,
    },
    p_may_default: !ownerChooses,
  })

  if (error?.code === '23505') {
    // Until migration 042 a name can be stored only once anywhere. Tell that apart by the rows, not the constraint.
    const mine = await (pid ? rowsWhere('project_id', pid) : rowsWhere('tier', 'global'))
    throw new Error(mine.some((r) => (r.environment ?? null) === env)
      ? `${key_name} is already stored for this ${pid ? 'project' : 'global scope'} and environment (${env ?? 'unlabeled'})`
      : `${key_name} is already stored under another project or environment, and the database cannot hold a second copy of a name until its upgrade is finished. Nothing was saved.`)
  }
  if (error?.code === '23503') throw new Error('Project not found')
  // No error code: the database never answered (timeout, dropped connection), so the write may have landed.
  if (error ? !error.code : !data) {
    throw new Error(`No answer from the database for ${key_name}: it might have been stored. Check the Vault before trying again.`)
  }
  if (error) throw new Error(`Could not store ${key_name}: database error`)
  const { answer, ...stored } = data
  const note = captureNote(key_name, answer, ownerChooses)
  return { ...stored, key_name, project_id: pid, environment: env, ...(note ? { note } : {}) }
}

// `answer`: who a request by name only gets now, from capture_credential.
function captureNote(key_name, answer, ebay) {
  if (answer === 'default') {
    return `${key_name} was stored, but requests by key name only${ebay ? ' and eBay comps' : ''} still go to the stored default, not this copy, until the owner edits that row or uses Make default in the Vault.`
  }
  const elsewhere = {
    global: 'Requests by key name only still go to the stored global copy, not this one. Pass project_id (and environment if asked) to get this one once agent access is on, or the owner uses Make default in the Vault.',
    ambiguous: 'Requests by key name only are refused: there are several global copies. Pass environment (development or live), or the owner uses Make default in the Vault.',
  }[answer]
  if (ebay) {
    return [`${key_name} was stored but not made the default. eBay comps will not use it until the owner chooses Make default in the Vault.`, elsewhere]
      .filter(Boolean).join(' ')
  }
  return elsewhere && `${key_name} was stored. ${elsewhere}`
}
