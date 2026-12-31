'use client'

// The bulk importer and the single-credential form. The paste box shows what is pasted; the other value
// fields and the check list mask it. Nothing here logs values or writes them to browser storage.

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { previewEnvImport, saveEnvImport, saveCredential } from '@/app/(app)/vault/import-actions'
import { decodeEnvFile, environmentWarning, parseEnv, type EnvProblem } from '@/lib/env-parse'
import { CATEGORIES, suggestCategory, type Category } from '@/lib/env-categories'
import {
  ENVIRONMENTS, ENVIRONMENT_LABELS, KEY_NAME_LIMITS, LOG_FAILED_NOTE, MAX_REQUEST_BYTES, MAX_ROWS, SECRET_INPUT_PROPS,
  buildCandidates, buildImportRows, byteLength, dropFlight, isKeyName, keptText, landFlight, mergeRefresh, newFlight, resultText,
  noteText, selectAllNew, settle, startFlight, tickRow, tooBigToSend, toSaveRows, unfoundText, valueToSend,
  type Environment, type ImportRow, type PreviewRow, type Saved, type StoredVersion,
} from '@/lib/credential-rules'

type Project = { id: string; name: string }

const inputCls = 'w-full bg-white/5 border border-white/10 rounded px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-violet-500'
const primaryCls = 'px-4 py-2 text-sm bg-violet-600 hover:bg-violet-500 text-white rounded-lg disabled:opacity-40'
const quietCls = 'px-4 py-2 text-sm text-gray-400 hover:text-white disabled:opacity-40'
const darkOption = { backgroundColor: '#111827', color: 'white' }
export const MASKED_STYLE = { WebkitTextSecurity: 'disc' } as CSSProperties

const projectIdFor = (scope: string) => (scope === 'global' ? null : scope)

// The browser's own modal dialog: Tab stays inside and the page behind is unusable. It never closes itself:
// Escape only asks `onCancel`, and a click on the backdrop does nothing.
export function Dialog({ labelledBy, onCancel, className, children }: {
  labelledBy: string
  onCancel?: () => void
  className: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef(onCancel)
  useEffect(() => { cancelRef.current = onCancel })

  useEffect(() => {
    const dialog = ref.current!
    const opener = document.activeElement as HTMLElement | null
    dialog.showModal()
    // Stopped at the key: a browser can close a dialog on a second Escape whatever its cancel handler says.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      cancelRef.current?.()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      dialog.close()
      opener?.focus()
    }
  }, [])

  return (
    <dialog
      ref={ref}
      aria-labelledby={labelledBy}
      // Only the dialog's own: a cancelled file picker sends the same event up from its input.
      onCancel={e => { if (e.target !== e.currentTarget) return; e.preventDefault(); cancelRef.current?.() }}
      onClose={e => { if (!e.currentTarget.open && e.currentTarget.isConnected) e.currentTarget.showModal() }}
      className={`m-auto bg-gray-900 text-white border border-white/10 rounded-xl w-[calc(100%-2rem)] max-h-[calc(100%-2rem)] overflow-y-auto p-6 shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-sm ${className}`}
    >
      {children}
    </dialog>
  )
}

// Shown under a typed value: stray spaces at the ends, a test/live mix-up, and a browser that cannot mask.
export function ValueNotes({ value, environment, trim, onTrim }: {
  value: string
  environment: Environment | ''
  trim: boolean
  onTrim: (trim: boolean) => void
}) {
  if (!value) return null
  const warning = environment ? environmentWarning(value, environment) : null
  return (
    <>
      {value !== value.trim() && (
        <label className="flex items-center gap-2 text-xs text-amber-400 cursor-pointer">
          <input type="checkbox" checked={trim} onChange={e => onTrim(e.target.checked)} />
          Remove the spaces or line breaks at the start and end
        </label>
      )}
      {warning && <p className="text-xs text-amber-400">{warning.message}. This is advice only: saving will not stop to ask.</p>}
      {typeof CSS !== 'undefined' && !CSS.supports('-webkit-text-security', 'disc') && (
        <p className="text-xs text-amber-400">This browser cannot hide the value: it shows as you type.</p>
      )}
    </>
  )
}

