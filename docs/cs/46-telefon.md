---
title: Poslech po telefonu
summary: Posluchač zavolá na číslo a slyší vysílání
category: Vysílání
audience: admin
---
Hodí se pro lidi bez internetu a jako náhradní cesta. Potřebuješ **SIP trunk** s telefonním číslem od operátora.

## Nastavení
1. Na serveru spusť `./phone.sh on`. Vysílání se tím nepřeruší.
2. V **Poslech po telefonu** vyplň údaje od operátora: adresu, port, jméno a heslo. Když operátor ověřuje podle adresy, vypni přihlašování a doplň jeho adresy.
3. Ke každému číslu vyber stanici. Hvězdička platí pro všechna ostatní čísla.
4. Můžeš přidat uvítací hlášení a volbu: **klávesa 2** přepne na jinou stanici i během poslechu.
5. Zavolej si a zkontroluj stav **Přihlášeno**.

Ve firewallu povol UDP 5060 a 10000 až 10199, ale **jen z adres operátora**. Otevřený telefonní port na internetu láká podvodníky. Server hovory jen přijímá, sám nikam nevolá.

## Omezení
Nastav nejvíc hovorů najednou a nejdelší hovor. Počet hovorů musí odpovídat tomu, co máš u operátora. Zvuk je v telefonní kvalitě.

Přehled ukazuje číslo volajícího bez posledních tří číslic. Telefonní posluchači se do poslechovosti streamů nepočítají, mají vlastní souhrn.

Zkoušeli jsme to s vlastní ústřednou, ne se skutečným operátorem.
