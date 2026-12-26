/**
 * Which stored row a seed entry means, when its name has no default.
 * @returns the row to promote, null when the name is not stored at all, or 'ambiguous'.
 */
export function pickSeedRow(rows, cred) {
  if (!rows.length) return null
  const inScope = rows.filter((r) => (cred.project_id ? r.project_id === cred.project_id : r.tier === 'global'))
  return inScope.length === 1 ? inScope[0] : 'ambiguous'
}
