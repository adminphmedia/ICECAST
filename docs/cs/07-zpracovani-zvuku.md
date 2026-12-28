---
title: Zpracování zvuku
summary: Hlasitost, kompresor, ekvalizér a limiter
category: Vysílání
audience: admin
---
Zpracování platí pro celou stanici a pro všechny výstupy s převodem formátu.

## Pořadí úprav
Vstupní zesílení, filtry, ekvalizér, kompresor, srovnání hlasitosti, šířka sterea, výstupní zesílení a nakonec limiter.

## Co která úprava dělá
| Úprava | Kdy pomůže | Rozumný začátek |
|---|---|---|
| Srovnání hlasitosti | skladby jsou různě hlasité | −16 LUFS |
| Kompresor | poslech v autě a v hluku | −18 dB, poměr 2 : 1 |
| Filtr hloubek | dunění mikrofonu | 30 až 80 Hz |
| Ekvalizér | úprava barvy zvuku | změny do 3 dB |
| Limiter | ochrana před zkreslením | −1 dB, nech zapnutý |

## Postup
1. Začni jen srovnáním hlasitosti a limiterem.
2. Poslouchej na běžných reproduktorech i ve sluchátkách.
3. Přidávej po jedné úpravě a po každé porovnej výsledek.

Když zvuk ze studia prochází vlastním procesorem, nech tady jen limiter. Dvojí komprese zní unaveně.

Uložení změny posluchače krátce odpojí, viz *Výstupy a formáty*.

## Master_Me
Hotový řetězec úprav v jednom. Vyrovná hlasitost, doladí barvu a pohlídá špičky. Vyber předvolbu (streamování, podcast, EBU R128, řeč, hudba) a cílovou hlasitost. Jednotlivé ovladače měň, jen když víš, co dělají. Vlastní kompresor, AGC a vícepásmovou úpravu při něm vypni.

## Jiná úprava pro řeč a hudbu
Zapni **Jiná úprava pro řeč** a nastav jen to, co má být u řeči jinak. Server pozná, co hraje, a po nastavené době přejde na druhou úpravu. Nahoře vidíš, co právě poznal. Moderátor mluvící přes hudbu se může počítat jako hudba.

## Srovnání před a po
Klikni na **Porovnat před a po** a vyber délku, 30 sekund stačí. Dostaneš dvě nahrávky téhož místa a čísla k nim: hlasitost, dynamiku, špičky, barvu a stereo. Vysílání se nepřeruší. Srovnání se po 30 dnech samo smaže.
