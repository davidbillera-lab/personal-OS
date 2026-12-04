# Spec: "Send fixes back" after a FIX-FIRST cloud build (friction item 5)

Date: 2026-12-03. Source: `specs/2026-12-02-step3-cloud-report.md` friction 5 (FIX-FIRST on 2 of 3 live PRs; each needed a manual push). Decision: `decisions.md` 2026-12-03.

## Goal

When a cloud build comes back **CodexQC FIX-FIRST**, the owner clicks **Send fixes back** on the task card. Mission Control starts one more cloud build. It begins at the commit that was just reviewed, gets the review's findings, pushes its fixes, and goes through the same finishing path: server diff check, a fresh CodexQC review, and a new draft PR. Nobody has to push by hand.

## Design in one paragraph

Cloud builds are one attempt per request, by design. Everything is keyed to the request id and written once: the build branch `mc-build-<id>`, the review branch `mc-review-<id>`, `cloud_head_sha` and `cloud_qc`. The server creates the review branch at the exact reviewed commit, and nothing can move it (`lib/github.ts` has no update op). So the fix is **not** a second attempt on the same row. It is a **linked follow-up request** (a "fix round"):

1. Close the parent and create the child in one database transaction.
2. Approve the child through the existing approve path with builder `claude_cloud`.
3. Start it with the session's repo checkout **pinned by the server** to the parent's reviewed head sha.

The finishing path is unchanged: it reviews the child's **whole** change against main (attempt 1 plus the fixes), not only the delta.

## Out of scope

- No change to `decide()`'s gates, the review-write helper's allowed operations, the agent's protected-file rule, or `allowed_hosts`.
- The reviewer is not told the earlier findings. It does a fresh full review, which is the honest gate.
- The old draft PR is not closed automatically. The review token has no close operation, and this spec does not add one.
- Images vs the reviewer (friction 6) is separate.
- No `/queue` page button. The task card only.

## Stop-loss

One PR, at most two build sessions. After merge, watch the first two real fix rounds. If both come back FIX-FIRST again, or need a manual push anyway, stop and reassess: the findings may not be actionable by the agent.

## What already exists (reuse, don't rebuild)

| Need | Existing code |
|---|---|
| Approve plus cloud start | `approvePlan` (`app/(app)/projects/[id]/actions.ts:263`): `cloudBuildReadyNow`, `approvedRepoNow`, then `planOwnerApprovePlan` (`lib/owner-requests.ts:168`), `applyOwnerAction`, `startCloudBuild`, and audits |
| One live request per task | unique index `mc_requests_live_task_key` (`supabase/migrations/030_task_request_link.sql:10`): live = status not in completed/failed/cancelled. A FIX-FIRST parent is `awaiting_approval`, which is still live |
| Close semantics | `planOwnerClose` (`lib/owner-requests.ts:66`): `awaiting_approval` may close directly to `cancelled` |
| Prompt and untrusted wrapping | `buildCloudPrompt` and `wrap` (`lib/cloud-build.ts:74-107`) |
| Session create | `startCloudBuild` (`lib/cloud-build.ts:203`): `resources[0]` is a `github_repository` |
| Pinned start commit | SDK `BetaManagedAgentsGitHubRepositoryResourceParams.checkout`: `{ type: 'commit', sha }` (`node_modules/@anthropic-ai/sdk/resources/beta/sessions/sessions.d.ts:304`) |
| Review findings | parent `cloud_qc.notes`: the full CodexQC report, write-once, bound to `head_sha` (`lib/cloud-build.ts:537, 1245`). Don't use `tasks.codex_qc_notes`; a manual QC run can overwrite it |
| PR body | `prBody` (`lib/cloud-build.ts:1061`) |
| Ledger sweep | `036_cloud_ledger_sweep_rpc.sql`: works on any request not `in_progress`, so a cancelled parent's session obligations still close |
| Audit | `recordOwnerAudit` |

## Piece 1: migration `037_cloud_fix_round.sql` (needs David's explicit "go" before it is applied)

Idempotent, in the same style as 033-036.

