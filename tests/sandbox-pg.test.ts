// The sandbox's project import against a real Postgres with the real migration chain, through importProjects itself.
// A throwaway container named as importProjects expects; no Docker means SKIPPED.
// minimal: no MC_TEST_PG_URL mode, because importProjects only talks to a container.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { importProjects, query } from '../scripts/sandbox.mjs'

const id = `mc-sbx-pg-${process.pid}`
const name = `supabase_db_${id}`
const supabaseDir = join(__dirname, '..', 'supabase')
const docker = (args: string[], timeout = 120_000) => spawnSync('docker', args, { encoding: 'utf8', timeout, windowsHide: true })
let ready = false

const project = (slug: string) => ({ id: randomUUID(), name: `Fixture ${slug}`, slug, tier: 2, protected: false, stage: 'idea' })
const kept = project('kept')
const gone = project('gone')
const addTask = () => query(id, `INSERT INTO tasks (title, project_id) VALUES ('made up', '${gone.id}')`)
const slugs = () => query(id, 'SELECT string_agg(slug, \',\' ORDER BY slug) FROM projects')

beforeAll(() => {
  if (docker(['info', '--format', '{{.ServerVersion}}'], 60_000).status !== 0) return
  // throwaway local container, trust auth, never exposed on a port
  if (docker(['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'pgvector/pgvector:pg16'], 300_000).status !== 0) return
  let up = false
  for (let i = 0; i < 60 && !up; i++) {
    up = docker(['exec', name, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-At', '-c', 'select 1'], 10_000).stdout?.trim() === '1'
    if (!up) spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1000)'])
  }
  if (!up) return
  query(id, readFileSync(join(supabaseDir, 'ci', 'bootstrap.sql'), 'utf8'))
  for (const f of readdirSync(join(supabaseDir, 'migrations')).filter(f => f.endsWith('.sql')).sort()) {
    query(id, readFileSync(join(supabaseDir, 'migrations', f), 'utf8'))
  }
  ready = true
}, 600_000)

afterAll(() => { docker(['rm', '-f', name], 30_000) }, 60_000)

describe('project import on a real database', () => {
  beforeEach(async (ctx) => {
    if (!ready) ctx.skip('Docker or the test database is not available')
    query(id, 'DELETE FROM credentials; DELETE FROM projects;')
    await importProjects(id, [kept, gone])
    addTask()
  }, 60_000)

  it('imports, and changes nothing when nothing differs', async () => {
    expect(await importProjects(id, [kept, gone])).toMatchObject({ removed: [], written: 0, total: 2 })
    expect(slugs()).toBe('gone,kept')
  })

  it('removes a project whose counts are still the ones shown', async () => {
    let shown: string[] = []
    const result = await importProjects(id, [kept], { removeMissing: true, confirm: async (lines: string[]) => { shown = lines; return true } })
    expect(shown.join('\n')).toContain('tasks 1')
    expect(result.removed).toHaveLength(1)
    expect(slugs()).toBe('kept')
    expect(query(id, 'SELECT count(*) FROM tasks')).toBe('0')
  })

  it('removes nothing when a count changed after it was shown', async () => {
    const confirm = async () => { addTask(); return true }
    await expect(importProjects(id, [kept], { removeMissing: true, confirm })).rejects.toThrow('changed after you were shown them')
    expect(slugs()).toBe('gone,kept')
    expect(query(id, 'SELECT count(*) FROM tasks')).toBe('2')
  })

  it('removes nothing when a key was stored for the project after the question', async () => {
    const confirm = async () => {
      query(id, `INSERT INTO credentials (name, key_name, value, tier, project_id) VALUES ('n', 'MADE_UP', 'ciphertext-placeholder', 'project', '${gone.id}')`)
      return true
    }
    await expect(importProjects(id, [kept], { removeMissing: true, confirm })).rejects.toThrow()
    expect(slugs()).toBe('gone,kept')
  })
})
