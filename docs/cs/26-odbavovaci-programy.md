---
title: Odbavovací programy
summary: Přímé napojení ORCA RadioAir jedním kódem a adresa pro ostatní programy
category: Vysílání
audience: all
---
## Co se dostane k posluchači
Zvuk sám nese jen jeden řádek textu, obvykle *Interpret - Název*. Ukáže ho každý přehrávač. Vše ostatní jde vedle zvuku přes server: obal, album, pořad, moderátoři, texty pro DAB+, program i historie. Dostane to stránka přehrávače, web, aplikace a zařízení pro DAB+.

Data přijdou o několik sekund dřív než zvuk, protože posluchač má zvuk v mezipaměti.

## ORCA RadioAir: přímé napojení
1. Stanice musí mít zdroj druhu *Příjem ze studia*.
2. Otevři stanici, část **Odbavovací program**, a klikni na **Připojit ORCA RadioAir**.
3. Zkopíruj zobrazenou adresu s kódem. Platí 24 hodin a jen jednou.
4. V ORCA otevři *Ovládací panel, Vysílací server (Icecast)*, adresu vlož a stiskni **Připojit**.

ORCA si sama nastaví stream a začne posílat skladby, obaly, pořady, DLS a DL Plus, slide, RDS, počasí, program na týden a log odvysílaného. Když tu změníš heslo nebo mountpoint zdroje, ORCA si nové údaje převezme.

| Situace | Co se stane |
|---|---|
| Server nebo internet vypadne | ORCA hraje dál, log pak doposílá |
| Hraje záložní zdroj | údaje z ORCA se skryjí, protože popisují něco jiného, než je slyšet |
| Položka je v ORCA neveřejná | posluchači ji neuvidí, zůstane předchozí název |
| Napojení smažeš | klíč hned přestane platit, zvuk běží dál, dokud nezměníš heslo zdroje |

## Jiné programy
Zvuk připojíš podle kapitoly *Zdroje a enkodéry*. Názvy skladeb převezme server ze zvuku sám. Když program umí volat webovou adresu, vytvoř v části **Odbavovací program** napojení **Jiný program** a do programu vlož adresu:
```
https://stream.example.org/api/v1/playout/update?token=KLIC&artist=INTERPRET&title=NAZEV&duration=DELKA
```
Slova velkými písmeny nahraď značkami svého programu. Adresa je tajná, protože obsahuje klíč.

| Údaj | Význam |
|---|---|
| `artist`, `title` | interpret a název |
| `song` | obojí v jednom textu ve tvaru *Interpret - Název* |
| `album`, `year`, `isrc` | podrobnosti |
| `duration` | sekundy nebo `3:20` |
| `kind` | `song`, `jingle`, `spot`, `news`, `live` a další |
| `cover` | veřejná adresa obrázku |
| `next` | co bude následovat |
| `dls` | text pro DAB+ |

Funguje GET i POST, formulář i JSON. Čeština projde v UTF-8 i ve Windows-1250.

## Kde si data vezme web, aplikace a DAB+
Před každou cestu patří `/api/v1/public/stations/KRATKY-NAZEV`.

| Cesta | Obsah |
|---|---|
| `/on-air` | skladba, následující, pořad, DLS, RDS, počasí, slide |
| `/history` | co hrálo |
| `/schedule` | program na týden |
| `/now.txt` | jeden řádek textu |
| `/dls.txt` | DLS s DL Plus pro ODR-PadEnc |
| `/slide` | obrázek pro DAB+ |
| `/spi/SI.xml` | služby a program pro DAB+ |

Změny chodí i samy, bez opakovaných dotazů, jako událost `on-air` v kanálu událostí stanice.
