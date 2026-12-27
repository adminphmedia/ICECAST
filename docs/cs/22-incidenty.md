---
title: Incidenty a dostupnost
summary: Jak se z problémů stane jeden incident, kdo ho řeší a jak se počítá dostupnost
category: Dohled
audience: all
---
## Jak incident vzniká
Problém musí trvat dobu nastavenou v pravidle, teprve pak vznikne incident. Všechny problémy jedné stanice, které přijdou spolu, patří do jednoho incidentu. Když přestane odpovídat celý server, spojí se do jednoho incidentu všechny jeho stanice.

Název a závažnost určuje nejhorší problém. Server k němu napíše pravděpodobnou příčinu, například *Studio se odpojilo od serveru*.

## Co s ním dělat
1. **Převzít** znamená, že se o něj staráš. Upozornění se dál neposílají.
2. **Přidat poznámku** zapíše, co jsi zjistil nebo udělal.
3. **Vyřešit** ho uzavře ručně. Většinou to není potřeba: po minutě bez problému se uzavře sám.

U incidentů se zvukem najdeš nahrávku asi dvou minut kolem začátku, takže si poslechneš, co se stalo.

## Servisní okno
Před plánovanou prací založ servisní okno pro stanici, server nebo všechno. Problémy se zapíšou, ale nikoho nevzbudí a do dostupnosti se nepočítají.

## Dostupnost
Za výpadek se počítá, když posluchač nic neslyší: stream nejde přehrát, je v něm ticho nebo nefunguje veřejná adresa. Vysílání ze zálohy výpadek není.

- **MTTR** je průměrná doba, za kterou se vysílání obnoví.
- **MTBF** je průměrná doba mezi výpadky.
- **Cíl** nastavíš pro všechny v pravidlech, nebo zvlášť u stanice. Obvyklé je 99,9 %, tedy asi 43 minut za měsíc.

Když se přeruší jen spojení mezi serverem a administrací, vysílá se dál. Po obnovení se to pozná z naměřených dat a výpadek se nezapočítá.
