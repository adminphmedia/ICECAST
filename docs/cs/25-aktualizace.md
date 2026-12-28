---
title: Aktualizace serveru
summary: Nová verze jedním příkazem, se zálohou a návratem
category: Správa
audience: admin
---
Nová verze se neinstaluje znovu. Doplní se jen to, co přibylo. Stanice, nastavení, hesla, statistiky i záznamy zůstanou.

## Postup
1. V **Nastavení → Verze a aktualizace** vidíš, zda je nová verze, a co přináší. Server se dívá jednou denně.
2. Přihlas se na server a spusť příkaz, který je tam uvedený:
```
cd orca && sudo ./update.sh
```
3. Počkej, až vypíše, že nová verze běží.

Skript nejdřív uloží databázi a soubor `.env` do složky `backups`, pak připraví novou verzi a teprve potom přepne. **Když nová verze nenaběhne, sám vrátí předchozí** i s databází.

## Co se při tom děje s vysíláním
| Část | Dopad |
|---|---|
| Administrace | chvíli neodpovídá, přihlášení zůstane |
| Vysílání, pokud se nezměnilo | nic, hraje dál |
| Vysílání, pokud se změnilo | posluchači i studia se asi na půl minuty odpojí |

Skript předem řekne, zda se vysílání týká, a zeptá se. Můžeš aktualizovat jen administraci a vysílání nechat na noc:
```
./update.sh --keep-broadcast
docker compose up -d node
```
Druhý příkaz spusť, až se ti to hodí.

## Soukromý repozitář
Když repozitář přepneš na soukromý, server potřebuje klíč pro čtení:
1. Spusť `./update.sh --key`.
2. Otevři vypsanou adresu a vlož klíč. Zápis nepovoluj.
3. Ověř to příkazem `./update.sh --check`.

## Administrace automaticky z GitHubu
Server umí administraci z Lovable sám stáhnout, sestavit a zobrazovat na vlastní adrese. Pak už v Lovable nemusíš dávat **Publish**.

1. V Lovable připoj projekt ke GitHubu.
2. V DNS přidej záznam A, například `admin.example.org`, se stejnou IP adresou, jakou má server.
3. Na serveru spusť:
```
sudo ./ui.sh setup admin.example.org https://github.com/vlastnik/repozitar
```
4. U soukromého repozitáře příkaz vypíše klíč a adresu, kam ho vložit. Zápis nepovoluj.

Server se na GitHub dívá každé dvě minuty. Změna bývá vidět do tří minut, otevřenou stránku stačí obnovit. Vysílání se to netýká a sestavování má omezený výkon, aby vysílání mělo přednost.

**Když se nová verze nepovede sestavit, běží dál předchozí.** Stav ukazuje **Nastavení → Připojení k serveru**.

| Příkaz | Co udělá |
|---|---|
| `sudo ./ui.sh` | podívá se po nové verzi hned |
| `sudo ./ui.sh --status` | ukáže stav a konec posledního sestavení |
| `sudo ./ui.sh --back` | vrátí předchozí verzi, další změna se zase nasadí sama |
| `sudo ./ui.sh --off` | vypne administraci na serveru |

Server ORCA STREAM se tím sám neaktualizuje, ten dál aktualizuješ příkazem `./update.sh`.

## Administrace jen v Lovable
Tu aktualizuješ v Lovable tlačítkem **Publish**. Nový server umí pracovat i se starší administrací, takže na pořadí nezáleží. Funkce, které jedna strana ještě nezná, se jen neukážou.
