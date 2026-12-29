# Runbook: the Mission Control sandbox

A second Mission Control that runs only on this PC, with its own database and its own encryption key. Use it to try the ".env import" with fake keys, then real ones. The app in it refuses to talk to any database that is not on this PC. A yellow SANDBOX bar at the bottom of every page tells you which one you are in.

Use normal PowerShell for everything except where it says "as administrator". Docker Desktop must be running.

## What you need

- **Docker Desktop**, using the engine on this PC. Setup, start and stop refuse a remote one.
- **The firewall rule** `MC-Sandbox-Block` (see "Other devices"). Add it before setup: setup refuses to run without it.
- **Supabase CLI.** Tested with 2.117.0. Older is refused; newer runs with a warning (re-do the smoke test below after an upgrade). Check yours:

```powershell
supabase --version
```

To put the tested version on this PC (the CLI here comes from Scoop), run these three. The last one stops `scoop update *` from moving it. Skip all three if the version above already says 2.117.0, apart from the `hold` if you want it.

```powershell
scoop uninstall supabase
```

```powershell
scoop install main/supabase@2.117.0
```

```powershell
scoop hold supabase
```

- **Node.js** and **git**.

## First time

**Already have an `mc-sandbox` folder?** Do not start here: see "Upgrading a sandbox made before 2026-12-26".

**1. Make the folder.** Before the branch is merged, use `feat/env-import` (the branch on this PC) instead of `origin/main`, here and everywhere below.

```powershell
git -C "$HOME\Documents\personal-os" fetch origin
```

```powershell
git -C "$HOME\Documents\personal-os" worktree add --detach "$HOME\Documents\mc-sandbox" origin/main
```

Then lock it, so that `git worktree remove` refuses to delete it (the folder will hold the only copy of your encryption key):

```powershell
git -C "$HOME\Documents\personal-os" worktree lock "$HOME\Documents\mc-sandbox" --reason "holds the sandbox encryption key"
```

**2. Go into it.** All later commands run from here.

```powershell
cd "$HOME\Documents\mc-sandbox"
```

**3. Install.**

```powershell
npm ci
```

**4. Make the project list.** Names and ids from live, no secrets. The command only reads. Put your live Supabase project ref (the first part of its URL) in place of `YOUR-PROJECT-REF`; it needs `supabase login` once. The first line stops Windows PowerShell from garbling accented letters and dashes in names.

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
```

```powershell
supabase db query --linked --project-ref YOUR-PROJECT-REF --agent no -o json 'select id, name, slug, tier, protected, stage from projects order by name' | Set-Content -Encoding utf8 "$HOME\Documents\mc-projects.json"
```

No CLI login? In the Supabase dashboard: SQL Editor, run the same `select`, then Export > Copy as JSON, and paste it into Notepad as that file. Keep the file outside the repo folders: the repo is public.

**5. Set it up.** It asks you to choose a password. Nothing shows while you type.

```powershell
npm run sandbox:setup "$HOME\Documents\mc-projects.json"
```

**6. Back up the encryption key** (next section) before you store anything real.

**7. Start it.** The first start builds the app and takes a few minutes.

```powershell
npm run sandbox:start
```

Open http://127.0.0.1:44330 in your browser and sign in as `owner@sandbox.local` with the password you chose. The PowerShell window stays busy while the app runs: that is normal, not a stall.

## Back up the encryption key

Without this key, everything stored in the sandbox is unreadable for good. Open the file in Notepad, not VS Code (VS Code can send selected text to an AI assistant):

```powershell
notepad .env.local
```

Copy what comes after `CREDENTIAL_ENCRYPTION_KEY=` into your password manager. Close Notepad without saving. Windows clipboard history (Win+V) keeps a copy: delete it there.

That file is the only other copy of the key, and it sits inside the `mc-sandbox` folder. Anything that removes or cleans the folder takes the key with it (see "What erases the sandbox").

## Smoke test

Do this once after first setup, and again after upgrading Docker Desktop or the Supabase CLI. Fake values only.

| # | Do | Expect |
|---|---|---|
| 1 | `npm run sandbox:setup "$HOME\Documents\mc-projects.json"` (press Enter at the password question to keep it) | Says `Setup is done.` |
| 2 | `npm run sandbox:start` | Shows `Sandbox: open http://127.0.0.1:44330 in your browser`, then `Ready`. The window then waits |
| 3 | Open that address, sign in, then click **Vault** in the menu | The vault page loads, with the SANDBOX bar |
| 4 | **+ New Item**. In the top list pick **Credential (encrypted)**. Key name `SMOKE_TEST`, value `made-up-value`, Project **Global (all projects)**, Used for **Development**, then **Save** | It appears under "Credentials" at the bottom of the page |
| 5 | Ctrl+C in the start window, then `npm run sandbox:stop` | `The sandbox has stopped. Its data is kept.` |
| 6 | `npm run sandbox:start` | `Sandbox:` address again |
| 7 | Sign in, click **Vault**, then **Reveal** on `SMOKE_TEST` | `made-up-value` |
| 8 | While it is still running, try it from another device (see "Other devices" below) | Nothing connects |

