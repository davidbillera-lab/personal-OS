'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { listVaultItems, listCredentials, listProjectNames, createVaultItem, revealCredential, updateCredential, deleteCredential, makeDefaultCredential, type VaultItemListItem, type CredentialListItem } from './actions'
import { VaultList, BRAIN_TRUST_TAG, type VaultFilter } from '@/components/VaultList'
import { VaultSidePanel } from '@/components/VaultSidePanel'
import { CredentialForm, Dialog, EnvImport, MASKED_STYLE, ValueNotes } from '@/components/EnvImport'
import { ENVIRONMENTS, ENVIRONMENT_LABELS, DRAFT_LOST, SECRET_INPUT_PROPS, copyValue, deleteText, draftChanged, keepOnly, keptText, landReveal, makeDefaultText, movedText, newest, nowText, placeName, projectName, revealKey, settle, standing, valueToSend, type Draft, type Environment, type Saved, type Standing, EBAY_COMPS_KEYS } from '@/lib/credential-rules'
import type { VaultItemType } from '@/lib/types'

// 'brain_trust' saves as a knowledge item tagged brain-trust, agent-accessible by default.
type NewItemOption = VaultItemType | 'brain_trust'

const TYPE_OPTIONS: { value: NewItemOption; label: string }[] = [
  { value: 'brain_trust', label: 'Brain Trust (reviewed tool, repo or verdict)' },
  { value: 'skill',      label: 'Skill' },
  { value: 'agent',      label: 'Agent Role' },
  { value: 'knowledge',  label: 'Knowledge' },
  { value: 'personal',   label: 'Personal (encrypted)' },
  { value: 'credential', label: 'Credential (encrypted)' },
]

type Tone = 'ok' | 'warning' | 'error'
type Report = (tone: Tone, text: string) => void
const TONE: Record<Tone, string> = { ok: 'text-green-300', warning: 'text-amber-400', error: 'text-red-400' }

function AddItemModal({ projects, onClose, onSaved, onChanged }: { projects: { id: string; name: string }[]; onClose: () => void; onSaved: (saved?: Saved) => void; onChanged: () => void }) {
  const [type, setType] = useState<NewItemOption>('knowledge')
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [tags, setTags] = useState('')
  const [isMcp, setIsMcp] = useState(false)
  const [error, setError] = useState('')
  const [saving, startSave] = useTransition()
  const [credentialSaving, setCredentialSaving] = useState(false)

  const isEncrypted = type === 'personal'

  function save() {
    startSave(async () => {
      setError('')
      if (!title.trim() || !content.trim()) { setError('Title and content are required'); return }
      const parsedTags = tags.split(',').map(t => t.trim()).filter(Boolean)
      const isBrainTrust = type === 'brain_trust'
      if (isBrainTrust && !parsedTags.includes(BRAIN_TRUST_TAG)) parsedTags.unshift(BRAIN_TRUST_TAG)
      const res = await createVaultItem({
        type: isBrainTrust ? 'knowledge' : type as VaultItemType,
        title, content, tags: parsedTags,
        is_mcp_accessible: isEncrypted ? false : isMcp,
      })
      if (res.error) { setError(res.error); return }
      onSaved()
    })
  }

  const inputCls = 'w-full bg-white/5 border border-white/10 rounded px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-violet-500'

  return (
    // No onCancel: Escape does not close this one, so typed text is only dropped by pressing Cancel.
    <Dialog labelledBy="add-item-title" className="max-w-lg">
        <h2 id="add-item-title" className="text-lg font-semibold text-white mb-4">New Vault Item</h2>
        <div className="flex flex-col gap-3">
          <select className={inputCls} style={{ colorScheme: 'dark' }} value={type} disabled={credentialSaving} onChange={e => {
            const next = e.target.value as NewItemOption
            setType(next)
            if (next === 'brain_trust') setIsMcp(true)
          }}>
            {TYPE_OPTIONS.map(t => (
              <option key={t.value} value={t.value} style={{ backgroundColor: '#111827', color: 'white' }}>{t.label}</option>
            ))}
          </select>
          {type === 'credential' ? (
            <CredentialForm projects={projects} onClose={onClose} onSaved={onSaved} onBusy={setCredentialSaving} onChanged={onChanged} />
          ) : (<>
          <input className={inputCls} placeholder="Title" value={title} onChange={e => setTitle(e.target.value)} />
          <textarea
            className={`${inputCls} resize-y`}
            placeholder={isEncrypted
              ? 'Value (will be encrypted at rest)'
              : type === 'brain_trust'
                ? 'What it is, link, what it is good for, verdict, date reviewed, caveats. No secrets.'
                : 'Content'}
            value={content}
            onChange={e => setContent(e.target.value)}
            rows={5}
          />
          <input className={inputCls} placeholder="Tags (comma-separated, optional)" value={tags} onChange={e => setTags(e.target.value)} />
          {!isEncrypted && (
            <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
              <input type="checkbox" checked={isMcp} onChange={e => setIsMcp(e.target.checked)} />
              Agent-accessible via MCP
            </label>
          )}
          {isEncrypted && (
            <p className="text-xs text-amber-400/80">
              Personal items are always encrypted and never accessible to agents.
            </p>
          )}
          {error && <p className="text-red-400 text-sm">{error}</p>}
          </>)}
        </div>
        {type !== 'credential' && <div className="flex justify-end gap-3 mt-5">
          <button onClick={onClose} className="px-4 py-2 text-sm text-gray-400 hover:text-white">Cancel</button>
          <button
            onClick={save}
            disabled={saving || !title.trim() || !content.trim()}
            className="px-4 py-2 text-sm bg-violet-600 hover:bg-violet-500 text-white rounded-lg disabled:opacity-40"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>}
    </Dialog>
  )
}

