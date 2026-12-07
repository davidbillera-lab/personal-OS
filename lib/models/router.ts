import type { SupabaseClient } from '@supabase/supabase-js'
import { callAnthropic } from './anthropic'
import { callOpenAI } from './openai'
import { callGemini } from './gemini'
import { calcCost } from './pricing'
import { recordModelAttempts, type ModelAttempt } from '../model-failure'

export type ComplexityTier = 1 | 2 | 3 | 4

// Tier → primary model mapping
const TIER_MODEL: Record<ComplexityTier, string> = {
  1: 'claude-haiku-4-5-20251001',
  2: 'claude-sonnet-4-6',
  3: 'claude-opus-4-7',
  4: 'claude-opus-4-7', // tier 4 callers usually pass an explicit model
}

// Anthropic models for tiers 1-3
const ANTHROPIC_TIERS = new Set(['claude-haiku-4-5-20251001', 'claude-sonnet-4-6', 'claude-opus-4-7'])

type AdapterResult = { text: string; tokens_in: number; tokens_out: number; finish_reason?: string }

async function callModelRaw(
  prompt: string,
  model: string,
  options?: { system?: string; max_tokens?: number; signal?: AbortSignal }
): Promise<AdapterResult> {
  if (ANTHROPIC_TIERS.has(model)) return callAnthropic(prompt, model, { system: options?.system, max_tokens: options?.max_tokens, signal: options?.signal })
  if (model.startsWith('gpt') || model.startsWith('codex')) return callOpenAI(prompt, model, options)
  if (model.startsWith('gemini')) return callGemini(prompt, model, options)
  throw new Error(`Unknown model: ${model}`)
}

function logCost(
  supabase: SupabaseClient,
  fields: {
    model: string
    tokens_in: number
    tokens_out: number
    cost_usd: number
    purpose: string
    project_id?: string
    task_id?: string
    brain_dump_id?: string
  }
) {
  // Deliberate, for every caller: an insert error is not retried or thrown, so a failed cost row never discards a model
  // answer that was already paid for. Under the cloud finisher's bounded client a hung insert is aborted the same way.
  // A synchronous throw (e.g. from() itself) must not escape either: it would land in the caller's model-call try and trigger a second paid call.
  try {
    return Promise.resolve(supabase.from('model_costs').insert({
      model: fields.model,
      provider: (fields.model.startsWith('gpt') || fields.model.startsWith('codex')) ? 'openai'
        : fields.model.startsWith('gemini') ? 'google'
        : 'anthropic',
      tokens_in: fields.tokens_in,
      tokens_out: fields.tokens_out,
      cost_usd: fields.cost_usd,
      purpose: fields.purpose,
      project_id: fields.project_id ?? null,
      task_id: fields.task_id ?? null,
      brain_dump_id: fields.brain_dump_id ?? null,
    })).then(() => {}, e => { console.warn('[router] cost row write failed (non-fatal):', e instanceof Error ? e.message : 'unknown error') })
  } catch (e) {
    console.warn('[router] cost row write threw (non-fatal):', e instanceof Error ? e.message : 'unknown error')
    return Promise.resolve()
  }
}

export interface RouteTaskInput {
  prompt: string
  complexity_tier: ComplexityTier
  purpose: string
  model?: string              // override for tier 4
  system?: string
  project_id?: string
  task_id?: string
  brain_dump_id?: string
  allow_escalate?: boolean
  no_fallback?: boolean       // throw if the requested model fails instead of dropping a tier
  max_tokens?: number         // applies to all providers (Claude default 4096)
  signal?: AbortSignal        // aborts the provider request (callers that must be able to cancel, e.g. cloud-build QC)
  supabase: SupabaseClient
}

type RouteResult = { text: string; model: string; cost_usd: number; finish_reason?: string }

// Every caller goes through here. Each attempt that failed is recorded with the model that actually failed and an error
// category (never the raw provider text): as "failed" if the call ended in a throw, or as "rescued" if another model
// answered. An attempt that fails after the caller aborted is a cancellation, not a failure, and is not recorded; earlier real failures are.
export async function routeTask(input: RouteTaskInput): Promise<RouteResult> {
  const attempts: ModelAttempt[] = []
  const pending: Promise<unknown>[] = [] // cost rows: awaited together with the audit write under one bound
  const base = { purpose: input.purpose, project_id: input.project_id, task_id: input.task_id, brain_dump_id: input.brain_dump_id }
  try {
    const result = await routeTaskInner(input, attempts, pending)
    await boundedAudit(Promise.all([...pending, attempts.length ? recordModelAttempts(input.supabase, base, attempts, true) : undefined]))
    return result
  } catch (err) {
    // Cancelled attempts were already dropped one by one; earlier real failures stay recorded.
    const failed = attempts.length || !input.signal?.aborted
      ? recordModelAttempts(input.supabase, base, attempts.length ? attempts : [{ model: input.model ?? TIER_MODEL[input.complexity_tier], err }], false)
      : undefined
    await boundedAudit(Promise.all([...pending, failed]))
    throw err
  }
}

