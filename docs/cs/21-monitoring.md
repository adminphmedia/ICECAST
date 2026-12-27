---
title: Monitoring Center
summary: Co server hlídá, jak číst stěnu stanic a jak nastavit pravidla
category: Dohled
audience: all
---
Server každou stanici nepřetržitě poslouchá stejně jako posluchač a měří, co opravdu vychází do vysílání. K tomu pravidelně zkouší veřejné adresy streamů. Tato spojení se nepočítají do poslechovosti.

## Stěna stanic
| Stav | Význam |
|---|---|
| Online | hraje hlavní zdroj a zvuk je v pořádku |
| Záložní zdroj | studio nehraje, vysílá záloha |
| Ticho | stream běží, ale není v něm zvuk |
| Nízká nebo vysoká hlasitost | hlasitost je delší dobu mimo rozmezí |
| Přebuzení | zvuk je oříznutý |
| Chybí kanál | hraje jen levá, nebo jen pravá strana |
| Offline | stream nejde přehrát |

## Co jednotlivé hodnoty znamenají
- **LUFS** je hlasitost, jak ji vnímá ucho. Internetové stanice bývají mezi −18 a −14 LUFS.
- **LRA** ukazuje, jak moc se hlasitost mění. Moderní hudba mívá 3 až 8 LU.
- **True Peak** je skutečná špička. Měla by zůstat pod −1 dBTP.
- **Korelace** říká, zda levý a pravý kanál drží spolu. Hodnota kolem nuly nebo pod ní znamená, že na mono přijímači část zvuku zmizí.

## Kontrola adres
V **Streamech** vidíš pro každou adresu poslední zkoušku: překlad domény, připojení, certifikát, odpověď serveru a první zvuk. První krok, který selhal, ukazuje, kde hledat. S víc servery se každá adresa zkouší ze všech, takže poznáš místní potíž od výpadku pro všechny.

## Pravidla (správce)
1. Otevři **Monitoring → Pravidla**.
2. U každého pravidla nastav hranici, dobu a závažnost, nebo ho vypni.
3. Jedna stanice může mít vlastní hodnoty. Co u ní nezměníš, řídí se obecným nastavením.
4. U ticha a hlasitosti použij **Vyzkoušet na posledních 24 h**. Uvidíš, kolikrát by pravidlo zasáhlo.

Pravidla pro mono, brum a opakující se zvuk jsou zpočátku vypnutá, protože u některých pořadů hlásí i to, co je v pořádku.

## Když vypadne celý server
Vypnutý server o sobě zprávu nepošle. Pomůže vnější služba, která čeká na pravidelné ozvání a ozve se ti, když přestane chodit. Takto fungují například Healthchecks nebo Uptime Kuma.

1. Ve službě založ kontrolu s intervalem jedna minuta a tolerancí pět minut.
2. Její adresu vlož do **Monitoring → Pravidla → Hlášení, že server žije**.

## Kontrolní poslech
Tlačítko přehrávání u stanice pustí zvuk přes administraci. Nepočítá se jako posluchač a dá se tak poslechnout i to, co přichází přímo ze studia.
