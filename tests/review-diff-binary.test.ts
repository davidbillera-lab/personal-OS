import { describe, expect, it } from 'vitest'
import { binaryLine, inspectBinary } from '@/lib/review-diff'
import { REAL_SAMPLES } from './helpers/real-encoder-samples'
import {
  PNG_SIG, bmpBytes, crc32, gifBytes, icoBytes, jpegBytes, pngBytes, pngChunk, pngIhdrData, sfntBytes, webpVp8, webpVp8l, webpVp8x, woff2Bytes, woffBytes,
} from './helpers/binary-bytes'

const TT = Buffer.from([0, 1, 0, 0])
const damaged = (noun: 'image' | 'font', name: string) => ({ ok: false, reason: `File ${name} failed the pipeline's header check (it may be damaged, incomplete or an unusual variant). Re-export or replace it.` })

describe('inspectBinary', () => {
  it('reads type and size from one header-valid sample per format', () => {
    expect(inspectBinary('a.png', pngBytes(180, 180))).toEqual({ ok: true, kind: 'PNG', width: 180, height: 180, bytes: pngBytes(180, 180).length })
    expect(inspectBinary('a.JPG', jpegBytes(640, 480))).toMatchObject({ ok: true, kind: 'JPEG', width: 640, height: 480 })
    expect(inspectBinary('a.jpeg', jpegBytes(7, 9))).toMatchObject({ ok: true, width: 7, height: 9 })
    expect(inspectBinary('a.gif', gifBytes(32, 16))).toMatchObject({ ok: true, kind: 'GIF', width: 32, height: 16 })
    expect(inspectBinary('a.webp', webpVp8x(300, 200))).toMatchObject({ ok: true, kind: 'WebP', width: 300, height: 200 })
    expect(inspectBinary('a.webp', webpVp8l(50, 60))).toMatchObject({ ok: true, width: 50, height: 60 })
    expect(inspectBinary('a.webp', webpVp8(70, 80))).toMatchObject({ ok: true, width: 70, height: 80 })
    expect(inspectBinary('a.ico', icoBytes(32, 32))).toMatchObject({ ok: true, kind: 'ICO', width: 32, height: 32 })
    expect(inspectBinary('a.ico', icoBytes(0, 0))).toMatchObject({ ok: true, width: 256, height: 256 })
    expect(inspectBinary('a.bmp', bmpBytes(10, -20))).toMatchObject({ ok: true, kind: 'BMP', width: 10, height: 20 })
    expect(inspectBinary('a.woff', woffBytes())).toMatchObject({ ok: true, kind: 'WOFF' })
    expect(inspectBinary('a.woff2', woff2Bytes())).toMatchObject({ ok: true, kind: 'WOFF2' })
    expect(inspectBinary('a.woff', woffBytes())).not.toHaveProperty('width')
    expect(inspectBinary('A.PNG', pngBytes(3, 4))).toMatchObject({ ok: true, kind: 'PNG', width: 3, height: 4 })
    expect(inspectBinary('x.constructor', pngBytes(1, 1))).toEqual({ ok: false, reason: 'File x.constructor is not an image or font type the pipeline can check' })
  })

  it('fonts: either sfnt magic is accepted under .ttf or .otf, and the kind reported is the detected one', () => {
    expect(inspectBinary('a.ttf', sfntBytes(TT))).toMatchObject({ ok: true, kind: 'TrueType' })
    expect(inspectBinary('a.ttf', sfntBytes(Buffer.from('true')))).toMatchObject({ ok: true, kind: 'TrueType' })
    expect(inspectBinary('a.otf', sfntBytes(Buffer.from('OTTO')))).toMatchObject({ ok: true, kind: 'OpenType (CFF)' })
    expect(inspectBinary('a.otf', sfntBytes(Buffer.from('OTTO')))).not.toHaveProperty('width')
    expect(inspectBinary('a.otf', sfntBytes(TT))).toMatchObject({ ok: true, kind: 'TrueType' }) // .otf name, TrueType outlines
    expect(inspectBinary('a.ttf', sfntBytes(Buffer.from('OTTO')))).toMatchObject({ ok: true, kind: 'OpenType (CFF)' }) // .ttf name, CFF outlines
    expect(inspectBinary('a.otf', woffBytes())).toMatchObject({ ok: false })
  })

  it('refuses bytes that do not match the extension, in plain English', () => {
    expect(inspectBinary('x/a.jpg', pngBytes(1, 1))).toEqual({ ok: false, reason: 'File x/a.jpg has a .jpg name but its contents are not a JPEG image. Rename it to match its real type or re-export it as JPEG.' })
    expect(inspectBinary('a.png', Buffer.from('<svg></svg>'))).toEqual({ ok: false, reason: 'File a.png has a .png name but its contents are not a PNG image. Rename it to match its real type or re-export it as PNG.' })
    expect(inspectBinary('a.png', Buffer.alloc(0))).toMatchObject({ ok: false, reason: expect.stringContaining('not a PNG image') })
    expect(inspectBinary('a.woff', pngBytes(1, 1))).toEqual({ ok: false, reason: 'File a.woff has a .woff name but its contents are not a WOFF font. Rename it to match its real type or re-export it as WOFF.' })
    expect(inspectBinary('a.ico', gifBytes(1, 1))).toMatchObject({ ok: false, reason: expect.stringContaining('not an ICO image') })
  })

  it('PNG: a file that fails the header/length checks is refused (IHDR length, CRC, IEND, truncated chunk, depth, zero size)', () => {
    const good = pngBytes(1, 1)
    const ihdrLen12 = Buffer.from(good); ihdrLen12.writeUInt32BE(12, 8)
    const badCrc = Buffer.from(good); badCrc[29] ^= 0xff
    const noIend = Buffer.concat([PNG_SIG, pngChunk('IHDR', pngIhdrData(1, 1)), pngChunk('IDAT', Buffer.from([1, 2, 3]))])
    const pastEof = good.subarray(0, good.length - 20) // the IDAT chunk now runs past the end
    const noIdat = Buffer.concat([PNG_SIG, pngChunk('IHDR', pngIhdrData(1, 1)), pngChunk('IEND')])
    const badDepth = Buffer.concat([PNG_SIG, pngChunk('IHDR', Buffer.concat([pngIhdrData(1, 1).subarray(0, 8), Buffer.from([5, 2, 0, 0, 0])])), pngChunk('IDAT', Buffer.from([1])), pngChunk('IEND')])
    for (const bytes of [ihdrLen12, badCrc, noIend, pastEof, noIdat, badDepth, good.subarray(0, 14), pngBytes(0, 10)]) expect(inspectBinary('a.png', bytes)).toEqual(damaged('image', 'a.png'))
    expect(crc32(Buffer.from('IEND'))).toBe(0xae426082) // the table implementation matches the well-known IEND CRC
  })

  it('JPEG: a frame header or end marker that fails the header/length checks is refused', () => {
    const good = jpegBytes(8, 8)
    const sofPastEof = good.subarray(0, 16) // SOF0 declares 11 bytes but only a few remain
    for (const bytes of [sofPastEof, jpegBytes(8, 8, false), jpegBytes(0, 8), jpegBytes(8, 0), Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0, 0])]) expect(inspectBinary('a.jpg', bytes)).toEqual(damaged('image', 'a.jpg'))
  })

  it('GIF, WebP, ICO and BMP: a declared length past the end, or a missing trailer, is refused', () => {
    expect(inspectBinary('a.gif', gifBytes(4, 4, false))).toEqual(damaged('image', 'a.gif'))
    const g = gifBytes(4, 4)
    const junk = Buffer.concat([g.subarray(0, g.length - 1), Buffer.from([0x99, 0x98]), g.subarray(g.length - 1)]) // junk between the image and the trailer
    const cut = g.subarray(0, g.length - 4) // a data sub-block that runs past the end
    const noImage = Buffer.concat([g.subarray(0, 13), Buffer.from([0x3b])]) // header and trailer only
    for (const bytes of [junk, cut, noImage]) expect(inspectBinary('a.gif', bytes)).toEqual(damaged('image', 'a.gif'))
    expect(inspectBinary('a.gif', gifBytes(4, 4, true, 20))).toMatchObject({ ok: true, width: 4, height: 4 }) // bytes after the trailer are fine
    const gct = Buffer.concat([g.subarray(0, 10), Buffer.from([0x80]), g.subarray(11, 13), Buffer.alloc(6), g.subarray(13)]) // 2-colour global table
    expect(inspectBinary('a.gif', gct)).toMatchObject({ ok: true })
    const riffPast = Buffer.from(webpVp8x(4, 4)); riffPast.writeUInt32LE(riffPast.readUInt32LE(4) + 100, 4)
    const riffShort = Buffer.from(webpVp8x(4, 4)); riffShort.writeUInt32LE(riffShort.readUInt32LE(4) - 6, 4) // file carries 6 bytes past what the RIFF declares
    const chunkPast = Buffer.from(webpVp8x(4, 4)); chunkPast.writeUInt32LE(500, 16)
    for (const bytes of [riffPast, riffShort, chunkPast]) expect(inspectBinary('a.webp', bytes)).toEqual(damaged('image', 'a.webp'))
    // rule: the RIFF size must fit in the file; bytes after it are allowed
    expect(inspectBinary('a.webp', Buffer.concat([webpVp8x(4, 4), Buffer.alloc(1)]))).toMatchObject({ ok: true })
    expect(inspectBinary('a.webp', Buffer.concat([webpVp8x(4, 4), Buffer.alloc(50, 0x55)]))).toMatchObject({ ok: true, width: 4, height: 4 })
    for (const bytes of [icoBytes(8, 8, 500), icoBytes(8, 8, 22, 500), icoBytes(8, 8, 4), icoBytes(8, 8, 22, 0)]) expect(inspectBinary('a.ico', bytes)).toEqual(damaged('image', 'a.ico'))
    const noEntries = Buffer.from(icoBytes(8, 8)); noEntries.writeUInt16LE(0, 4)
    expect(inspectBinary('a.ico', noEntries)).toEqual(damaged('image', 'a.ico'))
    const shortPixels = bmpBytes(4, 4).subarray(0, 60); shortPixels.writeUInt32LE(60, 2) // file-size field honest, pixel rows cut off
    expect(inspectBinary('a.bmp', shortPixels)).toEqual(damaged('image', 'a.bmp'))
    const rle = Buffer.from(bmpBytes(4, 4).subarray(0, 60)); rle.writeUInt32LE(60, 2); rle.writeUInt32LE(1, 30) // RLE: only the offset is proven
    expect(inspectBinary('a.bmp', rle)).toMatchObject({ ok: true })
    const masks = Buffer.from(bmpBytes(4, 4)); masks.writeUInt32LE(3, 30); masks.writeUInt16LE(32, 28) // bit fields need 12 mask bytes before the pixels (offset 54 is too early)
    expect(inspectBinary('a.bmp', masks)).toEqual(damaged('image', 'a.bmp'))
    const badBpp = Buffer.from(bmpBytes(4, 4)); badBpp.writeUInt16LE(7, 28)
    expect(inspectBinary('a.bmp', badBpp)).toEqual(damaged('image', 'a.bmp'))
    for (const bytes of [bmpBytes(4, 4, 5000), (() => { const b = bmpBytes(4, 4); b.writeUInt32LE(99, 14); return b })(), (() => { const b = bmpBytes(4, 4); b.writeUInt32LE(5000, 10); return b })()]) expect(inspectBinary('a.bmp', bytes)).toEqual(damaged('image', 'a.bmp'))
  })

  it('fonts: a table that runs past the end, a WOFF whose length field is wrong, or no tables is refused', () => {
    expect(inspectBinary('a.ttf', sfntBytes(TT, 5000))).toEqual(damaged('font', 'a.ttf'))
    const none = Buffer.from(sfntBytes(TT)); none.writeUInt16BE(0, 4)
    const many = Buffer.from(sfntBytes(TT)); many.writeUInt16BE(513, 4)
    expect(inspectBinary('a.otf', none)).toEqual(damaged('font', 'a.otf'))
    expect(inspectBinary('a.otf', many)).toEqual(damaged('font', 'a.otf'))
    expect(inspectBinary('a.woff', woffBytes(69))).toEqual(damaged('font', 'a.woff'))
    const woffNoTables = Buffer.from(woffBytes()); woffNoTables.writeUInt16BE(0, 12)
    const woffTablePast = Buffer.from(woffBytes()); woffTablePast.writeUInt32BE(5000, 52)
    expect(inspectBinary('a.woff', woffNoTables)).toEqual(damaged('font', 'a.woff'))
    expect(inspectBinary('a.woff', woffTablePast)).toEqual(damaged('font', 'a.woff'))
    expect(inspectBinary('a.woff2', woff2Bytes(61))).toEqual(damaged('font', 'a.woff2'))
    const w2 = (patch: (b: Buffer) => void) => { const b = woff2Bytes(); patch(b); return inspectBinary('a.woff2', b) }
    expect(w2(b => b.writeUInt16BE(1, 14))).toEqual(damaged('font', 'a.woff2')) // reserved must be 0
    expect(w2(b => b.writeUInt16BE(500, 12))).toEqual(damaged('font', 'a.woff2')) // directory runs past the end
    expect(w2(b => b.writeUInt32BE(5000, 20))).toEqual(damaged('font', 'a.woff2')) // compressed size does not fit
    expect(w2(b => b.writeUInt32BE(0, 20))).toEqual(damaged('font', 'a.woff2'))
    expect(w2(b => { b[48] = 63 })).toEqual(damaged('font', 'a.woff2')) // custom tag: 4 more bytes, then the rest no longer fits
    const longLen = woff2Bytes(); longLen[49] = 0xff; longLen[50] = 0xff; longLen[51] = 0xff; longLen[52] = 0xff; longLen[53] = 0x7f // a length over 2^32: overflow
    expect(inspectBinary('a.woff2', longLen)).toEqual(damaged('font', 'a.woff2'))
    expect(w2(b => { b[48] = 0x40 })).toEqual(damaged('font', 'a.woff2')) // transform version 1 needs a transformLength the file lacks
    expect(inspectBinary('a.woff', Buffer.from('wOFF'))).toEqual(damaged('font', 'a.woff'))
  })

  it('an image over 16,384 on a side says its size and what to do; a zero side is a damaged header', () => {
    expect(inspectBinary('a.png', pngBytes(16_385, 10))).toEqual({ ok: false, reason: 'File a.png is 16385x10 pixels; the pipeline accepts at most 16,384 on a side. Resize it.' })
    expect(inspectBinary('a.png', pngBytes(20_000, 300))).toMatchObject({ ok: false, reason: expect.stringContaining('20000x300 pixels') })
    expect(inspectBinary('a.png', pngBytes(16_384, 16_384))).toMatchObject({ ok: true })
    expect(inspectBinary('a.png', pngBytes(0, 10))).toEqual(damaged('image', 'a.png'))
  })

  it('a long APNG-style PNG (more than 10,000 chunks) is not refused for its chunk count', () => {
    const good = pngBytes(1, 1)
    const chunks = Buffer.concat(Array.from({ length: 10_050 }, () => pngChunk('fdAT', Buffer.alloc(0))))
    const long = Buffer.concat([good.subarray(0, good.length - 12), chunks, good.subarray(good.length - 12)])
    expect(inspectBinary('a.png', long)).toMatchObject({ ok: true, width: 1, height: 1 })
  })

  it('binaryLine reads correctly for a checked note and for an old saved note without the fields', () => {
    const base = { path: 'app/i.png', mode: '100644', old_blob: null, new_blob: 'abc' }
    expect(binaryLine({ ...base, kind: 'PNG', width: 180, height: 180, bytes: 3214 })).toBe('binary, header-checked by the pipeline (PNG, 180x180, 3,214 bytes), not reviewed: app/i.png, mode 100644, base blob none -> head blob abc')
    expect(binaryLine({ ...base, kind: 'WOFF2', bytes: 9 })).toContain('(WOFF2, 9 bytes)')
    // a file git showed as text is not called binary or unreviewed
    expect(binaryLine({ ...base, kind: 'PNG', width: 1, height: 1, bytes: 70, as_text: true })).toBe('shown as text in the diff, also header-checked by the pipeline (PNG, 1x1, 70 bytes): app/i.png, mode 100644, base blob none -> head blob abc')
    expect(binaryLine(base)).toBe('binary, not reviewed: app/i.png, mode 100644, base blob none -> head blob abc')
  })
})

describe('real-encoder samples', () => {
  for (const s of REAL_SAMPLES) {
    it(`${s.name}: a file written by a real encoder passes with its true type and size`, () => {
      const bytes = Buffer.from(s.b64, 'base64')
      expect(inspectBinary(s.name, bytes)).toEqual({ ok: true, kind: s.kind, width: s.width, height: s.height, bytes: bytes.length })
    })
  }
})
