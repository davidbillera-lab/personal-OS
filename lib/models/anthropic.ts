import Anthropic from '@anthropic-ai/sdk'
import { cleanEnv } from '@/lib/env-clean'

export type AdapterResponse = { text: string; tokens_in: number; tokens_out: number; finish_reason?: string }

let _client: Anthropic | null = null
function client() {
  if (!_client) _client = new Anthropic({ apiKey: cleanEnv(process.env.ANTHROPIC_API_KEY) })
  return _client
}

// Maps Anthropic stop_reason to the OpenAI words lib/codex-qc.ts checks: only a length cut-off is 'length'.
export function mapStopReason(stop: string | null | undefined): 'length' | 'stop' {
  return stop === 'max_tokens' ? 'length' : 'stop'
}

// Models known to accept `temperature`. Anything else gets none, rather than risking an API rejection
// (newer models may refuse sampling parameters; claude-opus-4-7 is unverified here).
export const TEMPERATURE_MODELS = new Set(['claude-haiku-4-5-20251001', 'claude-sonnet-4-6'])

export async function callAnthropic(
  prompt: string,
  model: string,
  options?: { system?: string; max_tokens?: number; signal?: AbortSignal; temperature?: number }
): Promise<AdapterResponse> {
  const response = await client().messages.create({
    model,
    max_tokens: options?.max_tokens ?? 4096,
    system: options?.system,
    ...(options?.temperature !== undefined && TEMPERATURE_MODELS.has(model) ? { temperature: options.temperature } : {}),
    messages: [{ role: 'user', content: prompt }],
  }, options?.signal ? { signal: options.signal } : undefined)

  const text = response.content
    .filter(b => b.type === 'text')
    .map(b => (b as { type: 'text'; text: string }).text)
    .join('')

  return {
    text,
    tokens_in: response.usage.input_tokens,
    tokens_out: response.usage.output_tokens,
    finish_reason: mapStopReason(response.stop_reason),
  }
}
