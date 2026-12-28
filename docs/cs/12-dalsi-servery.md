---
title: Další servery a relaye
summary: Uzly, instance, rozložení zátěže a převzetí cizího streamu
category: Icecast
audience: admin
---
## Uzel a instance
**Uzel** je jeden server. Běží na něm agent, který si z administrace bere nastavení a spouští vysílání. **Instance** je jeden běžící Icecast na uzlu. Pro většinu použití stačí jeden uzel a jedna instance.

## Přidání serveru
1. V **Icecast servery** klikni na **Přidat uzel** a zadej název a místo.
2. Zobrazí se příkaz s jednorázovým kódem, který platí hodinu.
3. Na novém serveru s Dockerem stáhni repozitář a příkaz v něm spusť. Vyplň i veřejné jméno serveru, dostane tak vlastní certifikát.
4. Uzel se do minuty ukáže jako *Online*.

Nový uzel se připojuje ven k administraci, takže nepotřebuje otevřený port pro správu. Pro posluchače otevři port jeho Icecastu.

## Relay
Relay převezme stream z jiného Icecastu a nabídne ho vlastním posluchačům. Zdrojový server posílá data jen jednou.

1. V **Relayích** přidej místní adresu a jednu nebo víc zdrojových adres. Další v pořadí slouží jako záloha.
2. Volba *Na vyžádání* stahuje stream, jen když někdo poslouchá. První posluchač chvíli čeká.

## Hlavní a podřízený server
Podřízený server převezme všechny veřejné mounty hlavního. Zadej jeho adresu, port a heslo pro relay. Seznam se obnovuje v intervalu 15 až 3600 sekund.

## Icecast KH
Instance může místo Icecastu 2.5 používat variantu KH. Zvol ji, když potřebuješ její chování. Nemá role ani události z Icecastu 2.5. Výchozí volba je Icecast 2.5.

## Údržba
Uzel přepni do režimu údržby, než s ním začneš pracovat. Upozornění na nedostupnost se pak neobjeví. Restart instance odpojí posluchače i enkodéry, většina se sama připojí znovu.

## Automatické přidávání serverů
Když posluchačů přibude víc, než servery unesou, ORCA navrhne nebo sama přidá další. Najdeš to v **Servery → Automatické přidávání**.

1. Vyber **Hetzner** a vlož token z jeho projektu s právem zápisu, nebo **Webhook** pro jiného poskytovatele.
2. Nastav **nejvíc serverů** a **nejvyšší měsíční cenu**. Přes tyto meze se nic neobjedná.
3. Klikni na **Vyzkoušet**. Nic se neobjedná, uvidíš cenu a kolik serverů se do meze vejde.
4. Nech způsob **Navrhnout** a každý server schvaluj. **Automaticky** zapni, až tomu budeš věřit.

Nový server si vše nainstaluje sám a převezme část posluchačů. Když zájem opadne, server se vyprázdní a smaže. Když poskytovatel smazání odmítne, ORCA to zkouší dál a stránka to ukazuje, protože server do té doby stojí peníze.

Zkoušeli jsme to s napodobeninou Hetzneru, ne se skutečným účtem.
