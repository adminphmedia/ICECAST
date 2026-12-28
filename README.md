# ORCA STREAM

Vlastní server pro internetové vysílání rozhlasových stanic: Icecast, zvukové jádro se záložními zdroji, API a statistiky.
A self-hosted internet radio server: Icecast, an audio engine with backup sources, an API and statistics.

## Instalace / Installation
```
./install.sh stream.example.org https://my-app.lovable.app
```
Podrobně / in detail: [česky](docs/cs/02-instalace.md), [English](docs/en/02-instalace.md).

## Části / Parts
| | |
|---|---|
| `api/` | API a databáze / API and database (Node.js 22, Fastify, PostgreSQL) |
| `node/` | vysílání / broadcasting: Icecast 2.5, Liquidsoap, FFmpeg, Master_Me (GPL-3.0), agent |
| `node/icecast-patches/` | opravy Icecastu 2.5.0 / fixes for Icecast 2.5.0 (GPL-2.0, like Icecast) |
| `voip/` | poslech po telefonu / listening by phone: Asterisk (GPL-2.0), `./phone.sh on` |
| `encoder/` | program pro počítač ve studiu / program for a studio computer (Node.js 22, FFmpeg) |
| `ui.sh` | administrace z GitHubu, sestavená a zobrazená serverem / administration from GitHub, built and served here |
| `compose.test.yaml` | zkušební prostředí / test environment: `./install-test.sh` |
| `docs/` | dokumentace a nápovědy CZ a EN / documentation and help texts |
| `deploy/Caddyfile` | HTTPS a rozdělení provozu / HTTPS and routing |
| `test/` | testy proti běžícímu serveru / end-to-end tests |

Vysílání běží dál, i když se API nebo databáze zastaví. / Broadcasting goes on when the API or the database stops.

## Vývoj / Development
```
cd api && npm ci && npm test && npx tsc --noEmit
cd test && API=http://127.0.0.1:8080 ADMIN_PASSWORD=... node broadcast.ts
```
Testy zakládají a mažou stanice a vypínají služby: nespouštěj je na serveru, který vysílá. / The tests create and delete stations and stop services: do not run them on a server that is on air.

Do repozitáře nikdy nedávej soubor `.env`. / Never commit the `.env` file.
