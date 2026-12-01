// Credential values pasted into Vercel can carry a BOM (U+FEFF), a newline or spaces. String.prototype.trim() removes
// all of them (U+FEFF counts as whitespace in JS). An untrimmed BOM in an Authorization header throws a ByteString error.
// Empty after trimming counts as missing.
export function cleanEnv(value: string | undefined | null): string | undefined {
  const v = value?.trim()
  return v ? v : undefined
}
