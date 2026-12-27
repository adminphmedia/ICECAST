---
title: Názvy skladeb a napojení na služby
summary: Odkud se bere název skladby a kam se posílá dál
category: Program a hudba
audience: all
---
## Odkud název přichází
Seznam vstupů má pořadí. Platí první vstup, který má čerstvý název. Odbavovací program má vždy přednost před všemi.

| Vstup | Použití |
|---|---|
| Ze streamu | název posílá enkodér ve zvuku; výchozí |
| JSON, XML nebo text | server čte adresu jiného systému každých několik sekund |
| Příchozí volání | jiný systém pošle název sám na adresu s klíčem |

U vstupu JSON a XML napiš, kde hodnota je: `now.artist`, `songs[0].title`, u XML `track/title` nebo `track@artist`. Tlačítko **Vyzkoušet** ukáže skutečnou odpověď i výsledek.

**Zastaralé po** určuje, jak dlouho platí poslední název. Potom převezme slovo další vstup.

## Úpravy
Pravidla umí text nahradit nebo skladbu skrýt, například názvy reklam. Můžeš také prohodit interpreta a název, odstranit dodatky jako *(Official Video)* a opravit názvy psané jen velkými písmeny. **Zpoždění** sladí název se zvukem.

**Hledat obaly** pošle interpreta a název do veřejného vyhledávání Apple. Bez zapnutí se nikam nic neposílá.

## Napojení
Každé napojení má svou spouštěcí událost: nová skladba, začátek pořadu, živý vstup, stanice hraje nebo nehraje, přání, nová epizoda, incident a další.

- **Sociální sítě**: Discord, Telegram, Mastodon, Bluesky. Interval omezí počet příspěvků.
- **Adresáře**: TuneIn a radio.de. Potřebuješ od nich klíče pro partnery.
- **Měření webu**: Matomo a Google Analytics. Posílá se ukončený poslech bez IP adresy.
- **Webhook**: podepsaná zpráva JSON pro vlastní systém. Podpis je v hlavičce `X-Orca-Signature`.
- **Libovolná adresa**: adresa i tělo jsou šablony, například `https://example.org/?a={artist}&t={title}`.
- **RadioHub a RegioPLAY**: obecná zpráva JSON. Přesný tvar se doladí podle jejich popisu.

V šabloně fungují značky `{artist}`, `{title}`, `{album}`, `{station}`, `{url}`, `{listeners}`, `{programme}`, `{host}`, `{time}` a `{artwork}`.

**Historie** ukáže každé odeslání i odpověď. Nepovedené se opakuje. Starý název skladby se neopakuje déle než jednou.

## DAB+ a hybridní rádio
Text pro displeje je na adrese `/api/v1/public/stations/{slug}/dls.txt` ve formátu ODR-PadEnc včetně DL Plus. Obrázek je na `/slide`, program na `/spi/SI.xml` a `/spi/20270101_PI.xml`. Nedostupnost administrace DAB+ nezastaví, jen se text přestane měnit.
