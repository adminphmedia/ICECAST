---
title: Backups and updates
summary: What a backup contains, restoring and moving to a new version
category: Management
audience: admin
---
## What is in a backup
A backup contains settings: stations, sources, routing, servers, users and passwords in encrypted form. It does **not** contain statistics or uploaded audio files. Back those up separately.

## Automatic backups
By default a backup is made every day at 3:30 and the last 14 are kept. You can change this in **Settings**. Backups are on the same server, so download them elsewhere regularly.

## Restoring
1. Open **Settings**, part *Backups*, and choose a backup.
2. Click **Restore** and confirm.

Restoring overwrites the current settings. They are saved first, so you can go back to them.

## Moving to a new server
1. Create a backup on the old server and download it.
2. On the new server download the repository, **copy the file `.env` from the old one** and run `./install.sh` with the domain.
3. Sign in and upload the downloaded file under *Backups*. With a different `ORCA_MASTER_KEY` the system refuses it.
4. Click **Restore**. You are signed out and sign in with the original account.
5. Upload the audio files again and point the DNS record to the new server.

## Backing up the whole database
Including statistics:
```
docker compose exec -T db pg_dump -U orca orca | gzip > orca-database.sql.gz
```

## Updates
```
git pull
./install.sh
```
Rebuilding the broadcasting container disconnects listeners and encoders for several seconds up to tens of seconds. Do it outside peak hours. When only the administration changes, `docker compose up -d --build api` is enough and the broadcast is not interrupted.
