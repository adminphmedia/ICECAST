---
title: Server installation
summary: Requirements, installation with one command and the first sign-in
category: Start
audience: admin
---
## What you need
- A Linux server (64-bit, x86) with a public IP address and administrator rights.
- Docker with the Compose plugin.
- A domain, for example `stream.example.org`, with a DNS record pointing to the server.
- Open ports **80** and **443** for listeners and the administration, and **8000** for studio encoders.

Capacity: each output that converts the format uses part of one processor core. Bandwidth is *number of listeners × bitrate*. A thousand listeners at 128 kb/s need 128 Mb/s.

## Installation
```
git clone -b stable https://github.com/adminphmedia/ICECAST.git orca
cd orca
./install.sh stream.example.org https://my-app.lovable.app
```
The first value is the domain of the server, the second is the address of the administration. The script creates the file `.env` with random passwords, builds the programs and starts them. The first run takes several minutes. At the end it prints a **one-time code** for the first sign-in.

## First sign-in
1. In the administration, set the variable `VITE_API_URL` to the address of the server, for example `https://stream.example.org`, and `VITE_DEMO` to `false`. When the server itself shows the administration (`./ui.sh setup`, see the chapter on updates), this is set by itself.
2. Open the administration. It has no administrator yet, so it offers to create one.
3. Enter the one-time code, a name and a password.
4. Turn on two-step verification in the account menu.

## Back up the .env file
The file `.env` contains the key `ORCA_MASTER_KEY`. It encrypts stored passwords and backups. **Without it nobody can restore a backup.** Keep a copy outside the server, ideally in a password manager, and never put it in the repository.

## HTTPS
The server requests and renews the certificate for its domain by itself. This needs a correct DNS record and open ports 80 and 443. Over HTTPS, streams have an address without a port, for example `https://stream.example.org/radio.mp3`. Browsers on HTTPS pages do not play streams without HTTPS, so always use this address on websites.

## E-mail
Set up outgoing mail in the administration in **Settings → Outgoing mail**. Forgotten passwords and notifications need it.

## Countries of listeners
The server cannot tell the country by itself. It needs a database in the MMDB format, for example GeoLite2 City by MaxMind (free after registration, under their licence). Upload it with `docker compose cp GeoLite2-City.mmdb api:/data/geoip.mmdb` and run `docker compose restart api`.
