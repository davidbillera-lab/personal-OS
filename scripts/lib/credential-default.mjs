/**
 * What a seed entry does to the rows stored under its name. A row belongs to the entry only when tier and
 * project both match; no other row is ever changed or moved.
 * @returns {{ action: 'update', row: any, makeDefault: boolean } | { action: 'add', makeDefault: boolean } | { action: 'ambiguous' }}
 */
export function planSeed(rows, cred) {
  const project = cred.project_id?.toLowerCase() ?? null
  const mine = (r) => r.tier === cred.tier && (r.project_id ?? null) === project
  const current = rows.find((r) => r.is_default)
  if (current && mine(current)) return { action: 'update', row: current, makeDefault: false }

  // Nothing answers the name yet: no default, and no global row (name-only lookups fall back to it).
  const unanswered = !current && !rows.some((r) => r.tier === 'global' && !mine(r))
  const own = rows.filter(mine)
  if (own.length === 1) return { action: 'update', row: own[0], makeDefault: unanswered }
  // A project entry without a project_id does not say whose key it is, so it is not copied beside others.
  if (own.length > 1 || (cred.tier === 'project' && !project && rows.length)) return { action: 'ambiguous' }
  return { action: 'add', makeDefault: unanswered }
}
