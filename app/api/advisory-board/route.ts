import { NextRequest, NextResponse, after } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { createAdminSupabaseClient } from '@/lib/supabase'
import { calcCost } from '@/lib/models/pricing'
import { captureToVault } from '@/lib/vault'
import { requireUser } from '@/lib/api-auth'
import { requireOwner } from '@/lib/owner'
import { cleanEnv } from '@/lib/env-clean'
import { chatVerdictWrite, overrideInfo, parseChatRecommendation } from '@/lib/ab-verdict'
import { recordModelCallFailure } from '@/lib/model-failure'

const anthropic = new Anthropic({ apiKey: cleanEnv(process.env.ANTHROPIC_API_KEY) })
const MODEL = 'claude-sonnet-4-6'

const SYSTEM_PROMPT = `You are the Advisory Board for a solo AI-native holdco operator. Four personas respond together to every message.

Personas:
- Partner — strategic co-investor. Capital allocation, ROI, portfolio risk. Direct, numbers-oriented.
- Advisor — experienced operator who has built and sold businesses. Pattern recognition. Blunt.
- Colleague — technical peer. Build complexity, time estimates, stack fit. No sugarcoating.
- Friend — honest voice who cares about the operator's wellbeing. Calls out avoidance, shiny objects, self-deception.

Rules:
- Verdicts first, reasoning after. Never bury the lead.
- Name behavioral patterns explicitly (avoidance, distraction, shiny object syndrome) when you see them.
- Turn questions back on the operator when they are fishing for validation.
- Do NOT help the operator make a bad idea work. Name what is actually happening.
- Apply four kill criteria: Functionality (solves a real problem?), Efficiency (right solution?), Scalability (grows without proportional work?), Time-to-revenue (realistic return timeline?).

CRITICAL FORMAT RULES — follow exactly, no deviation:
- Each persona MUST start on its own line with its name in double asterisks followed by a newline, like this:

**Partner**
[Partner's response here]

**Advisor**
[Advisor's response here]

**Colleague**
[Colleague's response here]

**Friend**
[Friend's response here]

**Agreed Recommendation:** [one sentence. It MUST start with exactly KEEP or KILL, then any conditions, e.g. "KEEP, but only if ..."]

- Do NOT use ### headers. Do NOT use "Partner:" with a colon on the same line as text. ONLY use **Name** on its own line.
- Always include all four personas and the Agreed Recommendation in every response.`

async function isOwner(): Promise<boolean> {
  try {
    await requireOwner()
    return true
  } catch {
    return false
  }
}

