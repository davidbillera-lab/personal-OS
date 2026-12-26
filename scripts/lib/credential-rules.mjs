// The key-name and size rules for a stored credential, shared by the app, both MCP servers and the seed script.
// Runs in the browser too: no node imports.

export const MAX_VALUE_BYTES = 64 * 1024

// Narrower than what parseEnv reads, on purpose: a broken paste turns pieces of a secret into "names".
// A run of 40+ letters and digits with no underscore is taken to be such a piece.
const KEY_NAME = /^(?!.*[A-Za-z0-9]{40})[A-Za-z_][A-Za-z0-9_]{0,99}$/

/** @param {unknown} name @returns {name is string} */
export const isKeyName = (name) => typeof name === 'string' && KEY_NAME.test(name)

/** @param {string} text */
export const byteLength = (text) => new TextEncoder().encode(text).length

/** Never quotes the value. @param {unknown} value @returns {string | null} */
export function valueProblem(value) {
  if (typeof value !== 'string' || !value.trim()) return 'the value is empty'
  if (byteLength(value) > MAX_VALUE_BYTES) return 'the value is larger than 64 KB'
  return null
}
