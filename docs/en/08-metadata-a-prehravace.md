---
title: Metadata and players
summary: Song titles, the player page, embedding on a website and your own domain
category: Broadcasting
audience: all
---
## Where song titles come from
1. From the encoder, when it sends them with the audio.
2. From the playout software through the API with a station key.
3. From manual entry in the **Metadata Engine**.

When there is no title, the replacement text of the station is used.

### Sending through the API
```
curl -X POST https://stream.example.org/api/v1/stations/ID/metadata \
  -H "Authorization: Bearer KEY" -H "Content-Type: application/json" \
  -d '{"artist":"Artist","title":"Song"}'
```
Create the key in **API and integrations**. Give it only the permission `metadata:write` and only one station.

## Ready-made player
Every active station has a page at `https://stream.example.org/player/SHORT-NAME`. Embed it on a website like this:
```
<iframe src="https://stream.example.org/player/my-radio" width="100%" height="220" style="border:0" allow="autoplay"></iframe>
```
It takes the colour and logo from the station settings. The language follows the browser, force it with `?lang=cs` or `?lang=en`.

## Files for players
- `/api/v1/public/stations/SHORT-NAME.m3u`
- `/api/v1/public/stations/SHORT-NAME.pls`

## The radio's own domain
1. At your domain provider, point for example `live.myradio.com` to the server.
2. Add it to the station under **Domains** and click **Verify**.
3. The certificate is issued on the first visit. The home page of the domain shows the player and streams play at the same addresses, for example `https://live.myradio.com/my-radio.mp3`.
