// The one way a credential event is logged, for the app and both MCP servers. Never takes a value.
// `actor` is the authenticated identity; `claimed` is only what the caller said its name was.

export const LOG_FAILED = '[credentials] activity log write failed'

export const logEntry = (action, actor, row, claimed) => ({
  key_name: row.key_name,
  accessed_by: actor,
  action,
  credential_id: row.id ?? null,
  project_id: row.project_id ?? null,
  environment: row.environment ?? null,
  claimed_name: typeof claimed === 'string' && claimed ? claimed.slice(0, 100) : null,
})

// Added to an MCP answer whose log entry could not be written.
export const LOG_WARNING = 'The activity log entry for this was not written.'

/**
 * Decrypts row.value, then logs what happened: `action` only if the value was obtained, else `<action>_failed`.
 * @returns {Promise<{ value: string | undefined, logged: boolean }>}
 */
export async function decryptAndLog(supabase, decrypt, action, actor, row, claimed) {
  let value
  try {
    value = decrypt(row.value)
  } catch {}
  const logged = await writeLog(supabase, [logEntry(value === undefined ? `${action}_failed` : action, actor, row, claimed)])
  return { value, logged }
}

/** Never throws: the change it records has already happened. @returns {Promise<boolean>} false if not written */
export async function writeLog(supabase, entries) {
  if (!entries.length) return true
  try {
    const { error } = await supabase.from('credential_access_log').insert(entries)
    if (!error) return true
  } catch {}
  console.error(LOG_FAILED)
  return false
}
