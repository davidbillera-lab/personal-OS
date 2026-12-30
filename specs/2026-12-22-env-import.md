# Paste .env: bulk credential import, sandbox first

Date: 2026-12-22. Status: pieces 1 to 4 built 2026-12-24. One branch, one commit per piece, PR-only. CodexQC before merge.

**Migration numbers:** 039 was taken by #92. Piece 1 is three files: `040_per_project_credentials.sql` (columns, per-project indexes, policies), `041_save_credentials.sql` (versioned all-or-nothing saves, default move, audit columns) and `042_allow_duplicate_key_names.sql` (drops the one-row-per-name rule). Read "039" below as these. 042 goes last (see Launch order).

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
  4. `scripts/seed-vault.mjs`, which upserts with `on_conflict=key_name`. (This branch removes it: a run-once loader that the import screen replaces.)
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

## Piece 1: Per-project keys (migrations 040 to 042 and lookups)

Migrations, idempotent. 040 and 041 are additive; only 042 removes a rule:
- Add `is_default boolean not null default false` and `category text` (nullable). On first run only, set `is_default = true` on all existing rows. A re-run must not touch rows added later.
- Add `environment text` (nullable), CHECK in `development`, `live`, `both`. Null means "unlabeled". Existing rows stay unlabeled, because we do not know which they are; David labels them in the UI over time.
- 040 adds three partial unique indexes; 042, applied last, drops the global unique constraint on `key_name`:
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
- `mc_capture_credential`: accepts an optional `environment`. `is_default = true` only if nothing answers that name yet (no default and no global row). The database makes that choice and the insert in one step (`capture_credential`, 041), one capture, save or Make default of a name at a time. The two eBay names (`EBAY_COMPS_SERVICE_TOKEN`, `APIFY_API_TOKEN`) never become default by capture: the owner chooses with Make default. The answer carries a note when a request by name only now gets another row or none, and a capture that got no answer from the database says it might have been stored.
- eBay default rule (040, a trigger on `credentials`): a row **added or renamed** into either eBay name is stored as not the default, whatever code writes it, including old code that leaves `is_default` out. Only Make default changes that. Existing defaults are kept.
- `ebay-sold-comps`: add `is_default = true` to its query, and answer `GET` with the name of its credential reader (`docs/shared-services/ebay-sold-comps.md`). Compare the repo copy with the deployed version before redeploying.
- `seed-vault.mjs`: removed. It was a run-once loader; the import screen replaces it.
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
- `saveEnvImport({ project_id, environment, rows })` revalidates everything: key format, max 200 rows, max 64 KB per value, no duplicates, project exists, category in the list. It compares ticked existing rows by decrypting on the server; identical values count as unchanged. It writes through `save_credentials` (041), one transaction in which a replacement applies only to the stored version the preview showed. A row that changed, vanished or appeared since the preview fails the whole save. Errors name the key, never the value or raw database text.

Set `logging: { serverFunctions: false }` in `next.config.ts`.

The credentials list also needs a project label and filter, the category, and a colored Development / Live / Both / Unlabeled badge with a filter; otherwise ten rows all read `SUPABASE_SERVICE_ROLE_KEY`. The edit form can change the environment label. Reveal and edit work by `id` and the version on screen: a row that changed since the list was loaded is refused until the page is reloaded. Log the import in `credential_access_log` as `ui-import`, names only.

**Adding one at a time stays.** The importer is an extra button; "+ New Item" remains, and every non-credential type works exactly as today. One fix for the Credential type: today it saves to `vault_items`, a different store from the one the importer, the credentials list and agent lookups use. Change it to save to `credentials`, through the same server-side validation as the importer. The form asks for key name, value, project or Global, environment, category (suggested) and optional notes. Agent access is off. If that key already exists for the same project and environment, say so and offer to replace it; never overwrite silently. Existing credential items in `vault_items` are not moved or deleted, and still open, reveal and edit as now.

**Remembered corrections.** The suggested category is: the one last saved for that key name, else the pattern list, else Other. This is a database lookup, not learning.

## Piece 4: Sandbox

A separate worktree at `C:\Users\david\Documents\mc-sandbox` with its own full local Supabase stack (login is needed) and its own env file.

