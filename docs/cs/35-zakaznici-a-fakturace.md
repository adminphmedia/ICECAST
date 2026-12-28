---
title: Zákazníci, tarify a faktury
summary: Od tarifu po fakturu, objednávky a požadavky zákazníků
category: Obchod
audience: admin
---
## Tarif
Tarif má měsíční cenu, ceny za jednotku (stanice, mounty, posluchači, hodiny poslechu, přenesená data, archiv, minuty AI) a limity. Zákazníkovi můžeš cenu změnit nebo dát slevu. Při 80 a 100 % limitu přijde upozornění; vysílání se nikdy nezastaví.

## Faktura krok za krokem
1. V **Nastavení fakturace** vyplň dodavatele, IBAN a tvar čísla, například `{YYYY}{NNNN}`.
2. Přiřaď zákazníkovi tarif.
3. Vytvoř **koncepty** za měsíc. Vypočtou se ze skutečně změřené spotřeby a dají se upravit.
4. **Vystavit** přidělí číslo. Vystavená faktura se už měnit nedá, jen stornovat.

Faktura jde stáhnout jako PDF s QR platbou a jako ISDOC. Automatické koncepty na začátku měsíce zapneš v nastavení. Faktury zkontroluj s účetní, než je začneš posílat.

## Účetní program
Vyplň adresu, na kterou se mají vystavené faktury posílat (JSON s ISDOC). Druhá možnost je export CSV.

## Partneři
Zákazník může mít podřízené zákazníky. Partner pak vidí jejich stanice a spotřebu. Partner může mít vlastní název, barvu, logo a doménu administrace.

## Požadavky
Zákazník píše dotazy a hlásí závady v **Požadavcích**. Poznámku označenou jako interní nevidí. Objednávku jiného tarifu schválíš jedním tlačítkem.

## Náklady a výnosy
U serverů vyplň měsíční cenu. Rozdělí se mezi stanice podle výkonu, místa a přenosu a ukáže se marže každé stanice.