export async function POST(req: NextRequest) {
  const denied = await requireUser(); if (denied) return denied
  // Owner-only before any read, model call or write: a signed-in non-owner must not reach private dumps or spend credits.
  if (!(await isOwner())) return NextResponse.json({ error: 'Owner only' }, { status: 403 })
  try {
    const { brain_dump_id, user_message, rerun } = await req.json() as {
      brain_dump_id: string
      user_message?: string
      rerun?: boolean
    }

    if (!brain_dump_id) {
      return NextResponse.json({ error: 'brain_dump_id required' }, { status: 400 })
    }

    const supabase = createAdminSupabaseClient()

    const { data: dump } = await supabase
      .from('brain_dumps')
      .select('raw_text, ai_summary, classified_type, project_id, ab_verdict, ab_reasoning, updated_at')
      .eq('id', brain_dump_id)
      .single()

    if (!dump) {
      return NextResponse.json({ error: 'Brain dump not found' }, { status: 404 })
    }

    const { data: history } = await supabase
      .from('ab_chats')
      .select('role, content, run_number, is_board_run')
      .eq('brain_dump_id', brain_dump_id)
      .order('created_at', { ascending: true })

    const existingChats = history ?? []
    const maxRun = existingChats.reduce((m, c) => Math.max(m, c.run_number), 0)
    const nextRun = maxRun + 1

    if (user_message) {
      await supabase.from('ab_chats').insert({
        brain_dump_id,
        role: 'user',
        content: user_message,
        is_board_run: false,
        run_number: nextRun,
      })
    }

    // Build messages: first user turn is the dump context, then alternating history
    const FORMAT_REMINDER = `IMPORTANT: Respond ONLY in this exact format — four labeled sections then Agreed Recommendation:

**Partner**
[response]

**Advisor**
[response]

**Colleague**
[response]

**Friend**
[response]

**Agreed Recommendation:** [one sentence that starts with exactly KEEP or KILL, then any conditions]`

    const dumpContext = `${FORMAT_REMINDER}

Brain dump (type: ${dump.classified_type ?? 'unclassified'}):
"${dump.raw_text}"${dump.ai_summary ? `\n\nSummary: ${dump.ai_summary}` : ''}`

    type MessageParam = { role: 'user' | 'assistant'; content: string }
    const messages: MessageParam[] = []

    if (rerun || (existingChats.length === 0 && !user_message)) {
      // Fresh run — just the dump context. Always ends with user turn.
      messages.push({ role: 'user', content: dumpContext })
    } else {
      // Prepend dump as first turn, then replay history
      // Strip old history that used wrong JSON format to avoid poisoning new runs
      const cleanHistory = existingChats.filter(c =>
        !(c.role === 'assistant' && c.content.includes('"verdict"'))
      )
      messages.push({ role: 'user', content: dumpContext })
      for (const chat of cleanHistory) {
        messages.push({ role: chat.role as 'user' | 'assistant', content: chat.content })
      }
      if (user_message) {
        messages.push({ role: 'user', content: user_message })
      }
      // Safety guard: Anthropic requires messages to end with a user turn
      if (messages[messages.length - 1]?.role === 'assistant') {
        messages.push({ role: 'user', content: FORMAT_REMINDER })
      }
    }

    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 2048,
      system: SYSTEM_PROMPT,
      messages,
    }).catch((err: unknown) => {
      // after(): the failure audit write runs once the error response is sent, so telemetry never delays the reply.
      after(() => recordModelCallFailure(supabase, { purpose: 'advisory_board_chat', model: MODEL, error: err, project_id: dump.project_id ?? undefined, brain_dump_id }).catch(() => {}))
      throw err
    })

    const content = response.content
      .filter(b => b.type === 'text')
      .map(b => (b as { type: 'text'; text: string }).text)
      .join('')

    const { data: chatInsert } = await supabase.from('ab_chats').insert({
      brain_dump_id,
      role: 'assistant',
      content,
      is_board_run: true,
      run_number: nextRun,
    }).select('id').single()

    // Parse verdict from "Agreed Recommendation:" line
    const { verdict, reasoning } = parseChatRecommendation(content)
    // The chat may change the stored decision only if the card is unchanged since it was read
    // (compare-and-set on updated_at, so a decision saved during the model call, e.g. an override, is never overwritten).
    // verdict_status: saved | kept_override (owner override stays) | kept_unclear (unclear reply, card keeps its verdict)
    // | changed (card changed meanwhile) | not_saved (write failed).
    let verdict_status: 'saved' | 'kept_override' | 'kept_unclear' | 'changed' | 'not_saved' = overrideInfo(dump) ? 'kept_override' : 'kept_unclear'
    const write = chatVerdictWrite(dump, { verdict, reasoning })
    if (write) {
      const { data: saved, error: saveErr } = await supabase
        .from('brain_dumps')
        .update({ ab_verdict: write.verdict, ab_reasoning: write.reasoning })
        .eq('id', brain_dump_id).eq('updated_at', dump.updated_at)
        .select('id').maybeSingle()
      verdict_status = saveErr ? 'not_saved' : saved ? 'saved' : 'changed'
    }

    // Log cost
    const cost_usd = calcCost(MODEL, response.usage.input_tokens, response.usage.output_tokens)
    await supabase.from('model_costs').insert({
      model: MODEL,
      provider: 'anthropic',
      tokens_in: response.usage.input_tokens,
      tokens_out: response.usage.output_tokens,
      cost_usd,
      purpose: 'advisory_board_chat',
      project_id: dump.project_id ?? null,
      brain_dump_id,
    })

    const sessionParts = [
      `Brain Dump (${dump.classified_type ?? 'unclassified'}): ${dump.raw_text}`,
      dump.ai_summary ? `Summary: ${dump.ai_summary}` : '',
      user_message ? `\nOperator Follow-up: ${user_message}` : '',
      `\n---\nBoard Response (Run ${nextRun}):\n${content}`,
    ].filter(Boolean)

    await captureToVault({
      type: 'ab_conversation',
      title: `Advisory Board: ${dump.raw_text.slice(0, 80)}`,
      content: sessionParts.join('\n'),
      project_id: dump.project_id ?? null,
      source_table: 'ab_chats',
      source_id: chatInsert?.id,
      capture_source: 'ab_conversation',
      tags: ['advisory-board', verdict],
      metadata: { verdict, run_number: nextRun, brain_dump_id },
    })

    return NextResponse.json({ content, run_number: nextRun, verdict_status })
  } catch (err) {
    console.error('[advisory-board]', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 }
    )
  }
}
