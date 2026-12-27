---
title: Playout programs
summary: Direct link with ORCA RadioAir by one code, and an address for other programs
category: Broadcasting
audience: all
---
## What reaches the listener
The audio itself carries a single line of text, usually *Artist - Title*. Every player shows it. Everything else travels next to the audio through the server: cover, album, show, presenters, DAB+ texts, schedule and history. The player page, websites, apps and DAB+ equipment receive it.

Data arrive a few seconds before the sound, because the listener's player buffers audio.

## ORCA RadioAir: direct link
1. The station needs a source of the kind *Studio input*.
2. Open the station, section **Playout program**, and click **Connect ORCA RadioAir**.
3. Copy the address with the code. It is valid for 24 hours and works once.
4. In ORCA open *Control panel, Broadcast server (Icecast)*, paste the address and press **Connect**.

ORCA sets up the stream by itself and starts sending tracks, covers, shows, DLS and DL Plus, the slide, RDS, weather, the schedule for the week and the as-played log. When you change the password or mountpoint of the source here, ORCA takes over the new values.

| Situation | What happens |
|---|---|
| The server or internet fails | ORCA keeps playing and sends the log later |
| A backup source is playing | data from ORCA are hidden, because they describe something else than what is heard |
| An item is not public in ORCA | listeners do not see it, the previous title stays |
| You delete the link | the key stops working at once, audio goes on until you change the source password |

## Other programs
Connect the audio as described in *Sources and encoders*. The server takes titles from the audio by itself. If the program can call a web address, create a link **Other program** in **Playout program** and paste the address into the program:
```
https://stream.example.org/api/v1/playout/update?token=KEY&artist=ARTIST&title=TITLE&duration=LENGTH
```
Replace the words in capitals with the tags of your program. The address is secret, because it contains the key.

| Field | Meaning |
|---|---|
| `artist`, `title` | artist and title |
| `song` | both in one text as *Artist - Title* |
| `album`, `year`, `isrc` | details |
| `duration` | seconds or `3:20` |
| `kind` | `song`, `jingle`, `spot`, `news`, `live` and others |
| `cover` | public address of a picture |
| `next` | what follows |
| `dls` | text for DAB+ |

GET and POST work, as a form or JSON. Text may be in UTF-8 or Windows-1250.

## Where websites, apps and DAB+ get the data
Put `/api/v1/public/stations/SHORT-NAME` before every path.

| Path | Content |
|---|---|
| `/on-air` | track, next, show, DLS, RDS, weather, slide |
| `/history` | what has played |
| `/schedule` | schedule for the week |
| `/now.txt` | one line of text |
| `/dls.txt` | DLS with DL Plus for ODR-PadEnc |
| `/slide` | picture for DAB+ |
| `/spi/SI.xml` | services and schedule for DAB+ |

Changes are also pushed without repeated requests, as the event `on-air` in the station's event channel.
