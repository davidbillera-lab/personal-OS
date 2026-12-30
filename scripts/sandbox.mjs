// The local sandbox: npm run sandbox:setup / sandbox:start / sandbox:stop. See docs/runbooks/sandbox.md.
// `supabase start` and `supabase status` print keys: their output is captured and never shown as it is.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { cpSync, existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { createClient } from '@supabase/supabase-js'
import {
  ADD_RULE, ANON_LOCK_SQL, FIREWALL_QUERY, IMPORTED_MARK, OWNER_EMAIL, RULE_NAME, SANDBOX, appExitProblem, canDecrypt, childEnv, chooseEncryptionKey,
  cliVersion, dockerEndpointProblem, envFileText, firewallProblem, linkCountSql, makeApiSecrets, noDatabaseProblem, oldStackProblem, placeProblem, planProjectImport,
  projectImportSql, readProjectList, readSettings, removalLines, sandboxSettings, settingsProblem, signedBy, signsWith, stopOnFailure, withApiSecrets,
} from './lib/sandbox.mjs'
import { takeLock } from './lib/sandbox-lock.mjs'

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

/**
 * The Supabase CLI's own work folder, generated (and gitignored) so that no checkout has a config an ordinary
 * `supabase` command would pick up. Migrations are copied fresh: one that was removed must not linger.
 */
export function prepareWorkdir(root, work = join(root, 'sandbox', 'work')) {
  const migrations = join(work, 'supabase', 'migrations')
  rmSync(migrations, { recursive: true, force: true })
  cpSync(join(root, 'supabase', 'migrations'), migrations, { recursive: true })
  const secrets = apiSecrets(work)
  writeFileSync(join(work, 'supabase', 'signing_keys.json'), JSON.stringify([secrets.signingKey]), { mode: 0o600 })
  writeFileSync(join(work, 'supabase', 'config.toml'), withApiSecrets(readFileSync(join(root, 'sandbox', 'config.toml'), 'utf8'), secrets), { mode: 0o600 })
  return work
}

// Stop takes no lock, so it must not rewrite the folder under a running setup or start.
export const stopWorkdir = (root, work = join(root, 'sandbox', 'work')) =>
  existsSync(join(work, 'supabase', 'config.toml')) ? work : prepareWorkdir(root, work)

// Made once and kept in the gitignored work folder. Losing them loses no data: setup writes the new ones to the env file.
function apiSecrets(work) {
  const path = join(work, 'supabase', 'api-secrets.json')
  try {
    const kept = JSON.parse(readFileSync(path, 'utf8'))
    if (kept.jwtSecret && kept.publishableKey && kept.secretKey && kept.signingKey?.kid) return kept
  } catch {} // missing or damaged: make new ones
  const made = makeApiSecrets()
  writeFileSync(path, JSON.stringify(made), { mode: 0o600 })
  return made
}

/** True if both API keys in the settings were signed for this sandbox. The CLI signs them anew on every `status`. */
export const hasOwnKeys = (work, settings) => [settings.NEXT_PUBLIC_SUPABASE_ANON_KEY, settings.SUPABASE_SERVICE_ROLE_KEY]
  .every((key) => signedBy(key, apiSecrets(work).signingKey.kid))

const fromConfig = (work, pattern) => pattern.exec(readFileSync(join(work, 'supabase', 'config.toml'), 'utf8'))[1]

async function usesOwnSecrets(work) {
  const port = fromConfig(work, /^\[api\][^[]*?^port = (\d+)/m)
  // A new connection each time: one kept from before a restart is dead.
  const jwks = await fetch(`http://127.0.0.1:${port}/auth/v1/.well-known/jwks.json`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(30_000) })
    .then((r) => r.json(), () => null)
  return signsWith(jwks, apiSecrets(work).signingKey.kid)
}

const runningContainers = (projectId) => run('docker', ['ps', '--filter', `label=com.supabase.cli.project=${projectId}`, '--format', '{{.Names}}'], { timeout: 60_000 })

