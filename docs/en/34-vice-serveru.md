---
title: More servers and takeover after a failure
summary: Spreading listeners, a standby server and maintenance without an outage
category: Icecast
audience: admin
---
## What you need
A second server added as described in *More servers*. Both need their public address filled in, and each must reach the Icecast port of the other (usually 8000).

## Spreading listeners
1. Open **Failover and servers** of the station and choose the Icecast that will offer the stream too.
2. Give listeners the common address `https://your-domain/listen/short-name`. It sends every new listener to a server that works.
3. Servers can have countries, a position and a maximum of listeners. These and the load decide.

When a server stops answering, new listeners stop going there within a minute. Those who listened there have to connect again; our player does it by itself.

## Standby server
Choose the **standby server** and switch on **automatic takeover**. The standby keeps a copy of the music in advance. When the main server is silent for the chosen time and no other probe hears the station, the standby starts broadcasting. The station returns by hand with **Move**, so that it does not travel back and forth.

## What a takeover cannot do
- The studio must be able to send to the standby too. ORCA RadioAir gets its address in advance, enter it by hand in other programs.
- Listeners with a direct address of the failed server are not redirected.
- HLS stays on the main server only.
- When the administration itself is down, the broadcast goes on, but nobody decides about a takeover and the common address does not redirect.

## Maintenance of a server
**Empty the server** stops sending new listeners and disconnects the present ones in parts during the chosen time. If a station has no other working server, its listeners stay. Update servers one by one: empty, update, end the maintenance, go on with the next.

## Way in the network
**Measure the way** shows losses and delay between the server and another computer.
