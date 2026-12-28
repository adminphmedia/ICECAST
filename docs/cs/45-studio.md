---
title: Vysílání z prohlížeče a program do studia
summary: Živý vstup bez instalace a ORCA Encoder pro stálé studio
category: Vysílání
audience: all
---
## Z prohlížeče
1. Otevři **Webové studio**, vyber stanici a zdroj a povol mikrofon.
2. Nastav hlasitost, vyzkoušej si záznam a stiskni **Vysílat**.
3. Pod tlačítkem uvidíš, zda zvuk přišel na server a zda je opravdu ve vysílání. Rozhoduje priorita zdroje.

Moderátor se přihlásí jménem a heslem z oddílu **Moderátoři**, účet v administraci nepotřebuje. Prohlížeč povolí mikrofon jen na stránce s HTTPS. Zavřením karty vysílání skončí a převezme ho další zdroj.

Záznam z prohlížeče můžeš uložit do knihovny.

## ORCA Encoder
Program pro počítač, který je ve studiu stále zapnutý. Potřebuje **Node.js 22** a **ffmpeg**.

1. V **Enkodéry → Program do studia** přidej počítač a stáhni program.
2. Na počítači spusť příkaz, který stránka ukáže. Kód platí 24 hodin a jen jednou.
3. Spusť `node orca-encoder.mjs run`, případně `install` pro spouštění se systémem.

Vstup, formát i hlasitost pak měníš odsud. Starší nastavení můžeš vrátit. Program vysílá i při výpadku administrace podle posledního nastavení a při výpadku serveru přejde na záložní, pokud ho stanice má.

**Zkušební nahrávka** pošle několik sekund zvuku ze studia. Funguje, jen když ji někdo na počítači povolil při párování volbou `--allow-recording`.

**Aktualizace** je podepsaná a program ji přijme jen od serveru, se kterým byl spárován. Když se nová verze nespojí se serverem, vrátí se předchozí.

Na Windows a macOS jsme program zatím nezkoušeli.
