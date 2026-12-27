---
title: Výstupy a formáty
summary: Který formát zvolit, průchod bez převodu a vysílání na cizí server
category: Vysílání
audience: admin
---
## Který formát zvolit
| Formát | Datový tok | Vhodný pro |
|---|---|---|
| MP3 | 128 až 192 kb/s | největší kompatibilita, hraje všude |
| AAC | 96 až 128 kb/s | lepší zvuk než MP3 při stejném toku |
| HE-AAC | 48 až 64 kb/s | mobilní data |
| HE-AAC v2 | 24 až 40 kb/s | velmi pomalé připojení, stereo |
| Opus | 64 až 96 kb/s | moderní prohlížeče, výborná kvalita |
| Ogg Vorbis | 96 až 160 kb/s | starší otevřený formát |
| FLAC | podle zvuku | bez ztráty kvality, velký objem dat |

Dobrý začátek je MP3 128 kb/s a k němu HE-AAC 64 kb/s.

## Průchod bez převodu
Když u výstupu nevybereš profil, server pošle zvuk přesně tak, jak přišel ze studia. Nezatíží procesor a nezhorší kvalitu. Nefunguje ale zpracování zvuku a záložní zdroje by měly mít stejný formát.

## Vysílání na jiný server
Výstup typu *Vzdálený server* pošle stream na cizí Icecast nebo Shoutcast, například k poskytovateli distribuce. Když cílový server vypadne, systém se připojuje znovu a ostatní výstupy běží dál.

## Změny za provozu
Úprava zpracování nebo výstupů spustí nový zvukový proces vedle starého. Po převzetí se posluchači **krátce odpojí** a přehrávače se připojí znovu, obvykle do pár sekund. Změny proto dělej mimo hlavní vysílací čas. Přepínání zdrojů posluchače neodpojuje.

## Licence kodeků
Na formáty AAC a HE-AAC se mohou vztahovat patenty a knihovna FDK AAC má vlastní licenční podmínky. Před komerčním použitím je posuď. MP3, Opus, Vorbis a FLAC toto omezení nemají.
