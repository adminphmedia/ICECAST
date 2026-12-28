---
title: Co čeká na cizí službu
summary: Funkce, které jsou hotové, ale potřebují účet, klíč nebo zařízení
category: Správa
audience: admin
---
Žádná část menu už není prázdná. Některé funkce ale začnou pracovat, až jim dáš to, co server sám nemá.

| Funkce | Co potřebuje |
|---|---|
| Přepis řeči | adresu služby pro rozpoznávání řeči, placenou nebo na vlastním počítači |
| Shrnutí, otázky k archivu, vysvětlení poruch | klíč k jazykovému modelu |
| Umělý hlas | adresu služby pro převod textu na řeč |
| Poznání skladby podle AcoustID | klíč AcoustID (pro komerční použití placený) |
| Porovnání s FM a DAB+ | přijímač, který svůj zvuk posílá jako stream |
| Stav DAB+ | adresu, na které ho nabízí systém multiplexu |
| Poslech po telefonu | SIP trunk s číslem od operátora |
| Automatické přidávání serverů | token poskytovatele, třeba Hetzner |
| Časové razítko archivu | adresu služby podle RFC 3161 |
| Zámek archivu proti smazání | úložiště S3 se zapnutým Object Lock |
| AES67 a Livewire | server ve studiové síti s multicastem |

Bez nich vše ostatní funguje dál a příslušná stránka řekne, co chybí.
