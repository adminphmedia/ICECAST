---
title: More servers and relays
summary: Nodes, instances, sharing the load and relaying other streams
category: Icecast
audience: admin
---
## Nodes and instances
A **node** is one server. It runs an agent that takes settings from the administration and runs the broadcast. An **instance** is one running Icecast on a node. One node and one instance are enough for most uses.

## Adding a server
1. In **Icecast servers** click **Add node** and enter a name and location.
2. You get a command with a one-time code, valid for one hour.
3. On the new server with Docker, download the repository and run the command in it. Fill in the public name of the server too, so that it gets its own certificate.
4. The node shows *Online* within a minute.

The new node connects out to the administration, so it needs no open port for management. Open the port of its Icecast for listeners.

## Relay
A relay takes a stream from another Icecast and offers it to its own listeners. The original server sends the data only once.

1. In **Relays** add a local address and one or more source addresses. The later ones serve as backups.
2. The option *On demand* fetches the stream only while someone listens. The first listener waits a moment.

## Master and slave server
A slave server takes over all public mounts of the master. Enter its address, port and relay password. The list is refreshed every 15 to 3600 seconds.

## Icecast KH
An instance can use the KH variant instead of Icecast 2.5. Choose it when you need its behaviour. It does not have the roles and events of Icecast 2.5. The default is Icecast 2.5.

## Maintenance
Switch a node to maintenance before you work on it. Warnings about it being unavailable then do not appear. Restarting an instance disconnects listeners and encoders, and most reconnect by themselves.
