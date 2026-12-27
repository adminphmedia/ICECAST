---
title: Updating the server
summary: A new version with one command, with a backup and a way back
category: Administration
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

## The administration in Lovable
Update it in Lovable with the button **Publish**. A new server also works with an older administration, so the order does not matter. Functions that one side does not know yet are simply not shown.
