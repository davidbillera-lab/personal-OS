# Runbook — Cloud builds (Claude builds in Anthropic's cloud)

**Who this is for:** anyone running or minding cloud builds who is not David. Each section says what to check, what to do, and when to stop and call David.

**What a cloud build is, in one paragraph.** On a project card, David approves a plan with the builder set to "Claude (cloud)". Mission Control starts a session in Anthropic's sandbox. The agent writes the change and pushes a branch `mc-build-<id>` as the bot account `mc-builder-bot`. When the agent stops working (the session goes "idle"), Anthropic calls our webhook; that is when finishing starts. We then check the change, have CodexQC review it, copy it to a review branch `mc-review-<id>` and open a **draft PR**. David merges or closes that PR. Nothing merges by itself.

**Names used below.** Console workspace: `mission-control-builds`. Webhook URL: `https://mc.jsgliquidators.com/api/cloud-builds/webhook`. Session list: `https://platform.claude.com/sessions` (Developers and Admins only; pick the `mission-control-builds` workspace).

## Ground rules

1. **Secrets never go in chat, tickets, screenshots, terminal output or an AI assistant.** This runbook names settings, never values. You type a value only into the page that stores it (Vercel, GitHub, the Console).
2. **Credential work is done by the person who owns the account** (David, for all of these). If a step needs a login you don't have, stop and call David.
3. **Never merge a cloud PR you haven't read.** The checks help; they don't replace reading the diff.
4. **Cloud builds are one attempt per request.** A failed or blocked build is not retried. Submit a new request.
5. **The repo is public.** Anything the agent pushes is public immediately. Don't put private material in a request that goes to the cloud builder.

## What the card shows

| State | What you see |
|---|---|
| In progress | "Building in the cloud", the session id, and a link to the Console session list. Find the session by id there. (The Console has no documented link to one session, so the card links the list.) |
| Ready for review | The PR link, the CodexQC verdict, the cost, and (if any) "N binary files not reviewed; the complete list is in the PR description". |
| Blocked | The reason, in one plain sentence. |
| Failed | The reason and the cost. |

"Cost: pending" means the session is still being closed out. The card does not update by itself: **refresh the page** to see the updated cost. Cost is read from the database when the page loads.

Two notes mean the page could not read something, which is different from "nothing there": "Cost: unavailable (could not load the cost record...)" and "Some build history didn't load". Refresh once. If it is still there, call David (the page logs the failed read).

Only the most recent 50 done tasks show cloud details; older done tasks show none. That is a display limit, the PRs themselves are on GitHub.

## Settings that matter (names only)

On Vercel, project `personal-os`, Production:

| Setting | What it is |
|---|---|
| `CLOUD_BUILD_ENABLED` | The on/off switch for **new approvals**. Unset = off. Builds already started still finish and get costed. |
| `CLOUD_BUILD_ANTHROPIC_API_KEY` | Key from the Console workspace `mission-control-builds`. |
| `CLOUD_BUILD_AGENT_ID`, `CLOUD_BUILD_ENVIRONMENT_ID` | The agent and environment inside that same workspace. |
| `CLOUD_BUILD_GITHUB_TOKEN` | The bot's classic token. Scope `public_repo` only, never `workflow`. 90-day expiry. |
| `CLOUD_BUILD_REVIEW_TOKEN` | David's fine-grained token for the server's own writes (review branch, draft PR, status). Only `personal-OS`; Contents, Pull requests, Commit statuses read/write; 90-day expiry. |
| `CLOUD_BUILD_WEBHOOK_SECRET` | The webhook signing secret from the Console. |
| `CLOUD_BUILD_REPOS` | The repos cloud builds may touch. |

**Changing an env var does nothing until a new production deploy.** Production deploys only through the GitHub Actions workflow `deploy-prod.yml` on a push to `main` (there is no manual trigger). To redeploy without a code change: GitHub, Actions tab, open the latest `deploy-prod` run, "Re-run all jobs".

**Key placement.** `CLOUD_BUILD_ANTHROPIC_API_KEY` must come from the **same Console workspace** as `CLOUD_BUILD_AGENT_ID`. A key from another workspace makes every build fail with "agent not found". If every new build fails like that right after a key change, the key is from the wrong workspace: check which workspace the key was created in, fix, redeploy.

