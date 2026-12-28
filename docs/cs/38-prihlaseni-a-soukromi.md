---
title: Přihlášení, bezpečnost a osobní údaje
summary: Přístupové klíče, firemní účet, kontrola zabezpečení a GDPR
category: Správa
audience: admin
---
## Přístupový klíč (passkey)
V **Mém účtu** přidej přístupový klíč. Potom se přihlásíš otiskem, obličejem nebo PINem zařízení, bez hesla a kódu. Klíč platí jen na doméně, kde vznikl.

## Firemní účet (SSO)
1. U svého poskytovatele (Microsoft Entra, Google, Keycloak…) založ aplikaci OpenID Connect a vlož do ní adresu pro návrat, kterou ukazuje nastavení.
2. V nastavení vyplň adresu poskytovatele, ID a tajný klíč.
3. Účty se spojí podle ověřeného e-mailu. Zakládání nových účtů je vypnuté, dokud ho nezapneš.

## Přihlášená zařízení a přihlášení za uživatele
V seznamu zařízení můžeš kohokoli odhlásit. **Přihlásit se jako uživatel** ukáže systém jeho očima na nejvýš hodinu; za správce to nejde a v záznamu změn je tvoje jméno.

## Kontrola zabezpečení
Ukáže, co je v pořádku a co opravit: správce bez druhého faktoru, HTTPS, staré klíče, zálohy, certifikáty.

## Režim obrany
Při náporu z málo adres omezí na zvolenou dobu počet spojení z jedné adresy na všech stanicích. Velký útok na linku zastaví jen poskytovatel sítě.

## Osobní údaje
**Vyhledat osobu** najde údaje podle IP adresy, e-mailu nebo jména. **Vymazat** je odstraní; souhrnná čísla zůstanou. Přehled ukazuje, co se ukládá a jak dlouho. Starší zálohy údaje obsahují, dokud nevyprší.
