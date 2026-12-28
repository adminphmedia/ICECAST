---
title: Updating the server
summary: A new version with one command, with a backup and a way back
category: Management
audience: admin
---
A new version is not installed from scratch. Only what is new is added. Stations, settings, passwords, statistics and recordings stay.

## Steps
1. **Settings → Version and updates** shows whether there is a new version and what it brings. The server looks once a day.
2. Sign in to the server and run the command shown there:
```
cd orca && sudo ./update.sh
```
3. Wait until it says that the new version is running.

The script first saves the database and the file `.env` to the folder `backups`, then prepares the new version and only then switches over. **If the new version does not start, the script brings the previous one back,** including the database.

## What happens to the broadcast
| Part | Effect |
|---|---|
| Administration | does not respond for a moment, you stay signed in |
| Broadcasting, if it has not changed | none, it plays on |
| Broadcasting, if it has changed | listeners and studios are disconnected for about half a minute |

The script tells you beforehand whether broadcasting is concerned, and asks. You can update only the administration and leave broadcasting for the night:
```
./update.sh --keep-broadcast
docker compose up -d node
```
Run the second command when it suits you.

## Private repository
When you make the repository private, the server needs a key for reading:
1. Run `./update.sh --key`.
2. Open the address it prints and paste the key. Do not allow writing.
3. Check it with `./update.sh --check`.

## The administration from GitHub by itself
The server can download the administration made in Lovable, build it and show it on its own address. You then no longer need **Publish** in Lovable.

1. In Lovable, connect the project to GitHub.
2. Add a DNS record A, for example `admin.example.org`, with the same IP address as the server.
3. On the server, run:
```
sudo ./ui.sh setup admin.example.org https://github.com/owner/repository
```
4. For a private repository the command prints a key and the address where to paste it. Do not allow writing.

The server looks at GitHub every two minutes. A change usually shows within three minutes; reload a page that is already open. Broadcasting is not affected, and the build has limited power so that broadcasting has priority.

**When a new version cannot be built, the previous one keeps running.** The state is shown in **Settings → Server connection**.

| Command | What it does |
|---|---|
| `sudo ./ui.sh` | looks for a new version now |
| `sudo ./ui.sh --status` | shows the state and the end of the last build |
| `sudo ./ui.sh --back` | returns to the previous version; the next change is installed by itself again |
| `sudo ./ui.sh --off` | switches the administration on the server off |

This does not update the ORCA STREAM server itself. Update that with `./update.sh` as before.

## The administration only in Lovable
Update it in Lovable with the button **Publish**. A new server also works with an older administration, so the order does not matter. Functions that one side does not know yet are simply not shown.
