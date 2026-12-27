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

## Administrace v Lovable
Tu aktualizuješ v Lovable tlačítkem **Publish**. Nový server umí pracovat i se starší administrací, takže na pořadí nezáleží. Funkce, které jedna strana ještě nezná, se jen neukážou.
