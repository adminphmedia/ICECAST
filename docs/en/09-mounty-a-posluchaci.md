---
title: Mounts and listeners
summary: Live overview of streams, disconnecting and moving listeners
category: Icecast
audience: admin
---
## What a mount is
A mount is the address of one stream on the Icecast server, for example `/radio.mp3`. The system creates mounts for stations from their sources and outputs and marks them *Managed by station*. You edit those at the station. You can add others by hand.

Sources have their own internal mounts. Listeners cannot open them and they do not count in the number of listeners.

## What you can do with a running mount
- **Disconnect the source**: the encoder is disconnected. Most reconnect at once. To stop it for good, disable the source.
- **Move listeners** to another mount. Both must have the same format.
- **Change the song title** once.
- **Set a temporary fallback mount**, valid until the source disconnects.
- **Disconnect a listener**. To block them for good, use their IP address under *Security*.

## Settings of a manual mount
| Part | What it is for |
|---|---|
| Basics | address, source password, listener limit |
| Stream description | name, genre and listing in public directories |
| Fallback | where listeners go during an outage and whether they return |
| Recording | saving to a file, the name may contain a date (`%F`) |
| Access | who may listen |
| Advanced | buffers, intro, character encoding |

The **burst** is the part of the audio a listener gets right after connecting. A larger value starts playback sooner but increases the delay behind the live programme. For station mounts the system sets it to about five seconds.

## Details about a listener
For each connection you see the IP address, player, listening time, and the country if a country database is uploaded. An IP address is personal data. Set how many days it is kept in **Settings**.
