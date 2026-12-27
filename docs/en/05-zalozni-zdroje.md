---
title: Backup sources and switching
summary: The order of sources, silence detection and manual switching
category: Broadcasting
audience: admin
---
## How it works
Each output plays the first source in the order that has a signal. When it fails or goes silent, the next one takes over. Listeners stay connected and the address does not change.

## Source settings
| Option | Default | What it does |
|---|---|---|
| Silence level | −50 dB | anything quieter counts as silence |
| Silence time | 15 s | how long silence lasts before the switch |
| Stability time | 30 s | how long a recovered source must play before it returns |

For speech, keep the silence time longer. For classical music, lower the silence level, for example to −60 dB. A silence time of 0 turns the detection off.

## Unstable source
When a source fails five times in ten minutes, the system sets it aside so that the programme does not jump back and forth. You see the reason at the source. Fix the cause and click **Allow again**. You can change the number of failures in the routing matrix.

## Different orders for different outputs
In the **Audio Routing Matrix** each output has its own order. The main stream can fall back to a second studio, and the low bitrate one directly to emergency music.

## Switching by hand
1. In the matrix, click a source next to the output, or switch the whole station.
2. Choose how long it should last.
3. Confirm.

The switch takes effect within a few seconds. If the chosen source fails, the backup still plays, so there is no silence. Return to normal with **Automatic**.

## Recommended setup
1. Main studio.
2. A second encoder on a different internet connection.
3. A playlist stored on the server. It plays even without internet in the studio and without the administration.

Test the backup once a month: switch the encoder off and listen.
