# Paste .env: bulk credential import, sandbox first

Date: 2026-12-22. Status: pieces 1 to 4 built 2026-12-24. One branch, one commit per piece, PR-only. CodexQC before merge.

**Migration number:** 039 was taken by #92, so this one is 040 (`040_per_project_credentials.sql`). Read "039" below as 040.

## Goal

David pastes or picks a whole `.env` file in Mission Control, checks a masked preview, and saves every key to the encrypted vault, assigned to a project. It is built and used in a local sandbox with real keys, then everything moves to live MC in one verified step.

**Decision (David, 2026-12-22): MC is the master record for keys, not Vercel.** Each project can hold separate Development and Live values for the same key. Vercel keeps the working copies its apps run on. Log this in `decisions.md` during piece 1.

**Hard rule: no AI anywhere in this feature.** No model calls, no embeddings, no `vault_items` writes, no analytics. Same input, same output, every time.

**What "no cloud" means here.** The sandbox runs entirely on David's PC. Live MC is still a Vercel app with a Supabase database, so after launch the values travel over HTTPS to our own Vercel server to be encrypted, as single-key edits already do.

## What exists today (checked in code)

- `credentials` table: AES-256-GCM via `lib/crypto.ts`. `key_name` is globally `UNIQUE`; `is_mcp_accessible` defaults to `true`; `tier` is `global` or `project`.
- Four things depend on `key_name` being unique:
  1. `mc_get_credential` in `lib/mcp-tools.ts` (`.eq('key_name').single()`).
  2. The same tool in `mcp-server.mjs` (local stdio server).
  3. `supabase/functions/ebay-sold-comps/index.ts`, which loads two keys by name into a Map. A duplicate name could silently swap its key.
  4. `scripts/seed-vault.mjs`, which upserts with `on_conflict=key_name`.
- `mc_capture_credential` (both servers) inserts rows with `is_mcp_accessible: false`.
- **Next 16.2.6 logs Server Function calls in the dev terminal by default** (`logging.serverFunctions: true`). A server action carrying pasted values could print them.
- The repo has no `supabase/config.toml`. Another local Supabase stack (`jsg-auctions`) already runs on this PC, so default ports are likely taken.
- The repo's `.env.local` points at production. The sandbox must never load it.

## Invariants

Every piece is reviewed against these.

1. **Values never leave the path** browser memory -> server action -> `encrypt()` -> `credentials.value`. Never in logs, errors, URLs, browser storage, `vault_items`, test snapshots or script output. Parse errors give a line number only.
2. **Existing lookups return the same row before and after.** A caller that passes only `key_name` gets what it gets today, however many projects later hold that name.
3. **Imported keys are not agent-readable.** Set `is_mcp_accessible: false` explicitly. An update keeps the row's current setting.
4. **Nothing is overwritten silently.** Replacing a stored value needs a tick on that row.
5. **All or nothing.** An import, or a promotion, saves every selected row or none.
6. **The sandbox cannot reach production.** Only the promotion script knows about both, and only David runs it.
7. **Development and Live never stand in for each other.** If the requested one is missing, the lookup fails and says so.

## Piece 1: Per-project keys (migration 039 and lookups)

Migration, additive and idempotent:
- Add `is_default boolean not null default false` and `category text` (nullable). On first run only, set `is_default = true` on all existing rows. A re-run must not touch rows added later.
- Add `environment text` (nullable), CHECK in `development`, `live`, `both`. Null means "unlabeled". Existing rows stay unlabeled, because we do not know which they are; David labels them in the UI over time.
- Drop the global unique constraint on `key_name`. Add three partial unique indexes:
  - `(project_id, key_name, coalesce(environment, ''))` where `project_id is not null`
  - `(key_name, coalesce(environment, ''))` where `tier = 'global'`
  - `(key_name)` where `is_default`
