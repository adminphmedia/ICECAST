---
title: Automatizace a přístup pro AI
summary: Pravidla, schvalování, naléhavá hlášení a MCP
category: Správa
audience: admin
---
## Pravidlo
Pravidlo má **událost** (výpadek, přepnutí zdroje, málo posluchačů, plný disk, čas…), **podmínky** a **akce** (přepnout zdroj, restartovat, přesunout stanici, přehrát hlášení, založit požadavek, poslat zprávu…).

1. Založ pravidlo a nech režim **Navrhnout**: pravidlo nic neudělá, jen požádá o schválení.
2. **Vyzkoušet nanečisto** ukáže, kdy by zasáhlo v minulých dnech.
3. Až mu budeš věřit, přepni na **Provést**.

Každé pravidlo má limit, kolikrát smí za dobu zasáhnout. Všechno je v historii i v záznamu změn.

## Schvalování
Návrhy čekají v **Ke schválení**. Schválit je smí jen ten, kdo by akci mohl provést sám. Návrh po čase propadne.

## Naléhavé hlášení na všech stanicích
Hlášení se přehraje na zvolených nebo na všech stanicích. Potřebuje dva lidi: jeden ho připraví, druhý schválí do 30 minut.

## Přístup pro AI agenty (MCP)
Agent se připojí na `https://tvoje-domena/mcp` s API klíčem v hlavičce `Authorization: Bearer`. Bez dalšího nastavení smí **jen číst** to, co dovolují oprávnění klíče. V nastavení můžeš povolit jednotlivé akce, a to s potvrzením člověkem. Každý dotaz se zapisuje.