export async function startStack(work) {
  const projectId = fromConfig(work, /^project_id = "(.+)"/m)
  const before = runningContainers(projectId)
  let startedHere = before.status === 0 && !before.stdout.trim() // if Docker cannot say, it is not ours to stop
  await stopOnFailure(() => startedHere, () => supabase(work, ['stop']), async () => {
    supabase(work, ['start'])
    // `start` leaves a running stack as it was, so one started with other keys has to be stopped first.
    if (!await usesOwnSecrets(work)) {
      console.log('Restarting the local Supabase so that it uses this sandbox\'s own API keys. The data is kept.')
      supabase(work, ['stop'])
      startedHere = true
      supabase(work, ['start'])
      if (!await usesOwnSecrets(work)) throw new Error('The local Supabase does not use this sandbox\'s own API keys, so it is not safe to use.')
    }
    supabase(work, ['migration', 'up', '--local']) // `start` applies migrations only to a brand new database
    query(projectId, ANON_LOCK_SQL) // after the migrations: new tables are granted to anon again
  })
}

export function stackKeys(work) {
  const s = readSettings(supabase(work, ['status', '-o', 'env']))
  if (!s.API_URL || !s.ANON_KEY || !s.SERVICE_ROLE_KEY) throw new Error('The local Supabase did not report its settings.')
  return { url: s.API_URL, anonKey: s.ANON_KEY, serverKey: s.SERVICE_ROLE_KEY }
}

