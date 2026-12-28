---
title: Program a moderátoři
summary: Týdenní program, který sám přepíná, a živé vstupy
category: Program a hudba
audience: all
---
## Pořad
Pořad má název, moderátora, čas a délku. Opakuje se ve zvolené dny, nebo je jen v jeden den.

| Co pořad dělá | Použití |
|---|---|
| Jen informace | ukáže se na webu a v aplikacích, vysílání nemění |
| Playlist | AutoDJ hraje zvolený playlist |
| Zdroj | v daný čas se přepne na zvolený zdroj, třeba na převzatý pořad |
| Živě | v daný čas dostane přednost moderátor |

Když zvolený zdroj v daný čas nevysílá, hraje se podle běžných priorit. Vysílání tedy nezůstane potichu.

Program na osm dní dopředu má u sebe vysílací server. Plní ho i při výpadku administrace.

## Výjimka a kolize
Jeden den pořadu můžeš zrušit, posunout nebo přejmenovat a ostatní dny zůstanou. Když se dva pořady překryjí, program na to upozorní. Vyhraje ten, který začal později.

**Navrhnout program** připraví týden ze stávajících playlistů a moderátorů. Neuloží se nic, dokud ho nepotvrdíš.

## Moderátoři
Každý moderátor má vlastní adresu, jméno a heslo pro svůj program (BUTT, Mixxx a další). Jakmile se připojí, jde do vysílání před ostatní zdroje.

- **Povolené časy**: mimo ně se moderátor připojí, ale do vysílání se nedostane.
- **Jen podle programu**: vysílat může pouze během svého pořadu.
- **Nahrávat**: každý vstup se uloží jako samostatný soubor.
- **Skladby ve webovém studiu**: moderátor smí hrát hudbu z knihovny stanice.

Přidání moderátora krátce odpojí posluchače, změna časů ne.

## Záznamy vstupů
Se zapnutou volbou **Nahrávat** server uloží přesně to, co moderátor poslal, bez zpracování zvuku a bez ostatního vysílání. Nahrává se po celou dobu připojení, tedy i když moderátor zrovna není ve vysílání. Každé připojení má svůj soubor. Připojení kratší než tři sekundy se neuloží a soubor má nejvýš 12 hodin.

Záznamy najdeš v **Historii vstupů**, kde je můžeš poslechnout, stáhnout a smazat. Drží se 90 dní. Dobu změníš u moderátora a platí i pro záznamy, které už máš.

## Odbavovací program
Když pořady posílá ORCA RadioAir, program na webu se bere z něj. Vlastní program stanice má přednost.

## Sestavit týden automaticky
Server umí navrhnout další týden podle těch minulých. V **Program → Automaticky** nastav den a čas, kdy se má týden sestavit, a zda smí přiřadit i moderátory. **Sestavit teď** to udělá hned.

Doplní jen volná místa. Pořad, který upravíš, se stane ručním a server ho už nepřepíše.
