import { describe, expect, it } from 'vitest'
import {
  AGENT_NAME, ENV_NAME, EXPECTED_AGENT, EXPECTED_ENVIRONMENT, agentDifferences, environmentDifferences, mismatchMessage,
} from '../scripts/lib/cloud-builder-config.mjs'

// What Anthropic returns for the agent setup creates: resolved defaults added, the fields we set unchanged.
const stored = (over: Record<string, unknown> = {}) => ({
  id: 'agent_1', name: AGENT_NAME, version: 1, mcp_servers: [], multiagent: null, skills: [],
  model: { id: 'claude-sonnet-5-5', effort: 'medium', speed: 'standard' },
  tools: [{
    type: 'agent_toolset_20260401',
    default_config: { enabled: true, permission_policy: { type: 'always_allow' } },
    configs: [
      { name: 'bash', enabled: true, permission_policy: { type: 'always_allow' } },
      { name: 'web_search', enabled: false, permission_policy: { type: 'always_allow' } },
      { name: 'web_fetch', enabled: false, permission_policy: { type: 'always_allow' } },
    ],
  }],
  ...over,
})
const storedEnv = (net: Record<string, unknown> = {}) => ({
  id: 'env_1', name: ENV_NAME,
  config: { type: 'cloud', packages: {}, networking: { type: 'limited', allow_mcp_servers: false, allow_package_managers: true, allowed_hosts: [], ...net } },
})

describe('setup-cloud-builder: validating an existing agent and environment', () => {
  it('what setup would create is what it accepts', () => {
    expect(agentDifferences(stored())).toEqual([])
    expect(agentDifferences(EXPECTED_AGENT)).toEqual([])
    expect(environmentDifferences(storedEnv())).toEqual([])
    expect(environmentDifferences(EXPECTED_ENVIRONMENT)).toEqual([])
  })

  it.each([
    ['model', stored({ model: { id: 'claude-haiku-4-5', effort: 'medium' } }), ['model']],
    ['effort', stored({ model: { id: 'claude-sonnet-5-5', effort: 'max' } }), ['effort']],
    ['permission policy', stored({ tools: [{ ...stored().tools[0], default_config: { enabled: true, permission_policy: { type: 'always_ask' } } }] }), ['tools.default_config.permission_policy']],
    ['web_search on', stored({ tools: [{ ...stored().tools[0], configs: [{ name: 'web_fetch', enabled: false }, { name: 'web_search', enabled: true }] }] }), ['tools.configs.web_search.enabled']],
    ['web_fetch not turned off', stored({ tools: [{ ...stored().tools[0], configs: [{ name: 'web_search', enabled: false }] }] }), ['tools.configs.web_fetch.enabled']],
    ['an MCP server', stored({ mcp_servers: [{ name: 'x', url: 'https://example.com' }] }), ['mcp_servers']],
    ['an extra toolset', stored({ tools: [stored().tools[0], { type: 'custom', name: 'x' }] }), ['tools']],
  ])('an agent with %s differing is reported by field name', (_n, agent, diffs) => {
    expect(agentDifferences(agent)).toEqual(diffs)
  })

  it.each([
    ['unrestricted networking', { type: 'unrestricted' }, ['networking.type']],
    ['package managers off', { allow_package_managers: false }, ['networking.allow_package_managers']],
    ['an extra allowed host', { allowed_hosts: ['evil.example.com'] }, ['networking.allowed_hosts']],
  ])('an environment with %s is reported by field name', (_n, net, diffs) => {
    expect(environmentDifferences(storedEnv(net))).toEqual(diffs)
  })

  it('the message names the fields (never values) and says how to fix it', () => {
    const msg = mismatchMessage('agent', AGENT_NAME, ['model', 'effort'])
    expect(msg).toContain('model, effort')
    expect(msg).toMatch(/agents\.update, or delete it/)
    expect(mismatchMessage('environment', ENV_NAME, ['networking.type'])).toMatch(/environments\.update, or delete it/)
  })
})
