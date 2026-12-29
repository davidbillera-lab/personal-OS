// The key-name and size rules for a stored credential, shared by the app and both MCP servers.
// Runs in the browser too: no node imports.

export const MAX_VALUE_BYTES = 64 * 1024

// The names the ebay-sold-comps function loads from the default rows. Only the owner's "Make default"
// may fill an empty default for these.
export const EBAY_COMPS_KEYS = ['EBAY_COMPS_SERVICE_TOKEN', 'APIFY_API_TOKEN']

// Narrower than what parseEnv reads, on purpose: a broken paste turns pieces of a secret into "names".
// A run of 40+ letters and digits with no underscore is taken to be such a piece.
const KEY_NAME = /^(?!.*[A-Za-z0-9]{40})[A-Za-z_][A-Za-z0-9_]{0,99}$/

// Pasted tokens whose parts are too short for that rule: a known prefix and then a long unbroken run.
// Any letter case, because capture upper-cases the name. Real names break the run with underscores (SK_LIVE_KEY).
const TOKEN_SHAPE = /(?:^|_)(?:(?:sk|pk|rk)_(?:live|test)_[a-z0-9]{16}|whsec_[a-z0-9]{16}|gh[pousr]_[a-z0-9]{30}|github_pat_[a-z0-9]{20}|sbp_[a-z0-9]{20}|sb_(?:secret|publishable)_[a-z0-9]{20}|apify_api_[a-z0-9]{30}|aiza[a-z0-9_]{35}|re_[a-z0-9]{6,}_[a-z0-9]{20}|vc[piark]_[a-z0-9]{24})|^(?:akia|asia)[a-z0-9]{16}$/i

// The rest of the sentence after "letters, numbers and underscores", for every message about a refused name.
export const KEY_NAME_LIMITS = 'not starting with a number, at most 100 characters, with no unbroken run of 40 or more letters and digits and not shaped like an API key or token'

/** @param {unknown} name @returns {name is string} */
export const isKeyName = (name) => typeof name === 'string' && KEY_NAME.test(name) && !TOKEN_SHAPE.test(name)

/** @param {string} text */
export const byteLength = (text) => new TextEncoder().encode(text).length

/** Never quotes the value. @param {unknown} value @returns {string | null} */
export function valueProblem(value) {
  if (typeof value !== 'string' || !value.trim()) return 'the value is empty'
  if (byteLength(value) > MAX_VALUE_BYTES) return 'the value is larger than 64 KB'
  return null
}
