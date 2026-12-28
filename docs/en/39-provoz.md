---
title: Operation: status, capacity and quality
summary: Public status page, SLA, capacity, copies of backups and bulk changes
category: Management
audience: admin
---
## Public status page
Customers see at `/status` whether their stations are on air and the availability by days. Choose stations and switch it on in **Settings**. An incident appears there once you write its **public text**.

## Final report of an incident
The draft is made from measured facts. What the system does not know is marked *(to be added)*. An alarm that does not belong to the incident can be **split off**.

## Quality and SLA
The quality score has five parts and you set their weights. The ranking compares stations; the SLA table shows availability, mean time to repair (MTTR) and between failures (MTBF). Download it as CSV.

## Experience of listeners
Our player reports how fast listening started and how often it stopped. It sends nothing about the person. Other players do not give these facts.

## Capacity
Shows the load of servers, when the disk or line will be full if the development goes on, and how many stations still fit. A new station goes to the server with the most room when you choose none. The forecast appears after two days of measuring.

## Disks and containers
Every five minutes the server writes down the health of disks and the state of containers. Install `smartmontools` for disks. A virtual machine usually does not see its disks and temperatures, watch them on the host.

## Backups elsewhere and their test
Copies of backups go to S3 or to the folder from the line `ORCA_BACKUP_COPY_DIR` of the file `.env`, for example on a NAS. Once a week the newest backup is really restored beside the live data and thrown away. The result is in the settings.

## Prometheus
Address `/api/v1/metrics` with an API key that has the permission *system:read*.

## Moving from another server
**Import** reads stations and streams from the address of another Icecast or AzuraCast. Passwords, music and playlists cannot be carried over.
