---
title: Schedule and presenters
summary: A weekly schedule that switches by itself, and live entries
category: Programme and music
audience: all
---
## Programme
A programme has a title, a host, a time and a length. It repeats on chosen days or is on a single day.

| What it does | Use |
|---|---|
| Information only | shown on the web and in apps, does not change the broadcast |
| Playlist | the AutoDJ plays the chosen playlist |
| Source | switches to the chosen source at that time, for example a syndicated show |
| Live | a presenter has priority at that time |

If the chosen source is not broadcasting at that time, the usual priorities apply. The station does not go silent.

The broadcasting server holds the schedule for eight days ahead. It follows it even when the administration is down.

## Exceptions and collisions
You can cancel, move or rename a single day and the other days stay. The schedule warns you when two programmes overlap. The one that started later wins.

**Propose a schedule** prepares a week from the playlists and presenters you have. Nothing is saved until you confirm it.

## Presenters
Every presenter has an address, a name and a password for their own program (BUTT, Mixxx and others). Once connected, they go on air before other sources.

- **Allowed times**: outside them a presenter can connect but does not get on air.
- **By the schedule only**: may broadcast only during their own programme.
- **Record**: every entry is saved as a file of its own.
- **Songs in the web studio**: the presenter may play music from the library of the station.

Adding a presenter disconnects listeners for a moment, changing the times does not.

## Recordings of entries
With **Record** on, the server saves exactly what the presenter sent, without sound processing and without the rest of the broadcast. It records the whole time the presenter is connected, even when they are not on air. Every connection has its own file. A connection shorter than three seconds is not saved, and a file has 12 hours at most.

The recordings are in the **History of entries**, where you can listen to them, download them and delete them. They are kept for 90 days. You can change that for each presenter, and the change also applies to the recordings you already have.

## Playout program
When ORCA RadioAir sends the programmes, the schedule on the web comes from it. The station's own schedule has priority.

## Building the week automatically
The server can plan the next week from the past ones. In **Schedule → Automatic**, set the day and time when the week should be built and whether it may assign presenters too. **Build now** does it at once.

It fills only free places. A programme that you edit becomes manual and the server does not overwrite it any more.
