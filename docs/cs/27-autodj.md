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

## Skupiny playlistů
Skupina střídá playlisty v přesném pořadí, třeba *hit, novinka, hit, starší skladba*.

1. Založ playlisty, ze kterých se má vybírat. Když mají hrát jen ve skupině, dej jim druh **Jen podle programu**.
2. Založ další playlist, zvol obsah **Skupina** a přidej je v pořadí, v jakém mají hrát. U každého nastav, kolik skladeb zahraje za sebou.
3. Nastav skupině druh, dny a hodiny jako u každého playlistu.

Každý člen pokračuje tam, kde minule skončil. Stejný playlist může být ve skupině vícekrát a skupina může obsahovat další skupinu, nejvýš pět úrovní. Vypnutý playlist a playlist mimo své hodiny se přeskočí. Playlist, který je ve skupině, nejde smazat, dokud ho z ní neodebereš.

## Fronta
Ve frontě vidíš, co bude hrát. Skladbu můžeš přidat, posunout, vyřadit nebo přeskočit. **Náhled** ukáže až 200 dalších skladeb a nic nezmění.

## Hlasitost a začátky skladeb
Každou novou skladbu server změří: zjistí hlasitost, ticho na začátku a na konci a skladbu vyrovná. Soubor zůstane beze změny. Hodnoty můžeš ručně upravit.

## Přechody mezi skladbami
Délku prolnutí nastavuje zdroj **AutoDJ**. U jednotlivé skladby ji můžeš změnit:

| Pole | Co dělá |
|---|---|
| Náběh | za jak dlouho skladba zesílí na plnou hlasitost |
| Doznění | jak dlouho před koncem se ztlumuje; 0 = nechá konec, jak je |
| Překrytí | kolik sekund před jejím koncem začne další skladba |

Prázdné pole znamená nastavení zdroje. Nejvíc je 15 sekund.

Volba **Podle hlasitosti** ve zdroji AutoDJ začne další skladbu ve chvíli, kdy předchozí opravdu utichne. Dlouhé doznění se překryje víc, tvrdý konec skoro vůbec. Hodnota zadaná u skladby má přednost. Přepnutí této volby krátce přeruší AutoDJ. Když je prolnutí 0 a přechody jsou běžné, překrytí skladby se nepoužije.

## Kontrola knihovny
**Knihovna → Kontrola** ukáže tři seznamy:

- **Duplicity**: stejný soubor, stejné ISRC, nebo stejný interpret, název a podobná délka. **Sloučit** nechá jednu skladbu, převezme místa ostatních v playlistech a zbylé soubory smaže.
- **Nezařazené**: skladby, které nejsou v žádném playlistu, takže se samy nezahrají.
- **Nečitelné**: soubory, které se nepodařilo přečíst. AutoDJ je vynechává. Po opravě je nahraj znovu, nebo klikni na **Zkusit znovu**.

## Obal skladby
U skladby můžeš nahrát vlastní obal (JPEG, PNG nebo WebP do 10 MB). Ukáže se v přehrávačích i v historii. Zvukový soubor se nezmění a **Vrátit původní** obnoví obal ze souboru.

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
