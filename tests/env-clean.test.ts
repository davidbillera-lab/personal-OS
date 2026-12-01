import { describe, expect, it, vi } from 'vitest'

const seen = vi.hoisted(() => ({ apiKey: undefined as unknown }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class { constructor(o: { apiKey?: string }) { seen.apiKey = o.apiKey } messages = { create: async () => ({ content: [], usage: { input_tokens: 0, output_tokens: 0 } }) } },
}))

import { callAnthropic } from '@/lib/models/anthropic'
import { cleanEnv } from '@/lib/env-clean'
import { cloudBuildReady } from '@/lib/cloud-build'

const BOM = '﻿'

describe('credential env trimming', () => {
  it('a BOM-prefixed, newline-suffixed key reaches the SDK client clean', async () => {
    process.env.ANTHROPIC_API_KEY = `${BOM}test-key-value\n`
    await callAnthropic('hi', 'm')
    expect(seen.apiKey).toBe('test-key-value')
    expect(cleanEnv(`${BOM}  \n`)).toBeUndefined()
  })

  it('cloudBuildReady accepts a BOM-prefixed "true" and treats a BOM-only value as missing', () => {
    const ready = Object.fromEntries([
      'CLOUD_BUILD_ANTHROPIC_API_KEY', 'CLOUD_BUILD_GITHUB_TOKEN', 'CLOUD_BUILD_REVIEW_TOKEN', 'CLOUD_BUILD_AGENT_ID',
      'CLOUD_BUILD_ENVIRONMENT_ID', 'CLOUD_BUILD_WEBHOOK_SECRET', 'CLOUD_BUILD_REPOS',
    ].map(k => [k, 'x']))
    expect(cloudBuildReady({ ...ready, CLOUD_BUILD_ENABLED: `${BOM}true\n` })).toBe(true)
    expect(cloudBuildReady({ ...ready, CLOUD_BUILD_ENABLED: 'true', CLOUD_BUILD_GITHUB_TOKEN: BOM })).toBe(false)
  })
})
