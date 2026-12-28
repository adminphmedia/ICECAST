---
title: Veřejné stránky a přehrávač
summary: Přehrávač, program, přání a aplikace na telefon
category: Publikum
audience: all
---
## Co stanice dostane
| Adresa | Obsah |
|---|---|
| `/player/{slug}` | přehrávač s názvem skladby a obalem |
| `/player/{slug}/schedule` | program na týden |
| `/player/{slug}/history` | co hrálo |
| `/player/{slug}/requests` | písničky na přání |
| `/player/{slug}/on-demand` | poslech na vyžádání |
| `/player/{slug}/qr.svg` | QR kód na plakát |

Každou stránku vložíš do webu pomocí `<iframe>`; s `?embed=1` je bez okrajů a menu. Jazyk se řídí prohlížečem, nebo ho určíš přes `?lang=cs`.

## Vzhled
Barvu a logo nastavíš u stanice. **Vlastní styl** přidá pravidla CSS. Skladba bez obalu dostane výchozí obrázek.

## Aplikace na telefon
Posluchač zvolí v prohlížeči *Přidat na plochu*. Přehrávač se pak otevírá jako aplikace a hraje i při zamčeném displeji.

## Posun zpět
Když má stanice výstup HLS s delším oknem, přehrávač nabídne posun zpět v živém vysílání. Délku okna nastavíš u výstupu, nejvýš čtyři hodiny. Když má stanice program a okno sahá až na začátek pořadu, ukáže se i tlačítko **Od začátku pořadu**.

## Přání posluchačů
Posluchač vybere skladbu z knihovny. Nabídku omezíš na kategorie a počet přání za hodinu. S volbou **Schvalovat** čeká přání na tebe, jinak jde rovnou do fronty AutoDJ.

## AirPlay
V Safari se tlačítko AirPlay ukáže samo, když je v síti zařízení, které ho umí. Nic se nenastavuje.

## Chromecast
Tlačítko pro televizi a reproduktory načte skript od Googlu. Proto je vypnuté, dokud ho nezapneš.