- **Own stack:** committed `sandbox/config.toml` (project id `mc-sandbox-local-stack`, never a folder name), which `scripts/sandbox.mjs` copies with the migrations into the gitignored `sandbox/work/` and passes to the CLI with `--workdir`. There is no `supabase/config.toml`, so ordinary `supabase` commands in a checkout do not reach the sandbox. Ports 44320-44339, analytics and other unused services off.
- **Own encryption key:** generated by the setup script, written to the env file, never displayed. David backs it up. Losing it loses only sandbox data.
- **No outside keys:** no OpenAI, Anthropic, GitHub, Vercel or Telegram settings in the sandbox env.
- **Guard:** `MC_SANDBOX=1` makes the app refuse to start unless the Supabase URL is loopback, and shows a permanent "SANDBOX" banner.
- **PC-only:** local Supabase ships well-known default keys (setup gives each sandbox its own and takes everything away from the `anon` role, see "Web pages on this PC" in the runbook) and Docker can publish ports to the whole network. Bind the stack and the app to `127.0.0.1`. If Docker Desktop ignores the binding, add a Windows Firewall block. Test from another device either way.
- **Production build:** run with `next build` and `next start`, not `next dev`, whenever real keys are used.
- **Project list:** made from live MC with a read-only query (see the runbook): `id`, `name`, `slug`, `tier`, `protected`, `stage`, keeping the same ids so rows land on the right project later. Copy no credentials down. Re-running setup keeps projects that are not in the list unless `--remove-missing` is confirmed.
- **Data survives restarts.** Tests use a separate throwaway database, never this one. Document that `supabase db reset` and `supabase stop --no-backup` erase the sandbox.

- **One way to start it:** with the sandbox env file present, `npm run dev`, `npm start` and `npm run build` refuse; only `sandbox:start` sets the marker `next.config.ts` asks for. `start` also refuses to create a database: after a rename or an erase, `setup` does that.

Commands: `npm run sandbox:setup`, `sandbox:start`, `sandbox:stop`. Any step that reads or writes an env file is run by David. `setup` and `start` refuse an encryption key that cannot read what the sandbox already holds; all three refuse a Docker engine that is not on this PC.

Residual risk: anyone with access to David's Windows login can read the sandbox key and data. The original `.env.local` files on the same disk have the same exposure, so this adds little. Check that Windows device encryption is on.

## Piece 5: Promotion to live

**Not built yet.** `npm run sandbox:promote`, run by David only. Dry run by default; `--apply` writes. The two environments have different encryption keys, so rows are decrypted and re-encrypted in memory; copied ciphertext would be unreadable in live.

1. **Preflight.** Source is loopback; target is not. Migrations 040 to 042 are live. Every sandbox project id exists in live. Both keys work: decrypt one existing row on each side, report pass or fail.
2. **Plan.** Match on project, key name and environment. Print names and counts: new, identical, different. "Different" is skipped unless David passes `--overwrite KEY@project:environment`.
3. **Backup.** Save affected live rows, still encrypted, to a file outside the repo. A tested `--restore <file>` puts updated rows back and removes the rows this run added, unless they have changed since.
4. **Write.** One atomic upsert on `id`. New rows keep their sandbox id; updated rows keep their live id, `is_default` and agent access. New rows land with `is_default=false` and agent access off.
5. **Verify.** Read back, decrypt, compare in memory, report "47 of 47 match". Any mismatch exits with an error and prints the restore command.

Running it twice is safe: the second run reports everything identical.

After David confirms live, `sandbox:destroy` (not built yet either) removes the containers, volume and env file. It asks for a typed confirmation and is never automatic.

## Launch order

The order is what prevents breakage: until 042 runs, the database itself refuses a second row with the same name, so no writer (import, single add, MCP capture) can confuse code that still looks keys up by name alone.

### Applying a migration

Apply 040, 041 and 042 in the live project's SQL editor, one file at a time. Replace anything in `<angle brackets>`, brackets included. **Check the target before every paste:** the project ref in the SQL editor's address (`supabase.com/dashboard/project/<ref>/sql/...`) must equal `<live ref>`. From the reviewed branch checkout, copy the file, paste it into the editor and run it. Do not use `supabase db push`: it would apply 042 early.

