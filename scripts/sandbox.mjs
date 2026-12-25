// The local sandbox: npm run sandbox:setup / sandbox:start / sandbox:stop. See docs/runbooks/sandbox.md.
// `supabase start` and `supabase status` print keys: their output is captured and never shown as it is.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient } from '@supabase/supabase-js'
import {
  ADD_RULE, OWNER_EMAIL, RULE_NAME, SANDBOX, canDecrypt, childEnv, chooseEncryptionKey, envFileText, firewallRuleProblem,
  firewallStateProblem, placeProblem, planProjectImport, projectImportSql, readProjectList, readSettings, sandboxSettings, settingsProblem,
} from './lib/sandbox.mjs'

const MIN_PASSWORD = 10

function run(cmd, args, options = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20, env: childEnv(process.env), ...options })
}

// Whole lines are dropped, not masked: anything that could hold a key is not shown at all.
function explain(result) {
  const lines = `${result.error?.message ?? ''}\n${result.stderr ?? ''}`.split(/\r?\n/)
    .filter((l) => l.trim() && !/key|secret|token|password|jwt|:\/\/|[A-Za-z0-9_\-+/=.]{40,}/i.test(l))
  return lines.slice(-12).join('\n')
}

function supabase(root, args) {
  const result = run('supabase', [...args, '--workdir', root], { timeout: 20 * 60_000 })
  if (result.status !== 0) throw new Error(`supabase ${args[0]} failed.\n${explain(result)}`)
  return result.stdout
}

export function startStack(root) {
  supabase(root, ['start'])
  supabase(root, ['migration', 'up', '--local']) // `start` applies migrations only to a brand new database
}

export function stackKeys(root) {
  const s = readSettings(supabase(root, ['status', '-o', 'env']))
  if (!s.API_URL || !s.ANON_KEY || !s.SERVICE_ROLE_KEY) throw new Error('The local Supabase did not report its settings.')
  return { url: s.API_URL, anonKey: s.ANON_KEY, serverKey: s.SERVICE_ROLE_KEY }
}

export function query(projectId, sql) {
  const args = ['exec', '-i', `supabase_db_${projectId}`, 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-']
  const result = run('docker', args, { input: sql, timeout: 60_000 })
  if (result.status !== 0) throw new Error('The sandbox database refused a command. Nothing was changed by it.')
  return result.stdout.trim()
}

const queryJson = (projectId, sql) => JSON.parse(query(projectId, `SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM (${sql}) t`))

export function importProjects(projectId, list) {
  const current = queryJson(projectId, 'SELECT id, name, slug, tier, protected, stage FROM projects')
  const withKeys = queryJson(projectId, 'SELECT DISTINCT project_id AS id FROM credentials WHERE project_id IS NOT NULL').map((r) => r.id)
  const plan = planProjectImport(list, current, withKeys)
  if (plan.blocked.length) {
    throw new Error(`Stored keys belong to projects that are not in the list: ${plan.blocked.map((p) => p.name).join(', ')}. Nothing was changed. Use a list that includes them, or delete those keys first.`)
  }
  if (plan.remove.length || plan.write.length) query(projectId, projectImportSql(plan))
  return { removed: plan.remove.length, written: plan.write.length, total: list.length }
}

/** Creates the login, or changes its password when one is given. Returns its id. */
export async function saveOwner(projectId, { url, serverKey }, password) {
  const admin = createClient(url, serverKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth.admin
  const id = ownerId(projectId)
  const { data, error } = id
    ? await admin.updateUserById(id, { password })
    : await admin.createUser({ email: OWNER_EMAIL, password, email_confirm: true })
  if (error) throw new Error(`The login could not be saved (${error.code ?? 'no code'}).`)
  return data.user.id
}

const ownerId = (projectId) => query(projectId, `SELECT id FROM auth.users WHERE email = '${OWNER_EMAIL}'`)

function askHidden(question) {
  if (!process.stdin.isTTY) throw new Error('Run this in a normal terminal window so the password can be typed.')
  return new Promise((done, fail) => {
    process.stdout.write(question)
    let typed = ''
    const { stdin } = process
    const finish = (action) => {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      process.stdout.write('\n')
      action()
    }
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') return finish(() => done(typed))
        if (c === '\u0003') return finish(() => fail(new Error('Stopped.')))
        if (c === '\u007f' || c === '\b') typed = typed.slice(0, -1)
        else if (c >= ' ') typed += c
      }
    }
    stdin.setEncoding('utf8')
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on('data', onData)
  })
}

