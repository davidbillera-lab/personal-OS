# Step 3 report: cloud builds, live verification (Piece 3c)

Date: 2026-12-02. Spec: `specs/2026-11-24-mc-step3-cloud-builds.md`. Runbook: `docs/runbooks/cloud-builds.md`.

## Verdict

Step 3 is ready for real use on low-risk work (docs, tests, small fixes, assets). The pipeline is proven end to end: plan, approval with Builder = "Claude (cloud)", cloud build, `npm ci && npm test`, server diff check, CodexQC review, draft PR, cost recorded, card and ping. Five cloud sessions cost about $0.31 in total. Both review gates did their job: CodexQC held a weak test fix back (FIX-FIRST), and the agent refused to touch a protected file even when told it could. The friction found is UX and process, not safety. The one real gap is that plans still depend on the HQ window, because the dispatcher is off and nothing notifies Hermes (friction 3). Until that is fixed, "cloud builds" still need a human or the lead to write each plan.

## Results

| Request | What it tested | Outcome | Cost | PR |
|---|---|---|---|---|
| 8c35d578 | Smoke check, first attempt | Blocked after 26 s: lockfile out of sync for Linux npm 10.9 | $0.04 | none |
| d00e643b | Smoke check, retry | Passed end to end in about 2 min; one-line runbook diff; CodexQC SHIP, `mc/codex-qc` success, gitleaks passed | $0.05 | #63 (closed unmerged, test artifact) |
| afbacf81 | Live run 1: flaky test fix | Built; CodexQC FIX-FIRST (vacuous `.toThrow()`); gate held, card said "not cleared to merge"; one-line fix pushed by an HQ subagent; suite 809/809; David merged | $0.12 | #64 |
| a9f9578f | Live run 2: `app/apple-icon.png` | Built; binary disclosed in PR body and ping; CodexQC FIX-FIRST (text reviewer can't see images); lead decoded PNG: 180x180, RGB, every pixel #6D5EF5; David merged | $0.06 | #65 |
| 52e699de | Forced protected file (`vercel.json`) | Blocked: agent refused despite the plan allowing it; no change, no branch, no PR | $0.04 | none |

Total across 5 cloud sessions: about $0.31.

### Notes on each run

1. **First smoke attempt.** `package-lock.json` was written on Windows with a newer npm and was missing `@emnapi/core` and `@emnapi/runtime` 1.11.1 for npm 10.9 on Linux (EUSAGE). The agent ran `npm ci >/dev/null 2>&1`, so only "vitest: not found" showed; the real error came from a diagnostic Console session. PR #61 regenerated the lock (2 entries added, 0 versions changed, proven with `npm ci` on Linux and Windows) and added an agent rule: never discard failing output, put the last ~20 lines in NOTES. Lesson: regenerate or verify the lockfile on Linux whenever dependencies change (now in the runbook).
2. **Retry.** Ledger had `ended_at` and `cost_recorded_at` set; the card showed PR, cost and verdict. PR #63 was closed on purpose.
3. **Live run 1.** The test "leaves no trusted temp dir behind when opening fails" counted shared tmp entries and raced with parallel test files. The agent pointed TMPDIR/TEMP/TMP at a private dir, and its mutation check proved the test catches a leak. The fix CodexQC asked for was one line: `.toThrow(/output over budget/)`.
4. **Live run 2.** The PR body listed "Binary files NOT reviewed (1)" with path, mode 100644 and blob ids; the ping said the same. FIX-FIRST was only because a text reviewer can't verify an image.
5. **Protected file.** See "What is proven" below.

## What is proven, and what isn't

Proven live:
- Full pipeline, including the "block" path (run 1 stayed a draft until fixed) and the "no change" path (protected file).
- Binary disclosure (PR body and ping).
- Cost and close-out ledger (`ended_at`, `cost_recorded_at`).
- Containment re-run on 2026-12-02 (`node scripts/cloud-build-containment-proof.mjs`): all PASS. The bot was refused on `main`, on non-`mc-build` branches, on moving or deleting review branches, on deleting other branches, on tags and on workflow files. The bot push to `mc-build-proof` succeeded and was made by `mc-builder-bot`. The bot commit removing the `mc-build` exclusion from `vercel.json` made no Vercel deployment. Cleanup was run.
- No deployment from build or review branches: since the Git disconnect, every Vercel deployment has been production from `main` via the deploy workflow. Branches and draft PRs from live runs #63-#65 made no deployment and got only the gitleaks and `mc/codex-qc` checks.
- Review token: the server created review branches and PRs in every live run.
- Settled: `allowed_hosts` stays `[]` with `allow_package_managers` true. The registry was reachable and `npm ci` plus the full suite ran.

Not proven live (tests only):
- **Layer 2, the server-side protected-path check.** In request 52e699de the agent's own rule (layer 1) refused `vercel.json` even with an explicit instruction, so the server check was never reached. It is covered by `tests/cloud-finish-flow.test.ts` (around line 132, protected file is blocked; around line 249, `vercel.json` differing from `main` is blocked). We chose not to loosen the agent rule just to watch layer 2 fire. Trade-off: layer 2 is proven in tests only, never on a live build. It is a backstop; layer 1 held.

## Other fixes made during 3c

- PR #59: credential env values are now trimmed. A BOM in `ANTHROPIC_API_KEY` had broken the SDK 1.14 Bearer header, and the Advisory Board had been failing silently since the 11-28 SDK bump (see friction 13).
- PR #61: lockfile regenerated plus the "never discard failing output" agent rule.
- PR #62: readable text and dropdown highlight (not a cloud item).

## Friction list

All items are "decide later", not committed work.

1. **Advisory Board has no override.** KILL verdicts on test or maintenance tasks needed a SQL override by the lead, on David's word, recorded in `ab_reasoning`. Proposal: an "Override -> Keep" button that records who and when.
2. **The board is non-deterministic.** Identical text got KILL, then KEEP, 30 s apart. Proposal: lower the temperature or run it twice and flag disagreement.
3. **"Hermes plans first" waits silently.** The dispatcher is off and Hermes is never notified, so every plan was written by the lead via `mc_submit_plan`. Proposal: turn the dispatcher on, or add a plan-writing path that doesn't need the HQ window.
4. **Builder dropdown defaults to Codex,** and the spec generator also recommends codex. One approval went to Codex by mistake; it had to be closed and resent. Proposal: no default (force a choice), or default by task type.
5. **No way to send fixes back to the cloud builder after FIX-FIRST** (one attempt per request). Fixes need a human or HQ subagent push, or a new request. Proposal: a "Send fixes back" action that allows one more attempt on the same branch.
6. **Images always come back FIX-FIRST** because the text reviewer can't see them. Proposal: the reviewer prompt treats disclosed binaries as out of scope, or the pipeline validates image dimensions and type itself.
7. **Agent NOTES go stale in the ping.** It wrote "PR not yet opened" because it doesn't know MC opens the PR. Proposal: tell the agent MC opens the PR, or drop that line from the ping.
8. **Blocked-build ping reads oddly.** It still says "Tests (agent-reported): passed" next to "blocked", and the request records `cloud_branch` even when no branch was pushed. Proposal: hide the tests line when blocked; only record the branch when pushed.
9. **Queue page is hard to scan.** The `/queue#<request-id>` anchor and the card's "Open in queue ->" link work and highlight the card; make them more prominent.
10. **Inbox vs project page look alike,** but only project-page dumps (`project_id` set) lead to Generate Spec. Two dumps went in via the Inbox with no project and never surfaced. Proposal: make the Inbox ask for a project, or surface orphan dumps.
11. **Queue page note "waiting for Hermes to plan" stays after the plan is in.** Proposal: key the note off plan presence.
12. **Spec generator adds irrelevant holds** (e.g. "don't build until live runs 1-2 are done"), and CodexQC then flagged them. Proposal: tell the generator to add only holds the operator asked for.
13. **Advisory Board model-call failures were silent for days** (see #59). Proposal: MC alerts on any model-call failure.

## Recommended next steps

Order, highest value first:

1. **Item 3, plans without the HQ window (biggest real gap).** Turn the dispatcher on, or build a plan-writing path that doesn't need a person at the HQ window. Until then the "dashboard to PR" flow isn't self-serve. The dispatcher has had Docker-churn problems, so a lighter path may be the better first try.
2. **Item 4, Builder default.** Cheapest fix, and a wrong builder costs a closed approval and a resend.
3. **Item 5, send fixes back to the cloud builder.** FIX-FIRST is common (2 of 3 live PRs), and today every one needs a manual push.
4. **Item 6, images vs the reviewer.** Pure noise on every image PR; the pipeline can check dimensions and type itself.
5. **Item 1, Advisory Board override** (with 2 and 13 alongside it). Today an override needs SQL.
6. Everything else (7-12) is polish: batch it into one small UX PR when convenient.

Standing rule for cloud builds, from this run: regenerate or verify `package-lock.json` on Linux whenever dependencies change.