```powershell
Set-Location C:\Users\david\Documents\personal-os-worktrees\env-import
```

```powershell
Get-Content -Raw -Encoding UTF8 supabase\migrations\040_per_project_credentials.sql | Set-Clipboard
```

```powershell
Get-Content -Raw -Encoding UTF8 supabase\migrations\041_save_credentials.sql | Set-Clipboard
```

042 only at step 6:

```powershell
Get-Content -Raw -Encoding UTF8 supabase\migrations\042_allow_duplicate_key_names.sql | Set-Clipboard
```

Then check it worked with the preflight below (names only): after 040 and 041, three `column` rows, four `function` rows and one `trigger` row; after 042, no `name rule` row.

### Migration history

The SQL editor does not record that a migration ran (checked on a local stack). Before step 1, see how live records them (read-only):

```sql
SELECT version, name FROM supabase_migrations.schema_migrations ORDER BY version DESC LIMIT 15;
```

| Answer | After applying 040 and 041, and again after 042 |
|---|---|
| Recent versions are file numbers (`038`, `039`) | Record them with the commands below. |
| Versions are timestamps (14 digits), as `decisions.md` (2026-09-05) says live has for older ones | Use the same commands: they record under the file numbers, beside the timestamps. `supabase migration list` will show the two styles as unmatched; leave the older rows alone. |
| The table does not exist | Live keeps no history. Record nothing. |

`migration repair` has only been tried on a local stack. Run these from the top of the reviewed branch checkout (the CLI takes each name from `supabase/migrations/`, and `main` has no 040 to 042 before the merge; it may ask for the database password). After step 1:

```powershell
Set-Location C:\Users\david\Documents\personal-os-worktrees\env-import
```

```powershell
supabase migration repair --status applied 040 041 --linked --project-ref <live ref>
```

After step 6, and only once 042 has really been applied:

```powershell
supabase migration repair --status applied 042 --linked --project-ref <live ref>
```

To see whether it worked, run the select above again: it should now list them. If the command fails or they are missing, stop and ask; nothing else depends on this record. A failed history step does **not** mean the SQL failed: the SQL already ran in the editor, and the preflight shows what is there. Do not undo it.

### Preflight (read-only, run before step 1 and again before step 6)

It reads names only, never values. Paste it into the SQL editor.

```sql
SELECT 'name rule' AS what, i.indexrelid::regclass::text AS detail
FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
WHERE i.indrelid = 'public.credentials'::regclass AND i.indisunique AND NOT i.indisprimary
  AND i.indnkeyatts = 1 AND i.indpred IS NULL AND a.attname = 'key_name'
UNION ALL SELECT 'stored twice', key_name::text FROM public.credentials GROUP BY key_name HAVING count(*) > 1
UNION ALL SELECT 'column', column_name::text FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'credentials' AND column_name IN ('is_default', 'category', 'environment')
UNION ALL SELECT 'function', proname::text FROM pg_proc
  WHERE pronamespace = 'public'::regnamespace AND proname IN ('save_credentials', 'make_default_credential', 'latest_credential_categories', 'capture_credential')
UNION ALL SELECT 'trigger', tgname::text FROM pg_trigger
  WHERE tgrelid = 'public.credentials'::regclass AND tgname = 'credentials_ebay_not_default' AND tgenabled <> 'D'
ORDER BY 1, 2;
```

Before step 1:

| Answer | Do |
|---|---|
| One or more `name rule` rows, no `stored twice`, no `column`, `function` or `trigger` rows | Expected. Go on. |
| No `name rule` row, no `stored twice` | Live does not have the rule the order relies on. Add it, run the preflight again, then go on: `CREATE UNIQUE INDEX credentials_key_name_key ON public.credentials (key_name);` (042 removes it later.) |
| Any `stored twice` row | Stop. Decide which copy of each name is the right one before applying anything. |
| `name rule` row(s) and some or all `column` / `function` rows, no `stored twice` | 040 or 041 was applied before. Apply both again (safe to repeat) and go on. |

Before step 6 (the preflight cannot see the eBay function, so run `npm run deploy:ebay-comps -- <live ref> --check` as well; apply 042 only if it passes):

