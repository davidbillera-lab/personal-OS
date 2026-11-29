// One-time setup for cloud builds: creates (or finds) the Managed Agents agent and environment.
// Spec: specs/2026-11-24-mc-step3-cloud-builds.md, "Agent and environment".
//
// Run by David in his own shell (piece 0b), with the workspace key in CLOUD_BUILD_ANTHROPIC_API_KEY:
//   node scripts/setup-cloud-builder.mjs
// Prints ONLY the two IDs. They go into Vercel env as CLOUD_BUILD_AGENT_ID and CLOUD_BUILD_ENVIRONMENT_ID.
// Safe to re-run: it looks each one up by name first. Later changes go through agents.update (new version).
import Anthropic from '@anthropic-ai/sdk'

const AGENT_NAME = 'mc-cloud-builder'
const ENV_NAME = 'mc-cloud-build-env'

const apiKey = process.env.CLOUD_BUILD_ANTHROPIC_API_KEY
if (!apiKey) {
  console.error('CLOUD_BUILD_ANTHROPIC_API_KEY is not set in this shell.')
  process.exit(1)
}
// Explicit key only: never fall back to the default ANTHROPIC_API_KEY, so build spend stays on its own line.
const client = new Anthropic({ apiKey })

async function findByName(list, name) {
  for await (const item of list) if (item.name === name) return item
  return null
}

const agent =
  (await findByName(client.beta.agents.list(), AGENT_NAME)) ??
  (await client.beta.agents.create({
    name: AGENT_NAME,
    // minimal: SDK 0.95.1's model config type has no `effort`; the API accepts it (SDK 1.x types it), so it
    // rides along untyped. Tier 2 per the operator routing rules.
    model: { id: 'claude-sonnet-5-5', effort: 'medium' },
    // Nobody is watching to answer prompts, so always_ask would stall every run. Power is bounded by the
    // sandbox, the network allowlist and GitHub's rulesets instead. Web tools off. No MCP servers, no multiagent.
    tools: [{
      type: 'agent_toolset_20260401',
      default_config: { permission_policy: { type: 'always_allow' } },
      configs: [
        { name: 'web_search', enabled: false },
        { name: 'web_fetch', enabled: false },
      ],
    }],
  }))

const environment =
  (await findByName(client.beta.environments.list(), ENV_NAME)) ??
  (await client.beta.environments.create({
    name: ENV_NAME,
    config: {
      type: 'cloud',
      // allowed_hosts starts empty per the spec. The piece 0b smoke check decides whether git push through
      // the proxy needs 'github.com' here; add it only if that live check proves it.
      networking: { type: 'limited', allow_package_managers: true, allowed_hosts: [] },
    },
  }))

console.log(`CLOUD_BUILD_AGENT_ID=${agent.id}`)
console.log(`CLOUD_BUILD_ENVIRONMENT_ID=${environment.id}`)
