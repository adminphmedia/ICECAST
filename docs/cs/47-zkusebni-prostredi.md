---
title: Zkušební prostředí
summary: Vyzkoušej změny bokem a pak je přenes do ostrého vysílání
category: Správa
audience: admin
---
Druhá instalace vedle té ostré. Můžeš v ní měnit cokoli, posluchači nic nepoznají.

## Co je jinak
- Zpráva, e-mail ani platba neodejde ven. Stránka ukáže, co server zastavil.
- Nahoře je stále vidět pruh **Zkušební prostředí**.
- Má vlastní databázi, porty i hesla.

## Zapnutí
1. Na serveru spusť `./install-test.sh`. Může běžet na stejném počítači, na jiném je to bezpečnější.
2. V ostrém prostředí vytvoř API klíč s právy číst a měnit stanice.
3. Ve zkušebním otevři **Zkušební prostředí**, vlož adresu ostrého a klíč.

## Práce s ním
1. **Načíst z ostrého** zkopíruje nastavení vybraných stanic. Nejdřív uvidíš náhled.
2. Uprav, co potřebuješ, a poslechni si výsledek.
3. **Přenést do ostrého** ukáže, co se změní, a po potvrzení to provede.

Výstupy na cizí servery se nepřenášejí, aby zkouška nezačala vysílat jinam. Přenos se zapíše do historie změn v ostrém a jde vrátit. Změna výstupů nebo zpracování zvuku posluchače krátce odpojí.
