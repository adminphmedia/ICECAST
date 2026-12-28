---
title: Archiv vysílání
summary: Nahrávání, časová osa, exporty, sdílení a ukládání na NAS
category: Dohled
audience: all
---
## Zapnutí nahrávání (správce)
1. U stanice otevři **Archiv → Nahrávání**.
2. Vyber, co nahrávat: **výstup** je to, co slyší posluchači, **vstup** je zvuk ze studia.
3. Nastav, jak dlouho záznamy uchovat, a kam je ukládat.
4. Ulož. Nahrávání začne, jakmile stanice vysílá.

Zvuk se ukládá bez převodu, takže nezatěžuje procesor a má stejnou kvalitu jako vysílání. Stream 128 kb/s zabere asi **1,4 GB za den**, tedy 41 GB za 30 dní.

Než zkrátíš dobu uchování, ukáže se, kolik záznamů se smaže. Smazané se nedají vrátit.

## Hledání a poslech
Časová osa ukazuje záznam, mezery, skladby a incidenty. Klikni na čas a poslouchej. Mezera znamená, že se nic nenahrálo.

## Výstřih a sdílení
- **Export** uloží úsek do 24 hodin jako MP3, AAC, WAV, FLAC, nebo v původním formátu bez převodu. Ke stažení je sedm dní.
- **Sdílení odkazem** vytvoří stránku s přehrávačem pro úsek do 6 hodin. Nastav platnost a podle potřeby heslo. Odkaz můžeš kdykoli zrušit.
- **Zámek** ochrání úsek před smazáním, například kvůli stížnosti nebo kontrole.

Kdo co přehrál, stáhl a sdílel, je v záznamu přístupů.

## Úplnost
Po dnech vidíš, kolik procent vysílání je nahraných. Server jednou týdně znovu přečte všechny soubory a ověří, že se nepoškodily.

## Ukládání na NAS (správce)
Nahrává se vždy nejdřív na disk serveru a hotové soubory se přesouvají na NAS. **Když NAS vypadne, nahrává se dál na server** a po návratu se vše dokopíruje. Vznikne o tom incident.

1. Na NASu založ sdílenou složku pro NFS a povol zápis serveru. V Synology vyber *Mapovat všechny uživatele na admin*, jinde povol zápis uživateli s číslem 10001.
2. Na serveru složku připoj. Do `/etc/fstab` přidej řádek s adresou svého NASu:
```
192.168.1.20:/volume1/orca  /mnt/orca-archive  nfs4  soft,timeo=100,retrans=3,_netdev,nofail,x-systemd.automount  0  0
```
3. Spusť `sudo apt install nfs-common`, `sudo mkdir -p /mnt/orca-archive` a `sudo mount /mnt/orca-archive`.
4. V souboru `.env` nastav `ORCA_ARCHIVE_DIR=/mnt/orca-archive` a spusť `docker compose up -d node`. Vysílání se na chvíli přeruší, proto to udělej před spuštěním stanic.
5. V **Archiv → Úložiště** vyber **NAS**, klikni na **Vyzkoušet** a ulož.
6. U stanic nastav ukládání **Na NAS**, nebo **Na server i NAS**.

Místo na serveru stačí na dobu, po kterou může být NAS nedostupný. Když se disk serveru zaplní na 97 %, nahrávání se zastaví, aby neohrozilo vysílání.

## S3
Místo NASu můžeš použít úložiště kompatibilní s S3. Volba **Neměnnost** zamkne každý soubor na zadaný počet dní, takže ho nesmaže ani správce. Bucket k tomu musí mít zapnutý Object Lock.

## Zapečetěný archiv
Pečeť dokazuje, že se nahrávka od uložení nezměnila. Každou noc server zapíše otisky všech souborů dne do seznamu. Každý seznam obsahuje otisk předchozího, takže nejde potichu vyměnit ani jeden den.

1. V **Archiv → Pečeť** zapni **Zapečetit archiv** a nastav, jak dlouho se má nahrávka zachovat. Nesmí to být déle než uchovávání archivu.
2. Doplň **službu časových razítek** (RFC 3161). Bez ní pečeť dokazuje jen pořadí, ne čas potvrzený někým jiným.
3. Pro ochranu před smazáním použij S3 se zapnutým Object Lock.
4. Kdykoli klikni na **Ověřit**. Server znovu spočítá otisky a ukáže, který soubor chybí nebo se změnil.

Dokud je pečeť zapnutá, nejde vypnout nahrávání ani zkrátit uchovávání. Stránka radí, co ještě chybí. Zda ti to stačí jako důkaz pro úřad nebo soud, posoudí právník.
