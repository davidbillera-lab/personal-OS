# Runbook: the Mission Control sandbox

A second Mission Control that runs only on this PC, with its own database and its own encryption key. Use it to try the ".env import" with fake keys, then real ones. The app in it refuses to talk to any database that is not on this PC. A yellow SANDBOX bar at the bottom of every page tells you which one you are in.

Use normal PowerShell for everything except where it says "as administrator". Docker Desktop must be running.

## What you need

- **Docker Desktop**, using the engine on this PC. Setup and start refuse a remote one.
- **Supabase CLI.** Tested with 2.117.0. Older is refused; newer runs with a warning (re-do the smoke test below after an upgrade). Check yours:

```powershell
supabase --version
```

- **Node.js** and **git**.

## First time

**1. Make the folder.** Before the branch is merged, use `origin/feat/env-import` instead of `origin/main`.

```powershell
git -C "$HOME\Documents\personal-os" fetch origin
```

```powershell
git -C "$HOME\Documents\personal-os" worktree add --detach "$HOME\Documents\mc-sandbox" origin/main
```

**2. Go into it.** All later commands run from here.

```powershell
cd "$HOME\Documents\mc-sandbox"
```

**3. Install.**

```powershell
npm ci
```

**4. Make the project list.** Names and ids from live, no secrets. The command only reads. Put your live Supabase project ref (the first part of its URL) in place of `YOUR-PROJECT-REF`; it needs `supabase login` once.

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

Open http://127.0.0.1:44330 and sign in as `owner@sandbox.local` with the password you chose.

## Back up the encryption key

Without this key, everything stored in the sandbox is unreadable for good. Open the file in Notepad, not VS Code (VS Code can send selected text to an AI assistant):

```powershell
notepad .env.local
```

Copy what comes after `CREDENTIAL_ENCRYPTION_KEY=` into your password manager. Close Notepad without saving. Windows clipboard history (Win+V) keeps a copy: delete it there.

## Smoke test

Do this once after first setup, and again after upgrading Docker Desktop or the Supabase CLI. Fake values only.

| # | Do | Expect |
|---|---|---|
| 1 | `npm run sandbox:setup "$HOME\Documents\mc-projects.json"` | Ends with `Setup is done.` |
| 2 | `npm run sandbox:start` | Ends with `Sandbox: http://127.0.0.1:44330` and `Ready` |
| 3 | Open that address and sign in | The vault page loads, with the SANDBOX bar |
| 4 | Vault > + New Item > Credential: key name `SMOKE_TEST`, value `made-up-value`, environment Development, then Save | It appears in the credentials list |
| 5 | Ctrl+C in the start window, then `npm run sandbox:stop` | `The sandbox has stopped. Its data is kept.` |
| 6 | `npm run sandbox:start` | `Sandbox:` address again |
| 7 | Sign in, reveal `SMOKE_TEST` | `made-up-value` |
| 8 | From your phone (see "Other devices" below) | Neither address loads |

Delete `SMOKE_TEST` when you are done.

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

## After a code update

Before the merge, use `origin/feat/env-import` in place of `origin/main`.

```powershell
git fetch origin
```

```powershell
git checkout --detach origin/main
```

```powershell
npm ci
```

Then `npm run sandbox:start` as usual. It rebuilds the app and updates the database by itself.

**If you set the sandbox up before 2026-12-26:** its database had a different name. Stop the old one (its data is kept), then run setup again (step 5). Your encryption key and password choice carry on, but the new database starts empty, so import your test keys again.

```powershell
supabase stop --project-id mc-sandbox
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

A project that stored keys belong to is never deleted. If setup fails, or you stop it at a question, it says which steps were already done. Running it again is safe, also after closing the window part way.

(The first time, with no login yet, the placeholder projects that come with a new database are removed without asking.)

## What erases the sandbox

The sandbox's Supabase settings are not where ordinary `supabase` commands look, so `supabase db reset` in a normal copy of this project does not reach it. These do erase it, so do not run them unless you mean to lose everything stored:

- `supabase db reset` or `supabase stop --no-backup` run inside `mc-sandbox\sandbox\work`, or pointed at it with `--workdir`
- `supabase stop --no-backup --project-id mc-sandbox-local-stack`, or `supabase stop --no-backup --all`, from any folder
- deleting the Docker volume `supabase_db_mc-sandbox-local-stack`, "Clean / Purge data" in Docker Desktop, or `docker volume prune`

Never run `supabase config push` with the sandbox's settings: it would put them on live.

## Other devices

The app itself listens only on this PC. Docker opens the database ports to the whole network, so a Windows Firewall rule named `MC-Sandbox-Block` blocks ports 44320 to 44339. If it is missing, add it in PowerShell **as administrator**:

```powershell
netsh advfirewall firewall add rule name=MC-Sandbox-Block dir=in action=block protocol=TCP localport=44320-44339 profile=any
```

Setup and start read that rule's settings and refuse to run if it is missing, disabled, narrower than above, or Windows Firewall is off. That is a check of the settings, not proof that nothing can connect (other security software can change how the firewall behaves).

**The phone test is the proof.** While the sandbox is running, find this PC's address (the IPv4 line of your Wi-Fi or Ethernet):

```powershell
ipconfig
```

On the phone, on the same Wi-Fi, open `http://THAT-ADDRESS:44321` and `http://THAT-ADDRESS:44330`. Both must fail to load. If either shows anything at all, even an error message in text, stop the sandbox and call for help before storing real keys.

## Check that the disk is encrypted

Anyone who can sign in to this Windows account can read the sandbox. Disk encryption covers a lost or stolen PC. In PowerShell **as administrator**:

```powershell
manage-bde -status C:
```

It should say "Protection On". If not: Settings > Privacy & security > Device encryption.

## Lost env file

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
