---
title: Nastavení Icecastu
summary: Obecné údaje, limity, porty, hlavičky, události a adresáře
category: Icecast
audience: admin
---
Změny se nejdřív ukládají do **konceptu**. Vysílání ovlivní až tlačítko **Použít**, viz *Použití změn a logy*.

## Obecné
**Hostname** je veřejné jméno serveru. Objeví se v odkazech a adresářích, proto tu nesmí zůstat `localhost`. Umístění a kontakt správce jsou veřejné.

## Limity
| Volba | Význam |
|---|---|
| Klienti | největší počet spojení včetně zdrojů a administrace |
| Zdroje | největší počet připojených zdrojů |
| Fronta | kolik dat smí pomalý posluchač zaostat, než ho server odpojí |
| Burst | kolik dat dostane posluchač hned na začátku, musí být menší než fronta |
| Časové limity | po jaké době nečinnosti se spojení ukončí |

Zdroje stanic zaberou jeden zdroj za každý zdroj i výstup. Při více stanicích limit zvyš.

## Porty
Základní port je 8000. Když přidáš další, otevři ho i ve firewallu. Porty 8000 až 8079 jsou dostupné také přes HTTPS na adrese `/_8010/mount`. Obsazený port systém pozná předem a původní nastavení nechá běžet.

## TLS
Posluchačům na adrese bez portu zajistí HTTPS webový server sám. Vlastní certifikát potřebuješ jen pro šifrované spojení přímo s Icecastem, například z enkodéru. Nahraj ho v *Souborech a certifikátech* a pak ho vyber u portu.

## HTTP hlavičky
Hlavička `Access-Control-Allow-Origin` dovolí webům číst stream skriptem. Pro obyčejný přehrávač na webu není nutná.

## Aliasy
Alias dá streamu další adresu. Hodí se, když se mění název a staré odkazy mají fungovat dál.

## Události
Icecast umí při události, třeba připojení zdroje, zavolat webovou adresu nebo zapsat zprávu do logu. Spouštět programy z důvodu bezpečnosti povoluj jen tam, kde to nejde jinak.

## Veřejné adresáře
Adresář (YP) zveřejní stream v seznamu rádií, například na `dir.xiph.org`. Potřebuje vyplněný hostname, název a žánr a zapnutou volbu *Veřejný* u výstupu.
