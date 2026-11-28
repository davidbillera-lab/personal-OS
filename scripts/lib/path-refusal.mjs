// Paths that are refused whatever any allowlist says. Dependency-free on purpose (no fs, no child_process), so
// lib/cloud-build.ts can import it without dragging build-patch.mjs and trusted-git.mjs into the Next bundle trace.
import { isCredentialPath } from './clone-target.mjs'

const REFUSED_DIRS = new Set(['.claude', '.github'])
const REFUSED_NAMES = new Set([
  'vercel.json', '.gitleaks.toml', 'package.json', 'claude.md', 'agents.md',
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'deno.lock',
])

/** Refused whatever --allow says. Returns the reason, or null. Any depth, case-insensitive. */
export function alwaysRefused(path) {
  const p = path.replace(/\\/g, '/')
  if (isCredentialPath(p)) return 'credential path'
  const segs = p.toLowerCase().split('/')
  if (segs.slice(0, -1).some((s) => REFUSED_DIRS.has(s))) return 'protected directory'
  if (REFUSED_NAMES.has(segs[segs.length - 1])) return 'protected file'
  return null
}
