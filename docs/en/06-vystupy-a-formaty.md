---
title: Outputs and formats
summary: Which format to choose, passing audio through and sending to another server
category: Broadcasting
audience: admin
---
## Which format to choose
| Format | Bitrate | Good for |
|---|---|---|
| MP3 | 128 to 192 kb/s | best compatibility, plays everywhere |
| AAC | 96 to 128 kb/s | better sound than MP3 at the same bitrate |
| HE-AAC | 48 to 64 kb/s | mobile data |
| HE-AAC v2 | 24 to 40 kb/s | very slow connections, stereo |
| Opus | 64 to 96 kb/s | modern browsers, excellent quality |
| Ogg Vorbis | 96 to 160 kb/s | an older open format |
| FLAC | depends on the audio | no loss of quality, large amount of data |

MP3 128 kb/s together with HE-AAC 64 kb/s is a good start.

## Passing audio through
If you choose no profile for an output, the server sends the audio exactly as it came from the studio. This uses no processor power and loses no quality. Audio processing does not apply, and backup sources should have the same format.

## Sending to another server
An output of the type *Remote server* sends the stream to someone else's Icecast or Shoutcast, for example to a distribution provider. When that server fails, the system keeps reconnecting and the other outputs play on.

## Changes while on air
Changing the processing or outputs starts a new audio process next to the old one. When it takes over, listeners are **briefly disconnected** and players reconnect, usually within a few seconds. Make such changes outside peak hours. Switching sources does not disconnect anyone.

## Codec licences
Patents may apply to AAC and HE-AAC, and the FDK AAC library has its own licence terms. Review them before commercial use. MP3, Opus, Vorbis and FLAC do not have this restriction.
