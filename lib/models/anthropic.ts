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

export async function callAnthropic(
  prompt: string,
  model: string,
  options?: { system?: string; max_tokens?: number; signal?: AbortSignal }
): Promise<AdapterResponse> {
  const response = await client().messages.create({
    model,
    max_tokens: options?.max_tokens ?? 16000,
    system: options?.system,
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
