---
title: AutoDJ and the music library
summary: The server plays music by itself from playlists, even without a studio
category: Programme and music
audience: all
---
## What the AutoDJ does
The AutoDJ chooses songs from the library of a station and plays them without a studio. It can be the main programme, or a backup that starts when the studio drops out. The broadcasting server itself chooses the songs, so it plays on when the administration is down.

## Setting it up
1. Upload songs to the **Library**. The server reads the artist, title, album, ISRC and composer from the file.
2. Create at least one **playlist**.
3. Add a source of the type **AutoDJ** to the station. Its priority says whether it plays before the studio or after it.

## Kinds of playlists
| Kind | When it plays |
|---|---|
| Rotation | all the time; the weight says how often compared with others |
| After several songs | for example a jingle after every four songs |
| After several minutes | for example an announcement every 30 minutes |
| Every hour | at the given minute; *Interrupt* does not wait for the end of the song |
| By the programme only | only when the schedule turns it on |

A playlist contains chosen songs, whole folders or categories. A new song in a folder joins by itself. A playlist can be limited to days and hours.

The order **Shuffle** plays all songs before any of them comes again. The AutoDJ keeps a distance from the same artist and song. With few songs it shortens the distance by itself, so that there is no silence.

## Queue
The queue shows what comes next. You can add a song, move it, remove it or skip it. **Preview** shows up to 200 next songs and changes nothing.

## Loudness and beginnings
Every new song is measured: its loudness and the silence at both ends. It is then played at the same level as the others. The file does not change. You can edit the values.

## Uploading over SFTP
A music scheduling program can send files by itself. Create an SFTP access for the station. It is closed from the outside; the line `ORCA_SFTP_BIND=0.0.0.0` in the file `.env` and `docker compose up -d` open it. The port is 2022.

## Announcements
An **announcement** plays a recording at once over whatever is on air, on one or more stations. The programme then returns. Put a recording for several stations among the common files.

## What interrupts the broadcast
Adding or removing the AutoDJ source disconnects listeners for a moment. Changes of songs, playlists and the schedule do not.

## Voice tracks
A presenter can record a link in advance, and the server puts it between two songs as if it were live.

1. In **AutoDJ → Voice tracks**, click **Record a voice track**, or add a file.
2. Choose the song **before** and **after**, or an exact time. If you choose nothing, the voice plays at the next transition.
3. Set how long before the end of the first song it starts and how far it reaches into the second one. **Lowering the music** by −14 dB is usually enough.
4. **Listen to the transition** plays exactly what the listener will hear.

Silence at the start and end is trimmed and the loudness is levelled by itself. A voice track that did not get its turn has the state **Not broadcast**. Save it to plan it again.