const TIER_BADGE: Record<string, string> = {
  system:   'bg-violet-500/15 text-violet-300 ring-violet-500/30',
  project:  'bg-blue-500/15 text-blue-300 ring-blue-500/30',
  personal: 'bg-amber-500/15 text-amber-300 ring-amber-500/30',
}

const ENV_BADGE: Record<Environment | 'unlabeled', string> = {
  development: 'bg-sky-500/15 text-sky-300 ring-sky-500/30',
  live:        'bg-red-500/15 text-red-300 ring-red-500/30',
  both:        'bg-violet-500/15 text-violet-300 ring-violet-500/30',
  unlabeled:   'bg-slate-500/15 text-slate-300 ring-slate-500/30',
}

// The keys listed under the current project filter and search.
const keysInScope = (credentials: CredentialListItem[], projectFilter: string, search: string) =>
  credentials.filter(c =>
    (projectFilter === 'all' || (projectFilter === 'none' ? !c.project_id : c.project_id === projectFilter)) &&
    (!search ||
      c.name.toLowerCase().includes(search.toLowerCase()) ||
      c.key_name.toLowerCase().includes(search.toLowerCase()))
  )

// Stays mounted while hidden, so a change in flight and an open form survive the type filter.
// Results go to `report`, at page level: the row they are about may be filtered out or gone.
function CredentialsSection({ credentials, search, projects, projectFilter, hidden, changes, onChanged, onReload, report, onForm }: {
  credentials: CredentialListItem[]
  search: string
  projects: { id: string; name: string }[]
  projectFilter: string
  hidden: boolean
  changes: number // writes made from this page
  onChanged: () => Promise<void> // after any write: drops what was revealed, at once, and reloads the list
  onReload: () => Promise<void>
  report: Report
  onForm: (open: OpenForm) => void // so a reload can say that the row being edited has gone
}) {
  // Keyed by version and by the writes made here: after one, an old value must not stay on screen, reloaded or not.
  // null: asked for, not answered yet. Dropping the entry is also what makes a late answer go nowhere.
  const [revealed, setRevealed] = useState<Record<string, string | null>>({})
  const version = (c: CredentialListItem) => revealKey(changes, c)
  const [revealErrors, setRevealErrors] = useState<Record<string, { text: string; stale?: boolean }>>({}) // by version too
  const [copied, setCopied] = useState<Record<string, string>>({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editOpened, setEditOpened] = useState<Draft>({ value: '', notes: '', environment: '', access: false })
  const [editVersion, setEditVersion] = useState('') // as the form was opened, so a later change is not overwritten
  const [editAccess, setEditAccess] = useState(false)
  // The server's warning about a label change, tied to the version and label it was given for.
  const [labelConfirm, setLabelConfirm] = useState<{ for: string; message: string } | null>(null)
  const [editValue, setEditValue] = useState('')
  const [editTrim, setEditTrim] = useState(true)
  const [editNotes, setEditNotes] = useState('')
  const [editEnvironment, setEditEnvironment] = useState<Environment | ''>('')
  const [envFilter, setEnvFilter] = useState<'all' | Environment | 'unlabeled'>('all')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [deleting, setDeleting] = useState<Record<string, boolean>>({})

  const inScope = keysInScope(credentials, projectFilter, search)
  const filtered = inScope.filter(c => envFilter === 'all' || (c.environment ?? 'unlabeled') === envFilter)
  const projectLabel = (c: CredentialListItem) => projectName(c, projects)
  const placeLabel = (c: CredentialListItem) => placeName(c, projects)

  // Nothing stays in plain text once its row is off screen. Errors are kept apart and survive.
  const onScreen = hidden ? [] : filtered.filter(c => c.id !== editingId).map(version)
  const stillShown = keepOnly(revealed, onScreen)
  if (stillShown !== revealed) setRevealed(stillShown)
  const stillCopied = keepOnly(copied, Object.keys(stillShown))
  if (stillCopied !== copied) setCopied(stillCopied)

  // The edited row was deleted elsewhere: drop the typed value with its form. load() says so.
  if (editingId !== null && !credentials.some(c => c.id === editingId)) {
    setEditingId(null)
    setEditValue('')
    setEditNotes('')
    setSaveError('')
    setLabelConfirm(null)
  }

  const unsaved = editingId !== null && draftChanged({ value: editValue, notes: editNotes, environment: editEnvironment, access: editAccess }, editOpened)
  const sameName = (key: string) => credentials.filter(c => c.key_name === key)

  async function handleReveal(cred: CredentialListItem) {
    const { id, updated_at } = cred
    const key = version(cred)
    const show = (text: string, stale?: boolean) => setRevealErrors(prev => ({ ...prev, [key]: { text, stale } }))
    setRevealed(prev => ({ ...prev, [key]: null }))
    show('')
    try {
      const res = await revealCredential(id, updated_at)
      setRevealed(prev => landReveal(prev, key, res.value ?? null))
      if (res.error || res.warning) show(res.error ?? res.warning!, res.stale)
    } catch (err) {
      show(err instanceof Error ? err.message : 'Reveal failed')
      setRevealed(prev => landReveal(prev, key, null))
    }
  }

  function startEdit(cred: CredentialListItem) {
    if (unsaved && !confirm(DRAFT_LOST)) return
    setEditOpened({ value: '', notes: cred.notes ?? '', environment: cred.environment ?? '', access: cred.is_mcp_accessible })
    setEditingId(cred.id)
    onForm({ id: cred.id, name: cred.name })
    setEditVersion(cred.updated_at)
    setEditAccess(cred.is_mcp_accessible)
    setEditValue('')
    setEditTrim(true)
    setEditNotes(cred.notes ?? '')
    setEditEnvironment(cred.environment ?? '')
    setSaveError('')
    setLabelConfirm(null)
  }

  function cancelEdit() {
    onForm(null)
    setEditingId(null)
    setEditValue('')
    setEditNotes('')
    setSaveError('')
    setLabelConfirm(null)
  }

  const labelKey = `${editVersion}|${editEnvironment}|${editValue ? 'new value' : 'kept value'}`
  const labelWarning = labelConfirm?.for === labelKey ? labelConfirm.message : ''

  async function handleSave({ id, name, key_name, project_id }: CredentialListItem, confirmed?: Environment) {
    setSaving(true)
    setSaveError('')
    setLabelConfirm(null)
    // Blank means keep the stored value.
    const res = await settle(() => updateCredential(id, editVersion, {
      value: editValue ? valueToSend(editValue, editTrim) : undefined,
      notes: editNotes.trim() || null,
      environment: editEnvironment || null,
      is_mcp_accessible: editAccess,
    }, confirmed))
    if ('confirm' in res && res.confirm) { setSaving(false); setLabelConfirm({ for: labelKey, message: res.confirm }); return }
    const reloaded = onChanged() // whatever the answer: without one, it may have saved
    if (res.error) { setSaving(false); setSaveError(res.error); report('error', `${name}: ${res.error}`); return }
    onForm(null) // the form is the one just saved: no other can be opened while saving
    setEditValue('')
    setEditingId(current => (current === id ? null : current))
    report('ok', `Saved ${name}.`)
    const kept = keptText('kept' in res ? res.kept : undefined, projects, 'unchecked' in res && res.unchecked)
    if (kept) report('warning', kept)
    const moved = movedText(key_name, 'moved' in res ? res.moved : undefined, project_id, projects, 'movesUnchecked' in res && res.movesUnchecked)
    if (moved) report('warning', moved)
    if ('warning' in res && res.warning) report('warning', `${name}: ${res.warning}`)
    // The row buttons stay off until the reload is over, so no form opens on the old version.
    await reloaded
    setSaving(false)
  }

  // Who answers the name after a delete or a default move, as the database has it.
  function reportNow(key: string, res: object) {
    const now = 'now' in res ? (res.now as Standing | undefined) : undefined
    const unchecked = 'unchecked' in res && res.unchecked
    if (!now && !unchecked) return
    const fine = now && (now.answer === 'this' || now.answer === 'other') && !now.off && !(now.noDefault && EBAY_COMPS_KEYS.includes(key))
    report(fine ? 'ok' : 'warning', nowText(key, now ?? null, projects))
  }

  async function handleDelete(cred: CredentialListItem) {
    const { id, name, updated_at } = cred
    if (!confirm(deleteText(cred, sameName(cred.key_name), projects))) return
    setDeleting(prev => ({ ...prev, [id]: true }))
    const res = await settle(() => deleteCredential(id, updated_at))
    const reloaded = onChanged()
    if (res.error) report('error', `${name}: ${res.error}`)
    else {
      report('ok', `Deleted ${name}.`)
      reportNow(cred.key_name, res)
      if ('warning' in res && res.warning) report('warning', `${name}: ${res.warning}`)
    }
    await reloaded
    setDeleting(prev => ({ ...prev, [id]: false }))
  }

  async function handleMakeDefault(cred: CredentialListItem) {
    const current = credentials.find(c => c.key_name === cred.key_name && c.is_default)
    const now = standing(cred.key_name, cred.id, sameName(cred.key_name))
    // The old default gets a new version, so a form opened on it could only be refused.
    const closesForm = editingId !== null && (editingId === current?.id || editingId === cred.id)
    const from = now.at ? placeName(now.at, projects) : null
    if (!confirm(makeDefaultText(cred.key_name, placeLabel(cred), from, cred.is_mcp_accessible, closesForm && unsaved))) return
    setSaving(true)
    const res = await settle(() => makeDefaultCredential(cred.id, cred.updated_at, current?.id ?? null))
    const reloaded = onChanged()
    if (res.error) report('error', `${cred.name}: ${res.error}`)
    else {
      report('ok', `${placeLabel(cred)} is now the default for ${cred.key_name}.`)
      reportNow(cred.key_name, res)
      if ('warning' in res && res.warning) report('warning', `${cred.name}: ${res.warning}`)
      if (closesForm) {
        cancelEdit()
        if (unsaved) report('warning', `${current?.name ?? cred.name}: the edit form was closed without saving, because this change moved the default. Press Edit to open it again.`)
      }
    }
    await reloaded
    setSaving(false)
  }

  if (hidden || inScope.length === 0) return null

  const inputCls = 'w-full bg-white/5 border border-white/10 rounded px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-violet-500'

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">Credentials ({filtered.length})</span>
        <div className="flex-1 h-px bg-white/5" />
        <select
          aria-label="Filter credentials by environment"
          value={envFilter}
          onChange={e => setEnvFilter(e.target.value as typeof envFilter)}
          className="bg-white/5 border border-white/10 rounded px-2 py-1 text-xs text-white focus:outline-none focus:border-violet-500"
          style={{ colorScheme: 'dark' }}
        >
          {(['all', ...ENVIRONMENTS, 'unlabeled'] as const).map(v => (
            <option key={v} value={v} style={{ backgroundColor: '#111827', color: 'white' }}>
              {v === 'all' ? 'All environments' : v === 'unlabeled' ? 'Unlabeled' : ENVIRONMENT_LABELS[v]}
            </option>
          ))}
        </select>
      </div>
      {filtered.length === 0 && <p className="text-xs text-gray-500">No keys match this filter.</p>}
      {filtered.map(cred => (
        <div key={cred.id} className="rounded-xl border border-white/10 bg-white/3 px-4 py-3">
          {editingId === cred.id ? (
            <fieldset disabled={saving} className="flex flex-col gap-2 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-sm font-medium text-white">{cred.name}</span>
                <span className="text-xs text-gray-500 font-mono">{cred.key_name}</span>
              </div>
              {/* A textarea keeps the line breaks of private keys; a password input drops them. */}
              <textarea
                {...SECRET_INPUT_PROPS}
                className={`${inputCls} resize-y`}
                style={MASKED_STYLE}
                rows={2}
                aria-label="New value"
                placeholder="New value (leave blank to keep existing)"
                value={editValue}
                onChange={e => { setEditValue(e.target.value); setLabelConfirm(null); if (!e.target.value) setEditTrim(true) }}
              />
              <ValueNotes value={editValue} environment={editEnvironment} trim={editTrim} onTrim={setEditTrim} />
              <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
                <input type="checkbox" checked={editAccess} onChange={e => setEditAccess(e.target.checked)} />
                Agents can read this key
              </label>
              <select
                aria-label="Environment"
                className={inputCls}
                style={{ colorScheme: 'dark' }}
                value={editEnvironment}
                onChange={e => { setEditEnvironment(e.target.value as Environment | ''); setLabelConfirm(null) }}
              >
                <option value="" style={{ backgroundColor: '#111827', color: 'white' }}>Unlabeled</option>
                {ENVIRONMENTS.map(v => <option key={v} value={v} style={{ backgroundColor: '#111827', color: 'white' }}>{ENVIRONMENT_LABELS[v]}</option>)}
              </select>
              <input
                className={inputCls}
                placeholder="Notes (optional)"
                value={editNotes}
                onChange={e => setEditNotes(e.target.value)}
              />
              {saveError && <p role="alert" className="text-xs text-red-400">{saveError}</p>}
              {labelWarning && (
                <div role="alert" className="flex flex-col items-start gap-2 text-xs text-amber-400">
                  <p>{labelWarning}. Nothing was saved.</p>
                  <button type="button" onClick={() => handleSave(cred, editEnvironment || undefined)} className="px-3 py-1.5 border border-amber-500/40 hover:border-amber-400 rounded disabled:opacity-40">
                    Save with this label anyway
                  </button>
                </div>
              )}
              <div className="flex gap-2 justify-end">
                <button onClick={cancelEdit} className="text-xs text-gray-400 hover:text-white px-3 py-1.5 border border-white/10 rounded disabled:opacity-40">Cancel</button>
                <button
                  onClick={() => handleSave(cred)}
                  className="text-xs px-3 py-1.5 rounded disabled:opacity-40 text-white transition-colors bg-violet-600 hover:bg-violet-500"
                >
                  {saving ? 'Saving…' : 'Save'}
                </button>
              </div>
            </fieldset>
          ) : (
            <div className="flex items-start justify-between gap-3">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap mb-1">
                  <span className="text-sm font-medium text-white truncate">{cred.name}</span>
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ring-1 shrink-0 ${TIER_BADGE[cred.tier] ?? TIER_BADGE.personal}`}>
                    {cred.tier}
                  </span>
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ring-1 shrink-0 ${ENV_BADGE[cred.environment ?? 'unlabeled']}`}>
                    {cred.environment ? ENVIRONMENT_LABELS[cred.environment] : 'Unlabeled'}
                  </span>
                  {cred.is_default && (
                    <span title="Selected for requests by key name only. Agents are refused while agent access is off." className="rounded-full bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30 px-1.5 py-0.5 text-[9px] font-medium">Default</span>
                  )}
                  <span className="text-[10px] text-gray-500">🔒</span>
                  {cred.is_mcp_accessible && (
                    <span className="rounded-full bg-green-500/15 text-green-300 ring-1 ring-green-500/30 px-1.5 py-0.5 text-[9px] font-medium">MCP</span>
                  )}
                </div>
                <p className="text-xs text-gray-500 font-mono truncate">{cred.key_name}</p>
                <p className="text-xs text-gray-500">{projectLabel(cred)}{cred.category ? ` · ${cred.category}` : ''}</p>
                {revealed[version(cred)] && (
                  <p className="text-xs text-amber-300 font-mono mt-1 break-all whitespace-pre-wrap">{revealed[version(cred)]}</p>
                )}
                {revealErrors[version(cred)]?.text && (
                  <p className="text-xs text-red-400 mt-1">
                    {revealErrors[version(cred)].text}
                    {revealErrors[version(cred)].stale && (
                      <button type="button" onClick={onReload} className="ml-2 underline hover:text-red-300">Reload</button>
                    )}
                  </p>
                )}
                {cred.notes && !revealed[version(cred)] && (
                  <p className="text-xs text-gray-600 mt-1 truncate">{cred.notes}</p>
                )}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {typeof revealed[version(cred)] === 'string' && (
                  <button
                    onClick={() => setRevealed(prev => landReveal(prev, version(cred), null))}
                    className="text-xs text-gray-500 hover:text-white border border-white/10 hover:border-white/30 rounded px-2 py-1 transition-colors"
                  >
                    Hide
                  </button>
                )}
                {revealed[version(cred)] && (
                  <button
                    onClick={async () => {
                      const outcome = await copyValue(revealed[version(cred)]!)
                      setCopied(prev => ({ ...prev, [version(cred)]: outcome }))
                    }}
                    title="Copies the exact value. Windows clipboard history (Win+V) keeps a copy."
                    className="text-xs text-gray-500 hover:text-white border border-white/10 hover:border-white/30 rounded px-2 py-1 transition-colors"
                  >
                    <span aria-live="polite">{copied[version(cred)] ?? 'Copy'}</span>
                  </button>
                )}
                {!revealed[version(cred)] && (
                  <button
                    onClick={() => handleReveal(cred)}
                    disabled={revealed[version(cred)] === null}
                    className="text-xs text-gray-500 hover:text-white border border-white/10 hover:border-white/30 rounded px-2 py-1 transition-colors disabled:opacity-40"
                  >
                    {revealed[version(cred)] === null ? '…' : 'Reveal'}
                  </button>
                )}
                {!cred.is_default && (
                  <button
                    onClick={() => handleMakeDefault(cred)}
                    disabled={saving}
                    className="text-xs text-gray-500 hover:text-white border border-white/10 hover:border-white/30 rounded px-2 py-1 transition-colors disabled:opacity-40"
                  >
                    Make default
                  </button>
                )}
                <button
                  onClick={() => startEdit(cred)}
                  disabled={saving}
                  className="text-xs text-gray-500 hover:text-white border border-white/10 hover:border-white/30 rounded px-2 py-1 transition-colors disabled:opacity-40"
                >
                  Edit
                </button>
                <button
                  onClick={() => handleDelete(cred)}
                  disabled={deleting[cred.id]}
                  className="text-xs text-gray-500 hover:text-red-400 border border-white/10 hover:border-red-500/30 rounded px-2 py-1 transition-colors disabled:opacity-40"
                >
                  {deleting[cred.id] ? '…' : 'Delete'}
                </button>
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

type OpenForm = { id: string; name: string } | null

export default function VaultPage() {
  const openForm = useRef<OpenForm>(null)
  const [items, setItems] = useState<VaultItemListItem[]>([])
  const [credentials, setCredentials] = useState<CredentialListItem[]>([])
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([])
  const [projectFilter, setProjectFilter] = useState<'all' | 'none' | string>('all')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [keysStale, setKeysStale] = useState(false) // the last reload of the key list failed
  const [changes, setChanges] = useState(0)
  const listLoad = useRef(newest())
  const [namesFailed, setNamesFailed] = useState(false) // the last load of the project names failed
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState<VaultFilter>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [, startLoad] = useTransition()
  const [reports, setReports] = useState<{ tone: Tone; text: string }[]>([])
  const report: Report = (tone, text) => setReports(prev => [...prev, { tone, text }].slice(-8))
  const reportSaved = ({ ok, warning, kept }: Saved) => {
    report('ok', ok)
    if (kept) report('warning', kept)
    if (warning) report('warning', warning)
  }

  // Only the newest of these may set the list: one that finishes late is dropped.
  async function loadCredentials() {
    const isNewest = listLoad.current()
    try {
      const creds = await listCredentials()
      if (!isNewest()) return
      setCredentials(creds)
      setKeysStale(false)
      const form = openForm.current
      if (form && !creds.some(c => c.id === form.id)) {
        openForm.current = null
        report('warning', `${form.name}: this key is no longer there, so its edit form was closed. Nothing typed in it was saved.`)
      }
    } catch {
      if (isNewest()) setKeysStale(true)
    }
  }

  async function loadProjects() {
    try {
      setProjects(await listProjectNames())
      setNamesFailed(false)
    } catch {
      setNamesFailed(true)
    }
  }

  // After any write, confirmed or not: nothing revealed before it stays, whether or not the reload works.
  function changed() {
    setChanges(n => n + 1)
    return loadCredentials()
  }

  // The keys load on their own, so a failing vault items request cannot hold them back.
  async function load() {
    setLoading(true)
    setLoadError(null)
    loadCredentials()
    loadProjects()
    try {
      setItems(await listVaultItems())
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load vault')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  function handleSelect(item: VaultItemListItem) {
    setSelectedId(item.id)
  }

  function handleClose() {
    setSelectedId(null)
  }

  function handleUpdated() {
    startLoad(async () => {
      const data = await listVaultItems()
      setItems(data)
    })
  }

  function handleDeleted(id: string) {
    setSelectedId(null)
    setItems(prev => prev.filter(i => i.id !== id))
  }

  const selectedItem = items.find(i => i.id === selectedId) ?? null

  const displayItems = projectFilter === 'all'
    ? items
    : projectFilter === 'none'
      ? items.filter(i => !i.project_id)
      : items.filter(i => i.project_id === projectFilter)

  return (
    <div className="flex flex-col gap-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h1 className="text-lg font-semibold text-white">Vault</h1>
          <p className="mt-0.5 text-sm text-gray-500">
            Second brain. Credentials, skills, agents, knowledge, personal info — all searchable and agent-retrievable.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => setImportOpen(true)}
            className="px-4 py-2 border border-violet-500/40 hover:border-violet-400 text-violet-200 text-sm rounded-lg"
          >
            Import .env
          </button>
          <button
            onClick={() => setModalOpen(true)}
            className="px-4 py-2 bg-violet-600 hover:bg-violet-500 text-white text-sm rounded-lg"
          >
            + New Item
          </button>
        </div>
      </div>

      {loading ? (
        <p className="text-sm text-gray-500">Loading vault…</p>
      ) : loadError ? (
        <div className="rounded-xl border border-red-500/20 bg-red-500/10 px-4 py-3">
          <p className="text-sm text-red-400">Failed to load vault: {loadError}</p>
          <button onClick={load} className="mt-2 text-xs text-red-400 hover:text-red-300 underline">Retry</button>
        </div>
      ) : (
        <>
          {/* Project filter */}
          {projects.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="text-xs text-gray-500 shrink-0">Project:</span>
              <select
                value={projectFilter}
                onChange={e => setProjectFilter(e.target.value)}
                className="bg-white/5 border border-white/10 rounded px-2 py-1 text-xs text-white focus:outline-none focus:border-violet-500"
                style={{ colorScheme: 'dark' }}
              >
                <option value="all" style={{ backgroundColor: '#111827', color: 'white' }}>All</option>
                <option value="none" style={{ backgroundColor: '#111827', color: 'white' }}>No project</option>
                {projects.map(p => (
                  <option key={p.id} value={p.id} style={{ backgroundColor: '#111827', color: 'white' }}>{p.name}</option>
                ))}
              </select>
            </div>
          )}

          <Link
            href="/vault/graph"
            className="group relative flex items-center justify-between rounded-xl border border-white/10 bg-gradient-to-r from-[#0b1120] to-[#151030] px-5 py-4 overflow-hidden hover:border-violet-500/40 transition-colors"
          >
            <div className="relative z-10">
              <p className="text-sm font-medium text-white">✦ Galaxy view</p>
              <p className="text-xs text-gray-500 mt-0.5">
                {items.length} items orbiting {new Set(items.flatMap(i => i.tags)).size} topics — explore the second brain as a living map
              </p>
            </div>
            <span className="relative z-10 text-xs text-violet-300 group-hover:text-violet-200">Open →</span>
            <svg className="absolute inset-0 w-full h-full opacity-40" aria-hidden="true">
              <circle cx="72%" cy="30%" r="2.5" fill="#22c55e" />
              <circle cx="80%" cy="60%" r="1.5" fill="#3b82f6" />
              <circle cx="88%" cy="38%" r="2" fill="#f59e0b" />
              <circle cx="64%" cy="68%" r="1" fill="#94a3b8" />
              <circle cx="93%" cy="70%" r="1" fill="#94a3b8" />
              <circle cx="58%" cy="42%" r="1.2" fill="#a855f7" />
            </svg>
          </Link>

          <VaultList
            items={displayItems}
            search={search}
            typeFilter={typeFilter}
            selectedId={selectedId}
            onSearch={setSearch}
            onTypeFilter={setTypeFilter}
            onSelect={handleSelect}
            listedBelow={keysInScope(credentials, projectFilter, search).length}
          />
        </>
      )}

      {(keysStale || namesFailed) && (
        <div role="alert" className="rounded-xl border border-amber-500/20 bg-amber-500/10 px-4 py-3">
          {keysStale && <p className="text-sm text-amber-300">Could not refresh the list of keys, so what is listed may be out of date.</p>}
          {namesFailed && <p className="text-sm text-amber-300">Could not load the project names, so a project may be missing or show as “Unknown project”.</p>}
          <button type="button" onClick={() => { loadCredentials(); loadProjects() }} className="mt-2 text-xs text-amber-300 hover:text-amber-200 underline">Retry</button>
        </div>
      )}

      <CredentialsSection
        credentials={credentials}
        search={search}
        projects={projects}
        projectFilter={projectFilter}
        hidden={typeFilter !== 'all' && typeFilter !== 'credential'}
        changes={changes}
        onChanged={changed}
        onReload={loadCredentials}
        report={report}
        onForm={open => { openForm.current = open }}
      />

      {reports.length > 0 && (
        <div className="fixed bottom-10 right-4 z-40 max-w-md rounded-xl border border-white/15 bg-gray-900 px-4 py-3 shadow-2xl flex flex-col gap-1">
          {reports.map((r, i) => <p key={i} role={r.tone === 'error' ? 'alert' : 'status'} className={`text-xs ${TONE[r.tone]}`}>{r.text}</p>)}
          <button type="button" onClick={() => setReports([])} className="self-end text-xs text-gray-400 hover:text-white">Dismiss</button>
        </div>
      )}

      {selectedItem && (
        <VaultSidePanel
          item={selectedItem}
          onClose={handleClose}
          onUpdated={handleUpdated}
          onDeleted={handleDeleted}
          onSelect={handleSelect}
        />
      )}

      {modalOpen && (
        <AddItemModal
          projects={projects}
          onClose={() => setModalOpen(false)}
          onChanged={changed}
          onSaved={saved => { setModalOpen(false); if (saved) reportSaved(saved); load() }}
        />
      )}

      {importOpen && (
        <EnvImport projects={projects} onClose={() => setImportOpen(false)} onImported={reportSaved} onChanged={changed} />
      )}
    </div>
  )
}
