// One-time setup for cloud builds: creates (or finds) the Managed Agents agent and environment.
// Spec: specs/2026-11-24-mc-step3-cloud-builds.md, "Agent and environment".
//
// Run by David in his own shell (piece 0b), with the workspace key in CLOUD_BUILD_ANTHROPIC_API_KEY:
//   node scripts/setup-cloud-builder.mjs
// Prints ONLY the two IDs. They go into Vercel env as CLOUD_BUILD_AGENT_ID and CLOUD_BUILD_ENVIRONMENT_ID.
// Safe to re-run: it looks each one up by name first, and a resource that already exists is CHECKED against the expected
// configuration (model, effort, tools, networking). A mismatch prints the differing field names and exits non-zero:
// it is never silently reused. Later changes go through agents.update / environments.update (new version).
import Anthropic from '@anthropic-ai/sdk'
import {
  AGENT_NAME, ENV_NAME, EXPECTED_AGENT, EXPECTED_ENVIRONMENT, agentDifferences, environmentDifferences, mismatchMessage,
} from './lib/cloud-builder-config.mjs'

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

const existingAgent = await findByName(client.beta.agents.list(), AGENT_NAME)
if (existingAgent) {
  const diffs = agentDifferences(existingAgent)
  if (diffs.length) { console.error(mismatchMessage('agent', AGENT_NAME, diffs)); process.exit(1) }
}
const agent = existingAgent ?? (await client.beta.agents.create(EXPECTED_AGENT))

const existingEnv = await findByName(client.beta.environments.list(), ENV_NAME)
if (existingEnv) {
  const diffs = environmentDifferences(existingEnv)
  if (diffs.length) { console.error(mismatchMessage('environment', ENV_NAME, diffs)); process.exit(1) }
}
const environment = existingEnv ?? (await client.beta.environments.create(EXPECTED_ENVIRONMENT))

console.log(`CLOUD_BUILD_AGENT_ID=${agent.id}`)
console.log(`CLOUD_BUILD_ENVIRONMENT_ID=${environment.id}`)
