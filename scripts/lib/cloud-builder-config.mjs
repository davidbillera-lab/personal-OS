// The configuration setup-cloud-builder.mjs creates, and the comparison it uses on a resource that already exists under
// the expected name. Pure (no SDK, no network), so it is unit-tested. Field NAMES only ever leave this module.

export const AGENT_NAME = 'mc-cloud-builder'
export const ENV_NAME = 'mc-cloud-build-env'

export const EXPECTED_AGENT = {
  name: AGENT_NAME,
  // Tier 2 per the operator routing rules.
  model: { id: 'claude-sonnet-5-5', effort: 'medium' },
  // Nobody is watching to answer prompts, so always_ask would stall every run. Power is bounded by the sandbox, the
  // network allowlist and GitHub's rulesets instead. Web tools off. No MCP servers, no multiagent.
  tools: [{
    type: 'agent_toolset_20260401',
    default_config: { permission_policy: { type: 'always_allow' } },
    configs: [
      { name: 'web_search', enabled: false },
      { name: 'web_fetch', enabled: false },
    ],
  }],
}

export const EXPECTED_ENVIRONMENT = {
  name: ENV_NAME,
  config: {
    type: 'cloud',
    // allowed_hosts starts empty per the spec. The piece 0b smoke check decides whether git push through the proxy needs
    // 'github.com' here; add it only if that live check proves it.
    networking: { type: 'limited', allow_package_managers: true, allowed_hosts: [] },
  },
}

const sameSet = (a, b) => {
  const x = [...(a ?? [])].sort()
  const y = [...(b ?? [])].sort()
  return x.length === y.length && x.every((v, i) => v === y[i])
}

// Returns the names of the fields that differ from what setup would create ([] = the existing agent matches).
export function agentDifferences(actual) {
  const diffs = []
  const m = actual?.model
  const modelId = typeof m === 'string' ? m : m?.id
  const effort = typeof m === 'string' ? actual?.effort : (m?.effort ?? actual?.effort)
  if (modelId !== EXPECTED_AGENT.model.id) diffs.push('model')
  if (effort !== EXPECTED_AGENT.model.effort) diffs.push('effort')

  const tools = Array.isArray(actual?.tools) ? actual.tools : []
  const toolset = tools.find(t => t?.type === 'agent_toolset_20260401')
  if (!toolset || tools.length !== 1) diffs.push('tools')
  else {
    if (toolset.default_config?.permission_policy?.type !== 'always_allow') diffs.push('tools.default_config.permission_policy')
    for (const name of ['web_search', 'web_fetch']) {
      const cfg = (toolset.configs ?? []).find(c => c?.name === name)
      if (!cfg || cfg.enabled !== false) diffs.push(`tools.configs.${name}.enabled`)
    }
  }
  if ((actual?.mcp_servers ?? []).length > 0) diffs.push('mcp_servers')
  if (actual?.multiagent) diffs.push('multiagent')
  return diffs
}

export function environmentDifferences(actual) {
  const diffs = []
  const cfg = actual?.config
  if (cfg?.type !== 'cloud') diffs.push('config.type')
  const net = cfg?.networking
  const want = EXPECTED_ENVIRONMENT.config.networking
  if (net?.type !== want.type) diffs.push('networking.type')
  if (net?.allow_package_managers !== want.allow_package_managers) diffs.push('networking.allow_package_managers')
  if (!sameSet(net?.allowed_hosts, want.allowed_hosts)) diffs.push('networking.allowed_hosts')
  return diffs
}

export const mismatchMessage = (kind, name, diffs) =>
  `The existing ${kind} "${name}" does not match what setup would create. Differing fields: ${diffs.join(', ')}. `
  + `Update it via ${kind === 'agent' ? 'agents.update' : 'environments.update'}, or delete it, then run setup again.`
