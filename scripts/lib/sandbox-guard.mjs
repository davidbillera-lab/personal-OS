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

export function assertSandboxUrl(flag, url) {
  if (flag === '1' && !isLoopbackUrl(url)) {
    throw new Error('MC_SANDBOX=1 but the Supabase URL is not on this PC (127.0.0.1, localhost or ::1). Refusing to run.')
  }
}
