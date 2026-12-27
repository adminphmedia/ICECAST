---
title: Mounty a posluchači
summary: Živý přehled streamů, odpojení a přesun posluchačů
category: Icecast
audience: admin
---
## Co je mount
Mount je adresa jednoho streamu na serveru Icecast, například `/radio.mp3`. Mounty stanic vytváří systém sám podle zdrojů a výstupů a mají značku *Spravuje stanice*. Upravíš je přímo u stanice. Další si můžeš přidat ručně.

Zdroje mají vlastní vnitřní mounty. Ty posluchači neotevřou a do počtu posluchačů se nepočítají.

## Co můžeš s běžícím mountem dělat
- **Odpojit zdroj**: enkodér se odpojí. Většina se hned připojí znovu, trvale ho zastavíš vypnutím zdroje.
- **Přesunout posluchače** na jiný mount. Oba musí mít stejný formát.
- **Změnit název skladby** jednorázově.
- **Nastavit dočasný záložní mount**, platí do odpojení zdroje.
- **Odpojit posluchače**. Trvale ho zablokuješ přes IP adresu v části *Zabezpečení*.

## Nastavení ručního mountu
| Část | K čemu je |
|---|---|
| Základ | adresa, heslo zdroje, největší počet posluchačů |
| Popis streamu | název, žánr a zápis do veřejných adresářů |
| Záloha | kam posluchači přejdou při výpadku a zda se vrátí |
| Nahrávání | ukládání do souboru, v názvu smí být datum (`%F`) |
| Přístup | kdo smí poslouchat |
| Pokročilé | vyrovnávací paměť, úvodní znělka, kódování znaků |

**Vyrovnávací paměť (burst)** je část zvuku, kterou posluchač dostane hned po připojení. Větší hodnota zrychlí začátek, ale zvětší zpoždění proti živému vysílání. U mountů stanic ji systém počítá na zhruba pět sekund.

## Údaje o posluchači
U každého připojení vidíš IP adresu, přehrávač, délku poslechu a zemi, pokud je nahraná databáze zemí. IP adresa je osobní údaj. Kolik dní se uchovává, nastavíš v **Nastavení**.
