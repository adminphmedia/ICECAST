---
title: Řešení potíží
summary: Nejčastější chyby a co s nimi
category: Správa
audience: admin
---
| Příznak | Příčina a řešení |
|---|---|
| Enkodér hlásí špatné heslo (401) | Zkontroluj uživatele, mount i heslo. Když si nejsi jistý, vygeneruj nové. |
| Enkodér hlásí obsazený mount (403 nebo 409) | Na stejný mount už vysílá jiný enkodér. Vypni ho, nebo použij druhý zdroj. |
| Enkodér se vůbec nepřipojí | Zkontroluj firewall serveru i studia a port 8000. |
| Zdroj je připojený, ale hraje záloha | Zdroj je tichý, čeká na dobu stability, je odstavený po častých výpadcích, nebo je zapnuté ruční přepnutí. |
| Na webu stream nehraje, v přehrávači ano | Web je na HTTPS a adresa streamu není. Použij adresu `https://` bez portu. |
| Stream má zpoždění | Pár sekund je běžných. Zmenši burst u mountu a vyrovnávací paměť v enkodéru. |
| Posluchačům stream vypadává | Podívej se na vytížení linky serveru. Pomůže nižší datový tok nebo další server. |
| Chybí názvy skladeb | Enkodér je neposílá. Zapni je v něm, nebo je posílej přes API. |
| Chybí země posluchačů | Na serveru není databáze zemí, viz *Instalace serveru*. |
| Změna čeká na nasazení | Uzel je offline. Vysílá dál podle starého nastavení a změnu převezme po připojení. |
| Certifikát se nevystavil | DNS nemíří na server, nebo jsou zavřené porty 80 a 443. |

## Co se opraví samo
Agent hlídá všechny procesy. Když spadne zvukový proces nebo Icecast, spustí ho znovu během několika sekund. Icecast, který běží, ale půl minuty neodpovídá, restartuje. Každý takový zásah najdeš v aktivitě.

## Příkazy na serveru
```
docker compose ps              # co běží
docker compose logs -f node    # vysílání
docker compose logs -f api     # administrace
```