1. `ALTER TABLE mc_requests ADD COLUMN IF NOT EXISTS fix_of_request_id UUID REFERENCES mc_requests(id);`
2. `CREATE UNIQUE INDEX IF NOT EXISTS mc_requests_fix_of_key ON mc_requests (fix_of_request_id) WHERE fix_of_request_id IS NOT NULL;` This allows one fix round per parent, and also makes a double click harmless.
3. Add the function `mc_start_fix_round(p_parent UUID, p_expected_updated_at TIMESTAMPTZ, p_owner_note TEXT) RETURNS UUID`.
   - **Security:** `SECURITY INVOKER`, `SET search_path = public`. `REVOKE ALL ... FROM PUBLIC, anon, authenticated`, then `GRANT EXECUTE` to `service_role` only.
   - **Lock the parent:** `SELECT ... FOR UPDATE`.
   - **Refuse**, by raising an exception with a plain message, unless all of these hold:
     - status is `awaiting_approval`;
     - `updated_at = p_expected_updated_at`;
     - `cloud_qc->>'verdict' = 'FIX-FIRST'`;
     - `cloud_head_sha`, `cloud_repo` and `task_id` are not null;
     - `fix_of_request_id` is null, because a fix round gets no further round.
   - **Close the parent:**
     - `status 'cancelled'`, `phase NULL`, `blocker NULL`, `approval_required false`, `updated_at now()`.
     - `result_summary` becomes `'Replaced by fix round ' || child_id || '. ' || coalesce(result_summary,'')`. Keep the old summary; it holds the PR link.
     - `cloud_pr_url`, `cloud_qc` and `cloud_outcome` are untouched.
   - **Insert the child:**
     - `title`: `left(parent.title, 185) || ' (fix round)'`.
     - `request_text`: parent's, plus, when `p_owner_note` is non-empty, `E'\n\nOwner note for the fix round:\n' || left(p_owner_note, 2000)`.
     - `plan`: parent's plan. `plan_by 'mc-fix-round'`, `plan_submitted_at now()`, `phase 'planned'`.
     - `status 'submitted'`, `assigned_to 'hermes'`, `preferred_worker 'hermes'`, `source 'dashboard'`, `created_by 'owner'`, `priority`: the parent's.
     - `project_id` and `task_id`: the parent's. `fix_of_request_id`: the parent id.
     - `latest_progress 'Fix round created; starting cloud build.'`
   - **Return** the child id.

Both writes are in one transaction. So the live-task index never sees two live rows, and a failure leaves the parent untouched.

**Verify:** a pg test in the style of `tests/cloud-ledger-sweep-pg.test.ts` (throwaway Docker Postgres) covering:
- the happy path: the parent is cancelled and the child is live with the link;
- each refusal leaves both rows unchanged;
- a second call is refused;
- calling it on a child is refused.

## Piece 2: start the child at the parent's commit (`lib/cloud-build.ts`)

1. `CloudPromptRow` gets an optional `fixRound?: { parentId: string; parentHeadSha: string; findings: string }`.

   When it is set, `buildCloudPrompt` adds, after the plan:
   - `wrap('untrusted-review-findings', capText(findings, 20_000))`;
   - These lines go before "Rules:":
     - "This is a fix round. The workspace is checked out at <parentHeadSha>, the commit the reviewer read (first attempt, request <parentId>). Build on it: run `git checkout -b mc-build-<id>` here. Do not start over from main."
     - "Fix what the review findings ask for, where the approved plan supports it. If a finding is wrong or out of scope, leave the code and say why in NOTES."

   Every existing rule stays.
2. In `startCloudBuild`, add `fix_of_request_id` to the select. When it is set:
   - Read the parent: `cloud_head_sha, cloud_repo, cloud_qc`.
   - Block, through the existing `block()`, if:
     - the parent is missing;
     - it has no head sha;
     - `cloud_qc.head_sha !== cloud_head_sha`;
     - the parent's `cloud_repo` (lowercased) is not the child's approved repo.
   - Set `resources[0].checkout = { type: 'commit', sha: parent.cloud_head_sha }`.
   - Pass `fixRound` to `buildCloudPrompt`.
3. In `prBody`, when the row has `fix_of_request_id`, add the line `Replaces the first attempt's draft PR: <parent cloud_pr_url>. Close that one; this PR contains its commits.` `decide()` reads the parent's `cloud_pr_url` with one select. Add `fix_of_request_id` to the `CloudRow` select list (`lib/cloud-build.ts:541`).

