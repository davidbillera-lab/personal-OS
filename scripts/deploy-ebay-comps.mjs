// npm run deploy:ebay-comps -- <project ref> [--check]
// The one way to deploy this eBay function: it refuses source whose credential query does not filter on the default
// row, and it does not pass until the deployed endpoint reports the default-row-only reader.
// It reads and prints no key. Running `supabase functions deploy` by hand skips all of this.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SERVICE = 'ebay-sold-comps'
const READER = 'default-row-only'

/** Why this source must not be deployed, or null. */
export function sourceProblem(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
  if (!code.includes(`const CREDENTIAL_READER = "${READER}"`) || !code.includes('credentialReader: CREDENTIAL_READER')) {
    return `it does not declare the "${READER}" credential reader`
  }
  // Each query is its chain of method calls, no further: a later statement needs no semicolon to be later.
  const reads = code.match(/from\(\s*["'`]credentials["'`]\s*\)(?:\s*\.\s*\w+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*/g) ?? []
  if (!reads.length || !reads.every((read) => /\.eq\(\s*["']is_default["']\s*,\s*true\s*\)/.test(read))) {
    return 'its query on the credentials table does not filter on the default row'
  }
  return null
}

/**
 * Starts the CLI. An npm-installed one on Windows is a `.cmd`, which only cmd.exe can start: its path is looked up
 * in PATH here, never in the current folder. Every argument must be fixed text or a checked value, as cmd reads them.
 */
function runCli([command, ...first], args, options) {
  const direct = spawnSync(command, [...first, ...args], options)
  if (process.platform !== 'win32' || !['ENOENT', 'EINVAL'].includes(direct.error?.code)) return direct
  const script = /\.(cmd|bat)$/i.test(command)
    ? command
    : (process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, `${command}.cmd`)).find((path) => existsSync(path))
  return script ? spawnSync(`"${script}" ${[...first, ...args].join(' ')}`, { ...options, shell: true }) : direct
}

/** Null once the function answers GET with the new reader; otherwise what it last answered. */
export async function waitForReader(url, { attempts = 24, delayMs = 5000 } = {}) {
  let last = 'no answer'
  for (let i = 0; i < attempts; i++) {
    if (i) await new Promise((done) => setTimeout(done, delayMs))
    try {
      const res = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000) })
      const body = await res.json().catch(() => null)
      if (res.status === 200 && body?.service === SERVICE && body.credentialReader === READER) return null
      last = `HTTP ${res.status}`
    } catch {
      last = 'no answer'
    }
  }
  return last
}

/**
 * @param {string[]} args
 * @param {{ root?: string, cli?: string[], url?: string, wait?: { attempts?: number, delayMs?: number }, checkOnly?: boolean }} [options]
 */
export async function deployEbayComps(args, {
  root = fileURLToPath(new URL('..', import.meta.url)),
  cli = ['supabase'],
  url, // tests point this at a local server
  wait,
  // `npm run x <ref> --check`, without the `--`, keeps the flag for npm itself: it must not turn into a deploy.
  checkOnly = process.env.npm_config_check === 'true',
} = {}) {
  const check = checkOnly || args.includes('--check') || args.includes('check')
  const [ref, ...extra] = args.filter((a) => a !== '--check' && a !== 'check')
  if (!/^[a-z0-9]{20}$/.test(ref ?? '') || extra.length) {
    throw new Error('Use: npm run deploy:ebay-comps -- <project ref> [--check]\nThe project ref is the 20 letters at the start of the Supabase URL. Nothing was done.')
  }
  const target = url ?? `https://${ref}.supabase.co/functions/v1/${SERVICE}`

  if (!check) {
    const problem = sourceProblem(readFileSync(join(root, 'supabase', 'functions', SERVICE, 'index.ts'), 'utf8'))
    if (problem) throw new Error(`The eBay function in this folder must not be deployed: ${problem}. Use the reviewed commit. Nothing was deployed.`)
    // `.` and not the folder's path: no argument may hold anything cmd.exe would read as more than text.
    const deploy = ['functions', 'deploy', SERVICE, '--no-verify-jwt', '--project-ref', ref, '--workdir', '.']
    const result = runCli(cli, deploy, { cwd: root, stdio: 'inherit', windowsHide: true, timeout: 10 * 60_000 })
    const stop = 'Do not go on to the next launch step (no merge, no migration 042).'
    if (result.error) throw new Error(`The Supabase CLI did not run: ${result.error.message}. Nothing is confirmed deployed. ${stop}`)
    if (result.status !== 0) throw new Error(`supabase functions deploy failed (its messages are above). ${stop} Fix that, then run this again.`)
  }

  const last = await waitForReader(target, wait)
  if (last) {
    throw new Error(`The new eBay reader did not answer at ${target} (last answer: ${last}).
Do not go on to the next launch step: do NOT merge, and do NOT apply 042_allow_duplicate_key_names.sql.
1. Check the project ref.
2. Run this again from the reviewed checkout, without --check, to deploy.
Once the change is merged, never put the old eBay function back: fix forward. Before that, see "Rollback" in
specs/2026-12-22-env-import.md.`)
  }
  return `Passed: ${SERVICE} on ${ref}: the endpoint reports the ${READER} reader.`
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  deployEbayComps(process.argv.slice(2)).then((message) => console.log(message), (err) => {
    console.error(`\n${err.message}`)
    process.exitCode = 1
  })
}
