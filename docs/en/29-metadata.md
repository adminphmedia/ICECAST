---
title: Song titles and connections
summary: Where the title comes from and where it is sent
category: Programme and music
audience: all
---
## Where the title comes from
The inputs have an order. The first one with a fresh title counts. A playout program always comes before all of them.

| Input | Use |
|---|---|
| From the stream | the encoder sends the title with the sound; the default |
| JSON, XML or text | the server reads an address of another system every few seconds |
| Incoming call | another system sends the title to an address with a key |

For JSON and XML say where the value is: `now.artist`, `songs[0].title`, or in XML `track/title` or `track@artist`. **Try it** shows the real answer and the result.

**Out of date after** says how long the last title holds. Then the next input takes over.

## Adjustments
Rules can replace text or hide an item, for example titles of commercials. You can also swap the artist and title, remove additions such as *(Official Video)* and fix titles written in capitals only. A **delay** aligns the title with the sound.

**Look for covers** sends the artist and title to the public search of Apple. Nothing is sent anywhere until you turn it on.

## Connections
Every connection has its triggers: a new song, the start of a programme, a live entry, the station going on or off air, a request, a new episode, an incident and others.

- **Social networks**: Discord, Telegram, Mastodon, Bluesky. An interval limits the number of posts.
- **Directories**: TuneIn and radio.de. You need partner keys from them.
- **Web analytics**: Matomo and Google Analytics. A finished listening is sent without the IP address.
- **Webhook**: a signed JSON message for your own system. The signature is in the header `X-Orca-Signature`.
- **Any address**: the address and body are templates, for example `https://example.org/?a={artist}&t={title}`.
- **RadioHub and RegioPLAY**: a general JSON message. The exact form will follow their description.

Templates know `{artist}`, `{title}`, `{album}`, `{station}`, `{url}`, `{listeners}`, `{programme}`, `{host}`, `{time}` and `{artwork}`.

The **history** shows every delivery with the answer. Failed ones are repeated. An old song title is repeated only once.

## DAB+ and hybrid radio
The text for displays is at `/api/v1/public/stations/{slug}/dls.txt` in the ODR-PadEnc format with DL Plus. The picture is at `/slide`, the schedule at `/spi/SI.xml` and `/spi/20270101_PI.xml`. When the administration is down, DAB+ goes on and only the text stops changing.