// Telemetry is best effort: never let a slow audit write delay the answer by more than this.
// minimal: next/server after() throws outside a request (scripts, cloud builder), so a bounded wait is used instead.
export const AUDIT_WAIT_MS = 1500
async function boundedAudit(write: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      write.catch(() => {}),
      new Promise<void>(resolve => { timer = setTimeout(() => { console.warn(`[router] a cost/audit write took over ${AUDIT_WAIT_MS / 1000}s; not waiting for it`); resolve() }, AUDIT_WAIT_MS) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function routeTaskInner(input: RouteTaskInput, attempts: ModelAttempt[], pending: Promise<unknown>[]): Promise<RouteResult> {
  const {
    prompt, complexity_tier, purpose, model: modelOverride,
    system, project_id, task_id, brain_dump_id, allow_escalate = false, no_fallback = false, max_tokens, signal, supabase,
  } = input

  // Every provider call goes through here so the model that failed is the one recorded.
  const callModel = async (...args: Parameters<typeof callModelRaw>) => {
    try { return await callModelRaw(...args) } catch (err) { if (!signal?.aborted) attempts.push({ model: args[1], err }); throw err }
  }

  const primaryModel = modelOverride ?? TIER_MODEL[complexity_tier]
  const sharedLogFields = { purpose, project_id, task_id, brain_dump_id }

  // Tier 3: race Opus vs GPT-4o in parallel
  if (complexity_tier === 3 && !modelOverride) {
    const [opusResult, gptResult] = await Promise.allSettled([
      callModel(prompt, 'claude-opus-4-7', { system, max_tokens, signal }),
      callModel(prompt, 'gpt-4o', { system, max_tokens, signal }),
    ])

    let winner: AdapterResult
    let winnerModel: string

    if (opusResult.status === 'fulfilled') {
      winner = opusResult.value
      winnerModel = 'claude-opus-4-7'
    } else if (gptResult.status === 'fulfilled') {
      winner = gptResult.value
      winnerModel = 'gpt-4o'
    } else {
      throw new Error(`Both tier-3 models failed: ${opusResult.reason}`)
    }

    const winnerCost = calcCost(winnerModel, winner.tokens_in, winner.tokens_out)
    pending.push(logCost(supabase, { ...sharedLogFields, model: winnerModel, ...winner, cost_usd: winnerCost }))

    // Log the accountability partner result separately if it succeeded
    if (gptResult.status === 'fulfilled' && winnerModel !== 'gpt-4o') {
      const gpt = gptResult.value
      const gptCost = calcCost('gpt-4o', gpt.tokens_in, gpt.tokens_out)
      pending.push(logCost(supabase, { ...sharedLogFields, model: 'gpt-4o', ...gpt, cost_usd: gptCost, purpose: 'accountability_partner' }))
    }

    return { text: winner.text, model: winnerModel, cost_usd: winnerCost }
  }

  // Tiers 1, 2, 4: try primary, fall back one tier down, optionally escalate
  try {
    const result = await callModel(prompt, primaryModel, { system, max_tokens, signal })
    const cost_usd = calcCost(primaryModel, result.tokens_in, result.tokens_out)
    pending.push(logCost(supabase, { ...sharedLogFields, model: primaryModel, ...result, cost_usd }))
    return { text: result.text, model: primaryModel, cost_usd, finish_reason: result.finish_reason }
  } catch (primaryErr) {
    if (no_fallback) throw primaryErr

    // Fallback: one tier down
    const fallbackTier = Math.max(1, complexity_tier - 1) as ComplexityTier
    const fallbackModel = TIER_MODEL[fallbackTier]

    if (fallbackModel === primaryModel) throw primaryErr // already at tier 1

    try {
      const result = await callModel(prompt, fallbackModel, { system, max_tokens, signal })
      const cost_usd = calcCost(fallbackModel, result.tokens_in, result.tokens_out)
      pending.push(logCost(supabase, { ...sharedLogFields, model: fallbackModel, ...result, cost_usd, purpose: `${purpose}:fallback` }))
      return { text: result.text, model: fallbackModel, cost_usd, finish_reason: result.finish_reason }
    } catch (fallbackErr) {
      if (!allow_escalate) throw fallbackErr

      // Escalate: one tier up from primary
      const escalateTier = Math.min(3, complexity_tier + 1) as ComplexityTier
      const escalateModel = TIER_MODEL[escalateTier]
      const result = await callModel(prompt, escalateModel, { system, max_tokens, signal })
      const cost_usd = calcCost(escalateModel, result.tokens_in, result.tokens_out)
      pending.push(logCost(supabase, { ...sharedLogFields, model: escalateModel, ...result, cost_usd, purpose: `${purpose}:escalation` }))
      return { text: result.text, model: escalateModel, cost_usd, finish_reason: result.finish_reason }
    }
  }
}