| Answer | Do |
|---|---|
| A `name rule` row, no `stored twice`, three `column`, four `function` and one `trigger` row | Expected. Apply 042 once `--check` has passed. |
| Fewer than three `column`, four `function` or one `trigger` row | Do not apply 042. Apply 040 and 041 again, then repeat the preflight. |
| Any `stored twice` row | Stop: something removed the rule early. Make sure every reader in steps 2 to 4 runs the new code before anything else. |
| No `name rule` row, everything else as expected | 042 has already run. Check the smoke test (step 5) passed; nothing to apply. |

### Steps

The eBay function goes first, before the merge. The old one takes the only row of a name, default or not, so it must be gone before new code can store an eBay row that the owner did not choose. The new one works with the old app, and its request and response are unchanged for FlipRadar.

**Release record.** Fill it in as you go, in a note outside the checkout (editing this file mid-launch fails step 2's clean check), then paste it here and commit after the launch. No keys or values.

| Item | Value |
|---|---|
| Merged commit | |
| Live ref | |
| eBay backup folder (the dated folder name under `mc-ebay-backups`, from the first cutover) | |
| Old app URL | |
| New app URL | |
| Readers checked (alias, each MCP checkout, eBay function, CodexQC skill) | |

**Looking up one item without the cache.** The eBay function saves each search for 7 days (same words, ignoring capitals and extra spaces) and answers repeats from that, without using the Apify key. So pick something nobody has searched for: an unusual, specific item with its model number. Then run this in the SQL editor:

```sql
SELECT query_norm, scraped_at FROM public.ebay_sold_comps
WHERE data_source = 'ebay_sold_apify_v2' AND query_norm ILIKE '%<model number>%'
ORDER BY scraped_at DESC LIMIT 3;
```

A row for your search, dated after your lookup, means eBay was asked just now. No such row does not show that the key failed (the answer may have come from the cache, found no sales or not been saved): try another item. Only such a row counts.

1. CodexQC passes. Push the branch and open the PR (if it says one already exists, go on). Push again after any later commit.

   ```powershell
   Set-Location C:\Users\david\Documents\personal-os-worktrees\env-import
   ```

   ```powershell
   git push -u origin feat/env-import
   ```

   ```powershell
   gh pr create --base main --head feat/env-import --fill
   ```

   Run the preflight. Apply 040, then 041, to live (Applying a migration), and record them (Migration history). The old code keeps working, and keys it adds in this window still become the name's default (040's column default), so lookups keep finding them. **Except the two eBay names:** 040's trigger stores them as not the default. So from here, change an eBay key by editing its existing row; do not delete it and add it again (the old app has no Make default). If that happens after step 2 and before step 3, comps stop: finish step 3 and press Make default on the new row.
