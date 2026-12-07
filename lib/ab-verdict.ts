// Advisory Board verdict rules, in one place. Pure: no network, no clock reads beyond an injected `now`.
// Storage uses the two existing columns only (brain_dumps.ab_verdict has a CHECK of keep|kill|pending):
//  - an override is a trailing line on ab_reasoning, so the board's own verdict and reasoning are never erased;
//  - an unreadable board reply is ab_verdict 'pending' with reasoning starting UNCLEAR_PREFIX.

export type DumpAb = { ab_verdict: string | null; ab_reasoning: string | null }
export type EffectiveVerdict = 'keep' | 'kill' | 'unclear' | 'none'

export const UNCLEAR_PREFIX = 'BOARD UNCLEAR:'
const OVERRIDE_RE = /\n*\[OVERRIDE -> KEEP by owner at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)\]\s*$/

// Board output is model text: stop it from forging the override line (or the unclear marker).
export function neutralize(text: string): string {
  return text.replace(/\[OVERRIDE/gi, '(OVERRIDE').replace(/^\s*BOARD UNCLEAR:/i, 'Board unclear -')
}

export function unclearReasoning(raw: string): string {
  return `${UNCLEAR_PREFIX} the reply could not be read as keep or kill. Raw reply: ${neutralize(raw).slice(0, 1500)}`
}

export function isUnclear(d: DumpAb): boolean {
  return d.ab_verdict === 'pending' && (d.ab_reasoning ?? '').startsWith(UNCLEAR_PREFIX)
}

// Only a KILL or an unclear result can carry an override; the marker on a plain KEEP (or anything else) is just text.
export function overrideInfo(d: DumpAb): { at: string; base: string } | null {
  if (d.ab_verdict !== 'kill' && !isUnclear(d)) return null
  const m =(d.ab_reasoning ?? '').match(OVERRIDE_RE)
  return m ? { at: m[1], base: (d.ab_reasoning ?? '').replace(OVERRIDE_RE, '') } : null
}

export function canOverride(d: DumpAb): boolean {
  return (d.ab_verdict === 'kill' || isUnclear(d)) && !overrideInfo(d)
}

export function appendOverride(reasoning: string | null, now: Date = new Date()): string {
  return `${reasoning ?? ''}\n\n[OVERRIDE -> KEEP by owner at ${now.toISOString()}]`
}

// The one function every gate reads. An overridden KILL (or unclear) counts as KEEP.
export function effectiveVerdict(d: DumpAb): EffectiveVerdict {
  if (overrideInfo(d)) return 'keep'
  if (d.ab_verdict === 'keep' || d.ab_verdict === 'kill') return d.ab_verdict
  return isUnclear(d) ? 'unclear' : 'none'
}

export type ParsedBoard = { verdict: 'keep' | 'kill' | 'pending'; reasoning: string }

// runAdvisoryBoard reply: JSON {verdict, reasoning}. Anything else is "unclear", never a silent keep.
export function parseBoardJson(text: string): ParsedBoard {
  try {
    const parsed = JSON.parse(text.replace(/^```[a-z]*\n?/m, '').replace(/```$/m, '').trim())
    const v = typeof parsed.verdict === 'string' ? parsed.verdict.trim().toLowerCase() : ''
    if (v === 'keep' || v === 'kill') {
      return { verdict: v, reasoning: neutralize(String(parsed.reasoning ?? '')) }
    }
  } catch { /* falls through to unclear */ }
  return { verdict: 'pending', reasoning: unclearReasoning(text) }
}

// Chat reply: only an explicit KEEP or KILL at the START of the "**Agreed Recommendation:**" line (same line as the heading)
// counts, and only if exactly ONE line starts with that heading. Anything else (missing or repeated heading line, empty heading,
// "Defer...", "Conditional...", a decision word on a later line, an inline mention mid-sentence) is unclear.
export function parseChatRecommendation(content: string): ParsedBoard {
  const lines = [...content.matchAll(/^[ \t]*\*\*Agreed Recommendation:\*\*[ \t]*(.*)$/gim)]
  const line = lines.length === 1 ? lines[0][1] : undefined
  const word = line?.match(/^[\s*_"'`(\[]*(keep|kill)(?=$|[\s,.:;!*_"')\]])/i)?.[1]
  if (!line || !word) return { verdict: 'pending', reasoning: unclearReasoning(content) }
  return { verdict: word.toLowerCase() as 'keep' | 'kill', reasoning: neutralize(line) }
}

// What a chat follow-up may write to the dump. null = leave the stored verdict alone: an owner override
// survives chat (only a runAdvisoryBoard re-run clears it), and an unclear chat reply never overwrites a readable keep/kill.
export function chatVerdictWrite(existing: DumpAb, parsed: ParsedBoard): ParsedBoard | null {
  if (overrideInfo(existing)) return null
  if (parsed.verdict === 'pending' && (existing.ab_verdict === 'keep' || existing.ab_verdict === 'kill')) return null
  return parsed
}

// Two board runs on the same text: only an agreeing, readable pair counts. A split or unreadable run is "unclear".
export function combineBoardRuns(a: ParsedBoard, b: ParsedBoard): ParsedBoard {
  if (a.verdict !== 'pending' && a.verdict === b.verdict) return a
  const show = (p: ParsedBoard) => (p.verdict === 'pending' ? 'unreadable' : p.verdict.toUpperCase())
  return {
    verdict: 'pending',
    reasoning: `${UNCLEAR_PREFIX} two runs on the same text did not agree on keep or kill (run 1: ${show(a)}, run 2: ${show(b)}). Run 1: ${neutralize(a.reasoning).slice(0, 700)} Run 2: ${neutralize(b.reasoning).slice(0, 700)}`,
  }
}
