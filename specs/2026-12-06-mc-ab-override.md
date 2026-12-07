# Advisory Board: override, steadier verdicts, failure alerts

Date: 2026-12-06. Source: `specs/2026-12-02-step3-cloud-report.md` friction items 1, 2 and 13. One PR, one commit per item. No migration.

## Goal

1. The owner can overrule a KILL (or an unreadable board reply) with one button, and it is recorded who and when.
2. The board gives steadier answers, and a reply we cannot read is never quietly treated as KEEP.
3. Model-call failures in Mission Control are recorded and summarised in the daily Telegram digest, best effort (see Item 13 for what it can miss).

## What exists today (checked)

- Two board paths write `brain_dumps.ab_verdict` / `ab_reasoning`: the `runAdvisoryBoard` server action (via `routeTask`, tier 1 = Haiku 4.5) and `/api/advisory-board` (the chat, calls Sonnet 4.6 directly).
- `ab_verdict` has a database CHECK: `keep`, `kill`, `pending`. A new value needs a migration, so we do not add one.
- The verdict gates one thing in the UI: the "Approve -> Generate Spec" button shows only on KEEP (`DumpCard`). `generateSpec` itself does not check the verdict. The verdict also appears in the spec prompt, the suggestions prompt and the graph label.
- An unparsable reply defaults to KEEP in both paths. That is the bug under item 2.

## Item 1: Override to Keep

Storage uses existing columns only. The board's `ab_verdict` and the reasoning text are never overwritten. The override is one trailing line appended to `ab_reasoning`: `[OVERRIDE -> KEEP by owner at <ISO time>]`. A re-run of the board replaces the reasoning, so a re-run clears the override on purpose (the override belonged to the old verdict).

Invariants:
- One shared function, `effectiveVerdict` (`lib/ab-verdict.ts`), decides what a card counts as. Every reader uses it: the Generate Spec button, the card label, the graph label, and the verdict text passed into the spec and suggestions prompts.
- An override only applies to a KILL or a "board unclear" result. It is refused for KEEP, an unrun dump, or one already overridden.
- Owner-only (`isOwner()`), compare-and-set on `brain_dumps.updated_at` (the 001 trigger bumps it), and one `mcp_audit_log` row via `recordOwnerAudit` (ok or refused). The audit row is best effort and written after, separately from, the update, so a failed audit write can leave a saved override without a row. The override action, board run and spec generator take the project from the dump row and refuse a caller whose project id differs (a global dump with no project keeps working, and also revalidates the inbox). Only a KILL or unclear result counts as overridden: the marker text on a plain KEEP is ignored.
- Model text cannot fake an override: any `[OVERRIDE` in board output is neutralised before it is stored.
- The card shows both: the original verdict and reasoning stay visible, with the override line beside them.

Not covered: `generateSpec` still does not refuse a KILL on the server (it never did). The button is the gate, as before. Adding a server gate is a separate decision.

## Item 2: steadier verdicts

- Temperature is not available. Our SDK (1.14) has no `temperature` parameter, and the API rejects sampling parameters from 2026-10-21 on every model (per the Claude API reference). So we do not send it, and the first version of this change that did was withdrawn.
- Instead `runAdvisoryBoard` runs the board twice on the same text. Two readable runs that agree keep their verdict. A split, or either run unreadable, is stored as "board unclear" with both reasonings, and the override is available. Cost: two Haiku calls instead of one. Claim: this stops a coin-flip verdict from being treated as a decision; it does not make the board deterministic, and two agreeing runs can still both be wrong.
- Not covered: the chat path (`/api/advisory-board`) is a multi-turn conversation and runs once. Only an explicit KEEP or KILL at the start of the "Agreed Recommendation" line (same line as the heading) counts; anything else ("Defer...", "Conditional...", an empty heading, a decision word on a later line) is unclear. This replaces the old "contains kill" rule, so "conditional" wording is now unclear rather than KEEP. Only the owner's chat can change the stored decision, and the write is a compare-and-set on the `updated_at` read before the model call: a decision saved meanwhile (an override) is never overwritten. The chat reply is still returned, with `verdict_status` saved / skipped / changed / not_saved. A board run that finds the card changed, or whose save fails, returns an error instead of showing a verdict that was not committed. A chat follow-up never clears an owner override (only a `runAdvisoryBoard` re-run does), and an unclear chat reply never overwrites an existing readable keep/kill.
- An unreadable reply (bad JSON, a verdict that is neither keep nor kill) is stored as `ab_verdict = 'pending'` with reasoning starting `BOARD UNCLEAR:`, shown as "Board unclear" with the override button. It is never stored as KEEP.

