---
title: Icecast settings
summary: General details, limits, ports, headers, events and directories
category: Icecast
audience: admin
---
Changes are first saved to a **draft**. They affect the broadcast only after you click **Apply**, see *Applying changes and logs*.

## General
The **hostname** is the public name of the server. It appears in links and directories, so it must not stay `localhost`. The location and the administrator contact are public.

## Limits
| Option | Meaning |
|---|---|
| Clients | the highest number of connections, including sources and administration |
| Sources | the highest number of connected sources |
| Queue | how much data a slow listener may lag behind before being disconnected |
| Burst | how much data a listener gets at the start, must be smaller than the queue |
| Time limits | how long a connection may stay inactive |

Stations use one Icecast source for each of their sources and outputs. Raise the limit when you have many stations.

## Ports
The basic port is 8000. If you add another, open it in the firewall too. Ports 8000 to 8079 are also available over HTTPS at `/_8010/mount`. The system detects a port that is in use beforehand and keeps the original settings running.

## TLS
For listeners at the address without a port, the web server provides HTTPS by itself. You need your own certificate only for encrypted connections directly to Icecast, for example from an encoder. Upload it in *Files and certificates* and then choose it at the port.

## HTTP headers
The header `Access-Control-Allow-Origin` lets websites read the stream with a script. An ordinary player on a website does not need it.

## Aliases
An alias gives a stream another address. It is useful when a name changes and old links should still work.

## Events
On an event, such as a source connecting, Icecast can call a web address or write a message to the log. For security, allow it to run programs only where there is no other way.

## Public directories
A directory (YP) lists your stream among radio stations, for example on `dir.xiph.org`. It needs a hostname, a name, a genre and the *Public* option turned on at the output.
