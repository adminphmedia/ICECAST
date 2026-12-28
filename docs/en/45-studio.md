---
title: Broadcasting from a browser and a program for the studio
summary: Going live without installation, and ORCA Encoder for a permanent studio
category: Broadcasting
audience: all
---
## From a browser
1. Open **Web studio**, choose the station and source and allow the microphone.
2. Set the volume, try a recording and press **Go live**.
3. Below the button you see whether the sound has reached the server and whether it is really on air. The priority of the source decides.

A presenter signs in with the name and password from **Presenters** and needs no account in the administration. Browsers allow the microphone only on a page with HTTPS. Closing the tab ends the broadcast and the next source takes over.

A recording from the browser can be saved to the library.

## Music in the web studio
You can play songs from the library of the station during a live entry. The browser mixes the music and the microphone and sends the finished sound to the server.

1. Find a song and add it to the **running order**, or put it straight on one of the two players.
2. Press **Next**. With **Automatic** on, songs follow by themselves, with the transitions from the library.
3. Turn the microphone on and talk. **Lower the music under the voice** takes the music down while you talk and brings it back afterwards.

Listeners see the title of the song change by itself. Use headphones: music from loudspeakers would get into the microphone. The option **Songs in the web studio** of a presenter says who may play songs. It is off for presenters created before version 0.7.0.

## ORCA Encoder
A program for a computer that is always on in the studio. It needs **Node.js 22** and **ffmpeg**.

1. In **Encoders → Studio program** add a computer and download the program.
2. On the computer run the command the page shows. The code is valid for 24 hours and only once.
3. Run `node orca-encoder.mjs run`, or `install` to start it with the system.

You then change the input, format and volume from here. Older settings can be returned. The program broadcasts with its last settings even when the administration is down, and goes to the standby server, if the station has one, when the server is down.

A **test recording** sends a few seconds of sound from the studio. It works only if somebody at that computer allowed it when pairing, with `--allow-recording`.

An **update** is signed and accepted only from the server the program was paired with. When a new version cannot reach the server, the one before returns.

We have not tried the program on Windows and macOS yet.
