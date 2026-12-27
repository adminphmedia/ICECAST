---
title: Sources and encoders
summary: Connecting the studio with BUTT and other programs, other kinds of sources
category: Broadcasting
audience: admin
---
## Kinds of sources
| Kind | When to use it |
|---|---|
| Studio input | an encoder connects to the server and sends audio |
| Pull from an address | the server fetches another stream by its URL |
| Playlist | uploaded files, good as emergency music |
| Another station | takes over the programme of another station, for example a shared night show |

## Connecting an encoder
Every encoder needs the same details. You find them at the source, and stations see them in the **Connection** menu.

| Field | Value |
|---|---|
| Server type | Icecast |
| Address | the domain of the server |
| Port | 8000 |
| Mountpoint | see the source |
| User | see the source, usually `source` |
| Password | the one shown when the source was created |

### BUTT (free, for Windows, macOS and Linux)
1. Open **Settings** and on the *Main* tab click **ADD** next to the server.
2. Choose **Icecast** as the *Type*. Enter the domain in *Address* and 8000 in *Port*.
3. Fill in *Password*, *Icecast mountpoint* and *Icecast user*.
4. On the *Audio* tab choose the sound card and codec. We recommend MP3 or AAC at 192 kb/s or more. The server makes the other formats from it.
5. Turn on automatic reconnection in the settings.
6. Click the play button. The source shows *Connected* within a few seconds.

Mixxx, RadioBOSS, SAM Broadcaster, hardware encoders and FFmpeg are set up the same way:
```
ffmpeg -re -i input.wav -c:a libmp3lame -b:a 192k -content_type audio/mpeg -f mp3 icecast://source:PASSWORD@stream.example.org:8000/MOUNT
```

## New password
A lost password cannot be shown again. Click **Generate new password** and change it in the encoder too. The old one stops working as soon as the change is deployed.

## Security
The connection to port 8000 is not encrypted, so the source password travels in readable form. If your encoder supports TLS, add a TLS port in the Icecast settings. Otherwise send the audio through a VPN.

## Testing a source
For sources pulled from an address, click **Test**. The server measures the format, bitrate, loudness and response time and points out problems. It refuses addresses in the internal network, so that the test cannot be misused to explore it.
