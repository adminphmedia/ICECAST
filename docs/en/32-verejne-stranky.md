---
title: Public pages and the player
summary: The player, schedule, requests and an app for the phone
category: Audience
audience: all
---
## What a station gets
| Address | Content |
|---|---|
| `/player/{slug}` | the player with the title and cover |
| `/player/{slug}/schedule` | the schedule of the week |
| `/player/{slug}/history` | what was played |
| `/player/{slug}/requests` | song requests |
| `/player/{slug}/on-demand` | listening on demand |
| `/player/{slug}/qr.svg` | a QR code for a poster |

You can place every page in your website with an `<iframe>`; `?embed=1` leaves out the margins and the menu. The language follows the browser, or set it with `?lang=en`.

## Appearance
Set the colour and logo of the station. **Own style** adds CSS rules. A song without a cover gets the default picture.

## An app for the phone
The listener chooses *Add to Home screen* in the browser. The player then opens like an app and plays with the screen locked.

## Going back
When the station has an HLS output with a longer window, the player offers going back in the live broadcast. Set the length of the window at the output, four hours at most. When the station has a programme and the window reaches back to the start of the show on air, the button **From the start of the programme** appears too.

## Requests
The listener chooses a song from the library. Limit the offer to categories and the number of requests per hour. With **Approve** a request waits for you, otherwise it goes straight to the AutoDJ queue.

## AirPlay
In Safari the AirPlay button appears by itself when the network has a device that supports it. There is nothing to set.

## Chromecast
The button for TVs and speakers loads a script from Google. It is therefore off until you turn it on.
