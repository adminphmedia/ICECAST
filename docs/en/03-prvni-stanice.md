---
title: Your first station
summary: From creating a station to the first playback
category: Start
audience: admin
---
1. Open **Radio stations** and click **New station**. Enter the name. The short name (slug) is used in addresses, for example `my-radio`.
2. In **Audio sources** add a source of the type *Studio input*. The system generates a password. It is shown only once, so copy it right away.
3. Add a second source of the type *Playlist* and upload emergency music. It plays when the studio fails.
4. In **Transcoding** add an output, for example MP3 128 kb/s with the address `/my-radio.mp3`.
5. Wait until the station shows **Deployed**. This usually takes up to half a minute.
6. In the studio encoder enter the details from the chapter *Sources and encoders* and start broadcasting.
7. Click play on the station card.

## When there is silence
Look at the source. *Offline* means the encoder has not connected. *Silent* means it is connected but sends no sound. See the chapter *Troubleshooting*.

## Access for the radio
Create a user with the role *Station* in **Security** and assign the station. The user gets a temporary password and changes it at the first sign-in. They see only their own data and statistics.

## Music rights
Broadcasting music on the internet usually needs a licence from both the authors and the record producers, in the Czech Republic typically OSA and INTERGRAM. Check the terms with them before you start. You can export lists of played songs and listening figures from *Statistics*.
