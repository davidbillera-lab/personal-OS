import { describe, expect, it } from 'vitest'
import { binaryLine, inspectBinary } from '@/lib/review-diff'

// Sample files are built from bytes here (global git excludes drop fixture files).
const u32be = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const u16le = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b }
const png = (w: number, h: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), u32be(13), Buffer.from('IHDR'), u32be(w), u32be(h), Buffer.alloc(9)])
const jpeg = (w: number, h: number) => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]), // SOI + an APP0 segment (length 4) to skip
  Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08]), Buffer.from([h >> 8, h & 255, w >> 8, w & 255]), Buffer.alloc(4),
])
const gif = (w: number, h: number) => Buffer.concat([Buffer.from('GIF89a'), u16le(w), u16le(h), Buffer.alloc(3)])
const webpVp8x = (w: number, h: number) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8X'), Buffer.alloc(8), Buffer.from([(w - 1) & 255, ((w - 1) >> 8) & 255, 0, (h - 1) & 255, ((h - 1) >> 8) & 255, 0])])
const webpVp8l = (w: number, h: number) => { const v = Buffer.alloc(4); v.writeUInt32LE((w - 1) | ((h - 1) << 14)); return Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8L'), Buffer.alloc(4), Buffer.from([0x2f]), v, Buffer.alloc(8)]) }
const webpVp8 = (w: number, h: number) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(4), Buffer.alloc(3), Buffer.from([0x9d, 0x01, 0x2a]), u16le(w), u16le(h), Buffer.alloc(2)])
const ico = (w: number, h: number) => Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0, w & 255, h & 255]), Buffer.alloc(14)])
const bmp = (w: number, h: number) => { const b = Buffer.alloc(40); b.write('BM'); b.writeUInt32LE(40, 14); b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); return b }
const font = (magic: Buffer, len = 60) => Buffer.concat([magic, Buffer.alloc(len)])