- Drop the `authenticated_full_access` policies on `credentials` and `credential_access_log`. MC uses the service-role client for both; confirm there is no other reader first.

A deleted project leaves `tier='project', project_id=null`. The indexes allow that, so project deletion still works.

Lookup rule, identical in both MCP servers:
- New optional arguments: `project_id` and `environment` (`development` or `live`).
- Neither given: the `is_default` row. This is today's behavior. If there is no default, use the global rows.
- `project_id` given: that project's rows, else the global rows, else not found. Never fall through to another project's key.
- `environment` given without `project_id`: global rows only.
- Choosing within a set of rows:
  - `environment` given: the exact match, else `both`, else move to the next set. Never the opposite environment, and never an unlabeled row; if only those exist, the error says which.
  - `environment` absent: the row, if there is exactly one. If there are several, an error listing the environments available. Never guess.
- The response adds `environment`, so the caller can see what it received.
- The `is_mcp_accessible` check applies to the row chosen. If it is blocked, refuse; do not try another row.

Other callers:
- `mc_capture_credential`: accepts an optional `environment`. `is_default = true` only if no default exists for that name. If two captures race, the index rejects one; retry it once as non-default.
- `ebay-sold-comps`: add `is_default = true` to its query. Compare the repo copy with the deployed version before redeploying.
- `seed-vault.mjs`: PostgREST cannot target a partial index with `on_conflict=key_name`. Change it to look up the default row, then update or insert.
- Imports never set `is_default`. Global imports are found by the global fallback.

## Piece 2: Parser and categories (pure functions)

`lib/env-parse.ts`, usable in the browser, no dependencies. Returns entries `{ key, value, line, warnings[] }` and problem lines `{ line, reason }`.

Handles: comments, blank lines, `export `, single, double and backtick quotes, multi-line quoted values (private keys), `=` inside values, inline comments, CRLF, BOM. Quoting and escapes must match `@next/env`; test against it with made-up values.

Warnings:
- Duplicate key: last one wins, both line numbers shown.
- Empty value: skipped.
- Looks like a placeholder (`your-key-here`, `changeme`, `xxx`): unticked.
- Contains `$NAME`: stored exactly as written, not expanded.
- Wrong environment: a Stripe test key (`sk_test_`, `rk_test_`, `pk_test_`) being saved as Live, or a live one (`sk_live_`, `rk_live_`, `pk_live_`) as Development. Unticked. Checked in the browser once the environment is chosen.

`lib/env-categories.ts`: an ordered list of name patterns, first match wins. It takes the **name only**; its signature must not accept a value. Categories: Supabase, Stripe, AI models, Google, Vercel, GitHub, Email/SMS, Marketplaces, Database, App settings, Other. `NEXT_PUBLIC_*` keeps its service category and gets a "public" badge.

## Piece 3: Import screen

"Import .env" button on the vault page. Three steps:

1. **Load.** Choose a project or Global, choose Development, Live or Both (required, nothing preselected), then pick a file or paste. The file picker is listed first because it bypasses Windows clipboard history. Parsing happens in the browser.
2. **Check.** One row per key: tick, name, category dropdown, status (New / Already stored), warnings. Values show as dots only, with no partial reveal. Only key names go to the server for this step. "Already stored" means same project, name and environment; those rows start unticked. If only an unlabeled row or the other environment exists, the status is New with a note saying so. The unlabeled row is left alone.
3. **Save.** Only ticked rows are sent. The result reads "12 added, 2 updated, 1 unchanged". Clear the text, file and parsed values from state on save, cancel and leaving the page.

Server actions, both behind `requireOwner()`:
- `previewEnvImport({ project_id, environment, key_names })` returns status and suggested category.
- `saveEnvImport({ project_id, environment, rows })` revalidates everything: key format, max 200 rows, max 64 KB per value, no duplicates, project exists, category in the list. It compares ticked existing rows by decrypting on the server; identical values count as unchanged. It writes with a single upsert on `id`, so the save is atomic. A row that appeared since the preview fails the whole save with "refresh the preview". Errors name the key, never the value or raw database text.

