---
title: Kdo smí poslouchat
summary: Omezení podle země, sítě, vstupenky a počtu spojení
category: Publikum
audience: admin
---
## Možnosti
| Omezení | Co dělá |
|---|---|
| Země | povolí jen vybrané země, nebo je naopak zakáže |
| Sítě | zakáže adresy; povolené sítě ostatní omezení neřeší |
| Vstupenka | bez platného kódu v adrese stream nehraje |
| Spojení z jedné adresy | nejvýš zvolený počet najednou |

O vstupu rozhoduje přímo vysílací server, takže omezení platí i bez administrace. Už připojeného posluchače změna neodpojí.

## Země
Je potřeba databáze GeoLite2, kterou nahraješ v nastavení. Adresa, kterou databáze nezná, má vstup povolený. Omezení obejde VPN.

## Vstupenky
Vstupenka je kód na konci adresy, `?token=…`, s časem platnosti. Pro partnera ji vytvoříš u stanice. Přehrávač stanice si ji vyřídí sám. **Zneplatnit** ukončí všechny dosavadní vstupenky.

Pro vlastní aplikaci vytváří vstupenky tvůj server přes API.

## Na co to neplatí
Výstup HLS se skládá z obyčejných souborů a tato omezení se na něj nevztahují. Stanici, kterou chceš opravdu chránit, dej jen výstupy Icecast.

Během několika sekund při aktualizaci vysílacího serveru se noví posluchači chráněné stanice nepřipojí. Připojení poslouchají dál.