describe('inspectBinary', () => {
  it('reads type and size from one valid sample per format', () => {
    expect(inspectBinary('a.png', png(180, 180))).toEqual({ ok: true, kind: 'PNG', width: 180, height: 180, bytes: png(180, 180).length })
    expect(inspectBinary('a.JPG', jpeg(640, 480))).toMatchObject({ ok: true, kind: 'JPEG', width: 640, height: 480 })
    expect(inspectBinary('a.jpeg', jpeg(7, 9))).toMatchObject({ ok: true, width: 7, height: 9 })
    expect(inspectBinary('a.gif', gif(32, 16))).toMatchObject({ ok: true, kind: 'GIF', width: 32, height: 16 })
    expect(inspectBinary('a.webp', webpVp8x(300, 200))).toMatchObject({ ok: true, kind: 'WebP', width: 300, height: 200 })
    expect(inspectBinary('a.webp', webpVp8l(50, 60))).toMatchObject({ ok: true, width: 50, height: 60 })
    expect(inspectBinary('a.webp', webpVp8(70, 80))).toMatchObject({ ok: true, width: 70, height: 80 })
    expect(inspectBinary('a.ico', ico(32, 32))).toMatchObject({ ok: true, kind: 'ICO', width: 32, height: 32 })
    expect(inspectBinary('a.ico', ico(0, 0))).toMatchObject({ ok: true, width: 256, height: 256 })
    expect(inspectBinary('a.bmp', bmp(10, -20))).toMatchObject({ ok: true, kind: 'BMP', width: 10, height: 20 })
    expect(inspectBinary('a.woff', font(Buffer.from('wOFF')))).toMatchObject({ ok: true, kind: 'WOFF' })
    expect(inspectBinary('a.woff2', font(Buffer.from('wOF2')))).toMatchObject({ ok: true, kind: 'WOFF2' })
    expect(inspectBinary('a.ttf', font(Buffer.from([0, 1, 0, 0])))).toMatchObject({ ok: true, kind: 'TrueType' })
    expect(inspectBinary('a.ttf', font(Buffer.from('true')))).toMatchObject({ ok: true })
    expect(inspectBinary('a.otf', font(Buffer.from('OTTO')))).toMatchObject({ ok: true, kind: 'OpenType' })
    expect(inspectBinary('a.otf', font(Buffer.from('OTTO')))).not.toHaveProperty('width')
    // either outline kind is valid under either extension; an uppercase extension is the same file type
    expect(inspectBinary('a.otf', font(Buffer.from([0, 1, 0, 0])))).toMatchObject({ ok: true, kind: 'OpenType' })
    expect(inspectBinary('a.ttf', font(Buffer.from('OTTO')))).toMatchObject({ ok: true, kind: 'TrueType' })
    expect(inspectBinary('a.otf', font(Buffer.from('wOFF')))).toMatchObject({ ok: false })
    expect(inspectBinary('A.PNG', png(3, 4))).toMatchObject({ ok: true, kind: 'PNG', width: 3, height: 4 })
    expect(inspectBinary('x.constructor', png(1, 1))).toEqual({ ok: false, reason: 'File x.constructor is not an image or font type the pipeline can check' })
  })

  it('refuses bytes that do not match the extension, in plain English', () => {
    expect(inspectBinary('x/a.jpg', png(1, 1))).toEqual({ ok: false, reason: 'File x/a.jpg has a .jpg name but its contents are not a JPEG image' })
    expect(inspectBinary('a.png', Buffer.from('<svg></svg>'))).toEqual({ ok: false, reason: 'File a.png has a .png name but its contents are not a PNG image' })
    expect(inspectBinary('a.png', Buffer.alloc(0))).toMatchObject({ ok: false, reason: expect.stringContaining('not a PNG image') })
    expect(inspectBinary('a.woff', png(1, 1))).toEqual({ ok: false, reason: 'File a.woff has a .woff name but its contents are not a WOFF font' })
    expect(inspectBinary('a.ico', gif(1, 1))).toMatchObject({ ok: false, reason: expect.stringContaining('not an ICO image') })
  })

  it('refuses a truncated or malformed header, and zero or oversized dimensions', () => {
    expect(inspectBinary('a.png', png(1, 1).subarray(0, 14))).toEqual({ ok: false, reason: 'File a.png: could not read its image header' })
    expect(inspectBinary('a.png', Buffer.concat([png(1, 1).subarray(0, 12), Buffer.from('XXXX'), Buffer.alloc(12)]))).toMatchObject({ ok: false, reason: expect.stringContaining('could not read') })
    expect(inspectBinary('a.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0, 0]))).toMatchObject({ ok: false, reason: expect.stringContaining('could not read') })
    expect(inspectBinary('a.png', png(0, 10))).toMatchObject({ ok: false, reason: expect.stringContaining('could not read') })
    expect(inspectBinary('a.png', png(16_385, 10))).toMatchObject({ ok: false, reason: expect.stringContaining('could not read') })
    expect(inspectBinary('a.png', png(16_384, 16_384))).toMatchObject({ ok: true })
    expect(inspectBinary('a.woff', Buffer.from('wOFF'))).toEqual({ ok: false, reason: 'File a.woff: could not read its font header' })
  })

  it('binaryLine reads correctly for a checked note and for an old saved note without the fields', () => {
    const base = { path: 'app/i.png', mode: '100644', old_blob: null, new_blob: 'abc' }
    expect(binaryLine({ ...base, kind: 'PNG', width: 180, height: 180, bytes: 3214 })).toBe('binary, checked by the pipeline (PNG, 180x180, 3,214 bytes), not reviewed: app/i.png, mode 100644, base blob none -> head blob abc')
    expect(binaryLine({ ...base, kind: 'WOFF2', bytes: 9 })).toContain('(WOFF2, 9 bytes)')
    expect(binaryLine(base)).toBe('binary, not reviewed: app/i.png, mode 100644, base blob none -> head blob abc')
  })
})