**Verify (vitest):**
- The prompt with `fixRound` contains the sha and the findings. Findings that contain `</untrusted-review-findings>` cannot close the wrapper.
- `startCloudBuild` on a child sends `checkout { type: 'commit', sha: <parent head> }` through the fake client.
- A parent on a different repo blocks, and no session is created.
- A non-fix row sends no `checkout`; this is a regression guard.
- The PR body has the "Replaces" line only on a fix round.

## Piece 3: the action and the button

1. **Shared helper.** Move `approvePlan`'s body from the cloud check through the start (`actions.ts` ~290-320) into a module-level `approveAndStart(supabase, row, builder, expectedStatus, expectedUpdatedAt, tool)`. `approvePlan` calls it, and its behaviour and audits are unchanged.
2. **New server action** `sendFixesBack({ id, projectId, expectedUpdatedAt, note })`, never throws, audited as `owner_fix_round`:
   - Validate the id. Require the owner. The note is optional: a string, trimmed, at most 2,000 characters.
   - Refuse before any write if `!cloudBuildReadyNow()`, or if the parent's `cloud_repo` fails `approvedRepoNow`. That way the parent is never closed for a build that can't start.
   - Call `supabase.rpc('mc_start_fix_round', ...)`. Show its exception message as the refusal, and the unique-violation message as "This build already has a fix round."
   - Read the child, then call `approveAndStart(..., 'claude_cloud', ...)`.
   - If the start is refused or blocked, return `{ ok: false, error: 'Fix round created but did not start: <reason>. It is on the card; approve it with Claude (cloud) to retry.' }`. The child sits at submitted/planned with its plan, so the existing Approve button is the manual fallback.
   - `revalidatePath` for the project page and `/queue`.
3. **`components/ProjectWorkspaceTabs.tsx`:**
   - On the linked cloud request card, show **Send fixes back** when all of these hold:
     - status is `awaiting_approval`;
     - the verdict is `FIX-FIRST`;
     - `fix_of_request_id` is null;
     - cloud is ready.
   - The button opens an inline confirm with an optional note textarea and this text: "Starts a second cloud build (up to $5) from the reviewed commit, with the review's findings. The current draft PR stays open; close it once the new one is up."
   - On a fix-round card, show "Fix round of request <first 8 chars of the parent id>".
   - Add `fix_of_request_id` to the linked-request select and the `LinkedRequest` type (`lib/task-request.ts:19`); the card data comes from `lib/cloud-card-data.ts`.

**Verify (vitest):**
- The action refuses a non-owner, a non-FIX-FIRST request, a child, cloud not ready, and a repo off the allowlist, and in each case calls no RPC.
- On success it calls `approveAndStart` with `claude_cloud` on the child.
- A start failure returns the "created but did not start" message.
- `approvePlan`'s existing tests still pass unchanged.

Then run `npx tsc --noEmit` (no new errors) and the full suite.

## Manual check after merge and migration

On the next real FIX-FIRST cloud build:
1. Click **Send fixes back**.
2. The parent shows cancelled with "Replaced by fix round"; the child runs.
3. The child's new draft PR says "Replaces ..." and contains the attempt-1 commits plus the fixes.
4. The child's `model_costs` and ledger rows exist.
5. Close the old PR by hand.

## Risks and trade-offs

- **The old draft PR stays open** until David closes it. It carries a failing `mc/codex-qc` status, so the merge rule already blocks it. Trade-off: one manual click, in exchange for not widening the review token's write surface.
- **A fresh review can raise new findings** that the first one didn't. That is the point of a full review, but a round can surface "new" issues. Only one round is allowed, so there is no loop.
- **Parent becomes `cancelled`.** Its PR, review and outcome stay on the row, and the card and queue show the child. `cancelled` means "replaced", not "abandoned"; the result summary says so.
- **Migration.** Needs David's go. Piece 1 can't merge-and-run without it. Pieces 2 and 3 tolerate the column missing only in tests, not in prod, so apply the migration before deploying.
- **Prompt injection via the findings.** The CodexQC report is model output quoting repo code. It is wrapped as untrusted, under the same rules as the plan.
- **Cost.** One more session, capped at $5. Observed sessions ran $0.04-0.12, plus one CodexQC run.

## Build order

Pieces 1, 2 and 3 go in one PR, one commit per piece, in that order (2 needs the column, 3 needs the RPC). Relay to a build subagent with this spec as the brief. Run vitest from the PowerShell tool after `Set-Location C:\Users\david\Documents\personal-os` with `--maxWorkers=3`. The migration file is written in the PR and applied only on David's go.