2. Deploy the new eBay function **before the merge**, from the reviewed branch checkout: the exact commit that will be merged.
   - Check the commit. `git status` must print nothing, and the last two commands the same id:

     ```powershell
     Set-Location C:\Users\david\Documents\personal-os-worktrees\env-import
     ```

     ```powershell
     git status --porcelain
     ```

     ```powershell
     git rev-parse HEAD
     ```

     ```powershell
     gh pr view --json headRefOid --jq .headRefOid
     ```

   - Check that both eBay names have a default row (SQL editor, names only). **Not two rows: do not deploy** until both have one: choose the row with the two SQL statements under Rollback ("choose the new row by hand"). A name with no row at all has to be added first.

     ```sql
     SELECT key_name FROM public.credentials
     WHERE is_default AND key_name IN ('EBAY_COMPS_SERVICE_TOKEN', 'APIFY_API_TOKEN') ORDER BY key_name;
     ```

   - **Compare the deployed eBay function with one named version** (same window; it only downloads). Each run saves into a new dated folder under `mc-ebay-backups` in your user folder. **Never delete those**: the first one is the only copy of the old live function. **Write that folder's name in the release record**; rollback uses exactly it. Every file the function ships must match `$base`: for the first cutover `69ec09d` (`main` as it was before this change). Only when repeating this step after a deploy, set `$base` to the commit that was last deployed.

     ```powershell
     $base = "69ec09d"
     ```

     ```powershell
     $t = Join-Path $HOME ("mc-ebay-backups\" + (Get-Date -Format "yyyy-MM-dd_HHmmss")); New-Item -ItemType Directory -Force "$t\supabase" | Out-Null; Split-Path $t -Leaf
     ```

     ```powershell
     supabase functions download ebay-sold-comps --project-ref <live ref> --use-api --workdir $t
     ```

     ```powershell
     git fetch origin
     ```

     ```powershell
     $dir = "supabase/functions/ebay-sold-comps"
     $names = @("index.ts", "comparable.ts") + @(Get-ChildItem "$t\$dir" -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName.Substring("$t\$dir\".Length).Replace('\', '/') }) | Sort-Object -Unique
     if (-not (Test-Path "$t\$dir\index.ts")) { "NOTHING DOWNLOADED: do not deploy" }
     $bad = @($names | Where-Object { if (-not (Test-Path "$t\$dir\$_")) { return $true }; git diff --quiet --ignore-space-at-eol "${base}:$dir/$_" (git hash-object -w "$t\$dir\$_") 2>$null; $LASTEXITCODE -ne 0 })
     if ($bad) { "$base differs: $($bad -join ', ')" } else { "$base MATCHES" }
     ```

     `MATCHES`: carry on. `differs`, even if the live copy matches some other commit: the live function is not what this launch expects (a later change, a dashboard edit, or a deploy from an uncommitted checkout). **Do not deploy yet**, or it is overwritten. See what changed with `git diff --ignore-space-at-eol "${base}:$dir/index.ts" (git hash-object -w "$t\$dir\index.ts")` (same for any other file named). Then either bring the change in through review (into this branch before the merge, into `main` after it) and repeat this step, or write down that it is dropped (what, and why, in `decisions.md`) and carry on: that note is the pass for the files it names. A failed download is not a match.
   - Deploy (needs `supabase login`). The script refuses source whose credential query does not filter on the default row, runs `supabase functions deploy ebay-sold-comps --no-verify-jwt` (JWT checking stays off as today; the function checks its own token), then waits until the endpoint reports the default-row-only reader on `GET`. The old function answers 405, so it cannot pass. The script reads no key.

     ```powershell
     npm run deploy:ebay-comps -- <live ref>
     ```

   - Make one real comps call: have FlipRadar look up one item that is not in the cache (above). It must return results and pass the cache check. FlipRadar sends the token itself; never type it. If it fails, see Rollback, "Before the merge".
3. Note the app's current production deployment, merge exactly that commit (this deploys the MC app), then note the new one (Rollback needs both). `<old app url>` is the newest production URL that is Ready in the first list. Right after the merge the new build is not Ready yet, and the newest Ready one is still the old app: run the second `vercel ls` until the **top** production row is Ready **and** its URL differs from `<old app url>`, and only then write it down as `<new app url>`. If the top row shows Error, stop and ask.

   ```powershell
   Set-Location C:\Users\david\Documents\personal-os
   ```

   ```powershell
   vercel ls --environment production
   ```

   ```powershell
   Set-Location C:\Users\david\Documents\personal-os-worktrees\env-import
   ```

   ```powershell
   gh pr merge feat/env-import --merge --match-head-commit (git rev-parse HEAD)
   ```

   ```powershell
   Set-Location C:\Users\david\Documents\personal-os
   ```

   ```powershell
   vercel ls --environment production
   ```

   Then see whether `main` has a different eBay function from the one deployed:

   ```powershell
   git fetch origin
   ```

   ```powershell
   git diff --stat feat/env-import origin/main -- supabase/functions/ebay-sold-comps
   ```

   Nothing printed: go on. Otherwise repeat step 2 from the main folder, after these two commands. Skip "Check the commit" (there is no open PR now), and if the comps call fails, fix forward. If either command refuses (uncommitted changes, or the branch has diverged), stop and ask: do not deploy from a folder that is not up to date.

   ```powershell
   git switch main
   ```

   ```powershell
   git pull
   ```

