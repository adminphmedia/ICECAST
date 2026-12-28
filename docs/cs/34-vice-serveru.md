---
title: Více serverů a převzetí po výpadku
summary: Rozložení posluchačů, záložní server a údržba bez výpadku
category: Icecast
audience: admin
---
## Co k tomu potřebuješ
Druhý server přidaný podle kapitoly *Další servery*. Oba musí mít vyplněnou veřejnou adresu a servery se navzájem musí dovolat na port Icecastu (obvykle 8000).

## Rozložení posluchačů
1. U stanice otevři **Failover a servery** a vyber Icecast, který bude stream také nabízet.
2. Posluchačům dej společnou adresu `https://tvoje-domena/listen/zkratka-stanice`. Ta každého nového posluchače pošle na funkční server.
3. U serverů můžeš nastavit země, polohu a nejvyšší počet posluchačů. Podle nich a podle zatížení se server vybírá.

Když některý server přestane odpovídat, noví posluchači na něj do minuty nejdou. Ti, kdo na něm poslouchali, se musí připojit znovu; náš přehrávač to udělá sám.

## Záložní server
Vyber **záložní server** a zapni **automatické převzetí**. Záložní server si předem drží kopii hudby. Když se hlavní server odmlčí na nastavený čas a žádná jiná sonda stanici neslyší, záložní začne vysílat. Zpět se stanice vrací ručně tlačítkem **Přesunout**, aby se nestěhovala sem a tam.

## Co převzetí neumí
- Studio musí umět posílat i na záložní server. ORCA RadioAir jeho adresu dostane předem, v jiném programu ji zadej ručně.
- Kdo má přímou adresu nefunkčního serveru, nepřesměruje se.
- HLS zůstává jen na hlavním serveru.
- Když nejde samotná administrace, vysílání běží dál, ale nikdo nerozhodne o převzetí a společná adresa nepřesměruje.

## Údržba serveru
**Vyprázdnit server** přestane posílat nové posluchače a současné po částech odpojí během zvolené doby. Pokud stanice nemá jiný funkční server, posluchači zůstanou. Aktualizuj servery po jednom: vyprázdni, aktualizuj, ukonči údržbu a pokračuj dalším.

## Cesta v síti
**Změřit cestu** ukáže ztráty a zpoždění mezi serverem a zvoleným počítačem.
