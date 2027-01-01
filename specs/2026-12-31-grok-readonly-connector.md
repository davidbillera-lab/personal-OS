# Grok Bot read-only connector

MC request `466a68d4-4f8f-440b-bcbf-8cd0a5695bc3` (Hermes spec, validated against the repo by Claude). Status: live since 2026-12-31 (PR #95).

## What it does
The Grok team signs in through OAuth at `/api/mcp-liaison` and reads Mission Control. Its grant (`grok` / `grok-bot`) is fixed when the client registers, only for two exact callbacks: `https://www.cursor.com/agents/mcp/oauth/callback` and `http://localhost:8787/callback` (Grok presented this one at sign-in on 2026-12-31). Neither address proves the caller is Grok, so the operator passcode is the real gate.

## What Grok can read
Every read tool, for every project: projects, tasks, requests (with specs, plans and results), vault knowledge, skills and agents. David's call, 2026-12-31: the Grok team runs the shipped businesses (FlipRadar, Homeroom Tutor, GEO/SEO and later ones) and needs the whole picture.

It cannot write anything or read credentials. The server never returns vault entries that are encrypted, typed credential or personal, or marked not agent-accessible. Vault search used to miss plain-text credential entries; fixed here for every client.

## Decisions beyond the Hermes draft
- **Refresh tokens are on.** Access tokens last 15 minutes, so without refresh David would re-enter the passcode each time. Sliding 90 days, one-year cap, same as the other connectors.
- **Old deployments cannot upgrade Grok.** Pre-grok code reads an unknown client scope as `liaison`, which can write, and shares this database. Grok's redirect_uris are stored marked and its codes and refresh tokens are stored as marked hashes (`grok:` + hex), which that code can never compute, so it refuses them.
- **Consent page CSP** allows the form to return to `https://www.cursor.com`, `https://cursor.com` (the first forwards to the second) and `http://localhost:8787`. Grok's approval no longer relies on it: the server answers with an "Approved" page that navigates to the callback, because `form-action` silently blocks a form redirect at any unlisted forward.

## Turning Grok off
Stops new access tokens at once; one already issued lasts up to 15 minutes. ChatGPT and Claude are unaffected.

    update oauth_refresh_tokens set revoked_at = now() where scope = 'grok' and revoked_at is null;

A sign-in already approved can still finish for up to 5 minutes and gets a new refresh token. Run the statement again after 5 minutes to catch it.

## Launch order
1. CodexQC on the exact commit, then David approves push, merge and deploy (merging to main deploys).
2. Revoke the static Grok key and remove the Authorization header from Grok's settings before signing in. A static header may be sent in place of the OAuth token.
3. David signs in and enters the passcode himself.
4. Rio: FlipRadar Chief runs `mc_list_projects` (expect every project), then asks for a write tool (expect refusal).
