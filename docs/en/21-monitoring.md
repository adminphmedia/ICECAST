---
title: Monitoring Center
summary: What the server watches, how to read the wall of stations and set the rules
category: Supervision
audience: all
---
The server listens to every station all the time, just like a listener, and measures what really goes on air. It also tries the public addresses of the streams regularly. These connections do not count as audience.

## The wall of stations
| State | Meaning |
|---|---|
| Online | the main source plays and the audio is fine |
| Backup source | the studio is not playing, a backup is on air |
| Silence | the stream runs but there is no sound in it |
| Low or high loudness | the loudness has been out of range for a while |
| Clipping | the audio is cut off at the top |
| Missing channel | only the left or only the right side plays |
| Offline | the stream cannot be played |

## What the values mean
- **LUFS** is loudness as the ear perceives it. Internet stations are usually between −18 and −14 LUFS.
- **LRA** shows how much the loudness changes. Modern music has about 3 to 8 LU.
- **True Peak** is the real peak. It should stay below −1 dBTP.
- **Correlation** tells whether the left and right channels belong together. Around or below zero, part of the sound disappears on a mono receiver.

## Checking addresses
**Streams** shows the last attempt for every address: the domain name, connection, certificate, server response and first sound. The first step that failed tells you where to look. With more servers, every address is tried from all of them, so you can tell a local problem from an outage for everybody.

## Rules (administrator)
1. Open **Monitoring → Rules**.
2. Set the limit, time and severity of each rule, or turn it off.
3. A station can have its own values. Whatever you do not change there follows the general settings.
4. For silence and loudness use **Try on the last 24 h**. You will see how many times the rule would have acted.

The rules for mono, hum and repeating audio are off at first, because with some programmes they report things that are fine.

## When the whole server goes down
A server that is off cannot send a message about itself. An outside service helps: it waits for a regular call and alerts you when the calls stop. Healthchecks and Uptime Kuma work this way.

1. Create a check in the service with an interval of one minute and a tolerance of five minutes.
2. Put its address into **Monitoring → Rules → Sign of life**.

## Control listening
The play button of a station plays the audio through the administration. It does not count as a listener, and it also lets you hear what comes straight from the studio.
