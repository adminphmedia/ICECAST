---
title: Getting started
summary: What the system does and how its parts work together
category: Start
audience: all
---
ORCA STREAM broadcasts radio stations on the internet. The studio sends audio to the server. The server processes it, converts it to the formats you need and delivers it to listeners.

## The path of the audio
1. A **source** is where the audio comes from: a studio encoder, the address of another stream, uploaded files or another station.
2. **Routing** sets the order of the sources. The first one with a signal is on air.
3. **Audio processing** evens out the loudness and catches peaks.
4. An **output** is a finished stream in one format, for example MP3 128 kb/s.
5. **Icecast** sends the output to all listeners.

## Who sees what
| Role | What they can do |
|---|---|
| Administrator | everything, including servers and users |
| Operator | sees all stations and switches sources, cannot change settings |
| Customer | data of all their stations |
| Station | data and statistics of their own station |

## What keeps running when something fails
Broadcasting does not depend on the administration. When the administration, the API or the database stops, stations play on with the last settings and backup sources still take over by themselves. After recovery, events from the outage are added to the history with their real time.

## Where to start
- Administrator: *Server installation*, then *Your first station*.
- Radio staff: *Guide for stations*.
