---
title: Troubleshooting
summary: The most common problems and what to do about them
category: Management
audience: admin
---
| Symptom | Cause and solution |
|---|---|
| The encoder reports a wrong password (401) | Check the user, mount and password. If in doubt, generate a new one. |
| The encoder reports that the mount is in use (403 or 409) | Another encoder already sends to the same mount. Turn it off or use a second source. |
| The encoder does not connect at all | Check the firewall of the server and the studio, and port 8000. |
| The source is connected but the backup plays | The source is silent, waits for the stability time, was set aside after frequent failures, or a manual switch is on. |
| The stream plays in a player but not on the website | The website uses HTTPS and the stream address does not. Use the `https://` address without a port. |
| The stream is delayed | A few seconds are normal. Reduce the burst at the mount and the buffer in the encoder. |
| Listeners lose the stream | Check the load of the server's connection. A lower bitrate or another server helps. |
| Song titles are missing | The encoder does not send them. Turn them on there, or send them through the API. |
| Countries of listeners are missing | There is no country database on the server, see *Server installation*. |
| A change waits for deployment | The node is offline. It broadcasts with the old settings and takes over the change once connected. |
| The certificate was not issued | The DNS record does not point to the server, or ports 80 and 443 are closed. |

## What repairs itself
The agent watches all processes. When an audio process or Icecast crashes, it starts it again within seconds. It restarts an Icecast that runs but does not answer for half a minute. You find each of these actions in the activity list.

## Commands on the server
```
docker compose ps              # what is running
docker compose logs -f node    # broadcasting
docker compose logs -f api     # administration
```
