---
title: Metadata a přehrávače
summary: Názvy skladeb, stránka přehrávače, vložení na web a vlastní doména
category: Vysílání
audience: all
---
## Odkud se berou názvy skladeb
1. Z enkodéru, když je posílá se zvukem.
2. Z vysílacího programu přes API s klíčem stanice.
3. Z ručního zadání v **Metadata Engine**.

Když název chybí, použije se náhradní text stanice.

### Zápis přes API
```
curl -X POST https://stream.example.org/api/v1/stations/ID/metadata \
  -H "Authorization: Bearer KLIC" -H "Content-Type: application/json" \
  -d '{"artist":"Interpret","title":"Skladba"}'
```
Klíč vytvoříš v **API a integrace**. Dej mu jen oprávnění `metadata:write` a jen jednu stanici.

## Hotový přehrávač
Každá aktivní stanice má stránku `https://stream.example.org/player/KRATKY-NAZEV`. Na web ji vložíš takto:
```
<iframe src="https://stream.example.org/player/moje-radio" width="100%" height="220" style="border:0" allow="autoplay"></iframe>
```
Barvu a logo převezme z nastavení stanice. Jazyk se řídí prohlížečem, vynutíš ho pomocí `?lang=cs` nebo `?lang=en`.

## Soubory pro přehrávače
- `/api/v1/public/stations/KRATKY-NAZEV.m3u`
- `/api/v1/public/stations/KRATKY-NAZEV.pls`

## Vlastní doména rádia
1. U poskytovatele domény nasměruj například `live.mojeradio.cz` na server.
2. Přidej ji u stanice v části **Domény** a klikni na **Ověřit**.
3. Certifikát se vystaví při první návštěvě. Hlavní stránka domény ukáže přehrávač a streamy hrají na stejných adresách, například `https://live.mojeradio.cz/moje-radio.mp3`.
