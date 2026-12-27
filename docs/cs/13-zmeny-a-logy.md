---
title: Použití změn a logy
summary: Koncept, kontrola, návrat ke starší verzi a čtení logů
category: Icecast
audience: admin
---
## Od úpravy k vysílání
1. Uprav nastavení Icecastu. Uloží se do konceptu a dole se objeví lišta s počtem změn.
2. Klikni na **Zobrazit změny** a zkontroluj rozdíl.
3. Klikni na **Použít**. Systém nastavení nejdřív ověří a potom ho Icecast načte **bez odpojení posluchačů**.

Některé volby mountu začnou platit až při dalším připojení zdroje.

Stanice, zdroje a výstupy koncept nemají. Nasadí se samy hned po uložení.

## Když se změna nepovede
Neplatné nastavení se neuloží a uvidíš, které pole je špatně. Když nastavení odmítne až server, třeba kvůli obsazenému portu, běží dál původní.

## Historie verzí
Každé použití vytvoří verzi se jménem autora a poznámkou. **Obnovit** nahraje starší verzi do konceptu a teprve **Použít** ji spustí.

## XML
Konfiguraci můžeš stáhnout jako `icecast.xml` nebo ji ze starého serveru nahrát. Zastaralé volby se převedou na nové a co převést nejde, systém vypíše. Hesla jsou ve staženém souboru skrytá, pokud výslovně nezvolíš jinak.

## Logy
| Log | Co v něm je |
|---|---|
| Chybový | start, zdroje, chyby, varování |
| Přístupový | každé ukončené spojení |
| Seznam skladeb | změny názvů skladeb |

Na běžný provoz stačí úroveň *Informace*. *Ladění* zapni jen krátce, log rychle roste.
