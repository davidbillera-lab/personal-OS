import { describe, expect, it } from 'vitest'
import { shownPath } from '@/lib/review-diff'

describe('shownPath', () => {
  it('keeps a non-ASCII path readable', () => {
    expect(shownPath('public/imágenes/日本-café.png')).toBe('public/imágenes/日本-café.png')
  })
  it('removes bidi overrides, zero-width and control characters', () => {
    expect(shownPath('a/\u202Egnp.exe\u202C\u200B\u2066x\u0007\u0085/b.png')).toBe('a/gnp.exex/b.png')
  })
  it('removes invisible fillers, variation selectors, tag characters and lone surrogates, and keeps an astral letter', () => {
    const astral = String.fromCodePoint(0x1D54F)
    const junk = [0xAD, 0x34F, 0x115F, 0x3164, 0x2800, 0xFE0F, 0xE0100, 0xE0041, 0xD800].map(c => String.fromCodePoint(c)).join('')
    expect(shownPath(`a${junk}b/${astral}.png`)).toBe(`ab/${astral}.png`)
  })
  it('keeps the first directory and the filename of a long path', () => {
    const out = shownPath(`assets/${'deep/'.repeat(60)}logo-final.png`)
    expect(out).toBe('assets/…/logo-final.png')
  })
  it('cuts the middle of one over-long name and keeps its extension', () => {
    const out = shownPath(`${'n'.repeat(300)}.png`)
    expect(Array.from(out)).toHaveLength(120)
    expect(out.endsWith('.png')).toBe(true)
  })
})