4. Move the other readers (Who reads stored keys):
   - Re-point the pinned alias:

     ```powershell
     Set-Location C:\Users\david\Documents\personal-os
     ```

     ```powershell
     vercel alias set <new app url> personal-os-git-main-jsg1.vercel.app
     ```

   - On every machine and agent that runs `mcp-server.mjs`: update that checkout, **then** restart it (`npm ci` only if `package-lock.json` changed). A restart without the pull keeps running the old code. If `git switch main` or `git pull` refuses, stop and ask, and leave that reader as it is.

     ```powershell
     Set-Location "<checkout folder>"
     ```

     ```powershell
     git switch main
     ```

     ```powershell
     git pull
     ```

     ```powershell
     npm ci
     ```

   - The CodexQC skill: see the table.
5. Smoke test. Each check must fail on the old code, not just work:
   - In the app, add a **Global** key `SMOKE_TEST` with the value `made-up-value`, environment Development. Edit it, tick "Agents can read this key", save, and reveal it.
   - `mc_get_credential` for `SMOKE_TEST`, through the alias and again through each local MCP server. Never use a real key here: the answer puts the value in the agent's transcript. The answer must contain an `environment` field. Old code answers without it: that reader is still old. Delete `SMOKE_TEST` when every reader has passed.
   - This passes, and one eBay comps call for an item not in the cache (above) returns results:

     ```powershell
     Set-Location C:\Users\david\Documents\personal-os-worktrees\env-import
     ```

     ```powershell
     npm run deploy:ebay-comps -- <live ref> --check
     ```

     The call alone proves nothing: the old function answers it too while names are unique.
6. Only when all of step 5 passed: run the preflight and `--check` again, then apply 042 and record it (Migration history).
7. Then imports into live (promotion, once built, or the import screen).

### Who reads stored keys

| Reader | Moves at | Note |
|---|---|---|
| MC app (vault page, `/api/mcp`) | step 3 | |
| Pinned alias `personal-os-git-main-jsg1.vercel.app` | step 4 | Stays on one deployment until re-pointed. |
| Each checkout running `mcp-server.mjs` | step 4 | Pull, then restart. |
| `ebay-sold-comps` function | step 2 | Reads the default rows of its two names only. |
| CodexQC skill (`~/.claude/skills/CodexQC/codex-qc.mjs`, outside this repo) | before step 6 | Looks up `OPENAI_API_KEY` over REST, by key name and then by name, takes the first row, and uses it only if it is stored as plain text. Before 042, either add `is_default=eq.true` to both lookups or declare its vault lookup unused (it then takes the key from its env sources). |

For every name other than the two eBay ones, old MCP or app code asking by name alone (not yet moved, or rolled back) gets the only stored row, default or not; the row's agent-access switch still applies.

**After 042, fix forward.** Old code looks keys up by name alone and would fail or pick the wrong row once a name is stored twice.

### Rollback

**Before the merge**, the old eBay function may go back, as long as the only rows are ones the old code made (no new app or MCP server has written to live). Run the two-row query from step 2 first: not two rows, do not roll back. Then deploy the backup folder named in the release record, which is what was live (not tried against live):

```powershell
Set-Location C:\Users\david\Documents\personal-os-worktrees\env-import
```

```powershell
$old = Join-Path $HOME "mc-ebay-backups\<eBay backup folder>"
```

```powershell
if (Test-Path "$old\supabase\functions\ebay-sold-comps\index.ts") { supabase functions deploy ebay-sold-comps --no-verify-jwt --use-api --project-ref <live ref> --workdir $old } else { "That folder has no download: stop and ask." }
```

**After the merge, the old eBay function is never put back.** Fix forward, and deploy from the main folder, brought up to date first. If `git switch main` or `git pull` refuses (uncommitted changes, or the branch has diverged), stop and ask: an old folder would deploy old code and still say it passed.

```powershell
Set-Location C:\Users\david\Documents\personal-os
```

```powershell
git switch main
```

```powershell
git pull
```

```powershell
npm run deploy:ebay-comps -- <live ref>
```

**An app or MCP rollback keeps the new eBay function**, which works with the old app because 040 stays. Its trigger stays too: an eBay key that old code adds or renames is not the default, and the old app has no Make default. So change an eBay key by editing its existing row. If one was deleted and added again, choose the new row by hand in the SQL editor (names and ids only):

```sql
SELECT id, key_name, project_id, created_at, is_default FROM public.credentials
WHERE key_name IN ('EBAY_COMPS_SERVICE_TOKEN', 'APIFY_API_TOKEN') ORDER BY key_name, created_at;
```

