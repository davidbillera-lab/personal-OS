import { describe, expect, it } from 'vitest'
import { parseEnv } from '../lib/env-parse'
import {
  buildCandidates, buildImportRows, isKeyName, keptText, noteText, resultText,toSaveRows, tooBigToSend,
  copyValue, dropFlight, landFlight, newFlight, startFlight, valueToSend,
  deleteText, makeDefaultText, mergeRefresh, selectAllNew, tickRow,MAX_EXAMPLES, MAX_REQUEST_BYTES, MAX_ROWS, MAX_VALUE_BYTES, type PreviewRow,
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

    const kept = { project_id: null, tier: 'global' as const, environment: null }
    expect(noteText({ status: 'new', others: [null], kept, key_name: 'APIFY_API_TOKEN' }, 'live')).toBe(
      'An unlabeled copy is already stored. This adds a Live copy; requests by key name only and eBay comps still go to the stored default (Global, unlabeled), not this one, until you edit that row or use Make default.')
    const elsewhere = { project_id: 'p', tier: 'project' as const, environment: 'live' as const }
    expect(noteText({ status: 'new', others: [], kept: elsewhere, key_name: 'A' }, 'development', [{ id: 'p', name: 'Shop' }])).toBe(
      'This adds a Development copy; requests by key name only still go to the stored default (Shop, Live), not this one, until you edit that row or use Make default.')
    expect(noteText({ status: 'existing', others: [], kept, key_name: 'A' }, 'live')).toBe(
      'This row is not the default. If you replace its value, requests by key name only still go to the stored default (Global, unlabeled), not this one, until you edit that row or use Make default.')
    expect(noteText({ status: 'existing', others: ['live'] }, 'live')).toBe('')
    expect(keptText(undefined, [])).toBe('')
    expect(keptText([{ key_name: 'APIFY_API_TOKEN', ...kept }], [])).toContain('for APIFY_API_TOKEN (Global, unlabeled; eBay comps too).')
    expect(keptText(Array.from({ length: 7 }, (_, i) => ({ key_name: `K${i}`, ...kept })), [])).toContain('K4 (Global, unlabeled) and 2 more.')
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
    for (const part of [/will get the Global, Live value instead of the Alpha, unlabeled one/, /refused until you turn it on/, /eBay comps will use this value too, within 5 minutes\./]) expect(text).toMatch(part)
    expect(makeDefaultText('OTHER', 'Global, Live', null, true)).not.toMatch(/instead|refused|eBay/)
  })

  it('says what stops working when a default is deleted', () => {
    const row = { name: 'n', key_name: 'EBAY_COMPS_SERVICE_TOKEN', is_default: true }
    expect(deleteText(row)).toMatch(/by name only will stop working[\s\S]*eBay comps stops within 5 minutes and stays stopped until you use Make default on another row\. Nothing else fills it\./)
    expect(deleteText({ ...row, is_default: false })).toBe('Delete "n"? This cannot be undone.')
  })
})
