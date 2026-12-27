---
title: Začínáme
summary: Co systém umí a jak jeho části spolupracují
category: Začátek
audience: all
---
ORCA STREAM vysílá rozhlasové stanice na internet. Studio pošle zvuk na server, server ho upraví, převede do potřebných formátů a rozdělí posluchačům.

## Cesta zvuku
1. **Zdroj** je místo, odkud zvuk přichází: enkodér ve studiu, adresa jiného streamu, nahrané soubory nebo jiná stanice.
2. **Směrování** určí pořadí zdrojů. Hraje první, který má signál.
3. **Zpracování zvuku** srovná hlasitost a ohlídá špičky.
4. **Výstup** je hotový stream v jednom formátu, například MP3 128 kb/s.
5. **Icecast** pošle výstup všem posluchačům.

## Kdo co vidí
| Role | Co může |
|---|---|
| Správce | všechno včetně nastavení serverů a uživatelů |
| Operátor | vidí všechny stanice a přepíná zdroje, nastavení nemění |
| Zákazník | data všech svých stanic |
| Stanice | data a statistiky své stanice |

## Co běží, když něco nejde
Vysílání nezávisí na administraci. Když se zastaví administrace, API nebo databáze, stanice hrají dál s posledním nastavením a záložní zdroje se dál přepínají samy. Po obnovení se události z doby výpadku doplní do historie i se správným časem.

## Kde začít
- Správce: *Instalace serveru* a potom *První stanice*.
- Pracovník rádia: *Průvodce pro stanici*.
