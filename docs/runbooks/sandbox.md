# Runbook: the Mission Control sandbox

A second Mission Control that runs only on this PC, with its own database and its own encryption key. Use it to try the ".env import" with fake keys, then real ones. It cannot reach live Mission Control. A yellow SANDBOX bar at the bottom of every page tells you which one you are in.

Use normal PowerShell for everything except where it says "as administrator". Docker Desktop must be running.

## First time

**1. Make the folder.** This uses the branch the sandbox was built on. After it is merged, use `origin/main` instead of `origin/feat/env-import`.

```powershell
git -C "$HOME\Documents\personal-os" fetch origin
```

```powershell
git -C "$HOME\Documents\personal-os" worktree add --detach "$HOME\Documents\mc-sandbox" origin/feat/env-import
```

**2. Go into it.** All later commands run from here.

```powershell
cd "$HOME\Documents\mc-sandbox"
```

**3. Install.**

```powershell
npm ci
```

**4. Set it up.** The file is the project list from live (names and ids, no secrets), saved on this PC on 2026-12-24. If it is missing or out of date, ask Claude Code to save a new one from Mission Control's project list. It asks you to choose a password. Nothing shows while you type.

```powershell
npm run sandbox:setup "$HOME\Documents\personal-os\.claude\relay\2026-12-24-env-import\projects.local.json"
```

**5. Back up the encryption key** (next section) before you store anything real.

**6. Start it.** The first start builds the app and takes a few minutes.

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

Running setup again is safe. It keeps the encryption key and the stored keys, and matches the project list to the file. Press Enter at the password question to keep your password.

## What erases the sandbox

Never run these, **in any copy of this project** (they all point at the same local database), unless you mean to lose everything stored in it:

- `supabase db reset`
- `supabase stop --no-backup`
- deleting the Docker volume `supabase_db_mc-sandbox`, "Clean / Purge data" in Docker Desktop, or `docker volume prune`

Also never run `supabase config push` from any copy of this project: it would put the sandbox's settings on live.

## It is not reachable from other devices

The app itself listens only on this PC. Docker opens the database ports to the whole network, so a Windows Firewall rule named `MC-Sandbox-Block` blocks ports 44320 to 44339. Setup and start refuse to run without it. If it is missing, add it in PowerShell **as administrator**:

```powershell
netsh advfirewall firewall add rule name=MC-Sandbox-Block dir=in action=block protocol=TCP localport=44320-44339 profile=any
```

**Test it from your phone** while the sandbox is running. Find this PC's address (the IPv4 line of your Wi-Fi or Ethernet):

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

No backup of the key? The stored keys cannot be recovered. Erase the sandbox with `supabase stop --no-backup` in this folder and run setup again.