Set `logging: { serverFunctions: false }` in `next.config.ts`.

The credentials list also needs a project label and filter, the category, and a colored Development / Live / Both / Unlabeled badge with a filter; otherwise ten rows all read `SUPABASE_SERVICE_ROLE_KEY`. The edit form can change the environment label. Reveal and edit already work by `id`. Log the import in `credential_access_log` as `ui-import`, names only.

**Adding one at a time stays.** The importer is an extra button; "+ New Item" remains, and every non-credential type works exactly as today. One fix for the Credential type: today it saves to `vault_items`, a different store from the one the importer, the credentials list and agent lookups use. Change it to save to `credentials`, through the same server-side validation as the importer. The form asks for key name, value, project or Global, environment, category (suggested) and optional notes. Agent access is off. If that key already exists for the same project and environment, say so and offer to replace it; never overwrite silently. Existing credential items in `vault_items` are not moved or deleted, and still open, reveal and edit as now.

**Remembered corrections.** The suggested category is: the one last saved for that key name, else the pattern list, else Other. This is a database lookup, not learning.

## Piece 4: Sandbox

A separate worktree at `C:\Users\david\Documents\mc-sandbox` with its own full local Supabase stack (login is needed) and its own env file.

- **Own stack:** committed `supabase/config.toml` with project id `mc-sandbox`, a port range that does not clash with `jsg-auctions`, and analytics and other unused services off. Prove the existing migration chain applies cleanly under the CLI.
- **Own encryption key:** generated by the setup script, written to the env file, never displayed. David backs it up. Losing it loses only sandbox data.
- **No outside keys:** no OpenAI, Anthropic, GitHub, Vercel or Telegram settings in the sandbox env.
- **Guard:** `MC_SANDBOX=1` makes the app refuse to start unless the Supabase URL is loopback, and shows a permanent "SANDBOX" banner.
- **PC-only:** local Supabase uses well-known default keys and Docker can publish ports to the whole network. Bind the stack and the app to `127.0.0.1`. If Docker Desktop ignores the binding, add a Windows Firewall block. Test from another device either way.
- **Production build:** run with `next build` and `next start`, not `next dev`, whenever real keys are used.
- **Project list:** copied from live MC as `id`, `name` and required non-secret fields only, keeping the same ids so rows land on the right project later. Copy no credentials down.
- **Data survives restarts.** Tests use a separate throwaway database, never this one. Document that `supabase db reset` and `supabase stop --no-backup` erase the sandbox.

Commands: `npm run sandbox:setup`, `sandbox:start`, `sandbox:stop`. Any step that reads or writes an env file is run by David.

Residual risk: anyone with access to David's Windows login can read the sandbox key and data. The original `.env.local` files on the same disk have the same exposure, so this adds little. Check that Windows device encryption is on.

## Piece 5: Promotion to live

`npm run sandbox:promote`, run by David only. Dry run by default; `--apply` writes. The two environments have different encryption keys, so rows are decrypted and re-encrypted in memory; copied ciphertext would be unreadable in live.

1. **Preflight.** Source is loopback; target is not. Migration 039 is live. Every sandbox project id exists in live. Both keys work: decrypt one existing row on each side, report pass or fail.
2. **Plan.** Match on project, key name and environment. Print names and counts: new, identical, different. "Different" is skipped unless David passes `--overwrite KEY@project:environment`.
3. **Backup.** Save affected live rows, still encrypted, to a file outside the repo. A tested `--restore <file>` puts updated rows back and removes the rows this run added, unless they have changed since.
4. **Write.** One atomic upsert on `id`. New rows keep their sandbox id; updated rows keep their live id, `is_default` and agent access. New rows land with `is_default=false` and agent access off.
5. **Verify.** Read back, decrypt, compare in memory, report "47 of 47 match". Any mismatch exits with an error and prints the restore command.

