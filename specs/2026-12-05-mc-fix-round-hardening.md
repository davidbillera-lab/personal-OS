# Spec: fix-round hardening (follow-ups from PR #72, "Send fixes back")

Date: 2026-12-05. Parent spec: `specs/2026-12-03-mc-send-fixes-back.md`. Decision: `decisions.md` 2026-12-05.

## Problem

PR #72 shipped "Send fixes back". Review left four gaps, all of the same kind: a fix round can close the parent and then fail to produce a build the owner can approve, or tell the owner the wrong thing about what happened.

1. The action checks the parent before the RPC, but the database does not. Any other caller (or a future action) could start a round whose child can never be approved.
2. A blank plan (`''` or whitespace) passes the "plan is a string" checks. The child inherits it and a build starts from nothing.
3. If the RPC response is lost (network, timeout) or the compare-and-set loses, the action reports a failure even though the child may exist. The owner retries, or is told "not written", while a live fix round is already running.
4. The only database test builds a hand-written copy of `mc_requests`. Nothing proves the real migration chain applies, so a migration can break (or the function can drift from the real schema) without CI noticing (friction 16).

## Invariants

- **A. The database refuses the specific fix rounds whose child could not be approved.** It does not refuse every unapprovable child, only the cases listed here and in 037 (verdict, head-sha match, null sha/repo/task, nested round, null/blank plan). Migration `038_fix_round_rpc_checks.sql` replaces `mc_start_fix_round` (same signature, `SECURITY INVOKER`, `search_path`, grants) and, inside the same transaction, after the `updated_at` compare-and-set, also refuses when the parent's QC `head_sha` is missing or differs from `cloud_head_sha`, or when the plan is null or blank (Postgres `\s` blank).
- **B. A blank plan is a missing plan, on every path.** `sendFixesBack`'s pre-check and `planOwnerApprovePlan` (which `approveAndStart` goes through) reject `''` and whitespace-only plans with the same message as a null one. The two sides differ slightly: the database refuses a null plan or one that is Postgres-`\s`-blank; the app's precheck uses JS `trim()`, which also strips NBSP and BOM, so it is the stricter gate for owner clicks.
- **C. A lost response or a lost compare-and-set never leaves a wrong message.** After the RPC errors or returns no id, the action looks for a child with `fix_of_request_id = parent`. Recovery is status-dependent, from the child's actual state, for the creator and a reconciler alike: `in_progress` is success; a start still pending confirmation is reported as pending; still `submitted` says it did not start and to approve it with Claude (cloud); any other status is refused naming that status. An unreadable child lookup (or parent reread) is never read as "no child": it says the result could not be confirmed and to refresh. A rejected RPC call counts as a lost response. When a note was sent and the child was found before the RPC ran (second click, stale page), the result carries a notice that the note was not added. When the child was found after the RPC (error, no id or rejection), it may have been created by this very call with the note, so the notice only says it could not be confirmed whether the note was included; the reconcile audit records no note length. Both show on the request card. No child and the parent is unchanged: the existing "not written" message. No child and the parent changed: the existing refusal message. The creation audit row is best effort: one per child in normal use, but concurrent reconcilers can write a duplicate, and a child approved separately after a lost response may have none.
- **D. CI proves the real chain.** `.github/workflows/migrations.yml` runs on pull requests and pushes to main: a Postgres service container, `supabase/ci/bootstrap.sql`, every migration in filename order, then the pg tests with vitest. In that mode the pg tests assert against the definitions the chain produced (no 037/038 replay first; the replay/idempotency check runs only against the throwaway Docker database, last). `MC_TEST_PG_URL` must point at a throwaway test database because the tests run DDL. The pg tests seed and clean their own rows per test, and fail (not skip) in CI when the database variable is set but unreachable.

## Files

- `supabase/migrations/038_fix_round_rpc_checks.sql` (new; NOT applied to prod by this PR).
- `app/(app)/projects/[id]/actions.ts` (`sendFixesBack`), `lib/owner-requests.ts` (`planOwnerApprovePlan`).
- `supabase/ci/bootstrap.sql`, `.github/workflows/migrations.yml` (new).
- `tests/cloud-fix-round-pg.test.ts` (rewritten to the real chain, per-test seeds), `tests/cloud-send-fixes.test.ts`, `tests/owner-requests*.test.ts`.

## Tests

Unit: blank plan refused in the action and in `planOwnerApprovePlan`; the three reconcile outcomes. Postgres: each new 038 refusal leaves both rows unchanged; the existing 037 cases still pass against the real schema. Locally the pg test starts a throwaway `pgvector/pgvector:pg16` container and applies bootstrap plus the whole chain; in CI it connects to the service container through `MC_TEST_PG_URL`.

## Risks

- 038 must be applied to prod before the action relies on it; until then prod runs 037's looser checks (the action's own pre-checks still hold). Applied by the lead after reading it.
- Reconcile finds the one child the unique index allows and answers by its status (see C), not by its mere existence.
- The CI bootstrap stubs only what Supabase provides on hosted projects (roles, the realtime publication); the `vector` extension comes from the pgvector image. If a future migration needs `auth.uid()` or storage schemas, the bootstrap grows.
