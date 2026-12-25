import { describe, expect, it } from 'vitest'
import { parseEnv } from '../lib/env-parse'
import {
  buildCandidates, buildImportRows, isKeyName, noteText, resultText, toSaveRows, tooBigToSend,
  MAX_REQUEST_BYTES, type PreviewRow,
} from '../lib/credential-rules'

const preview = (key_name: string, status: 'new' | 'existing' = 'new'): PreviewRow => ({ key_name, status, category: 'Other', others: [] })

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

  it('ticks only new keys with nothing wrong, and sends only ticked rows', () => {
    const text = `NEW_ONE=a\nSTORED=b\nPLACEHOLDER=changeme\nSTRIPE=${'sk_' + 'live_' + 'FAKE'}\nDOLLAR=x$HOME\n`
    const { candidates } = buildCandidates(parseEnv(text), 'development')
    const rows = buildImportRows(candidates, candidates.map(c => preview(c.key, c.key === 'STORED' ? 'existing' : 'new')), 'development')
    expect(rows.filter(r => r.ticked).map(r => r.key)).toEqual(['NEW_ONE', 'DOLLAR'])
    expect(toSaveRows(rows)).toEqual([
      { key_name: 'NEW_ONE', value: 'a', category: 'Other', existing: false },
      { key_name: 'DOLLAR', value: 'x$HOME', category: 'Other', existing: false },
    ])
  })

  it('words the note and the result', () => {
    expect(noteText({ status: 'new', others: [null] }, 'live')).toBe('An unlabeled copy is already stored and is left alone. This adds a Live copy.')
    expect(noteText({ status: 'new', others: ['development', null] }, 'live')).toBe('A Development and unlabeled copy is already stored and is left alone. This adds a Live copy.')
    expect(noteText({ status: 'existing', others: ['live'] }, 'development')).toBe('')
    expect(resultText({ added: 12, updated: 2, unchanged: 1 })).toBe('12 added, 2 updated, 1 unchanged')
  })

  it('measures the request size in bytes', () => {
    expect(tooBigToSend('é'.repeat(MAX_REQUEST_BYTES / 2))).toBe(true)
    expect(tooBigToSend('e'.repeat(MAX_REQUEST_BYTES - 2))).toBe(false)
  })
})