function TargetFields({ projects, scope, environment, onScope, onEnvironment }: {
  projects: Project[]
  scope: string
  environment: Environment | ''
  onScope: (v: string) => void
  onEnvironment: (v: Environment) => void
}) {
  return (
    <>
      <label className="flex flex-col gap-1 text-xs text-gray-400">
        Project
        <select className={inputCls} style={{ colorScheme: 'dark' }} value={scope} onChange={e => onScope(e.target.value)}>
          <option value="" disabled style={darkOption}>Choose a project or Global…</option>
          <option value="global" style={darkOption}>Global (all projects)</option>
          {projects.map(p => <option key={p.id} value={p.id} style={darkOption}>{p.name}</option>)}
        </select>
      </label>
      <fieldset className="flex gap-4 text-sm text-gray-300">
        <legend className="text-xs text-gray-400 mb-1">Used for</legend>
        {ENVIRONMENTS.map(env => (
          <label key={env} className="flex items-center gap-1.5 cursor-pointer">
            <input type="radio" name="environment" checked={environment === env} onChange={() => onEnvironment(env)} />
            {ENVIRONMENT_LABELS[env]}
          </label>
        ))}
      </fieldset>
    </>
  )
}

// onChanged: called when a save comes back, whatever it says, since something may have been written.
export function EnvImport({ projects, onClose, onImported, onChanged }: { projects: Project[]; onClose: () => void; onImported: (saved: Saved) => void; onChanged: () => void }) {
  const [step, setStep] = useState<'load' | 'check' | 'done'>('load')
  const [scope, setScope] = useState('')
  const [environment, setEnvironment] = useState<Environment | ''>('')
  const [pasted, setPasted] = useState('')
  const [file, setFile] = useState<{ name: string; text: string } | null>(null)
  const [rows, setRows] = useState<ImportRow[]>([])
  const [problems, setProblems] = useState<EnvProblem[]>([])
  const [problemCount, setProblemCount] = useState(0)
  const [busy, setBusy] = useState<'preview' | 'save' | null>(null)
  const [error, setError] = useState('')
  const [result, setResult] = useState<Saved | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const flight = useRef(newFlight()) // its counters are bumped to drop answers that arrive too late

  function clearSecrets() {
    flight.current.file++
    setPasted('')
    setFile(null)
    setRows([])
    setProblems([])
    setProblemCount(0)
    if (fileInput.current) fileInput.current.value = ''
  }

  // Not while a save is in flight: its result has to be seen.
  function close() {
    if (!dropFlight(flight.current)) return
    clearSecrets()
    onClose()
  }
  const clearRef = useRef(clearSecrets)
  const closeRef = useRef(close)
  useEffect(() => { closeRef.current = close; clearRef.current = clearSecrets })

  useEffect(() => {
    const counters = flight.current
    // Leaving the page drops the values even while a save is in flight; its result still shows if the page returns.
    const onLeave = () => { clearRef.current(); closeRef.current() }
    window.addEventListener('pagehide', onLeave)
    return () => {
      counters.request++
      counters.file++
      window.removeEventListener('pagehide', onLeave)
    }
  }, [])

  function start(kind: 'preview' | 'save') {
    const ticket = startFlight(flight.current, kind)
    if (ticket !== null) {
      setBusy(kind)
      setError('')
    }
    return ticket
  }

  // False: the answer came too late and is ignored.
  function finish(ticket: number) {
    if (!landFlight(flight.current, ticket)) return false
    setBusy(null)
    return true
  }

  async function pickFile(picked: File | undefined) {
    if (!picked) return // a cancelled dialog changes nothing
    const read = ++flight.current.file
    // Dropped before reading, so Check keys can never fall back to what was there before this choice.
    setPasted('')
    setFile(null)
    setError('')
    if (picked.size > MAX_REQUEST_BYTES) { setError('That file is too large. The limit is about 900 KB.'); return }
    try {
      const text = decodeEnvFile(new Uint8Array(await picked.arrayBuffer()))
      if (read !== flight.current.file) return
      if (text === null) {
        // Cleared, so choosing the same file again after re-saving it is noticed.
        if (fileInput.current) fileInput.current.value = ''
        setError('That file is not saved as UTF-8 text. Save it as UTF-8 and choose it again.')
        return
      }
      setFile({ name: picked.name, text })
    } catch {
      if (read === flight.current.file) setError('Could not read that file.')
    }
  }

  async function preview() {
    if (flight.current.running) return
    if (!scope || !environment) { setError('Choose a project or Global, and Development, Live or Both.'); return }
    const text = file?.text ?? pasted
    if (byteLength(text) > MAX_REQUEST_BYTES) { setError('That is too much text. The limit is about 900 KB.'); return }
    const { candidates, total, problems: found, problemCount: count } = buildCandidates(parseEnv(text), environment)
    setProblems(found)
    setProblemCount(count)
    if (!total) { setError('No keys found. Each line should look like NAME=value.'); return }
    if (total > MAX_ROWS) { setError(`That has ${total} keys. The limit is ${MAX_ROWS} at a time.`); return }

    const id = start('preview')
    if (id === null) return
    const res = await settle(() => previewEnvImport({ project_id: projectIdFor(scope), environment, key_names: candidates.map(c => c.key) }))
    if (!finish(id)) return
    if (!('rows' in res) || !res.rows) { setError(res.error ?? 'Could not check the keys.'); return }
    const next = buildImportRows(candidates, res.rows, environment, projects)
    setRows(prev => (step === 'check' ? mergeRefresh(prev, next) : next))
    setStep('check')
  }

  async function save() {
    if (flight.current.running || !environment) return
    const payload = { project_id: projectIdFor(scope), environment, rows: toSaveRows(rows) }
    if (!payload.rows.length) return
    if (tooBigToSend(payload)) { setError('This is too much to save at once. Untick some keys and save them in a second run.'); return }

    const id = start('save')
    if (id === null) return
    const res = await settle(() => saveEnvImport(payload))
    onChanged()
    if (!finish(id)) return
    if (res.error !== undefined || !('added' in res)) { setError(res.error ?? 'Could not save.'); return }
    clearSecrets()
    const counts = resultText({ added: res.added ?? 0, updated: res.updated ?? 0, unchanged: res.unchanged ?? 0 })
    const saved = {
      ok: `Import: ${counts}.`,
      warning: 'logFailed' in res && res.logFailed ? `Saved, ${LOG_FAILED_NOTE}` : '',
      kept: keptText('kept' in res ? res.kept : undefined, projects, 'unchecked' in res && res.unchecked),
    }
    setResult(saved)
    setStep('done')
    onImported(saved)
  }

  const update = (key: string, change: Partial<ImportRow>) => setRows(prev => prev.map(r => (r.key === key ? { ...r, ...change } : r)))
  const selectNone = () => setRows(prev => prev.map(r => ({ ...r, ticked: false })))
  const ticked = rows.filter(r => r.ticked).length
  const changed = rows.filter(r => r.changed).length
  const unfound = unfoundText(rows.filter(r => r.ticked && r.unfound).map(r => r.key))
  const projectName = scope === 'global' ? 'Global' : projects.find(p => p.id === scope)?.name ?? ''

  return (
    <Dialog labelledBy="env-import-title" onCancel={close} className="max-w-2xl">
        <h2 id="env-import-title" className="text-lg font-semibold text-white mb-4">Import .env</h2>

        {step === 'load' && (
          <fieldset disabled={busy !== null} className="flex flex-col gap-3">
            <TargetFields projects={projects} scope={scope} environment={environment} onScope={setScope} onEnvironment={setEnvironment} />
            <label className="flex flex-col gap-1 text-xs text-gray-400">
              Choose a file (safest: it skips the clipboard)
              <input ref={fileInput} type="file" className="text-sm text-gray-300 file:mr-3 file:cursor-pointer file:rounded file:border file:border-solid file:border-white/20 file:bg-white/10 file:px-3 file:py-1.5 file:text-sm file:text-white" onChange={e => pickFile(e.target.files?.[0])} />
            </label>
            {file && <p className="text-xs text-green-300">Loaded {file.name}</p>}
            <label className="flex flex-col gap-1 text-xs text-gray-400">
              Or paste the contents
              <textarea
                {...SECRET_INPUT_PROPS}
                className={`${inputCls} resize-y font-mono`}
                rows={6}
                value={pasted}
                onChange={e => {
                  flight.current.file++
                  setPasted(e.target.value)
                  setFile(null)
                  if (fileInput.current) fileInput.current.value = ''
                }}
              />
            </label>
          </fieldset>
        )}

        {step === 'check' && environment && (
          <fieldset disabled={busy !== null} className="flex flex-col gap-3">
            <p className="text-sm text-gray-300">Saving to <span className="text-white">{projectName}</span>, {ENVIRONMENT_LABELS[environment]}.</p>
            <div className="flex gap-3 text-xs">
              <button type="button" onClick={() => setRows(selectAllNew)} className="text-violet-300 hover:text-violet-200">Select all new</button>
              <button type="button" onClick={selectNone} className="text-violet-300 hover:text-violet-200">Select none</button>
              <button type="button" onClick={preview} className="text-violet-300 hover:text-violet-200">Refresh preview</button>
            </div>
            {changed > 0 && <p role="status" className="text-xs text-amber-400">{changed === 1 ? 'One key has' : `${changed} keys have`} changed since the last preview and {changed === 1 ? 'was' : 'were'} unticked.</p>}
            {unfound && <p className="text-xs text-gray-400">{unfound}</p>}
            <ul className="flex flex-col gap-2">
              {rows.map(row => (
                <li key={row.key} className="rounded-lg border border-white/10 px-3 py-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <label className="flex items-center gap-2 flex-1 min-w-0 cursor-pointer">
                      <input type="checkbox" checked={row.ticked} disabled={row.tooBig} onChange={e => setRows(prev => prev.map(r => (r.key === row.key ? tickRow(r, e.target.checked) : r)))} />
                      <span className="text-sm text-white font-mono truncate">{row.key}</span>
                    </label>
                    {row.isPublic && <span className="rounded-full bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30 px-2 py-0.5 text-[10px]">public</span>}
                    <span className="text-xs text-gray-600" aria-label="value hidden">••••••••</span>
                    <span className={`text-xs ${row.status === 'new' ? 'text-green-300' : 'text-amber-300'}`}>
                      {row.status === 'new' ? 'New' : 'Already stored'}
                    </span>
                    <select
                      aria-label={`Category for ${row.key}`}
                      className="bg-white/5 border border-white/10 rounded px-2 py-1 text-xs text-white"
                      style={{ colorScheme: 'dark' }}
                      value={row.category}
                      onChange={e => update(row.key, { category: e.target.value as Category, picked: true })}
                    >
                      {CATEGORIES.map(c => <option key={c} value={c} style={darkOption}>{c}</option>)}
                    </select>
                  </div>
                  {row.changed && <p className="text-xs text-amber-400 mt-1">Changed since the last preview, so it was unticked.</p>}
                  {row.note && <p className="text-xs text-gray-400 mt-1">{row.note}</p>}
                  {row.warnings.map((w, i) => <p key={i} className="text-xs text-amber-400/90 mt-1">{w.message}</p>)}
                </li>
              ))}
            </ul>
          </fieldset>
        )}

        {step === 'done' && result && (
          <div role="status" className="flex flex-col gap-2 text-sm">
            <p className="text-green-300">{result.ok}</p>
            {result.kept && <p className="text-amber-400">{result.kept}</p>}
            {result.warning && <p className="text-amber-400">{result.warning}</p>}
          </div>
        )}

        {problems.length > 0 && (
          <div className="mt-3 text-xs text-gray-400">
            <p>Lines that will not be imported:</p>
            <ul>{problems.map((p, i) => <li key={i}>Line {p.line}: {p.reason}</li>)}</ul>
            {problemCount > problems.length && <p>and {problemCount - problems.length} more</p>}
          </div>
        )}
        {error && <p role="alert" className="mt-3 text-sm text-red-400">{error}</p>}

        <div className="flex justify-end gap-3 mt-5">
          {step === 'check' && (
            <button type="button" disabled={busy !== null} onClick={() => { setStep('load'); setRows([]); setError('') }} className={quietCls}>Back</button>
          )}
          <button type="button" disabled={busy === 'save'} onClick={close} className={quietCls}>{step === 'done' ? 'Close' : 'Cancel'}</button>
          {step === 'load' && (
            <button type="button" onClick={preview} disabled={busy !== null || !scope || !environment || !(file || pasted)} className={primaryCls}>
              {busy ? 'Checking…' : 'Check keys'}
            </button>
          )}
          {step === 'check' && (
            <button type="button" onClick={save} disabled={busy !== null || ticked === 0} className={primaryCls}>
              {busy === 'save' ? 'Saving…' : `Save ${ticked} ${ticked === 1 ? 'key' : 'keys'}`}
            </button>
          )}
        </div>
    </Dialog>
  )
}

