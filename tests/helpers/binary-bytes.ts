// Header-valid samples: minimal image and font files whose signature, header fields and the lengths it reads pass the pipeline's
// screening, built from bytes (global git excludes drop fixture files on disk). They are not necessarily decodable or fully valid.
const u32be = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b }
const u32le = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b }
const u16be = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b }
const u16le = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b }

const TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
export const crc32 = (b: Buffer): number => { let c = 0xffffffff; for (const x of b) c = TABLE[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }

export const pngChunk = (type: string, data: Buffer = Buffer.alloc(0)) => Buffer.concat([u32be(data.length), Buffer.from(type), data, u32be(crc32(Buffer.concat([Buffer.from(type), data])))])
export const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
export const pngIhdrData = (w: number, h: number) => Buffer.concat([u32be(w), u32be(h), Buffer.from([8, 2, 0, 0, 0])])
// `idat`: the compressed-data bytes (anything: pixels are never decoded); pad or vary it to change the file size.
export const pngBytes = (w: number, h: number, idat: Buffer = Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01])) =>
  Buffer.concat([PNG_SIG, pngChunk('IHDR', pngIhdrData(w, h)), pngChunk('IDAT', idat), pngChunk('IEND')])

export const jpegBytes = (w: number, h: number, eoi = true) => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]), // SOI + an APP0 segment (length 4)
  Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08]), u16be(h), u16be(w), Buffer.from([0x01, 0x01, 0x11, 0x00]), // SOF0: 8-bit, one component
  ...(eoi ? [Buffer.from([0xff, 0xd9])] : []),
])

// Header, screen descriptor, one image descriptor with one data sub-block, then the trailer (and `after` bytes beyond it).
export const gifBytes = (w: number, h: number, trailer = true, after = 0) => Buffer.concat([
  Buffer.from('GIF89a'), u16le(w), u16le(h), Buffer.from([0, 0, 0]),
  Buffer.from([0x2c, 0, 0, 0, 0]), u16le(w), u16le(h), Buffer.from([0, 2, 2, 0x44, 0x01, 0]),
  Buffer.from([trailer ? 0x3b : 0x00]), Buffer.alloc(after, 0x55),
])

const riff = (fourcc: string, payload: Buffer) => {
  const padded = payload.length % 2 ? Buffer.concat([payload, Buffer.alloc(1)]) : payload
  const body = Buffer.concat([Buffer.from('WEBP'), Buffer.from(fourcc), u32le(payload.length), padded])
  return Buffer.concat([Buffer.from('RIFF'), u32le(body.length), body])
}
export const webpVp8x = (w: number, h: number) => riff('VP8X', Buffer.concat([Buffer.alloc(4), Buffer.from([(w - 1) & 255, ((w - 1) >> 8) & 255, 0, (h - 1) & 255, ((h - 1) >> 8) & 255, 0])]))
export const webpVp8l = (w: number, h: number) => riff('VP8L', Buffer.concat([Buffer.from([0x2f]), u32le((w - 1) | ((h - 1) << 14)), Buffer.alloc(5)]))
export const webpVp8 = (w: number, h: number) => riff('VP8 ', Buffer.concat([Buffer.alloc(3), Buffer.from([0x9d, 0x01, 0x2a]), u16le(w), u16le(h)]))

// One 4-byte image entry after a one-entry directory.
export const icoBytes = (w: number, h: number, entryOffset = 22, entrySize = 4) =>
  Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0, w & 255, h & 255, 0, 0, 1, 0, 32, 0]), u32le(entrySize), u32le(entryOffset), Buffer.alloc(4)])

// 24-bit uncompressed, with the full pixel rows; `fileSize` overrides the file-size field.
export const bmpBytes = (w: number, h: number, fileSize?: number) => {
  const px = Math.ceil((Math.abs(w) * 24) / 32) * 4 * Math.abs(h)
  const b = Buffer.alloc(54 + px)
  b.write('BM'); b.writeUInt32LE(fileSize ?? b.length, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14); b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28)
  return b
}

// sfnt with one table record (offset 28, length `tableLen`) and 4 bytes of table data.
export const sfntBytes = (magic: Buffer, tableLen = 4) => Buffer.concat([magic, u16be(1), Buffer.alloc(6), Buffer.from('name'), u32be(0), u32be(28), u32be(tableLen), Buffer.alloc(4)])
export const woffBytes = (lengthField?: number) => {
  const b = Buffer.alloc(68)
  b.write('wOFF'); b.writeUInt32BE(lengthField ?? 68, 8); b.writeUInt16BE(1, 12)
  b.write('name', 44); b.writeUInt32BE(64, 48); b.writeUInt32BE(4, 52) // one table record: offset 64, length 4
  return b
}
// 48-byte header, one directory entry (flags 0 = cmap, no transform; original length 4) and 4 bytes of compressed data.
export const woff2Bytes = (lengthField?: number) => {
  const b = Buffer.alloc(54)
  b.write('wOF2'); b.writeUInt32BE(lengthField ?? 54, 8); b.writeUInt16BE(1, 12); b.writeUInt32BE(4, 20)
  b[48] = 0; b[49] = 4
  return b
}
