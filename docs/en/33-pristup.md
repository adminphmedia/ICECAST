---
title: Who may listen
summary: Limits by country, network, ticket and number of connections
category: Audience
audience: admin
---
## Options
| Limit | What it does |
|---|---|
| Countries | lets in only the chosen countries, or keeps them out |
| Networks | blocks addresses; allowed networks skip the other limits |
| Ticket | without a valid code in the address the stream does not play |
| Connections from one address | at most the chosen number at a time |

The broadcasting server itself decides, so the limits hold without the administration. A change does not disconnect those who already listen.

## Countries
You need the GeoLite2 database, uploaded in the settings. An address the database does not know is let in. A VPN gets around the limit.

## Tickets
A ticket is a code at the end of the address, `?token=…`, with an expiry time. Create one for a partner at the station. The station's player gets its own. **Withdraw** ends all tickets given out so far.

For your own app, your server creates tickets through the API.

## What is not covered
An HLS output is made of ordinary files, and these limits do not apply to it. Give a station you really want to protect only Icecast outputs.

For a few seconds during an update of the broadcasting server, new listeners of a protected station cannot connect. Those connected keep listening.