export function CredentialForm({ projects, onClose, onSaved, onBusy, onChanged }: {
  projects: Project[]
  onClose: () => void
  onChanged: () => void
  onSaved: (saved: Saved) => void
  onBusy: (busy: boolean) => void
}) {
  const [keyName, setKeyName] = useState('')
  const [value, setValue] = useState('')
  const [trim, setTrim] = useState(true)
  const [scope, setScope] = useState('')
  const [environment, setEnvironment] = useState<Environment | ''>('')
  const [category, setCategory] = useState<Category | ''>('')
  const [notes, setNotes] = useState('')
  // Both are tagged with the name, project and environment they were answered for, so a change drops them.
  const [lookup, setLookup] = useState<{ for: string; row: PreviewRow } | null>(null)
  // Only the server's refusal to overwrite sets this. Also cleared by the three fields, so going back does not revive it.
  const [confirm, setConfirm] = useState<{ for: string; stored: StoredVersion } | null>(null)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const flight = useRef(newFlight())
  const name = keyName.trim()
  const validName = isKeyName(name)
  const target = `${name}|${scope}|${environment}`
  const found = lookup?.for === target ? lookup.row : null
  const note = found && environment
    ? [noteText(found, environment, projects), found.standing?.answer === 'none' ? unfoundText([name]) : ''].filter(Boolean).join(' ')
    : ''
  const confirmed = confirm?.for === target ? confirm.stored : null

  // Looks up the category last used for this name, and whether it is already stored.
  useEffect(() => {
    if (!validName || !scope || !environment) return
    let live = true
    const timer = setTimeout(async () => {
      const res = await settle(() => previewEnvImport({ project_id: projectIdFor(scope), environment, key_names: [name] }))
      if (!live || !('rows' in res) || !res.rows) return // the save reports real failures
      setLookup({ for: `${name}|${scope}|${environment}`, row: res.rows[0] })
    }, 400)
    return () => { live = false; clearTimeout(timer) }
  }, [name, validName, scope, environment])

  async function save(replace: StoredVersion | null) {
    if (flight.current.running || !environment || !scope) return
    const payload = { project_id: projectIdFor(scope), environment, key_name: name, value: valueToSend(value, trim), category: category || null, notes, replace }
    if (tooBigToSend(payload)) { setError('That value is too large.'); return }
    const ticket = startFlight(flight.current, 'save')
    if (ticket === null) return
    setSaving(true)
    onBusy(true)
    setError('')
    const res = await settle(() => saveCredential(payload))
    onChanged()
    landFlight(flight.current, ticket)
    setSaving(false)
    onBusy(false)
    if (res.error !== undefined) {
      setError(res.error)
      // What we asked about is out of date: drop it, and the next Save asks again.
      if ('stale' in res && res.stale) { setConfirm(null); setLookup(null) }
      return
    }
    if ('exists' in res && res.exists) { setConfirm({ for: target, stored: res.exists }); return }
    setValue('')
    setTrim(true)
    setConfirm(null)
    if ('result' in res && res.result === 'unchanged') { setMessage('Already stored with the same value. Nothing changed.'); return }
    // Closes and reloads at once; the page keeps the result and any warning.
    onSaved({ ok: `Saved ${name}.`, warning: 'logFailed' in res && res.logFailed ? `${name}: Saved, ${LOG_FAILED_NOTE}` : '', kept: keptText('kept' in res ? res.kept : undefined, projects, 'unchecked' in res && res.unchecked) })
  }

  const ready = validName && value.trim() !== '' && scope !== '' && environment !== ''

  return (
    <>
      <fieldset disabled={saving} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1 text-xs text-gray-400">
          Key name
          <input {...SECRET_INPUT_PROPS} className={`${inputCls} font-mono`} placeholder="STRIPE_SECRET_KEY" value={keyName} onChange={e => { setKeyName(e.target.value); setConfirm(null) }} />
        </label>
        {name !== '' && !validName && <p className="text-xs text-amber-400">Use letters, numbers and underscores, {KEY_NAME_LIMITS}.</p>}
        <label className="flex flex-col gap-1 text-xs text-gray-400">
          Value (hidden, encrypted when saved)
          <textarea {...SECRET_INPUT_PROPS} className={`${inputCls} resize-y`} style={MASKED_STYLE} rows={2} value={value} onChange={e => { setValue(e.target.value); setMessage(''); if (!e.target.value) setTrim(true) }} />
        </label>
        <ValueNotes value={value} environment={environment} trim={trim} onTrim={setTrim} />
        <TargetFields projects={projects} scope={scope} environment={environment} onScope={v => { setScope(v); setConfirm(null) }} onEnvironment={v => { setEnvironment(v); setConfirm(null) }} />
        {note && <p className="text-xs text-gray-400">{note}</p>}
        <label className="flex flex-col gap-1 text-xs text-gray-400">
          Category
          <select className={inputCls} style={{ colorScheme: 'dark' }} value={category} onChange={e => setCategory(e.target.value as Category | '')}>
            <option value="" style={darkOption}>Suggested: {found?.category ?? suggestCategory(name)}</option>
            {CATEGORIES.map(c => <option key={c} value={c} style={darkOption}>{c}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-gray-400">
          Notes (optional, not encrypted)
          <input className={inputCls} value={notes} onChange={e => setNotes(e.target.value)} />
        </label>
        <p className="text-xs text-amber-400/80">Agents cannot read new keys. Replacing a value keeps that key&apos;s current agent access.</p>
        {(found?.status === 'existing' || confirmed) && (
          <div role="alert" className="flex flex-col items-start gap-2 text-sm text-amber-300">
            <p>This key is already stored for that project and environment.</p>
            {confirmed && (
              <button type="button" onClick={() => save(confirmed)} className="px-3 py-1.5 text-xs border border-amber-500/40 hover:border-amber-400 rounded">
                Replace the stored value
              </button>
            )}
          </div>
        )}
        {message && <p role="status" className="text-sm text-gray-300">{message}</p>}
        {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      </fieldset>
      <div className="flex justify-end gap-3 mt-5">
        <button type="button" onClick={onClose} disabled={saving} className={quietCls}>Cancel</button>
        <button type="button" onClick={() => save(null)} disabled={saving || !ready} className={primaryCls}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </>
  )
}
