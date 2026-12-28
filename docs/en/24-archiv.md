---
title: Broadcast archive
summary: Recording, the timeline, exports, sharing and storage on a NAS
category: Supervision
audience: all
---
## Turning recording on (administrator)
1. Open **Archive → Recording** at the station.
2. Choose what to record: the **output** is what listeners hear, the **input** is the audio from the studio.
3. Set how long to keep recordings and where to store them.
4. Save. Recording starts as soon as the station is on air.

The audio is stored without conversion, so it takes no processor time and has the quality of the broadcast. A 128 kb/s stream takes about **1.4 GB a day**, or 41 GB in 30 days.

Before you shorten the retention, you will see how many recordings would be deleted. Deleted recordings cannot be brought back.

## Finding and listening
The timeline shows recordings, gaps, songs and incidents. Click a time and listen. A gap means that nothing was recorded.

## Cutting and sharing
- **Export** saves up to 24 hours as MP3, AAC, WAV, FLAC, or in the original format without conversion. You can download it for seven days.
- **Share by link** makes a page with a player for up to 6 hours of audio. Set the expiry and a password if needed. You can cancel the link at any time.
- **Lock** protects a period from being deleted, for example because of a complaint or an inspection.

The access log shows who played, downloaded and shared what.

## Completeness
You can see for each day how much of the broadcast is recorded. Once a week the server reads all files again and checks that they are not damaged.

## Storing on a NAS (administrator)
Recordings are always written to the server's disk first and finished files are moved to the NAS. **When the NAS is away, recording goes on to the server** and everything is copied after it returns. An incident tells you about it.

1. Create a shared folder for NFS on the NAS and allow the server to write. On Synology choose *Map all users to admin*; elsewhere allow writing for the user number 10001.
2. Mount the folder on the server. Add a line with the address of your NAS to `/etc/fstab`:
```
192.168.1.20:/volume1/orca  /mnt/orca-archive  nfs4  soft,timeo=100,retrans=3,_netdev,nofail,x-systemd.automount  0  0
```
3. Run `sudo apt install nfs-common`, `sudo mkdir -p /mnt/orca-archive` and `sudo mount /mnt/orca-archive`.
4. Set `ORCA_ARCHIVE_DIR=/mnt/orca-archive` in the file `.env` and run `docker compose up -d node`. The broadcast stops for a moment, so do it before the stations start.
5. In **Archive → Storage** choose **NAS**, click **Test** and save.
6. Set the stations to store **On the NAS**, or **On the server and the NAS**.

The server needs room only for the time the NAS may be away. When its disk is 97 % full, recording stops so that it does not endanger the broadcast.

## S3
Instead of a NAS you can use storage compatible with S3. The option **Immutable** locks every file for a number of days, so that not even the administrator can delete it. The bucket must have Object Lock turned on.

## Sealed archive
A seal proves that a recording has not changed since it was stored. Every night the server writes the fingerprints of all files of the day to a list. Each list contains the fingerprint of the previous one, so not even one day can be replaced quietly.

1. In **Archive → Seal**, turn on **Seal the archive** and set how long recordings must be kept. It cannot be longer than the retention of the archive.
2. Add a **timestamp service** (RFC 3161). Without it the seal proves only the order, not a time confirmed by someone else.
3. To protect against deletion, use S3 with Object Lock turned on.
4. Click **Verify** at any time. The server counts the fingerprints again and shows which file is missing or changed.

While the seal is on, recording cannot be turned off and retention cannot be shortened. The page tells you what is still missing. Ask a lawyer whether it is enough as evidence for an authority or a court.
