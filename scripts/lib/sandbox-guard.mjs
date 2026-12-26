// The sandbox (MC_SANDBOX=1) may only ever talk to a Supabase on this PC. No effect when the flag is absent.
// Used by next.config.ts (build and start), lib/supabase.ts and scripts/sandbox.mjs.

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function isLoopbackUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && LOOPBACK.has(url.hostname)
}

/** The sandbox runs only through scripts/sandbox.mjs, which sets `runner`: it binds to this PC and checks the firewall first. */
export function assertSandboxStart(flag, runner) {
  if (flag === '1' && runner !== '1') {
    throw new Error('This folder is set up as the sandbox. Do not start or build it directly: run npm run sandbox:start')
  }
}

export function assertSandboxUrl(flag, url) {
  if (flag === '1' && !isLoopbackUrl(url)) {
    throw new Error('MC_SANDBOX=1 but the Supabase URL is not on this PC (127.0.0.1, localhost or ::1). Refusing to run.')
  }
}
