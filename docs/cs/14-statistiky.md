---
title: Statistiky a exporty
summary: Co jednotlivá čísla znamenají a jak je stáhnout
category: Data
audience: all
---
## Co znamenají čísla
| Údaj | Význam |
|---|---|
| Posluchači teď | počet připojení v tuto chvíli |
| Maximum | nejvyšší počet současně připojených |
| Průměr | průměrný počet posluchačů v čase |
| Hodiny poslechu | součet délky všech připojení |
| Relace | jedno ukončené připojení |
| Unikátní posluchači | odhad podle kombinace IP adresy a přehrávače |
| Dostupnost | podíl času, kdy stream běžel |

Unikátní posluchači jsou odhad. Lidé za jednou firemní sítí mohou splynout a jeden člověk na telefonu a počítači se počítá dvakrát. Relace se započítá až po skončení, proto dnešní čísla během dne rostou.

## Rozpady
Poslech rozdělíš podle země, přehrávače, streamu, formátu, serveru, webu, ze kterého posluchač přišel, a podle hodin a dnů v týdnu. Země je vidět, jen když správce nahrál databázi zemí.

## Skladby
Historie ukazuje, co hrálo a kolik lidí poslouchalo. *Nejhranější* skladby řadí podle počtu přehrání. Obojí závisí na tom, zda studio posílá názvy skladeb.

## Export
1. Vyber období.
2. Zvol data: vývoj v čase, relace, skladby nebo rozpad.
3. Klikni na **Stáhnout CSV**.

Soubor je v UTF-8 se středníky, takže ho Excel v češtině otevře správně.

## Jak dlouho se data uchovávají
Výchozí hodnoty jsou 400 dní pro souhrny a 90 dní pro jednotlivé relace. Po 30 dnech se IP adresy zkrátí. Správce to změní v **Nastavení**.