export function query(projectId, sql) {
  const args = ['exec', '-i', `supabase_db_${projectId}`, 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-']
  const result = run('docker', args, { input: sql, timeout: 60_000 })
  if (result.status !== 0) throw new Error('The sandbox database refused a command. Nothing was changed by it.')
  return result.stdout.trim()
}

// Everything in the sandbox that only its encryption key can read.
const ENCRYPTED = '(SELECT value, created_at FROM credentials UNION ALL SELECT content, created_at FROM vault_items WHERE encrypted) s'
export const storedCount = (projectId) => Number(query(projectId, `SELECT count(*) FROM ${ENCRYPTED}`))

/** Refuses a key that cannot read what is stored: writing with it would leave the sandbox holding two keys. */
export function checkStoredKey(projectId, encryptionKey) {
  const value = query(projectId, `SELECT value FROM ${ENCRYPTED} ORDER BY created_at LIMIT 1`)
  if (value && !canDecrypt(value, encryptionKey)) {
    throw new Error('The encryption key in the env file cannot read the keys stored in the sandbox. Restore the right one from your password manager (see "Lost or wrong env file" in docs/runbooks/sandbox.md).')
  }
}

const queryJson = (projectId, sql) => JSON.parse(query(projectId, `SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM (${sql}) t`))

// Every foreign key to projects, asked of the database so that a later table cannot be left out.
const projectLinks = (projectId) => queryJson(projectId, `SELECT c.conrelid::regclass::text AS tbl, quote_ident(a.attname) AS col, c.confdeltype AS rule
  FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
  WHERE c.contype = 'f' AND c.confrelid = 'public.projects'::regclass`)

const linkedRows = (projectId, links, ids) => (links.length ? queryJson(projectId, linkCountSql(links, ids)) : [])
const sameRows = (a, b) => JSON.stringify(a.map((r) => JSON.stringify(r)).sort()) === JSON.stringify(b.map((r) => JSON.stringify(r)).sort())

/** `confirm` is asked before anything listed by `removeMissing` is deleted. */
export async function importProjects(projectId, list, { removeMissing = false, confirm = async () => false } = {}) {
  const current = queryJson(projectId, 'SELECT id, name, slug, tier, protected, stage FROM projects')
  const withKeys = queryJson(projectId, 'SELECT DISTINCT project_id AS id FROM credentials WHERE project_id IS NOT NULL').map((r) => r.id)
  const plan = planProjectImport(list, current, withKeys, removeMissing)
  const names = (rows) => rows.map((p) => p.name)
  if (plan.blocked.length) {
    throw new Error(`Stored keys belong to projects that are not in the list: ${names(plan.blocked).join(', ')}. No project was changed. Use a list that includes them, or delete those keys first.`)
  }
  if (plan.clash.length) {
    throw new Error(`These projects are not in the list but use the same short name (slug) as one that is: ${names(plan.clash).join(', ')}. No project was changed. Run setup with --remove-missing to replace them.`)
  }
  const ids = plan.remove.map((p) => p.id)
  const links = ids.length ? projectLinks(projectId) : []
  const shown = linkedRows(projectId, links, ids)
  if (ids.length && !await confirm(removalLines(plan.remove, shown))) {
    throw new Error('Nothing was removed, and no project was changed.')
  }
  try {
    query(projectId, projectImportSql(plan, links, shown)) // also when nothing differs: it records that a list was imported
  } catch (err) {
    if (sameRows(shown, linkedRows(projectId, links, ids))) throw err
    throw new Error('The records under those projects changed after you were shown them, so nothing was removed and no project was changed. Run setup again to see the new counts.')
  }
  return { removed: names(plan.remove), kept: names(plan.keep), written: plan.write.length, total: list.length }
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

export const ownerId = (projectId) =>query(projectId, `SELECT id FROM auth.users WHERE email = '${OWNER_EMAIL}'`)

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

export function checkCli() {
  const result = run('supabase', ['--version'], { timeout: 60_000 })
  const { problem, warning } = cliVersion(result.status === 0 ? result.stdout : '')
  if (problem) throw new Error(problem)
  if (warning) console.log(warning)
}

export function checkDocker() {
  const context = run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { timeout: 60_000 })
  if (context.status !== 0) throw new Error('Docker did not answer. Install or repair Docker Desktop, then run this again.')
  // Both, whichever of the two Docker would let win.
  const endpoints = [context.stdout, ...(process.env.DOCKER_HOST ? [process.env.DOCKER_HOST] : [])]
  const problem = endpoints.map(dockerEndpointProblem).find(Boolean)
  if (problem) throw new Error(problem)
}

function checkOldStack() {
  const result = run('docker', ['ps', '--filter', `label=com.supabase.cli.project=${SANDBOX.oldProjectId}`, '--format', '{{.Names}}'], { timeout: 60_000 })
  if (result.status !== 0) throw new Error('Docker is not running. Start Docker Desktop, then run this again.')
  const problem = oldStackProblem(result.stdout)
  if (problem) throw new Error(problem)
}

async function confirmRemoval(lines) {
  console.log(`\nThese projects are not in the list and would be DELETED from the sandbox, with what is listed under each:\n${lines.join('\n')}`)
  if (!process.stdin.isTTY) throw new Error('Run this in a normal terminal window so the removal can be confirmed.')
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  // Without this, Ctrl+C leaves the question hanging and the steps already done are never reported.
  const stopped = new AbortController()
  prompt.on('SIGINT', () => stopped.abort())
  try {
    return await prompt.question('Type REMOVE to delete them, or press Enter to stop: ', { signal: stopped.signal }) === 'REMOVE'
  } catch {
    return false
  } finally {
    prompt.close()
  }
}

export function checkFirewall() {
  const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', FIREWALL_QUERY], { timeout: 120_000 })
  const problem = firewallProblem(result.status === 0 ? result.stdout : '')
  if (problem) {
    throw new Error(`Firewall check failed: ${problem}. Without it other devices on your network could reach the sandbox.\n` +
      `Open PowerShell as administrator. If a rule named ${RULE_NAME} already exists, delete it first, then add it:\n\n` +
      `  netsh advfirewall firewall delete rule name=${RULE_NAME}\n\n  ${ADD_RULE}\n`)
  }
}

const envPath = (root) => join(root, '.env.local')
const readEnvFile = (root) => (existsSync(envPath(root)) ? readFileSync(envPath(root), 'utf8') : null)

/**
 * The password prompt leaves time for the settings file to be edited, restored or deleted, and writing over that
 * could lose its key. `before` is what setup read at the start (null: there was no file).
 */
export function publishSettings(root, before, text, checkKey) {
  if (readEnvFile(root) !== before) {
    throw new Error('The env file in this folder was changed, added or removed while setup was running, so setup left it as it is. ' +
      'Make sure the folder holds the file you want (its encryption key should match your password manager), then run npm run sandbox:setup again.')
  }
  checkKey()
  // Written beside it and renamed, so a crash cannot leave a half-written file without its key.
  const draft = join(root, '.env.sandbox-draft.local')
  writeFileSync(draft, text, { mode: 0o600 })
  renameSync(draft, envPath(root))
}

export function readListFile(listPath) {
  const how = 'Make it first (step 4 of docs/runbooks/sandbox.md), then run: npm run sandbox:setup <path to that file>. Nothing was done.'
  if (!listPath) throw new Error(`Give the path of the project list. ${how}`)
  try {
    return readFileSync(resolve(listPath), 'utf8')
  } catch {
    throw new Error(`There is no readable project list at ${resolve(listPath)}. ${how}`)
  }
}

async function setup(root, listPath, removeMissing) {
  const list = readProjectList(readListFile(listPath))
  const existing = readEnvFile(root)
  chooseEncryptionKey(existing, 0, () => '') // refuses a file that is not ours before anything starts

  const done = []
  try {
    console.log('Starting the local Supabase. The first time takes several minutes.')
    const work = prepareWorkdir(root)
    await startStack(work)
    done.push('the local database was started and brought up to date')
    const stored = storedCount(SANDBOX.projectId)
    const encryptionKey = chooseEncryptionKey(existing, stored, () => randomBytes(32).toString('hex'))
    checkStoredKey(SANDBOX.projectId, encryptionKey)

    // With no keys, no login and no list imported yet, what is there came with the database.
    const fresh = !stored && !ownerId(SANDBOX.projectId)
      && query(SANDBOX.projectId, "SELECT obj_description('public.projects'::regclass, 'pg_class')") !== IMPORTED_MARK
    const result = await importProjects(SANDBOX.projectId, list, { removeMissing: removeMissing || fresh, confirm: fresh ? async () => true : confirmRemoval })
    done.push('the project list was loaded')
    console.log(`Projects: ${result.total} in the list, ${result.written} added or changed.`)
    if (result.removed.length) console.log(`Removed${fresh ? ' (placeholders that came with the new database)' : ''}: ${result.removed.join(', ')}`)
    if (result.kept.length) console.log(`Kept, though not in the list: ${result.kept.join(', ')}. To delete them, run setup again with --remove-missing.`)

    const keys = stackKeys(work)
    const id = ownerId(SANDBOX.projectId)
    const password = await askPassword(Boolean(id))
    const owner = password ? await saveOwner(SANDBOX.projectId, keys, password) : id
    if (password) done.push('the login was saved')

    publishSettings(root, existing, envFileText(sandboxSettings({ ...keys, encryptionKey, ownerId: owner })),
      () => checkStoredKey(SANDBOX.projectId, encryptionKey))
  } catch (err) {
    throw new Error(`${err.message}\n\nSetup did not finish. Already done: ${done.join('; ') || 'nothing'}. The env file was not written. Running setup again is safe.`)
  }
  console.log(`Setup is done. Sign in as ${OWNER_EMAIL}.

BACK UP THE ENCRYPTION KEY before you store anything real (docs/runbooks/sandbox.md, "Back up the encryption key").
It exists only in this folder's env file. git worktree remove, git clean -fdx or deleting this folder destroys it,
and every stored key is then unreadable.`)
}

const portAnswers = (port) => new Promise((done) => {
  const socket = connect({ host: '127.0.0.1', port, timeout: 5000 })
  const end = (ok) => { socket.destroy(); done(ok) }
  socket.once('connect', () => end(true)).once('error', () => end(false)).once('timeout', () => end(false))
})

const next = (root, args, env) => spawn(process.execPath, [join(root, 'node_modules', 'next', 'dist', 'bin', 'next'), ...args], { cwd: root, env, stdio: 'inherit' })
const finished = (child) => new Promise((done, fail) => child.once('error', fail).once('close', (code, signal) => done({ code, signal })))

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

  const volumes = run('docker', ['volume', 'ls', '--format', '{{.Name}}'], { timeout: 60_000 })
  if (volumes.status !== 0) throw new Error('Docker is not running. Start Docker Desktop, then run this again.')
  const missing = noDatabaseProblem(volumes.stdout, SANDBOX.projectId)
  if (missing) throw new Error(missing)

  const done = []
  try {
    await serve(root, settings, done)
  } catch (err) {
    throw new Error(`${err.message}\n\nDone before this: ${done.join('; ') || 'nothing'}. Stored keys are safe. ` +
      'If the local database is running, npm run sandbox:stop stops it and keeps the data.')
  }
}

