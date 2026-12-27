---
title: Incidents and availability
summary: How problems become one incident, who handles it and how availability is counted
category: Supervision
audience: all
---
## How an incident starts
A problem must last for the time set in its rule before it becomes an incident. All problems of one station that come together belong to one incident. When a whole server stops responding, all of its stations are joined in one incident.

The worst problem gives the incident its name and severity. The server adds a probable cause, for example *The studio is disconnected from the server*.

## What to do with it
1. **Take over** means you are looking after it. No more notifications are sent.
2. **Add a note** records what you found or did.
3. **Resolve** closes it by hand. Usually this is not needed: after a minute without a problem it closes by itself.

Incidents about audio come with a recording of about two minutes around the start, so you can hear what happened.

## Maintenance window
Before planned work, create a maintenance window for a station, a server or everything. Problems are recorded, but nobody is woken up and they do not count into availability.

## Availability
An outage is when a listener hears nothing: the stream cannot be played, there is silence in it, or the public address does not work. Playing from a backup is not an outage.

- **MTTR** is the average time to recover.
- **MTBF** is the average time between outages.
- Set the **target** for everybody in the rules, or for a single station. 99.9 % is common, which is about 43 minutes a month.

If only the connection between a server and the administration fails, the broadcast goes on. After it recovers, the measured data prove it and no outage is counted.
