---
title: Zabezpečení a placený poslech
summary: Hesla, role, seznamy posluchačů, blokování IP adres
category: Icecast
audience: admin
---
## Hesla serveru
Hesla Icecastu vznikají při instalaci náhodně. Ruční zásah nepotřebují. Administrace samotného Icecastu není přes web dostupná, vše jde přes tento systém. Na portu 8000 ji chrání heslo správce, proto ho drž silné.

## Stream jen pro přihlášené
1. V **Seznamech posluchačů** založ seznam a přidej jména s hesly.
2. U mountu otevři **Přístup** a přidej roli typu *Seznam uživatelů*.
3. Vyber seznam a případně počet současných připojení na jednoho uživatele.
4. Použij změny a vyzkoušej stream v anonymním okně.

Jakmile má mount roli se seznamem nebo s webovou adresou, anonymní posluchače systém odmítne sám.

## Ověření vlastním systémem
Role typu *Webová adresa* se při každém připojení zeptá tvého serveru, zda posluchače pustit. Hodí se pro předplatné. Když tvůj server neodpoví, noví posluchači se nepřipojí.

## Pořadí rolí
Role se zkoušejí odshora a použije se první, která odpovídá. Přísnější pravidla dávej nahoru.

## Blokování IP adres
Seznam zakázaných adres platí pro celý server. Když vyplníš povolené adresy, nikdo jiný se nepřipojí, ani enkodéry.

## Přístup do administrace
- Zapni dvoufázové ověření sobě a v **Nastavení** ho vyžaduj pro správce.
- Přístup správců omez na vybrané IP adresy. Systém nedovolí uložit seznam, který by tě sám odřízl.
- Klíčům API dávej jen potřebná oprávnění a datum konce.
- **Audit** ukazuje, kdo, kdy a odkud co změnil.
