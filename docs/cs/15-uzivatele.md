---
title: Uživatelé, zákazníci a klíče API
summary: Role, zakládání účtů, zákazníci a přístup programů
category: Správa
audience: admin
---
## Nový uživatel
1. Otevři **Bezpečnost**, část *Uživatelé*, a klikni na **Přidat uživatele**.
2. Vyplň jméno a e-mail a vyber roli.
3. U rolí *Zákazník* a *Stanice* vyber stanice.
4. Zkopíruj dočasné heslo a předej ho bezpečnou cestou. Zobrazí se jen jednou.

Uživatel vidí jen svoje stanice. Na cizí se nedostane ani přímou adresou.

## Zapomenuté heslo
Uživatel si ho obnoví e-mailem, pokud je na serveru nastavené odesílání pošty. Jinak mu správce vytvoří nové dočasné heslo.

## Zákazníci
Zákazník je firma, která má jednu nebo víc stanic. Uchovává kontaktní a fakturační údaje. Fakturace samotná přijde v pozdější etapě.

## Klíče API
Program se přihlašuje klíčem, ne heslem člověka.
1. V **API a integrace** vytvoř klíč.
2. Vyber jen oprávnění, která potřebuje, a jen potřebné stanice.
3. Nastav datum konce.
4. Klíč zkopíruj, zobrazí se jen jednou.

**Obměnit** vytvoří nový klíč. Starý platí ještě 24 hodin, abys ho stihl v programech vyměnit. Když klíč unikl, raději ho smaž. Umělé inteligenci a dalším automatům dávej jen oprávnění ke čtení. Popis celého API je na `/api/v1/openapi.json`.

## Nikdo se nedostane do administrace
Když heslo ztratí jediný správce, pomůže příkaz přímo na serveru ve složce ORCA STREAM (obvykle `/opt/orca`):

- `sudo ./reset-password.sh` vypíše správce,
- `sudo ./reset-password.sh JMÉNO` nastaví dočasné heslo, vypne dvoufázové ověření a odhlásí všechna zařízení,
- s `--keep-2fa` dvoufázové ověření zůstane.

Po přihlášení si heslo změň. Vysílání příkaz neovlivní a v auditu po něm zůstane záznam.
