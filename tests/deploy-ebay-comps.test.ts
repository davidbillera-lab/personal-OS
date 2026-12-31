import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { deployEbayComps, sourceProblem } from '../scripts/deploy-ebay-comps.mjs'

const SOURCE = readFileSync('supabase/functions/ebay-sold-comps/index.ts', 'utf8')
const REF = 'abcdefghijklmnopqrst'

// The function's real handler, run in node: its imports are replaced, and any database use throws.
type Handler = (req: Request) => Promise<Response>
const noDatabase = () => ({ from: () => { throw new Error('the database was touched') } })
function loadHandler(createClient: () => object = noDatabase): Handler {
  const code = ts.transpileModule(SOURCE.replace(/^import .*$/gm, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  let handler: Handler | undefined
  const deno = { env: { get: () => undefined }, serve: (h: Handler) => { handler = h } }
  new Function('Deno', 'createClient', 'comparable', 'sharesQueryWords', code)(deno, createClient, null, null)
  return handler!
}

const servers: Server[] = []
async function serve(handler: Handler) {
  const server = createServer(async (req, res) => {
    const answer = await handler(new Request('http://127.0.0.1/', { method: req.method }))
    res.writeHead(answer.status, Object.fromEntries(answer.headers))
    res.end(await answer.text())
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/functions/v1/ebay-sold-comps`
}

let dir: string, ran: string, newUrl: string, oldUrl: string
const cli = (exit = 0) => {
  const file = join(dir, `cli-${exit}.cjs`)
  writeFileSync(file, `require('fs').writeFileSync(${JSON.stringify(ran)}, JSON.stringify(process.argv.slice(2))); process.exit(${exit})`)
  return [process.execPath, file]
}
const wait = { attempts: 2, delayMs: 1 }

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ebay-deploy-'))
  ran = join(dir, 'ran.json')
  newUrl = await serve(loadHandler())
  // What the function on main answers to GET: it has no GET branch, so it is the non-POST refusal.
  oldUrl = await serve(async () => Response.json({ error: 'Method not allowed' }, { status: 405 }))
})
afterAll(() => {
  servers.forEach((s) => s.close())
  rmSync(dir, { recursive: true, force: true })
})

describe('the function', () => {
  it('names its reader on GET without a token or the database; other methods are unchanged', async () => {
    const handler = loadHandler()
    const get = await handler(new Request('http://x/', { method: 'GET' }))
    expect(get.status).toBe(200)
    expect(await get.json()).toEqual({ service: 'ebay-sold-comps', credentialReader: 'default-row-only' })
    expect((await handler(new Request('http://x/', { method: 'PUT' }))).status).toBe(405)
  })
})

describe('the function keeps its secrets', () => {
  // The credentials query, answered from `stored`. A request with the right token and no body gets 400, a wrong one 401.
  function fake() {
    const stored = { token: 'test-token-one', fail: false, loads: 0, limits: [] as AbortSignal[] }
    const read = async () => {
      stored.loads++
      if (stored.fail) return { data: null, error: { code: 'XX000', message: 'made up database detail' } }
      return { data: [{ key_name: 'EBAY_COMPS_SERVICE_TOKEN', value: stored.token }, { key_name: 'APIFY_API_TOKEN', value: 'test-apify' }], error: null }
    }
    const asked: unknown[][] = []
    const eq = (...args: unknown[]) => { asked.push(['eq', ...args]); return read() }
    const abortSignal = (limit: AbortSignal) => { stored.limits.push(limit); return { eq } }
    const filtered = (...args: unknown[]) => { asked.push(['in', ...args]); return { abortSignal } }
    const handler = loadHandler(() => ({ from: (table: string) => { asked.push(['from', table]); return { select: () => ({ in: filtered }) } } }))
    const post =(token: string) => handler(new Request('http://x/', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }))
    const call = async (token: string) => (await post(token)).status
    return { stored, asked, post, call }
  }
  afterEach(() => { vi.restoreAllMocks() })

  it('asks the credentials table for exactly its two names, default rows only', async () => {
    const { asked, call } = fake()
    await call('test-token-one')
    expect(asked).toEqual([['from', 'credentials'], ['in', 'key_name', ['EBAY_COMPS_SERVICE_TOKEN', 'APIFY_API_TOKEN']], ['eq', 'is_default', true]])
  })

  it('remembers a failed load for 10 seconds, then loads again and recovers', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { stored, call } = fake()
    stored.fail = true
    expect(await call('test-token-one')).toBe(500)
    stored.fail = false
    clock.mockReturnValue(1_000_000 + 9_999)
    expect(await call('test-token-one')).toBe(500)
    expect(stored.loads).toBe(1)
    clock.mockReturnValue(1_000_000 + 10_000)
    expect(await call('test-token-one')).toBe(400)
    expect(stored.loads).toBe(2)
  })
  it('gives the query a time limit', async () => {
    const limit = vi.spyOn(AbortSignal, 'timeout')
    const { stored, call } = fake()
    await call('test-token-one')
    expect(limit).toHaveBeenCalledWith(5_000)
    expect(stored.limits).toEqual([limit.mock.results[0].value])
  })
  it('keeps database text out of the reply and the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { stored, post } = fake()
    stored.fail = true
    const answer = await post('test-token-one')
    expect(answer.status).toBe(500)
    expect(await answer.json()).toEqual({ error: 'secret load: Error: credential load failed' })
    expect(log.mock.calls).toEqual([['[ebay-sold-comps] credential load failed, code XX000']])
  })
  it('reads again after 5 minutes; until then the old token still works and the new one does not', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const { stored, call } = fake()
    expect(await call('test-token-one')).toBe(400)
    stored.token = 'test-token-two'
    clock.mockReturnValue(1_000_000 + 5 * 60_000 - 1)
    expect(await call('test-token-one')).toBe(400)
    expect(await call('test-token-two')).toBe(401)
    clock.mockReturnValue(1_000_000 + 5 * 60_000)
    expect(await call('test-token-two')).toBe(400)
    expect(await call('test-token-one')).toBe(401)
    expect(stored.loads).toBe(2)
  })
  it('shares one load between calls made at once', async () => {
    const { stored, call } = fake()
    expect(await Promise.all([call('test-token-one'), call('test-token-one')])).toEqual([400, 400])
    expect(stored.loads).toBe(1)
  })
})

describe('deploy:ebay-comps', () => {
  const run = (args: string[], options: object) => deployEbayComps(args, { wait, checkOnly: false, ...options })

  it('deploys with the documented command and passes on the new reader', async () => {
    rmSync(ran, { force: true })
    await expect(run([REF], { cli: cli(), url: newUrl })).resolves.toContain('Passed')
    expect(JSON.parse(readFileSync(ran, 'utf8')).slice(0, 6)).toEqual(['functions', 'deploy', 'ebay-sold-comps', '--no-verify-jwt', '--project-ref', REF])
  })
  it('fails after a deploy that leaves the old function answering', async () => {
    await expect(run([REF], { cli: cli(), url: oldUrl })).rejects.toThrow(/HTTP 405[\s\S]*do NOT merge, and do NOT apply 042/)
  })
  it('fails when the CLI fails, even if the new reader is already there', async () => {
    await expect(run([REF], { cli: cli(1), url: newUrl })).rejects.toThrow('deploy failed')
  })
  it('only checks with --check, check, or the flag npm kept for itself', async () => {
    rmSync(ran, { force: true })
    for (const [args, options] of [[[REF, '--check'], {}], [[REF, 'check'], {}], [[REF], { checkOnly: true }]] as const) {
      await expect(run([...args], { cli: cli(), url: newUrl, ...options })).resolves.toContain('Passed')
      await expect(run([...args], { cli: cli(), url: oldUrl, ...options })).rejects.toThrow('did not answer')
    }
    expect(existsSync(ran)).toBe(false)
  })
  it('refuses a bad project ref or an extra argument before doing anything', async () => {
    rmSync(ran, { force: true })
    for (const args of [[], ['nope'], [`${REF}.evil.test/`], [REF, '--other']]) {
      await expect(run(args, { cli: cli(), url: newUrl })).rejects.toThrow('Nothing was done')
    }
    expect(existsSync(ran)).toBe(false)
  })
  it('refuses to deploy a reader that does not ask for the default row', async () => {
    const filter = '.eq("is_default", true)'
    expect(sourceProblem(SOURCE)).toBeNull()
    expect(sourceProblem(SOURCE.replace(filter, ''))).toContain('default row')
    expect(sourceProblem(SOURCE.replace(`${filter};`, `; // ${filter}`))).toContain('default row')
    // A filter on a later statement does not count, semicolons or not.
    expect(sourceProblem(`${SOURCE}\nconst a = await admin.from("credentials").select("value")\nawait other${filter}`)).toContain('default row')
    expect(sourceProblem(`${SOURCE}\nadmin.from("credentials").select("value");`)).toContain('default row')
    expect(sourceProblem(SOURCE.replace('const CREDENTIAL_READER', 'const OTHER'))).toContain('does not declare')

    const root = join(dir, 'old-checkout')
    mkdirSync(join(root, 'supabase', 'functions', 'ebay-sold-comps'), { recursive: true })
    writeFileSync(join(root, 'supabase', 'functions', 'ebay-sold-comps', 'index.ts'), SOURCE.replace(filter, ''))
    rmSync(ran, { force: true })
    await expect(run([REF], { root, cli: cli(), url: newUrl })).rejects.toThrow('Nothing was deployed')
    expect(existsSync(ran)).toBe(false)
  })
})