```sql
UPDATE public.credentials SET is_default = true WHERE id = '<row id>';
```

The database refuses if that name already has a default. Before 042 nothing else is needed. After 042, first put the one-row-per-name rule back. The database refuses if any name is stored twice (then fix forward), and otherwise keeps old code safe from new duplicates:

```sql
BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS credentials_key_name_key ON public.credentials (key_name);
ALTER TABLE public.credentials ALTER COLUMN is_default SET DEFAULT true; -- for rows old code adds, as in 040
COMMIT;
```

If 042 was recorded, un-record it:

```powershell
Set-Location C:\Users\david\Documents\personal-os-worktrees\env-import
```

```powershell
supabase migration repair --status reverted 042 --linked --project-ref <live ref>
```

Then roll back the reader that is broken. **Do not `git revert` the merge**: that also takes the deploy script and migrations 040 to 042 off `main`. The `vercel` commands below are not tried.

App (Vercel then stops putting new pushes live until you promote; on the Hobby plan it can only go back one deployment):

```powershell
Set-Location C:\Users\david\Documents\personal-os
```

```powershell
vercel rollback <old app url>
```

```powershell
vercel alias set <old app url> personal-os-git-main-jsg1.vercel.app
```

Each `mcp-server.mjs` checkout, then restart it:

```powershell
Set-Location "<checkout folder>"
```

```powershell
git switch --detach 69ec09d
```

If that checkout is the main folder, the eBay deploy script (`npm run deploy:ebay-comps`) is missing there until "Forward again": `69ec09d` is from before it existed. To deploy the eBay function meanwhile, bring that folder forward first, then repeat the rollback.

**Forward again** (do not repeat the merge). App:

```powershell
Set-Location C:\Users\david\Documents\personal-os
```

```powershell
vercel promote <new app url>
```

```powershell
vercel alias set <new app url> personal-os-git-main-jsg1.vercel.app
```

If a fix was merged since, use its deployment URL instead, once its row is Ready. Each MCP checkout, then restart it (if either command refuses, stop and ask):

```powershell
Set-Location "<checkout folder>"
```

```powershell
git switch main
```

```powershell
git pull
```

Then steps 5 and 6. If the database refused the rule, this lists the names (names only):

```sql
SELECT key_name FROM public.credentials GROUP BY key_name HAVING count(*) > 1;
```

(Promotion, once built, has its own `--restore`, which removes the rows it added.)

## Running MC as the master record

- **Change keys in MC first,** then copy them to Vercel. MC does not push to Vercel or detect differences in this version, so this is a habit, not a guarantee.
- **The eBay function picks up changes within 5 minutes,** with no redeploy: a replaced key, a moved default, or a default that was missing. Until then an instance that had already loaded keeps using the old values, including **still accepting the old service token** (and refusing the new one). If a token leaked, redeploy it rather than wait, with the commands under Rollback, "After the merge" (they update the main folder first).
- **Loading Live values the first time:** Vercel does not show variables marked Sensitive after they are saved. Those must come from the original provider, or be replaced with a new key. David does this step.
- **The encryption key is now critical.** Losing `CREDENTIAL_ENCRYPTION_KEY` makes every stored key unreadable. Before promotion, David confirms a copy exists in a password manager, outside this PC, Vercel and Supabase.
- **The database needs a backup too.** Before promotion, confirm that live Supabase backups are on and how far back they go. If they are not, schedule an encrypted export first.

### Old credential records in `vault_items`

Keys saved before this change may sit in `vault_items`, not `credentials`, so agents and the importer do not see them. They are not moved automatically. List them (this never reads their content):

```sql
SELECT id, title, project_id, created_at FROM vault_items WHERE type = 'credential' ORDER BY created_at;
```

Move one by hand, and never delete the only copy:

1. Open the old item and reveal it.
2. Add it with "+ New Item" > Credential: same project, pick the environment. If the value has spaces at the start or end that belong to it, untick the box that removes them.
3. Reveal the new one on the vault page and compare.
4. Turn on "Agents can read this key" if agents need it. If anything asks for it by key name only, also use **Make default** on the new one, or have the caller pass `project_id` (and `environment`): agent access alone does not make a project's row answer by name.
5. Only then delete the old item.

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
