// The one credential lookup and capture rule, shared by lib/mcp-tools.ts and mcp-server.mjs.
// Every message thrown here is safe to show: no values, no raw database text, no other project.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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

/** @returns {Promise<{ value: string, environment: string | null }>} the chosen row; value is still encrypted */
export async function resolveCredential(supabase, { key_name, project_id, environment }) {
  if (typeof key_name !== 'string' || !key_name) throw new Error('key_name is required')
  const pid = projectId(project_id)
  const env = oneOf(environment, ['development', 'live'])

  const { data, error } = await supabase
    .from('credentials')
    .select('value, environment, is_mcp_accessible, is_default, tier, project_id')
    .eq('key_name', key_name)
  if (error || !data) throw new Error(`Credential lookup failed for ${key_name}: database error`)

  const row = choose(data, key_name, pid, env)
  // Checked after choosing: a blocked row is refused, never swapped for another.
  if (row.is_mcp_accessible !== true) throw new Error(`Credential ${key_name} is not MCP-accessible`)
  return row
}

function choose(rows, key_name, pid, env) {
  if (!pid && !env) {
    const preset = rows.find((r) => r.is_default === true)
    if (preset) return preset
  }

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
 * Stores an already-encrypted value with agent access off. It becomes the name-only default only if
 * nothing answers that name yet: no default, and no global row (which name-only lookups fall back to).
 * @returns {Promise<{ id: string, name: string }>}
 */
export async function captureCredential(supabase, { name, encryptedValue, description, project_id, environment }) {
  const pid = projectId(project_id) ?? null
  const env = oneOf(environment, ['development', 'live', 'both']) ?? null
  const key_name = name.toUpperCase().replace(/\s+/g, '_')

  const current = await supabase.from('credentials').select('is_default, tier').eq('key_name', key_name)
  if (current.error || !current.data) throw new Error(`Could not store ${key_name}: database error`)

  const insert = (is_default) =>
    supabase
      .from('credentials')
      .insert({
        name,
        key_name,
        value: encryptedValue,
        // DB check constraint allows only 'global' | 'project' — derive from scope.
        tier: pid ? 'project' : 'global',
        project_id: pid,
        environment: env,
        is_default,
        is_mcp_accessible: false,
        notes: description ?? null,
      })
      .select('id, name')
      .single()

  const first = !current.data.some((r) => r.is_default || r.tier === 'global')
  let { data, error } = await insert(first)
  // Another capture may have taken the default between the check and the insert: retry once without it.
  if (first && error?.code === '23505') ({ data, error } = await insert(false))

  if (error?.code === '23505') {
    throw new Error(`${key_name} is already stored for this ${pid ? 'project' : 'global scope'} and environment (${env ?? 'unlabeled'})`)
  }
  if (error?.code === '23503') throw new Error('Project not found')
  if (error || !data) throw new Error(`Could not store ${key_name}: database error`)
  return data
}