Running it twice is safe: the second run reports everything identical.

After David confirms live, `sandbox:destroy` removes the containers, volume and env file. It asks for a typed confirmation and is never automatic.

## Launch order

The order is what prevents breakage.

Corrected 2026-12-24: a merge to `main` deploys the MC app at once (`deploy-prod.yml`), and the new code needs the new columns. So the migration goes first.

1. CodexQC passes. Apply migration 040 to live. The old code keeps working because no duplicate names exist yet. Capture no new keys until step 2 is done.
2. Merge. This deploys the MC app.
3. Redeploy `ebay-sold-comps` (before any import into live: the old version could pick up a duplicate name), re-point the pinned `git-main` Vercel alias, restart local MCP servers.
4. Smoke test: one existing agent key lookup by name, one eBay comps call.
5. Promotion dry run, review, `--apply`.
6. Spot-check one key per project in the UI, then destroy the sandbox when ready.

**Rollback.** Before step 5, redeploy the previous version. After step 5, run `--restore` first: the old lookup fails for any name that has duplicates.

## Running MC as the master record

- **Change keys in MC first,** then copy them to Vercel. MC does not push to Vercel or detect differences in this version, so this is a habit, not a guarantee.
- **Loading Live values the first time:** Vercel does not show variables marked Sensitive after they are saved. Those must come from the original provider, or be replaced with a new key. David does this step.
- **The encryption key is now critical.** Losing `CREDENTIAL_ENCRYPTION_KEY` makes every stored key unreadable. Before promotion, David confirms a copy exists in a password manager, outside this PC, Vercel and Supabase.
- **The database needs a backup too.** Before promotion, confirm that live Supabase backups are on and how far back they go. If they are not, schedule an encrypted export first.

## How iterations work

- **A `.env` changes:** import the same file again. New keys show as New and stored ones start unticked; tick the ones that changed.
- **A category guess is wrong:** fix it in the preview. That name is remembered.
- **A new service or odd file format:** add one pattern or parser rule plus one test. All existing tests must still pass.
- **A feature change after launch:** branch, sandbox with fake keys, PR, live.

## Acceptance checks

- Parser matches `@next/env` on the fixture set. All fixtures are made-up values.
- Lookup tests run on both MCP servers: default, project, global fallback, blocked row, ambiguous name, and unchanged results for existing names after duplicates are added.
- Environment tests: asking for Live when only Development or unlabeled exists fails, and the reverse; `both` satisfies either; several rows with no environment given is an error, not a guess.
- "+ New Item" still saves every type. A single credential lands in `credentials` with the right project and environment, and existing `vault_items` credentials still reveal and edit.
- Migration applied twice, with a non-default row added in between, leaves that row alone.
- **Canary leak test:** import a unique fake value, including forced parse, validation and database failures. Then search app logs, container logs, browser storage, `vault_items` and `credential_access_log`. Zero hits.
- With one bad row in a batch, nothing is saved. Same for promotion.
- Non-owner calls to both actions are refused.
- With outside network blocked, import works in the sandbox.
- Full promotion rehearsal between two throwaway local stacks: dry run, apply, second run, restore.
- The app and stack are unreachable from another device on the network.

## Order of work and stop points

Pieces 1 to 5 in order. **Stop after piece 4** for David to try it with fake keys, then real ones. Piece 5 must pass its rehearsal before touching live.

Kill check: if pieces 1 to 4 drag past a few focused sessions, ship pieces 1 to 3 to live directly and drop the sandbox transfer. The importer is the value; the sandbox is insurance.

## Not included

- Pushing keys out to Vercel, Supabase or project folders, or checking them for differences. This is the natural next version now that MC is the master record.
- Environments beyond Development and Live (Vercel Preview uses Development values).
- Key rotation, bulk agent access, or a chat interface.
