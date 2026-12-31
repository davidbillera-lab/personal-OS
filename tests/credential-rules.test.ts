import { describe, expect, it } from 'vitest'
import { parseEnv } from '../lib/env-parse'
import {
  buildCandidates, buildImportRows, isKeyName, keptText, noteText, resultText,toSaveRows, tooBigToSend,
  copyValue, dropFlight, landFlight, newFlight, startFlight, valueToSend,
  deleteText, draftChanged, keepOnly, landReveal, makeDefaultText, mergeRefresh, standing, unfoundText, type NameRow, type Standing, selectAllNew, tickRow, movedAway, movedText, newest, nowText, revealKey,MAX_EXAMPLES, MAX_REQUEST_BYTES, MAX_ROWS, MAX_VALUE_BYTES, type PreviewRow,
} from '../lib/credential-rules'
import { valueProblem } from '../scripts/lib/credential-rules.mjs'

const preview = (key_name: string, status: 'new' | 'existing' = 'new'): PreviewRow => ({ key_name, status, category: 'Other', others: [], stored: status === 'existing' ? { id: 'i', updated_at: 'v1' } : null })

describe('key names', () => {
  it('accepts ordinary names', () => {
    for (const name of ['A', '_X', 'stripe_key_2', 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY']) expect(isKeyName(name)).toBe(true)
  })
  it('refuses fragments of secret text', () => {
    for (const name of ['', '1A', 'a.b', 'a-b', 'a+b', 'Qk9'.repeat(14), 'A_'.repeat(51), 7]) expect(isKeyName(name)).toBe(false)
  })
  it('refuses a name shaped like a pasted token, in any letter case', () => {
    // Made up, and joined from pieces so that secret scanners stay quiet.
    const run = (n: number) => 'Fake0'.repeat(n).slice(0, n)
    const prefixes: [string, number][] = [['sk_live_', 24], ['rk_test_', 24], ['pk_live_', 24], ['whsec_', 32], ['ghp_', 36], ['ghs_', 36],
      ['github_pat_', 22], ['sbp_', 24], ['sb_secret_', 22], ['sb_publishable_', 22], ['AKIA', 16], ['ASIA', 16],
      ['apify_api_', 36], ['AIza', 35], [`re_${run(8)}_`, 24], ['vcp_', 32]]
    for (const [prefix, length] of prefixes) {
      const token = prefix + run(length)
      for (const name of [token, token.toUpperCase()]) expect(isKeyName(name), prefix).toBe(false)
    }
    expect(isKeyName(['KEY', 'sk', 'live', run(24)].join('_'))).toBe(false)
  })
  it('keeps real names that start the same way', () => {
    for (const name of ['SK_LIVE_KEY', 'STRIPE_SK_LIVE_SECRET_KEY', 'GITHUB_PAT_TOKEN', 'SBP_ACCESS_TOKEN', 'AKIA_REGION',
      'WHSEC_SIGNING_SECRET', 'SB_SECRET_KEY', 'ASIA_PACIFIC_REGION_ENDPOINT',
      'APIFY_API_TOKEN', 'RE_ENCRYPTION_MIGRATION_KEY', 'AIZA_PROJECT_ID']) expect(isKeyName(name), name).toBe(true)
  })
})

describe('import screen rules', () => {
  it('never offers a fragment of a broken paste as a key', () => {
    const fragment = 'MIIEvQIBADAN'.repeat(4)
    const { candidates, problems } = buildCandidates(parseEnv(`PEM="-----BEGIN\n${fragment}=x\nabc123==\nOK=1\n`), 'development')
    expect(candidates.map(c => c.key)).toEqual(['PEM', 'OK'])
    expect(problems.map(p => p.line)).toEqual([2, 3])
    expect(JSON.stringify(problems)).not.toContain('MIIE')
    expect(JSON.stringify(problems)).not.toContain('abc123')
  })

  it('keeps a quoted value made of = signs, and still refuses an unquoted one', () => {
    const { candidates, problems } = buildCandidates(parseEnv('FIELD_SEPARATOR="="\nSTRAY==\n'), 'live')
    expect(candidates.map(c => [c.key, c.value])).toEqual([['FIELD_SEPARATOR', '=']])
    expect(problems.map(p => p.line)).toEqual([2])
  })

  it('skips a value of only spaces instead of letting it fail the whole batch', () => {
    const { candidates, problems } = buildCandidates(parseEnv('BLANK="   "\nOK=1\n'), 'development')
    expect(candidates.map(c => c.key)).toEqual(['OK'])
    expect(problems).toEqual([{ line: 1, reason: 'the value is only spaces, skipped' }])
    expect(valueProblem(' \n ')).toBe('the value is empty')
    expect(valueProblem(' a ')).toBeNull()
  })

  it('ticks only new keys with nothing wrong, and sends only ticked rows', () => {
    const text = `NEW_ONE=a\nSTORED=b\nPLACEHOLDER=changeme\nSTRIPE=${'sk_' + 'live_' + 'FAKE'}\nDOLLAR=x$HOME\n`
    const { candidates } = buildCandidates(parseEnv(text), 'development')
    const rows = buildImportRows(candidates, candidates.map(c => preview(c.key, c.key === 'STORED' ? 'existing' : 'new')), 'development')
    expect(rows.filter(r => r.ticked).map(r => r.key)).toEqual(['NEW_ONE'])
    expect(toSaveRows(rows)).toEqual([
      { key_name: 'NEW_ONE', value: 'a', category: 'Other', stored: null },
    ])
  })

  it('words the note and the result', () => {
    expect(noteText({ status: 'new', others: [null] }, 'live')).toBe('An unlabeled copy is already stored and is left alone. This adds a Live copy.')
    expect(noteText({ status: 'new', others: ['development', null] }, 'live')).toBe('Development and unlabeled copies are already stored and are left alone. This adds a Live copy.')
    expect(noteText({ status: 'existing', others: ['live'] }, 'development')).toBe('')
    expect(noteText({ status: 'new', others: ['live'], choose: 'project' }, 'development')).toMatch(/This adds a Development copy\. Agents that name this project .* asked to choose one\.$/)
    expect(resultText({ added: 12, updated: 2, unchanged: 1 })).toBe('12 added, 2 updated, 1 unchanged')
  })

  it('words who answers a name, before and after a save', () => {
    const at = { project_id: null, tier: 'global' as const, environment: null }
    const other = (key_name: string, over: Partial<Standing> = {}): Standing => ({ key_name, answer: 'other', noDefault: false, at, off: false, ...over })
    expect(noteText({ status: 'new', others: [null], standing: other('APIFY_API_TOKEN') }, 'live')).toBe(
      'An unlabeled copy is already stored. This adds a Live copy; requests by key name only and eBay comps still select the stored default (Global, unlabeled), not this one, until you edit that row or use Make default.')
    expect(noteText({ status: 'existing', others: [], standing: other('A', { noDefault: true, off: true }) }, 'live')).toBe(
      'This row is not the default. If you replace its value, requests by key name only still select the only global row (Global, unlabeled, agent access off), not this one, until you edit that row or use Make default.')
    const noKey: Standing = { key_name: 'APIFY_API_TOKEN', answer: 'this', noDefault: true }
    expect(noteText({ status: 'new', others: [], standing: noKey }, 'live')).toBe('eBay comps has no key to use until you press Make default on a row.')
    expect(noteText({ status: 'existing', others: ['live'] }, 'live')).toBe('')

    expect(keptText(undefined, [])).toBe('')
    expect(keptText(undefined, [], true)).toMatch(/could not be checked/)
    expect(keptText([other('A', { off: true })], [])).toContain('for A (stored default: Global, unlabeled; agent access is off there).')
    expect(keptText([noKey], [])).toBe('eBay comps has no key to use for APIFY_API_TOKEN until you press Make default on a row.')
    const many = Array.from({ length: 50 }, (_, i): Standing => ({ key_name: `K${i}`, answer: 'none', noDefault: true }))
    expect(keptText(many, [])).toBe(unfoundText(many.map(k => k.key_name)))
    expect(keptText(many, [])).toContain('K4 and 45 more.')
    expect(unfoundText(['APIFY_API_TOKEN'])).toBe('') // the eBay line says it
    expect(keptText(undefined, [], true)).toContain('or a single Global copy')
  })

  it('measures the request size in bytes', () => {
    expect(tooBigToSend('é'.repeat(MAX_REQUEST_BYTES / 2))).toBe(true)
    expect(tooBigToSend('e'.repeat(MAX_REQUEST_BYTES - 2))).toBe(false)
  })
})

describe('ticks', () => {
  const rowsFor = (text: string, existing: string[] = [], version = 'v1') => {
    const { candidates } = buildCandidates(parseEnv(text), 'development')
    return buildImportRows(candidates, candidates.map(c => ({ ...preview(c.key, existing.includes(c.key) ? 'existing' : 'new'), stored: existing.includes(c.key) ? { id: 'i', updated_at: version } : null })), 'development')
  }

  it('"Select all new" leaves flagged and stored rows alone, and keeps ticks made by hand', () => {
    const rows = rowsFor('NEW=a\nSTORED=b\nDOLLAR=x$HOME\nHAND=changeme\n', ['STORED']).map(r => ({ ...r, ticked: r.key === 'HAND' }))
    expect(selectAllNew(rows).filter(r => r.ticked).map(r => r.key)).toEqual(['NEW', 'HAND'])
  })

  it('cannot tick or send a value over the limit; the rest still saves', () => {
    const rows = rowsFor(`BIG=${'x'.repeat(MAX_VALUE_BYTES + 1)}\nOK=1\n`)
    expect(rows.map(r => [r.key, r.ticked, r.tooBig])).toEqual([['BIG', false, true], ['OK', true, false]])
    expect(toSaveRows(selectAllNew(rows).map(r => ({ ...r, ticked: true }))).map(r => r.key_name)).toEqual(['OK'])
  })

  it('a refresh keeps ticks and categories, and unticks only what changed', () => {
    const before = rowsFor('A=1\nB=2\nC=3\n', ['B', 'C']).map(r => ({ ...r, ticked: true, category: 'Database' as const, picked: true }))
    const after = mergeRefresh(before, rowsFor('A=1\nB=2\nC=3\n', ['A', 'B', 'C']).map(r => (r.key === 'C' ? { ...r, stored: { id: 'i', updated_at: 'v2' } } : r)))
    expect(after.map(r => [r.key, r.ticked, r.category, !!r.changed])).toEqual([
      ['A', false, 'Database', true], ['B', true, 'Database', false], ['C', false, 'Database', true],
    ])
  })

  it('a changed row stays flagged and unticked until the user ticks it, and "Select all new" skips it', () => {
    const first = rowsFor('A=1\n', ['A'])
    const next = () => rowsFor('A=1\n') // deleted meanwhile: it is new now
    const changed = mergeRefresh(first, next())
    const again = selectAllNew(mergeRefresh(changed, next()))
    expect(again.map(r => [r.ticked, r.changed])).toEqual([[false, true]])
    const reviewed = mergeRefresh(again.map(r => tickRow(r, true)), next())
    expect(reviewed.map(r => [r.ticked, !!r.changed])).toEqual([[true, false]])
  })

  it('a row stored since the last preview shows its own category unless one was picked by hand', () => {
    const before = rowsFor('A=1\nB=2\n').map(r => (r.key === 'B' ? { ...r, category: 'Database' as const, picked: true } : { ...r, category: 'Google' as const }))
    const next = rowsFor('A=1\nB=2\n', ['A', 'B']).map(r => ({ ...r, category: 'Stripe' as const }))
    expect(mergeRefresh(before, next).map(r => r.category)).toEqual(['Stripe', 'Database'])
  })

  it('keeps only what the screen needs from a huge paste, and counts the rest', () => {
    const text = Array.from({ length: 5000 }, (_, i) => `K${i}=v`).join('\n') + '\n' + 'junk line\n'.repeat(5000) + 'a.b=1\n'.repeat(1) + 'E=\n'.repeat(5000)
    const { candidates, total, problems, problemCount } = buildCandidates(parseEnv(text), 'live')
    expect([candidates.length, total, problems.length, problemCount]).toEqual([MAX_ROWS, 5000, MAX_EXAMPLES, 5002])
  })
})

describe('a typed value', () => {
  it('is trimmed only when ticked, and a blank one is never turned into "keep the old value"', () => {
    expect(valueToSend(' a\nb \n', true)).toBe('a\nb')
    expect(valueToSend(' a\nb \n', false)).toBe(' a\nb \n')
    expect(valueToSend(' \n ', true)).toBe(' \n ')
  })

  it('is copied exactly, and a refused clipboard is said', async () => {
    let got = ''
    expect(await copyValue(' x\n', async t => { got = t })).toBe('Copied')
    expect(got).toBe(' x\n')
    expect(await copyValue('x', async () => { throw new Error('denied') })).toBe('Could not copy')
  })
})

describe('requests in flight', () => {
  it('runs one at a time, so a second Save does nothing', () => {
    const flight = newFlight()
    const first = startFlight(flight, 'save')!
    expect(startFlight(flight, 'save')).toBeNull()
    expect(landFlight(flight, first)).toBe(true)
    expect(startFlight(flight, 'save')).not.toBeNull()
  })

  it('cannot be closed while saving; closing over a preview drops its late answer', () => {
    const saving = newFlight()
    const save = startFlight(saving, 'save')!
    expect(dropFlight(saving)).toBe(false)
    expect(landFlight(saving, save)).toBe(true)
    const checking = newFlight()
    const preview = startFlight(checking, 'preview')!
    expect(dropFlight(checking)).toBe(true)
    expect(landFlight(checking, preview)).toBe(false)
  })
})

describe('what is said before a change', () => {
  it('names what changes for agents, refused access and eBay', () => {
    const text = makeDefaultText('APIFY_API_TOKEN', 'Global, Live', 'Alpha, unlabeled', false)
    for (const part of [/will select the Global, Live value instead of the Alpha, unlabeled one/, /refused until you turn it on/, /eBay comps will use this value too, within 5 minutes\./]) expect(text).toMatch(part)
    expect(makeDefaultText('OTHER', 'Global, Live', null, true)).not.toMatch(/instead|refused|eBay|unsaved/)
    expect(makeDefaultText('OTHER', 'Global, Live', null, true, true)).toMatch(/unsaved changes .* will be lost/)
  })

  const named = (id: string, over: Partial<NameRow> = {}): NameRow => ({ id, project_id: null, tier: 'global', environment: 'live', is_default: false, is_mcp_accessible: true, ...over })
  const mine = named('p', { project_id: 'x', tier: 'project', is_default: true })
  const del = (row: NameRow, rows: NameRow[], key_name = 'A') => deleteText({ ...row, name: 'n', key_name }, rows)

  it('does not say a delete breaks requests that agent access already refuses', () => {
    for (const row of [named('g', { is_mcp_accessible: false }), { ...mine, is_mcp_accessible: false }]) {
      const text = del(row, [row])
      expect(text).toMatch(/refused now\. After this, requests by key name only will find nothing\./)
      expect(text).not.toMatch(/stop working/)
    }
  })

  it('says who answers after a delete, the fallback rows included', () => {
    expect(del(mine, [mine])).toMatch(/This is the default for A\. Requests by key name only will stop working\./)
    expect(del(mine, [mine, named('g', { is_mcp_accessible: false })])).toMatch(/will then select the Global, Live value, where agent access is off/)
    expect(del(mine, [mine, named('g'), named('h')])).toMatch(/refused until they name an environment/)
    expect(del(named('g'), [named('g')])).toMatch(/only global copy[\s\S]*will stop working/)
    expect(del(named('g'), [named('g'), named('h', { environment: 'development' })])).toMatch(/refused now\. After this they will select the Global, Development value\./)
    expect(del(named('g'), [named('g'), mine])).toMatch(/^Delete "n"\? This cannot be undone\.\n\nThis goes by the keys as this page last loaded them\./)
    expect(del(mine, [mine], 'EBAY_COMPS_SERVICE_TOKEN')).toMatch(/eBay comps stops within 5 minutes and stays stopped until you use Make default on another row, adding one first if there is none\. Nothing else fills it\./)
    expect(standing('A', 'g', [named('g')])).toMatchObject({ answer: 'this', noDefault: true })
  })
})

describe('drafts and revealed values', () => {
  it('counts a form as unsaved only when something in it changed', () => {
    const opened = { value: '', notes: 'n', environment: 'live' as const, access: false }
    expect(draftChanged({ ...opened }, opened)).toBe(false)
    for (const change of [{ value: 'x' }, { notes: '' }, { environment: '' as const }, { access: true }]) expect(draftChanged({ ...opened, ...change }, opened)).toBe(true)
  })

  it('drops values that are off screen, and an answer nobody waits for', () => {
    const held = { a: 'one', b: null }
    expect(keepOnly(held, ['a', 'b', 'c'])).toBe(held)
    expect(keepOnly(held, ['b'])).toEqual({ b: null })
    expect(keepOnly(held, [])).toEqual({})
    expect(landReveal(held, 'b', 'two')).toEqual({ a: 'one', b: 'two' })
    expect(landReveal(keepOnly(held, ['a']), 'b', 'two')).toEqual({ a: 'one' })
    expect(landReveal(held, 'a', null)).toEqual({ b: null })
  })
})

describe('what is said after a change', () => {
  const at = { project_id: null, tier: 'global' as const, environment: 'live' as const }

  it('words a confirmation as of the last load, and the outcome as stored now', () => {
    expect(makeDefaultText('A', 'Global, Live', null, true)).toMatch(/as this page last loaded them/)
    expect(nowText('A', { key_name: 'A', answer: 'other', noDefault: true, at, off: true }, []))
      .toBe('As stored now, requests for A by key name only select the Global, Live value, where agent access is off, so they are refused.')
    expect(nowText('A', { key_name: 'A', answer: 'this', noDefault: false }, [])).toMatch(/select this row\.$/)
    expect(nowText('APIFY_API_TOKEN', { key_name: 'APIFY_API_TOKEN', answer: 'none', noDefault: true }, [])).toMatch(/find nothing\. eBay comps has no key to use until a row is made the default \(add one first if none is left/)
    expect(nowText('A', null, [])).toMatch(/could not be checked/)
  })

  const item = (id: string, over: Partial<NameRow> = {}): NameRow => ({ id, project_id: 'x', tier: 'project', environment: 'live', is_default: false, is_mcp_accessible: true, ...over })
  const shared = (id: string, over: Partial<NameRow> = {}) => item(id, { project_id: null, tier: 'global', ...over })

  it('names only the environments that stop getting the edited row', () => {
    const row = item('p') // now Live, was Both
    expect(movedAway([row], row, 'both')).toEqual([{ environment: 'development' }])
    expect(movedAway([row, shared('g', { environment: 'development' })], row, 'both'))
      .toEqual([{ environment: 'development', at: { project_id: null, tier: 'global', environment: 'development' }, off: false }])
    // Another project row covered Development all along, so this row never answered it.
    expect(movedAway([row, item('q', { environment: 'development' })], row, 'both')).toEqual([])
    // A gained match is not a lost one.
    expect(movedAway([row], row, null)).toEqual([])
    const lone = shared('g', { environment: null })
    expect(movedAway([lone], lone, 'live')).toEqual([{ environment: 'live' }])
    expect(movedText('A', [{ environment: 'live' }], null, [])).toBe('Because the label changed, a request for A naming no project (or one with no copy of its own) and Live no longer gets this row: it finds nothing.')
    expect(movedText('A', undefined, 'x', [{ id: 'x', name: 'Alpha' }])).toBe('')
    expect(movedText('A', undefined, 'x', [], true)).toMatch(/could not be checked/)
  })
})

describe('after a write from this page', () => {
  it('drops what was revealed and lands nowhere what was pending, though the row is the same', () => {
    const row = { id: 'r', updated_at: 'v1' }
    const held = { [revealKey(0, row)]: 'old', [revealKey(0, { id: 's', updated_at: 'v1' })]: null }
    const after = keepOnly(held, [revealKey(1, row), revealKey(1, { id: 's', updated_at: 'v1' })])
    expect(after).toEqual({})
    expect(landReveal(after, revealKey(0, { id: 's', updated_at: 'v1' }), 'old')).toEqual({})
  })

  it('lets only the newest load set the list', () => {
    const load = newest()
    const first = load()
    const second = load()
    expect([first(), second()]).toEqual([false, true])
  })
})
