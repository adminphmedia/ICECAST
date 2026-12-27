---
title: Záložní zdroje a přepínání
summary: Pořadí zdrojů, hlídání ticha a ruční přepnutí
category: Vysílání
audience: admin
---
## Jak to funguje
Pro každý výstup hraje první zdroj v pořadí, který má signál. Když vypadne nebo ztichne, nastoupí další. Posluchač zůstane připojený a adresa se nemění.

## Nastavení zdroje
| Volba | Výchozí | Co dělá |
|---|---|---|
| Úroveň ticha | −50 dB | co je tišší, považuje se za ticho |
| Doba ticha | 15 s | po jaké době ticha se přepne |
| Doba stability | 30 s | jak dlouho musí obnovený zdroj hrát, než se vrátí |

Pro mluvené slovo nech dobu ticha delší. Pro klasickou hudbu sniž úroveň ticha, třeba na −60 dB. Hodnota 0 u doby ticha hlídání vypne.

## Nestálý zdroj
Když zdroj vypadne pětkrát za deset minut, systém ho odstaví, aby se vysílání nepřepínalo sem a tam. Důvod uvidíš u zdroje. Oprav příčinu a klikni na **Znovu povolit**. Počet výpadků změníš v matici směrování.

## Různé pořadí pro různé výstupy
V **Audio Routing Matrix** má každý výstup vlastní pořadí. Hlavní stream může mít zálohu z druhého studia a nízký datový tok rovnou nouzovou hudbu.

## Ruční přepnutí
1. V matici klikni na zdroj u výstupu, nebo na přepnutí pro celou stanici.
2. Vyber, dokdy má platit.
3. Potvrď.

Přepnutí se projeví během několika sekund. Když vybraný zdroj sám vypadne, hraje dál záloha, takže nevznikne ticho. Zpět na automatiku se vrátíš tlačítkem **Automaticky**.

## Doporučená sestava
1. Hlavní studio.
2. Druhý enkodér na jiném připojení k internetu.
3. Seznam skladeb uložený přímo na serveru. Hraje i bez internetu ve studiu a bez administrace.

Zálohu jednou za měsíc vyzkoušej: vypni enkodér a poslouchej.
