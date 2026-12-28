---
title: Provoz: stav, kapacita a kvalita
summary: Veřejná stránka stavu, SLA, kapacita, záložní kopie a hromadné změny
category: Správa
audience: admin
---
## Veřejná stránka stavu
Na adrese `/status` vidí zákazníci, zda jejich stanice vysílají, a dostupnost po dnech. Vyber stanice a zapni ji v **Nastavení**. Incident se na ní objeví, až k němu napíšeš **veřejný text**.

## Závěrečná zpráva o incidentu
Návrh se složí z naměřených údajů. Co systém neví, je označené *(doplňte)*. Alarm, který s incidentem nesouvisí, jde **oddělit**.

## Kvalita a SLA
Skóre kvality má pět částí a jejich váhy si nastavíš. Žebříček porovná stanice, tabulka SLA ukáže dostupnost, průměrnou dobu opravy (MTTR) a dobu mezi výpadky (MTBF). Stáhneš ji jako CSV.

## Zkušenost posluchačů
Náš přehrávač hlásí, jak rychle poslech začal a kolikrát se zastavil. Neposílá nic o osobě. Jiné přehrávače tyto údaje nedávají.

## Kapacita
Ukáže zatížení serverů, kdy se podle vývoje zaplní disk nebo linka a kolik stanic se ještě vejde. Nová stanice se založí na serveru s nejvíc volným místem, když žádný nevybereš. Předpověď se objeví po dvou dnech měření.

## Disky a kontejnery
Server jednou za pět minut zapíše zdraví disků a stav kontejnerů. Pro disky nainstaluj `smartmontools`. Virtuální počítač vlastní disky a teploty obvykle nevidí, sleduj je na hostiteli.

## Zálohy jinde a jejich zkouška
Kopie záloh se ukládají na S3 nebo do složky z řádku `ORCA_BACKUP_COPY_DIR` v souboru `.env`, třeba na NAS. Jednou týdně se nejnovější záloha skutečně obnoví vedle ostrých dat a zase zahodí. Výsledek vidíš v nastavení.

## Prometheus
Adresa `/api/v1/metrics` s API klíčem, který má oprávnění *system:read*.

## Přechod z jiného serveru
**Importovat** načte stanice a streamy z adresy jiného Icecastu nebo AzuraCastu. Hesla, hudbu a playlisty přenést nejde.
