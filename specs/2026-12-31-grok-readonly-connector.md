# Grok Bot read-only connector

MC request `466a68d4-4f8f-440b-bcbf-8cd0a5695bc3` (Hermes spec, validated against the repo by Claude). Status: built on `feat/grok-readonly-connector`, not deployed.

## What it does
The Grok team signs in through OAuth at `/api/mcp-liaison` and reads Mission Control status. Its grant (`grok` / `grok-bot`) is fixed when the client registers, only for the exact callback `https://www.cursor.com/agents/mcp/oauth/callback`. That address is shared by other Cursor apps, so the operator passcode is the real gate.

## Field contract (`lib/grok-tools.ts`)
| Record | Returned | Withheld |
|---|---|---|
| Project | id, name, stage, status, next_action, blockers, last_update | description, repo link, everything else |
| Request / workflow | id, project_id, title, status, priority, assigned_to, phase, approval_required, dates | request text, plan, progress notes, blocker text, results, artifact links, SHAs, audit trail |
| Task | id, project_id, title, status, agent_assigned_to, created_at | description, generated spec |

- Projects: FlipRadar only (`GROK_PROJECT_IDS`). Requests with no project are hidden. Adding a project is David's decision.
- Titles, status, next_action and blockers are free text: keep client names and secrets out of them.
- Hidden, missing and failed lookups all return the same refusal.
- No vault, skills, agents, credentials or writes.

## Decisions beyond the Hermes draft
- **Refresh tokens are on.** Access tokens last 15 minutes, so without refresh David would re-enter the passcode each time. Sliding 90 days, one-year cap, same as the other connectors.
- **Old deployments cannot upgrade Grok.** Pre-grok code reads an unknown client scope as `liaison`, which can write, and shares this database. Grok's redirect_uris are stored marked and its codes and refresh tokens use a separate hash domain, so that code refuses them.
- **Consent page CSP** allows the form to return to `https://www.cursor.com`.

## Turning Grok off
Stops new access tokens at once; one already issued lasts up to 15 minutes. ChatGPT and Claude are unaffected.

    update oauth_refresh_tokens set revoked_at = now() where scope = 'grok' and revoked_at is null;

## Launch order
1. CodexQC on the exact commit, then David approves push, merge and deploy (merging to main deploys).
2. Revoke the static Grok key and remove the Authorization header from Grok's settings before signing in. A static header may be sent in place of the OAuth token.
3. David signs in and enters the passcode himself.
4. Rio: FlipRadar Chief runs `mc_list_projects` (expect FlipRadar only), then asks for a write tool (expect refusal).