## Spend limit

The monthly cap lives on the Console workspace, not in our code. David set the suggested figure ($50) on `mission-control-builds`: Console, switch to that workspace, workspace settings, the spend-limit (Limits) setting. Check it any time spend looks high; the Console's Cost page shows spend per workspace. A typical build is about $0.50 to $2. Hitting the cap should stop new sessions from starting, and the build would end `blocked` or `failed` with a reason on the card (not yet seen live). Raise the limit only on David's say-so.

## Release gate: migrations before merges

Some PRs need a database migration. **The migration is applied to production before the PR that calls it is merged**, because the code has no fallback.

1. Apply the migration (David, or whoever he names, in the Supabase SQL editor).
2. Check the function exists. In the SQL editor run `select * from cloud_ledger_sweep_rows(1);`. An empty result is fine; an error is not.
3. Check the **service-role HTTP path** too (the SQL editor doesn't go through it). The person who holds the service-role key sets it in their own shell, then runs a call that prints only the HTTP status and the body:
   `curl -s -w "\nHTTP %{http_code}\n" -X POST "<supabase project url>/rest/v1/rpc/cloud_ledger_sweep_rows" -H "apikey: $SERVICE_KEY" -H "Authorization: Bearer $SERVICE_KEY" -H "Content-Type: application/json" -d '{"p_limit": 1}'`
   Expected: `HTTP 200` and `[]` or a short list. **`HTTP 404` or `PGRST202`** means the migration did not apply or the API's schema cache hasn't reloaded: wait a minute and retry; if it persists, stop and call David.
4. Only then merge.

**"Cloud builds: N issues ... ledger sweep failed" in Telegram (or in Vercel logs).** The twice-daily cleanup that finds and ends stray sessions could not read its list. Most likely the migration above is missing or the database is down. Builds in flight still end themselves, but a stray session could keep running unseen until this is fixed. Do the release-gate checks above; if they pass and the message repeats on the next run, call David. The message repeats twice a day until fixed; that is intended.

## Rotating each credential

Do one at a time. After each, run the matching check, and write the date in the team notes.

**Bot token (`CLOUD_BUILD_GITHUB_TOKEN`).** Signed in as `mc-builder-bot` on GitHub: Settings, Developer settings, Personal access tokens (classic). Create a new one with `public_repo` only (no `workflow`, nothing else), 90-day expiry. Put it in the Vercel setting, redeploy, then delete the old token on GitHub. Check: re-run the containment proof (below).

**Review token (`CLOUD_BUILD_REVIEW_TOKEN`).** David, on his own account: a new fine-grained token limited to `personal-OS` with Contents, Pull requests and Commit statuses read/write and nothing else, 90-day expiry. Put it in Vercel, redeploy, then delete the old one. Check: the review-token proof in the containment section (create and delete `mc-review-proof3`).

**Workspace key (`CLOUD_BUILD_ANTHROPIC_API_KEY`).** In the Console, in the workspace `mission-control-builds` (check the workspace picker before creating): create a new key. Put it in Vercel, redeploy, then delete the old key. Check: make sure no build is in progress when you swap; then run the smoke check (below). If it fails with "agent not found", see Key placement.

**Webhook secret (`CLOUD_BUILD_WEBHOOK_SECRET`).** See "If signatures fail" below. It is the only one where the Console makes the new value.

## Verify the webhook

The Console has **no test-send button**. Delivery is proven by a real session.

1. In the Console, workspace `mission-control-builds`, webhook settings: the URL is the one in "Names used below", subscribed to `session.status_idled` and `session.status_terminated` (the server also treats `session.requires_action` as a finish signal; subscribe to it too if the Console offers it). If the Console lists delivery attempts, look there first (we haven't confirmed it does).
2. After any real build finishes, open the Vercel project, Logs (runtime), filter the path `/api/cloud-builds/webhook`. Expected: a request with status **200** within a minute or two of the agent stopping (session idle).
3. **Status 401** = the signature didn't verify (see below). **Status 500** = we couldn't write to the database; Anthropic retries on its own, so look again in a few minutes, and call David if it keeps failing.
4. **No webhook request at all** is not an emergency: the cron (twice a day) and the card's Retry finish both still finish builds. It does mean the webhook is mis-registered; check step 1.

**If signatures fail (every delivery is 401).**
1. Console: regenerate (rotate) the signing secret for that webhook.
2. Put the new value in `CLOUD_BUILD_WEBHOOK_SECRET` on Vercel (David or a named admin).
3. Redeploy (Actions, re-run the latest `deploy-prod`).
4. Run the smoke check, or wait for the next real build, and confirm a 200 in the logs.
Until this is fixed builds still finish through the cron and Retry finish, just later.

## A build is stuck or failed

1. Open the project card. Click **Retry finish** (only shown while the cloud build is in progress). It re-runs the finishing steps for that one request and tells you the result ("running" means the agent is still working: wait).
2. Still stuck after Retry finish: copy the session id from the card, open the Console session list (`mission-control-builds` workspace), find that session, and read it. Status running = the agent is still going (long builds happen). Idle only means the agent stopped and finishing should have started: if the card still shows no PR and no reason a few minutes after Retry finish, the finish is failing: note the request id and call David. Terminated or archived with no PR and no reason on the card is the same.
3. **Blocked on install ("npm ci" fails, or "vitest: not found" in the agent's notes)?** The usual cause is `package-lock.json` being out of sync for Linux (npm 10.9), often because it was last written on Windows with a newer npm. Whenever dependencies change, regenerate or verify the lockfile in a `node:22` container before approving a cloud build. Don't tell the agent to hide or skip the failing step. Call David if you can't tell.
4. **Do not start another build for the same work while the first is running.** Two sessions cost twice.
5. The system also cleans up after itself: the cron ends and costs sessions it finds, and reports anything still open after 24 hours in a Telegram message "Cloud builds: N issues". If you get one, the line names the session id: confirm in the Console that it ended (below) and call David if it didn't.

## Confirm a session ended (and its cost was recorded)

**Idle is not ended.** Idle means the agent stopped; the server then finishes the build and closes the session out (terminated or archived). A clean close-out needs all three:
- Console: the session is **terminated or archived**, not running and not merely idle. (Archived sessions may be hidden from the Console list by default; the ledger below is the authority.)
- Database (Supabase SQL editor, read only), with the request id from the card:
  `select session_id, ended_at, cost_cents, cost_recorded_at from cloud_sessions where request_id = '<request id>';`
  `ended_at` filled in, and `cost_recorded_at` filled in. A row with either empty has an unfinished close-out. The next cron run retries it; if it is still empty a day later, call David.

## Overriding a blocked build by hand

A `blocked` build means a check refused it (for example "file X is not UTF-8 text, so the reviewer can't check it"). Often the card says "Review branch kept: mc-review-<id>".

1. Read the reason on the card. If it says no change was made, or the branch doesn't exist, there is nothing to override: submit a new request.
2. If a review branch exists, on GitHub compare `mc-review-<id>` against `main` and **read the whole diff yourself.** Files the reviewer couldn't see are exactly the ones you must open.
3. Run the project's tests locally on that branch.
4. If you are satisfied, open a pull request from `mc-review-<id>` into `main` by hand and merge it the normal way.
5. **What this skips:** the automatic file-by-file check that the reviewer saw everything, and the CodexQC review (and its `mc/codex-qc` status) for what you merge. You are the only reviewer, so don't do this for a change you haven't understood.
6. Never merge the bot's own `mc-build-<id>` branch directly: it is unreviewed agent output. If there is no `mc-review-<id>`, call David.

## Re-running the containment proof

The proof shows GitHub still refuses what the bot must never do. Run it after rotating the bot token, after any change to branch or tag rules, and during a handover.

1. Nothing to set up first: the script creates its own throwaway refs (`mc-review-proof` and `proof-delete-me`) using the owner's pushes.
2. Type `node scripts/cloud-build-containment-proof.mjs` but don't press Enter yet. **Last**, copy the bot's classic `ghp_` token to the clipboard (the script reads it from there and keeps it in memory only), then press Enter. Copying it last keeps it from being overwritten.
3. Every refusal must hold: no push to `main`, to a non-`mc-build-*` branch, to `mc-review-proof`, no tag, no workflow-file change, no deleting other branches. Two pushes must succeed: the bot's push to `mc-build-proof`, and David's own push of another branch.
4. **Nothing may deploy.** In Vercel, a bot push to `mc-build-proof` (and the script's second bot commit removing the `mc-build-*` line from `vercel.json`) must make **no deployment**. A normal live cloud build already proves the rest: open the Vercel deployment list after one and check that it shows only production deployments from `main`, none from `mc-build-*` or `mc-review-*` branches or draft PRs. Those PRs should only show the `secret-scan` and `mc/codex-qc` checks. **Any deployment from a branch is a hard stop:** unset `CLOUD_BUILD_ENABLED`, redeploy, call David.
5. Review-token proof: a normal live build already proves it. If the server created the `mc-review-<id>` branch and the draft PR, the review token works. No separate shell test is needed. If a build is blocked with a review-branch or PR-creation error, the token's permissions are wrong: call David.
6. Clean up: `node scripts/cloud-build-containment-proof.mjs --cleanup`.
7. If any refusal did **not** hold: unset `CLOUD_BUILD_ENABLED`, redeploy, and call David before anything else.

## Smoke check (first build after any credential or workspace change)

Submit one trivial request that changes one line of a docs file, approve it with "Claude (cloud)", and watch:
1. The card shows "Building in the cloud" with a session id.
2. The session appears in the Console list, goes idle (agent stopped), then ends (terminated or archived).
3. A **200** shows in the webhook logs (see Verify the webhook).
4. A draft PR appears from `mc-review-<id>`, with a CodexQC verdict and a cost on the card.
5. The Console shows the session terminated or archived (not just idle), and the ledger query shows `ended_at` and `cost_recorded_at` both filled in.
If any of these fails: unset `CLOUD_BUILD_ENABLED`, redeploy, call David. Close the draft PR without merging.

## Handing the bot account and workspace to a new owner (cutover)

Follow the order. Nothing may be stranded under the old owner.

1. **Pause approvals.** Unset `CLOUD_BUILD_ENABLED` on Vercel and redeploy. The server now refuses new cloud approvals.
2. **Drain.** Wait until no request is in progress and the ledger has no open rows (`select * from cloud_sessions where ended_at is null or cost_recorded_at is null;` returns nothing). Merge or close every open `mc-review-*` PR.
3. **Wait out the orphan window.** Keep the **old** credentials and agent id in place for **48 hours** after the last cloud approval, so the cron can still catch a session that was created late. Then confirm in the old workspace's Console that nothing is running and the ledger is still clean.
4. **Switch.** The new owner creates the new workspace, and its key, in the Console. Run `node scripts/setup-cloud-builder.mjs` against it (it prints only the agent and environment ids; the key stays in the shell). Put the new key, ids and tokens into Vercel. Key and ids must be from the same new workspace.
5. **Register the webhook in the new workspace.** In the new workspace's Console webhook settings, add the URL from "Names used below", subscribed to the same events as in "Verify the webhook". Put the **new** signing secret into `CLOUD_BUILD_WEBHOOK_SECRET`. Set the spend limit on the new workspace. Redeploy.
6. **Prove containment** for the new owner (containment proof, including the review-token proof).
7. **Turn it on and smoke check.** Set `CLOUD_BUILD_ENABLED=true`, redeploy, and make the smoke check the first and only approval. **It must end with a correct draft PR, and a 200 for a signed webhook event from the new workspace in the Vercel logs.** A draft PR alone does not prove delivery, because the cron can also finish a build. If either is missing, unset the flag again and fix before approving anything else.
8. **Only then revoke the old credentials**, including the old review token, the old bot token, the old workspace key and the old webhook.

## When to call David

- Any containment refusal that didn't hold, or any deployment from a branch.
- A 404/PGRST202 that doesn't clear after a minute or two, or "ledger sweep failed" that repeats.
- A session still running in the Console that the ledger says ended (or the reverse).
- Spend that looks wrong (Console Cost page).
- Anything that needs a secret value, or a login you don't have.