async function serve(root, settings, done) {
  console.log('Starting the local Supabase.')
  const work = prepareWorkdir(root)
  await startStack(work)
  done.push('the local database was started and brought up to date')
  if (!hasOwnKeys(work, settings)) {
    throw new Error('The env file has other API keys than this sandbox uses (an older sandbox had the public default keys, or sandbox/work was deleted). ' +
      'Run npm run sandbox:setup again: it keeps the encryption key and the stored keys.')
  }
  checkStoredKey(SANDBOX.projectId, settings.CREDENTIAL_ENCRYPTION_KEY)
  if (ownerId(SANDBOX.projectId) !== settings.MC_OWNER_USER_ID) {
    throw new Error('The env file and the sandbox database do not belong together (the database has no such login). Run npm run sandbox:setup again: it keeps the encryption key.')
  }
  for (const port of [SANDBOX.apiPort, SANDBOX.dbPort]) {
    if (!await portAnswers(port)) throw new Error(`The local Supabase does not answer on port ${port}.`)
  }

  // The settings checked above win over the file, which Next reads again: an edit during the build must not run unchecked.
  // next.config.ts refuses the sandbox without the runner mark.
  const env = { ...childEnv(process.env), ...settings, MC_SANDBOX_RUNNER: '1' }
  const marker = join(root, '.next', 'sandbox-build')
  const id = buildId(root, settings)
  if (!id || !existsSync(marker) || readFileSync(marker, 'utf8') !== id) {
    console.log('Building the app. This takes a few minutes.')
    rmSync(marker, { force: true }) // a build that fails half way must not pass for the old one
    if ((await finished(next(root, ['build'], env))).code !== 0) throw new Error('The build failed.')
    if (id && buildId(root, settings) !== id) throw new Error('The code in this folder changed while the app was being built. Run npm run sandbox:start again.')
    if (id) writeFileSync(marker, id)
    done.push('the app was built')
  }

  console.log(`\nSandbox: open http://127.0.0.1:${SANDBOX.appPort} in your browser.\nThis window stays busy while the app runs. Press Ctrl+C here to stop it. Stored keys stay.\n`)
  let interrupted = false
  process.on('SIGINT', () => { interrupted = true }) // the app gets Ctrl+C too; wait for it to close
  const { code, signal } = await finished(next(root, ['start', '-H', '127.0.0.1', '-p', String(SANDBOX.appPort)], env))
  const failure = appExitProblem(code, signal, interrupted)
  if (failure) throw new Error(failure)
  console.log('The app has stopped. The local Supabase is still running: npm run sandbox:stop stops it and keeps the data.')
}

async function main([command, ...args]) {
  const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
  if (!['setup', 'start', 'stop'].includes(command)) throw new Error('Use: npm run sandbox:setup, sandbox:start or sandbox:stop')
  const unknown = args.find((a) => a.startsWith('-') && !(command === 'setup' && a === '--remove-missing'))
  if (unknown) throw new Error(`Unknown option ${unknown}. Nothing was done.`)
  checkPlace(root)
  if (command === 'stop') {
    checkDocker() // or a stack of the same name on another engine would be stopped instead
    supabase(stopWorkdir(root), ['stop'])
    return console.log('The sandbox has stopped. Its data is kept.')
  }
  // Held until this process ends: a second setup or start, from any folder, is refused before it starts or chooses anything.
  await takeLock(SANDBOX.projectId)
  checkCli()
  checkDocker()
  checkOldStack()
  checkFirewall()
  await (command === 'setup' ? setup(root, args.find((a) => !a.startsWith('-')), args.includes('--remove-missing')) : start(root))
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`\n${err.message}`)
    process.exitCode = 1
  })
}