When you are done, press **Delete** on `SMOKE_TEST` and confirm.

## Every day

Start:

```powershell
npm run sandbox:start
```

Stop the app: press Ctrl+C in that window. Then stop the database:

```powershell
npm run sandbox:stop
```

Your data is still there next time.

In this folder, `npm run sandbox:start` is the only way to run the app. `npm run dev`, `npm start` and `npm run build` refuse, because they would skip the checks that keep the app on this PC only.

## After a code update

**First: was this sandbox set up before 2026-12-29? Then it has to be erased and set up again.** Its database already ran an older version of migration 041, which does not run a second time, so it lacks `capture_credential` (agents cannot save keys into it). **Erasing loses the keys stored only in the sandbox, and the login:** keep a copy of anything you need from somewhere else. The encryption key stays. (A sandbox made before 2026-12-26 starts empty anyway: follow "Upgrading" below instead.)

In the window where the app runs, press Ctrl+C first. Then, in the `mc-sandbox` folder (before the merge, skip the fetch and use `feat/env-import` instead of `origin/main`):

```powershell
git fetch origin
```

```powershell
git checkout --detach origin/main
```

```powershell
npm ci
```

**Only if it has to be erased** (see the top of this section), do these two before you start it. Erase:

```powershell
supabase stop --no-backup --project-id mc-sandbox-local-stack
```

Set it up again (it asks you to choose a password):

```powershell
npm run sandbox:setup "$HOME\Documents\mc-projects.json"
```

**Then, either way:**

```powershell
npm run sandbox:start
```

It rebuilds the app and updates the database by itself. If start says the env file has other API keys than the sandbox uses (a sandbox set up before it had its own, see "Web pages on this PC"), run setup again: `npm run sandbox:setup "$HOME\Documents\mc-projects.json"`, then start. Stored keys, projects and your password stay.

## Upgrading a sandbox made before 2026-12-26

That sandbox's database had a different name, so this version starts with a new, empty one.

- **Carries over:** the encryption key (your password-manager copy stays right).
- **Does not carry over:** the stored keys (import your test keys again), the projects (setup loads them again), and the login. Setup asks you to **choose a password** again; the same one as before is fine.

Do these in order.

**1. Stop the app:** press Ctrl+C in the window where it is running. `npm ci` fails while it runs.

**2. Go into the folder.**

```powershell
cd "$HOME\Documents\mc-sandbox"
```

**3. Stop the old database.** Its data is kept.

```powershell
supabase stop --project-id mc-sandbox
```

**4. Update the code.** Before the merge:

```powershell
git checkout --detach feat/env-import
```

After the merge, run these two instead:

```powershell
git fetch origin
```

```powershell
git checkout --detach origin/main
```

**5. Lock the folder** against `git worktree remove` (if it says it is already locked, that is fine):