## Item 13: model-call failures reach the digest

Covered, exactly: (1) every failed provider attempt inside `routeTask` (inbox classify and summary, orchestrate, Advisory Board, spec generator, suggestions, project chat, plan drafter, Codex QC, `/api/route-task`, `classify`), recorded against the model that actually failed. If the call ended in a throw the rows are `model_call_failed`; if another model answered (fallback, escalation, or the other tier-3 model) they are `model_fallback_used`, shown in the digest as "failed, but another model answered". (2) The Advisory Board chat call in `/api/advisory-board`. A caller-initiated abort (its own `AbortSignal`) is not recorded on either path.

Not covered: the cloud builder's own Anthropic client, the dispatcher and local agents, Hermes, anything outside Mission Control. If both board runs fail in one click, two rows are written. A failure while writing the record is swallowed (best effort), so a broken database can still hide a failure.

What is stored: the model, an error category (auth, rate_limit, timeout, http_4xx, http_5xx, unknown), and the call purpose. The raw provider error text is not stored and is not sent to Telegram.

Mechanism: one `mcp_audit_log` row per failed attempt (actor `system`). The daily digest reads the last 24 hours with two separate queries (failed, and rescued) so neither can crowd the other out, with exact counts. It is best effort over a rolling 24-hour window: a gap of more than 24 hours between cron runs can skip rows, and the digest runs once a day, so there is no delivery-time promise. The counts are exact; the per-model breakdown is a sample of the latest 200 rows, so a busy day can under-report older models. Failures that never reach `routeTask` or the board chat call, and audit writes that themselves fail, are not recorded. If the audit read fails, the digest sends "Could not check model failures" instead of staying silent. The section is trimmed so the whole message stays under Telegram's 4096-character limit.

## Owner gate for dashboard pages

The owner boundary is in `proxy.ts`, which runs on every page request: a signed-in user who is not `MC_OWNER_USER_ID` is signed out server-side (the cleared auth cookies are written on the response) and redirected to `/login?error=not_owner`, and never sees a protected page. If that sign-out throws, they get a plain 404 instead. When the owner id is not configured every protected path returns a plain 404 with a `console.error` and nobody is signed out, so a config mistake cannot lock the owner out. A layout check was tried and dropped: Next renders layouts and pages in parallel, client navigation does not re-run a shared layout, and a crafted RSC request can skip it, so it is not a boundary. Public paths (`/login`, `/oauth`, `/.well-known`, `/api`) are unchanged. Server actions are not covered by the proxy page check in the same way; each one checks `isOwner()` itself. `/api/classify`, `/api/kill-criteria` and `/api/route-task` also check the owner on the session path (403 `Owner only`); a request carrying a full-scope Bearer key is decided by the key alone, as before.

## Known limits

- The owner-override marker is plain text in `ab_reasoning` and is recognised regardless of who wrote it. Prod had 0 such markers at ship (2026-12-07). Structured provenance (a column or table) is deferred.
- The chat route reports `kept_override` and `kept_unclear` when a reply does not change the card, and `changed` when the card moved during the call.

## Tests

- Override: flips the effective verdict to KEEP everywhere, original verdict and reasoning kept; refused for non-owner, stale version, KEEP, already overridden.
- Unreadable reply gives unclear, not KEEP (action and chat route); model-forged override line is neutralised.
- The board runs twice; a disagreement or unreadable run is unclear.
- A thrown model call writes a failure row; an aborted one does not; the digest includes it and is silent with none.