async function askPassword(exists) {
  for (;;) {
    const first = await askHidden(exists
      ? `New password for ${OWNER_EMAIL} (press Enter to keep the current one): `
      : `Choose a password for ${OWNER_EMAIL} (at least ${MIN_PASSWORD} characters; nothing shows while you type): `)
    if (exists && !first) return null
    if (first.length < MIN_PASSWORD) console.log(`Too short: use at least ${MIN_PASSWORD} characters.`)
    else if (first !== await askHidden('Type it again: ')) console.log('Those two did not match. Try again.')
    else return first
  }
}

function checkPlace(root) {
  const git = (arg) => {
    const result = run('git', ['-C', root, 'rev-parse', '--path-format=absolute', arg])
    if (result.status !== 0) throw new Error('This folder is not a git worktree.')
    return realpathSync.native(result.stdout.trim())
  }
  const problem = placeProblem({ cwd: realpathSync.native(process.cwd()), top: git('--show-toplevel'), gitDir: git('--git-dir'), commonDir: git('--git-common-dir') })
    ?? (realpathSync.native(root) === realpathSync.native(process.cwd()) ? null : 'Run the copy of this script that is inside the mc-sandbox folder.')
  if (problem) throw new Error(`${problem} Nothing was done.`)
}

function checkFirewall() {
  const rule = run('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${RULE_NAME}`]).stdout ?? ''
  const problem = firewallRuleProblem(rule) ?? firewallStateProblem(run('netsh', ['advfirewall', 'show', 'allprofiles', 'state']).stdout ?? '')
  if (problem) {
    throw new Error(`Firewall check failed: ${problem}. Without it other devices on your network could reach the sandbox.\n` +
      `Open PowerShell as administrator. If a rule named ${RULE_NAME} already exists, delete it first, then add it:\n\n` +
      `  netsh advfirewall firewall delete rule name=${RULE_NAME}\n\n  ${ADD_RULE}\n`)
  }
}

const envPath = (root) => join(root, '.env.local')
const readEnvFile = (root) => (existsSync(envPath(root)) ? readFileSync(envPath(root), 'utf8') : null)

async function setup(root, listPath) {
  if (!listPath) throw new Error('Give the path of the project list: npm run sandbox:setup <path to the .json file>')
  const list = readProjectList(readFileSync(resolve(listPath), 'utf8'))
  const existing = readEnvFile(root)
  chooseEncryptionKey(existing, 0, () => '') // refuses a file that is not ours before anything starts

  console.log('Starting the local Supabase. The first time takes several minutes.')
  startStack(root)
  const stored = Number(query(SANDBOX.projectId, 'SELECT count(*) FROM credentials'))
  const encryptionKey = chooseEncryptionKey(existing, stored, () => randomBytes(32).toString('hex'))
  if (stored && !canDecrypt(query(SANDBOX.projectId, 'SELECT value FROM credentials ORDER BY created_at LIMIT 1'), encryptionKey)) {
    throw new Error('The encryption key in the env file cannot read the keys stored in the sandbox. Restore the right one from your password manager. Nothing was changed.')
  }

  const result = importProjects(SANDBOX.projectId, list)
  console.log(`Projects: ${result.total} in the list, ${result.written} added or changed, ${result.removed} removed.`)

  const keys = stackKeys(root)
  const id = ownerId(SANDBOX.projectId)
  const password = await askPassword(Boolean(id))
  const owner = password ? await saveOwner(SANDBOX.projectId, keys, password) : id

  // Written beside it and renamed, so a crash cannot leave a half-written file without its key.
  const draft = join(root, '.env.sandbox-draft.local')
  writeFileSync(draft, envFileText(sandboxSettings({ ...keys, encryptionKey, ownerId: owner })), { mode: 0o600 })
  renameSync(draft, envPath(root))
  console.log(`Setup is done. Sign in as ${OWNER_EMAIL}.\nBack up the encryption key now: see "Back up the encryption key" in docs/runbooks/sandbox.md.`)
}

const portAnswers = (port) => new Promise((done) => {
  const socket = connect({ host: '127.0.0.1', port, timeout: 5000 })
  const end = (ok) => { socket.destroy(); done(ok) }
  socket.once('connect', () => end(true)).once('error', () => end(false)).once('timeout', () => end(false))
})

const next = (root, args, env) => spawn(process.execPath, [join(root, 'node_modules', 'next', 'dist', 'bin', 'next'), ...args], { cwd: root, env, stdio: 'inherit' })
const finished = (child) => new Promise((done, fail) => child.once('error', fail).once('close', done))

// A build has the Supabase URL and public key inside it, so it is only good for the same commit AND the same settings.
function buildId(root, settings) {
  const git = (...args) => run('git', ['-C', root, ...args]).stdout?.trim()
  if (git('status', '--porcelain')) return null
  const fixed = [git('rev-parse', 'HEAD'), settings.NEXT_PUBLIC_SUPABASE_URL, settings.NEXT_PUBLIC_SUPABASE_ANON_KEY]
  return createHash('sha256').update(fixed.join('\n')).digest('hex')
}

async function start(root) {
  const text = readEnvFile(root)
  if (text === null) throw new Error('The sandbox is not set up yet. Run npm run sandbox:setup first.')
  const settings = readSettings(text)
  const problem = settingsProblem(settings)
  if (problem) throw new Error(`The env file here cannot be used: ${problem}. Run npm run sandbox:setup again.`)
  // Next would read these too, and some of them win over ours.
  const other = ['.env', '.env.production', '.env.production.local'].find((name) => existsSync(join(root, name)))
  if (other) throw new Error(`Remove ${other} from this folder: the sandbox uses only the file that setup writes.`)

  console.log('Starting the local Supabase.')
  startStack(root)
  for (const port of [SANDBOX.apiPort, SANDBOX.dbPort]) {
    if (!await portAnswers(port)) throw new Error(`The local Supabase does not answer on port ${port}.`)
  }

  const env = childEnv(process.env)
  const marker = join(root, '.next', 'sandbox-build')
  const id = buildId(root, settings)
  if (!id || !existsSync(marker) || readFileSync(marker, 'utf8') !== id) {
    console.log('Building the app. This takes a few minutes.')
    rmSync(marker, { force: true }) // a build that fails half way must not pass for the old one
    if (await finished(next(root, ['build'], env)) !== 0) throw new Error('The build failed.')
    if (id) writeFileSync(marker, id)
  }

  console.log(`\nSandbox: http://127.0.0.1:${SANDBOX.appPort}\nPress Ctrl+C to stop the app. Stored keys stay.\n`)
  process.on('SIGINT', () => {}) // the app gets Ctrl+C too; wait for it to close
  await finished(next(root, ['start', '-H', '127.0.0.1', '-p', String(SANDBOX.appPort)], env))
  console.log('The app has stopped. The local Supabase is still running: npm run sandbox:stop stops it and keeps the data.')
}

async function main([command, arg]) {
  const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
  if (!['setup', 'start', 'stop'].includes(command)) throw new Error('Use: npm run sandbox:setup, sandbox:start or sandbox:stop')
  checkPlace(root)
  if (command === 'stop') {
    supabase(root, ['stop'])
    return console.log('The sandbox has stopped. Its data is kept.')
  }
  checkFirewall()
  await (command === 'setup' ? setup(root, arg) : start(root))
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`\n${err.message}`)
    process.exitCode = 1
  })
}
