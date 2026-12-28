---
title: AutoDJ a knihovna hudby
summary: Server hraje hudbu sám podle playlistů, i bez studia
category: Program a hudba
audience: all
---
## Co AutoDJ dělá
AutoDJ vybírá skladby z knihovny stanice a hraje je bez studia. Může být hlavním programem, nebo zálohou, která naskočí, když studio vypadne. Vybírá přímo vysílací server, takže hraje dál i při výpadku administrace.

## Nastavení krok za krokem
1. V **Knihovně** nahraj skladby. Interpreta, název, album, ISRC a autora si server přečte ze souboru.
2. Založ aspoň jeden **playlist**.
3. Ve zdrojích stanice přidej zdroj **AutoDJ**. Priorita určuje, zda hraje před studiem, nebo až po něm.

## Druhy playlistů
| Druh | Kdy hraje |
|---|---|
| Rotace | pořád; váha určuje, jak často proti ostatním |
| Po několika skladbách | třeba znělka po každých čtyřech skladbách |
| Po několika minutách | třeba hlášení každých 30 minut |
| Každou hodinu | v danou minutu; volba *Přerušit* nečeká na konec skladby |
| Jen podle programu | pouze když ho zapne pořad v programu |

Do playlistu patří vybrané skladby, celé složky nebo kategorie. Nová skladba ve složce se přidá sama. Playlist může mít povolené dny a hodiny.

Pořadí **Zamíchat** přehraje všechny skladby, než se některá zopakuje. AutoDJ hlídá odstup od stejného interpreta a skladby. Když je skladeb málo, odstup sám zkrátí, aby nevzniklo ticho.

## Fronta
Ve frontě vidíš, co bude hrát. Skladbu můžeš přidat, posunout, vyřadit nebo přeskočit. **Náhled** ukáže až 200 dalších skladeb a nic nezmění.

## Hlasitost a začátky skladeb
Každou novou skladbu server změří: zjistí hlasitost, ticho na začátku a na konci a skladbu vyrovná. Soubor zůstane beze změny. Hodnoty můžeš ručně upravit.

## Nahrávání přes SFTP
Program na plánování hudby může posílat soubory sám. Založ u stanice přístup SFTP. Zvenku je přístup zavřený; otevře ho řádek `ORCA_SFTP_BIND=0.0.0.0` v souboru `.env` a `docker compose up -d`. Port je 2022.

## Hlášení do vysílání
**Hlášení** přehraje nahrávku hned přes to, co právě hraje, na jedné nebo na více stanicích najednou. Potom se program vrátí. Nahrávku pro více stanic vlož do společných souborů.

## Co přeruší vysílání
Přidání nebo odebrání zdroje AutoDJ krátce odpojí posluchače. Změny skladeb, playlistů a programu ne.

## Hlasové vstupy
Moderátor může namluvit vstup předem a server ho vloží mezi dvě skladby, jako by mluvil živě.

1. V **AutoDJ → Hlasové vstupy** klikni na **Nahrát vstup**, nebo vlož soubor.
2. Vyber skladbu **před** a **po**, nebo přesný čas. Když nevybereš nic, vstup zazní na nejbližším přechodu.
3. Nastav, o kolik vstup začne před koncem první skladby a kolik přesáhne do druhé. **Ztlumení hudby** −14 dB obvykle stačí.
4. **Poslechnout přechod** přehraje přesně to, co uslyší posluchač.

Ticho na začátku a konci se ořízne a hlasitost vyrovná samo. Vstup, na který nedošlo, má stav **Neodvysílán**. Uložením ho naplánuješ znovu.
