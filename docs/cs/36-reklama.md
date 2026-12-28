---
title: Reklama
summary: Spoty před poslechem i ve vysílání a důkaz o odvysílání
category: Obchod
audience: admin
---
## Dva druhy kampaní
- **Před poslechem:** spot zazní v našem přehrávači před spuštěním streamu. Vlastní aplikace si o něj může říct přes API nebo VAST.
- **Ve vysílání:** AutoDJ zařadí spot v nastaveném odstupu. Stanice vysílaná jen ze studia si spoty řadí v odbavovacím programu.

## Kampaň krok za krokem
1. Nahraj **spot**. Server změří délku a vyrovná hlasitost.
2. Spot si poslechni a **schval**. Neschválený se nevysílá.
3. Založ kampaň: stanice, termín, dny a hodiny, země, nejvíc zobrazení na posluchače za den, prioritu a cenu.
4. **Odhad** ukáže, kolik poslechů čekat podle minulých týdnů.
5. Kampaň **spusť**.

## Důkaz o odvysílání
U každého přehrání je čas, stanice, spot, počet posluchačů a u spotů před poslechem i to, zda ho posluchač doposlouchal. Když stanice nahrává archiv, záznam ukazuje, že zvuk existuje. Stáhnout jde PDF, XLSX i CSV.

## Reklamní sítě
Místo vlastního spotu zadej adresu VAST od sítě a vyzkoušej ji tlačítkem. Když síť reklamu nemá, posluchač slyší rovnou stream.

## Reklama pro každého posluchače zvlášť
Během reklamního bloku může každý posluchač slyšet jiný spot. Funguje to jen u streamu **HLS**. Kdo poslouchá Icecast, slyší dál to, co hraje studio, a spot před poslechem.

1. Přidej stanici výstup HLS s délkou úseku 2 sekundy. S delšími úseky je začátek bloku méně přesný.
2. V **Reklama → Vkládání do vysílání** potvrď, že smíte reklamu ve vysílání nahrazovat, a zapni ho.
3. Založ kampaň typu **Vkládaná do vysílání**.
4. Vyber, co blok spustí: tlačítko **Spustit reklamní blok**, odbavovací program, kampaň AutoDJ, název skladby (třeba „Reklama“) nebo značka SCTE-35 z příchozího streamu.

Když pro posluchače žádný spot není, slyší původní vysílání. Blok bez udané délky skončí nejpozději po nastavené době. Kdyby vkládání selhalo, přehrávač přejde na přímý stream.

**Značky pro partnery:** se zapnutou volbou **Vysílat značky** najde partner na adrese `/ssai/stanice/marked.m3u8` stream se značkami SCTE-35 a vloží si vlastní reklamu.

## Měsíční vyúčtování partnerům
V **Reklama → Vyúčtování** vidíš, kolik kterému partnerovi za měsíc náleží.

1. V nastavení vyplň partnery: jméno stejné jako u kampaně, e-mail a účet.
2. Po konci měsíce klikni na **Uzavřít měsíc**, nebo nech server uzavírat sám v nastavený den.
3. Výpis stáhni jako PDF, XLSX nebo CSV, nebo ho pošli e-mailem.
4. Po zaplacení klikni na **Označit jako vyplacené**.

Uzavřené částky se už nemění. Nevyplacené vyúčtování jde znovu otevřít. Výpis je podklad, ne daňový doklad.
