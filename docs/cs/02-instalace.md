---
title: Instalace serveru
summary: Požadavky, instalace jedním příkazem a první přihlášení
category: Začátek
audience: admin
---
## Co potřebuješ
- Server s Linuxem (64 bitů, x86), veřejnou IP adresou a právy správce.
- Docker s doplňkem Compose.
- Doménu, například `stream.example.org`, jejíž DNS záznam míří na server.
- Otevřené porty **80** a **443** pro posluchače a administraci a **8000** pro enkodéry ze studia.

Kolik místa a výkonu: každý výstup s převodem formátu zabere část jednoho jádra procesoru. Šířku pásma spočítáš jako *počet posluchačů × datový tok*. Tisíc posluchačů na 128 kb/s je 128 Mb/s.

## Instalace
```
git clone -b stable https://github.com/adminphmedia/ICECAST.git orca
cd orca
./install.sh stream.example.org https://moje-aplikace.lovable.app
```
První údaj je doména serveru, druhý adresa administrace. Skript vytvoří soubor `.env` s náhodnými hesly, sestaví programy a spustí je. Poprvé to trvá několik minut. Nakonec vypíše **jednorázový kód** pro první přihlášení.

## První přihlášení
1. V administraci nastav proměnnou `VITE_API_URL` na adresu serveru, například `https://stream.example.org`, a `VITE_DEMO` na `false`. Když administraci zobrazuje sám server (`./ui.sh setup`, kapitola Aktualizace serveru), nastaví se to samo.
2. Otevři administraci. Protože ještě nemá správce, nabídne jeho založení.
3. Zadej jednorázový kód, jméno a heslo.
4. V nabídce účtu zapni dvoufázové ověření.

## Zazálohuj soubor .env
V souboru `.env` je klíč `ORCA_MASTER_KEY`. Šifruje uložená hesla i zálohy. **Bez něj zálohu nikdo neobnoví.** Ulož si kopii souboru mimo server, nejlépe do správce hesel, a nikdy ho nedávej do repozitáře.

## HTTPS
Certifikát pro doménu si server vyžádá a obnovuje sám. Podmínkou je správný DNS záznam a otevřené porty 80 a 443. Přes HTTPS se poslouchá na adrese bez portu, například `https://stream.example.org/radio.mp3`. Prohlížeče na stránkách s HTTPS nepřehrají stream bez HTTPS, proto na web dávej vždy tuto adresu.

## E-maily
Odchozí poštu nastavíš v administraci v **Nastavení → Odchozí pošta**. Potřebují ji zapomenutá hesla a upozornění.

## Země posluchačů
Server sám zemi nepozná. Potřebuje databázi ve formátu MMDB, například GeoLite2 City od firmy MaxMind (zdarma po registraci, platí její licence). Soubor nahraj příkazem `docker compose cp GeoLite2-City.mmdb api:/data/geoip.mmdb` a spusť `docker compose restart api`.
