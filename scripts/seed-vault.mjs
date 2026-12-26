/**
 * Bulk-import credentials into the Mission Control vault.
 * Run once: node scripts/seed-vault.mjs
 *
 * Uses AES-256-GCM (same algorithm as lib/crypto.ts) so values are readable
 * by the app's revealCredential() server action.
 */

import { createCipheriv, randomBytes } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { logEntry, LOG_FAILED } from './lib/credential-audit.mjs'
import { pickSeedRow } from './lib/credential-default.mjs'

// Load secrets from an external file (scripts/seed-vault.secrets.json)
// This file MUST be gitignored. If it's not present, the script will abort.
const secretsPath = process.env.SEED_VAULT_SECRETS_FILE || join(process.cwd(), 'scripts', 'seed-vault.secrets.json')
let secrets
try {
  secrets = JSON.parse(readFileSync(secretsPath, 'utf8'))
} catch (err) {
  console.error('[seed-vault] Missing secrets file:', secretsPath)
  console.error('Create the file and include ENCRYPTION_KEY, SUPABASE_URL, SERVICE_ROLE_KEY, and credentials array. THIS FILE MUST NOT BE COMMITTED.')
  process.exit(1)
}

const ENCRYPTION_KEY = secrets.ENCRYPTION_KEY
const SUPABASE_URL = secrets.SUPABASE_URL
const SERVICE_ROLE_KEY = secrets.SERVICE_ROLE_KEY

function encrypt(plaintext) {
  const key = Buffer.from(ENCRYPTION_KEY, 'hex')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()
  return iv.toString('hex') + authTag.toString('hex') + encrypted.toString('hex')
}

// project_id values — null = global
const PROJECT_IDS = {
  // These will be inserted as project-scoped once we have the UUIDs.
  // For now, all project-scoped ones use null and can be re-associated later.
}

const credentials = secrets.credentials || []

async function upsertCredential(cred) {
  const encrypted = encrypt(cred.value)
  const body = {
    name: cred.name,
    key_name: cred.key_name,
    value: encrypted,
    tier: cred.tier,
    project_id: cred.project_id,
    is_mcp_accessible: cred.is_mcp_accessible,
    notes: cred.notes ?? null,
  }

  // key_name is unique only among default rows (migration 040), and on_conflict cannot target a partial index:
  // find the default row, then update it by id or insert a new default.
  const table = `${SUPABASE_URL}/rest/v1/credentials`
  const headers = {
    apikey: SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'return=minimal',
  }
  const found = await fetch(
    `${table}?key_name=eq.${encodeURIComponent(cred.key_name)}&is_default=eq.true&select=id`,
    { headers }
  )
  if (!found.ok) return failed(cred, found)
  let [existing] = await found.json()

  // The log takes names and ids only. A failed entry is reported, not treated as a failed save.
  const log = async (action, row) => {
    const entry = logEntry(action, 'seed-vault', { ...row, key_name: cred.key_name })
    const res = await fetch(`${SUPABASE_URL}/rest/v1/credential_access_log`, { method: 'POST', headers, body: JSON.stringify(entry) })
    if (!res.ok) console.error(LOG_FAILED)
  }
  const returning = { ...headers, Prefer: 'return=representation' }
  const columns = 'select=id,project_id,environment'

  if (!existing) {
    const same = await fetch(`${table}?key_name=eq.${encodeURIComponent(cred.key_name)}&select=id,updated_at,tier,project_id`, { headers })
    if (!same.ok) return failed(cred, same)
    const row = pickSeedRow(await same.json(), cred)
    if (row === 'ambiguous') {
      console.error(`  ✗ ${cred.key_name} — stored without a default and it is not clear which row is meant. Use "Make default" on the vault page.`)
      return false
    }
    if (!row) {
      const added = await fetch(`${table}?${columns}`, { method: 'POST', headers: returning, body: JSON.stringify({ ...body, is_default: true }) })
      if (!added.ok) return failed(cred, added)
      await log('add', (await added.json())[0])
      return true
    }
    const promoted = await fetch(`${SUPABASE_URL}/rest/v1/rpc/make_default_credential`, {
      method: 'POST', headers, body: JSON.stringify({ p_id: row.id, p_updated_at: row.updated_at }),
    })
    if (!promoted.ok) return failed(cred, promoted)
    await log('make_default', row)
    existing = row
  }

  // The changed rows come back: an update that matches no row still answers OK.
  const res = await fetch(`${table}?id=eq.${existing.id}&${columns}`, { method: 'PATCH', headers: returning, body: JSON.stringify(body) })
  if (!res.ok) return failed(cred, res)
  const [changed] = await res.json()
  if (!changed) {
    console.error(`  ✗ ${cred.key_name} — the stored row was gone, nothing updated`)
    return false
  }
  await log('replace', changed)
  return true
}

// Name, status and error code only: the response body can include the failing row.
async function failed(cred, res) {
  const { code } = await res.json().catch(() => ({}))
  console.error(`  ✗ ${cred.key_name} — HTTP ${res.status}${code ? ` (${code})` : ''}`)
  return false
}

async function main() {
  console.log(`Seeding ${credentials.length} credentials into Mission Control vault…\n`)
  let ok = 0
  let fail = 0
  for (const cred of credentials) {
    const success = await upsertCredential(cred)
    if (success) {
      console.log(`  ✓ ${cred.key_name}`)
      ok++
    } else {
      fail++
    }
  }
  console.log(`\nDone — ${ok} inserted/updated, ${fail} failed.`)
}

main().catch(err => { console.error(err); process.exit(1) })