```powershell
git worktree lock "$HOME\Documents\mc-sandbox" --reason "holds the sandbox encryption key"
```

**6. Install.**

```powershell
npm ci
```

**7. Make the project list** if there is no `mc-projects.json` in your Documents folder yet: step 4 of "First time".

**8. Set up.** It asks you to choose a password.

```powershell
npm run sandbox:setup "$HOME\Documents\mc-projects.json"
```

**9. Start.**

```powershell
npm run sandbox:start
```

The old data stays on disk until you delete it yourself. Once you are sure you do not need it:

```powershell
docker volume ls --filter label=com.supabase.cli.project=mc-sandbox
```

```powershell
docker volume rm supabase_db_mc-sandbox
```

## Running setup again

It is safe. It keeps the encryption key and the stored keys, and adds or updates projects from the file. Press Enter at the password question to keep your password. Projects that are not in the file are kept and listed by name. To delete them too, which asks you to type `REMOVE`:

```powershell
node scripts/sandbox.mjs setup "$HOME\Documents\mc-projects.json" --remove-missing
```

Before you type `REMOVE`, read the list. Under each project it says how many records are **also deleted** with it (tasks, decisions and the like) and how many are **kept, but no longer linked to a project** (vault items and the like). It shows counts only. A project that stored keys belong to is never deleted.

If setup fails, or you stop it at a question, it says which steps were already done. Running it again is safe, also after closing the window part way.

If you press Ctrl+C or close the window while the database is still starting, it can be left running with no message: run `npm run sandbox:stop`.

(The very first time, the placeholder projects that come with a new database are removed without asking. Once your project list has been loaded, even by a setup you stopped before choosing a password, nothing is removed without `REMOVE`.)

## One window at a time

Only one setup or start can run for this folder. A second one says `A sandbox setup or start is already running` and does nothing. Find the other PowerShell window: finish the setup there, or press Ctrl+C to stop the app, or close that window. Then run your command again. Closing the window or restarting the PC always clears this; there is no file to delete. `npm run sandbox:stop` works at any time.

## If setup or start says the database is not safe to use

After starting the database, setup and start check that it uses this sandbox's own API keys and that nothing is open without a key. If a check fails, read the last lines of the message:

- **`has been stopped again`**: nothing is left running. Your data is kept.
- **`was already running and was left running`** or **`may still be running`**: stop it now:

```powershell
npm run sandbox:stop
```

Then run your command again. If it fails the same way, call for help before storing real keys.

## What erases the sandbox

The sandbox's Supabase settings are not where ordinary `supabase` commands look, so `supabase db reset` in a normal copy of this project does not reach it. These do erase it, so do not run them unless you mean to lose everything stored.

**These destroy the encryption key**, which makes every stored key unreadable for good even though the database survives. Back the key up first, and never run them on this folder:

- `git worktree remove` on `mc-sandbox` (git does not count the env file as unsaved work; the lock from setup makes it refuse)
- `git clean -fdx` (or `-fdX`) inside `mc-sandbox`
- deleting the `mc-sandbox` folder

**These erase the stored keys and the login:**

- `supabase db reset` or `supabase stop --no-backup` run inside `mc-sandbox\sandbox\work`, or pointed at it with `--workdir`
- `supabase stop --no-backup --project-id mc-sandbox-local-stack`, or `supabase stop --no-backup --all`, from any folder
- deleting the Docker volume `supabase_db_mc-sandbox-local-stack`, "Clean / Purge data" in Docker Desktop, or `docker volume prune`

Never run `supabase config push` with the sandbox's settings: it would put them on live.

## Other devices

While the sandbox runs, three ports are listening:

| Port | What | Listens on |
|---|---|---|
| 44330 | the app | this PC only |
| 44321 | the database's web API | every network interface (Docker does that) |
| 44322 | the database itself (Postgres) | every network interface |

So a Windows Firewall rule named `MC-Sandbox-Block` blocks ports 44320 to 44339. If it is missing, add it in PowerShell **as administrator**:

```powershell
netsh advfirewall firewall add rule name=MC-Sandbox-Block dir=in action=block protocol=TCP localport=44320-44339 profile=any
```

Setup and start read that rule's settings and refuse to run if it is missing, disabled, narrower than above (including limited to one network adapter, such as only Wi-Fi), or Windows Firewall is off. That is a check of the settings, not proof that nothing can connect (other security software can change how the firewall behaves).

If the rule exists but is refused, delete it in PowerShell **as administrator**, then add it again with the command above:

```powershell
netsh advfirewall firewall delete rule name=MC-Sandbox-Block
```

**Trying from another device is the proof.** While the sandbox is running, find this PC's address (the IPv4 line of your Wi-Fi or Ethernet):

```powershell
ipconfig
```

**From another Windows PC** on the same network (covers all three), put the address in place of `THAT-ADDRESS`:

```powershell
44321, 44322, 44330 | ForEach-Object { Test-NetConnection -ComputerName THAT-ADDRESS -Port $_ } | Select-Object RemotePort, TcpTestSucceeded
```

All three must say `False` (the "TCP connect ... failed" warnings are expected). A mistyped address also says `False`, so check it against `ipconfig`.

**From a phone** on the same Wi-Fi, open `http://THAT-ADDRESS:44321` and `http://THAT-ADDRESS:44330`. Both must fail to load. A phone browser cannot test the database port, 44322: with only a phone, that port rests on the firewall settings check and is not proven from outside.

If anything connects, or a page shows anything at all, even an error message in text, stop the sandbox and call for help before storing real keys.

### Web pages on this PC

The firewall does not stop a page open in this PC's own browser: the web API on 44321 answers requests from any web page. With the Supabase CLI's default keys, which are the same on every PC, such a page could read and change the sandbox. So setup gives each sandbox its own API keys, kept in `sandbox\work` (never committed, never printed), and setup and start restart the database if it is running with other keys. Deleting `sandbox\work` loses no data: run setup again and it makes new ones.

The database's own keys are not the only guard: the data API also takes requests with no real key, as the role `anon`. The app never reads as `anon`, so after every update of the database setup and start take away everything `anon` had on the app's tables and functions, and stop if that fails. This is done to the sandbox only, never to live.

Tested with CLI 2.117.0: the default anon and service keys, tokens signed with the default secret and a sign-in token from a default stack are refused. Reading `projects` with no key, or with the CLI's default `sb_publishable_` or `sb_secret_` key, is refused (HTTP 401; the same requests got 200 on a stock stack). Sign-in, the vault list, saving, revealing and an agent's key lookup still work, also after a restart.

What remains true: a web page can still reach the port. It gets no data, but it could try passwords on the login address, so keep a strong password and stop the sandbox when you are not using it.

## Check that the disk is encrypted

Anyone who can sign in to this Windows account can read the sandbox. Disk encryption covers a lost or stolen PC. In PowerShell **as administrator**:

```powershell
manage-bde -status C:
```

It should say "Protection On". If not: Settings > Privacy & security > Device encryption.

## Lost or wrong env file

Setup and start check that the encryption key in `.env.local` can read what the sandbox holds, and stop if it cannot. If only the key is wrong, open the file, put the right key from your password manager on the `CREDENTIAL_ENCRYPTION_KEY=` line, save, and start again.

If `.env.local` is gone but the sandbox still holds keys, setup stops instead of making a new key. Create the file again:

```powershell
notepad .env.local
```

Type these two lines, with the key from your password manager, save, and run setup again:

```
MC_SANDBOX=1
CREDENTIAL_ENCRYPTION_KEY=paste-it-here
```

No backup of the key? The stored keys cannot be recovered. Erase the sandbox and run setup again:

```powershell
supabase stop --no-backup --project-id mc-sandbox-local-stack
```

## Moving keys to live

Not built yet. Do not copy the database or the env file to live: live uses a different encryption key and could not read them.
