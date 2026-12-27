---
title: Zálohy a aktualizace
summary: Co záloha obsahuje, obnova a přechod na novou verzi
category: Správa
audience: admin
---
## Co je v záloze
Záloha obsahuje nastavení: stanice, zdroje, směrování, servery, uživatele a hesla v zašifrované podobě. **Neobsahuje** statistiky ani nahrané zvukové soubory. Ty si zálohuj zvlášť.

## Automatické zálohy
Ve výchozím nastavení vznikne záloha každý den ve 3.30 a uchovává se posledních 14. Změníš to v **Nastavení**. Zálohy leží na stejném serveru, proto si je pravidelně stahuj jinam.

## Obnova
1. Otevři **Nastavení**, část *Zálohy*, a vyber zálohu.
2. Klikni na **Obnovit** a potvrď.

Obnova přepíše současné nastavení. Předtím se samo uloží, takže se k němu můžeš vrátit.

## Přechod na nový server
1. Na starém serveru vytvoř zálohu a stáhni ji.
2. Na novém serveru stáhni repozitář, **zkopíruj tam soubor `.env` ze starého** a spusť `./install.sh` s doménou.
3. Přihlas se a v části *Zálohy* nahraj stažený soubor. S jiným `ORCA_MASTER_KEY` ho systém odmítne.
4. Klikni na **Obnovit**. Budeš odhlášen a přihlásíš se původním účtem.
5. Znovu nahraj zvukové soubory a přesměruj DNS na nový server.

## Záloha celé databáze
Včetně statistik:
```
docker compose exec -T db pg_dump -U orca orca | gzip > orca-databaze.sql.gz
```

## Aktualizace
```
git pull
./install.sh
```
Přestavba kontejneru s vysíláním odpojí posluchače i enkodéry na několik sekund až desítek sekund. Dělej ji mimo hlavní vysílací čas. Když se změní jen administrace, stačí `docker compose up -d --build api` a vysílání běží bez přerušení.
