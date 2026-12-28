# Co je nového

## 0.7.1
- **Administrace přímo na serveru:** příkaz `sudo ./ui.sh setup` ji zprovozní na vlastní adrese a každou změnu z GitHubu nasadí sám. Verze, která se nepovede sestavit, se nepoužije. Návrat ke starší: `sudo ./ui.sh --back`.

## 0.7.0
- **Moderátoři:** každý živý vstup se uloží jako samostatná nahrávka bez ostatního vysílání.
- **AutoDJ:** skupiny playlistů s přesným pořadím, vlastní náběh, doznění a překrytí u každé skladby, přechody podle hlasitosti.
- **Knihovna:** kontrola duplicit, nezařazených a nečitelných skladeb, sloučení duplicit, vlastní obal skladby.
- **Podcasty:** nahrání vlastní epizody, plánované zveřejnění, série, číslo a druh epizody.
- **Webové studio:** skladby z knihovny stanice pod mikrofonem, automatické navazování a ztlumení pod hlasem.
- **Správa:** zapomenuté heslo správce obnoví příkaz `sudo ./reset-password.sh` přímo na serveru.
- **Opraveno:** AutoDJ hraje dál bez přerušení, i když server zrovna dlouho zavádí nastavení nebo hudbu jiné stanice.

## 0.6.0
- **Zdroje:** přepnutí při špatné kvalitě, až čtyři linky téhož programu najednou, příjem AES67 a Livewire ze studiové sítě.
- **Zvuk:** Master_Me, jiná úprava pro řeč a hudbu, srovnání před a po s nahrávkami.
- **AutoDJ a program:** hlasové vstupy s poslechem přechodu, automatické sestavení dalšího týdne.
- **Reklama:** vkládání do HLS pro každého posluchače zvlášť, značky SCTE-35 dovnitř i ven, měsíční vyúčtování partnerům.
- **Archiv:** denní pečeť s časovým razítkem, ověření a kontrola zámku na S3.
- **Servery:** automatické přidání a odebrání podle počtu posluchačů, v mezích ceny a se schválením.
- **Poslech po telefonu** přes SIP trunk, zapíná se příkazem `./phone.sh on`.
- **Zkušební prostředí** vedle ostrého: `./install-test.sh`.

## 0.5.0
- **Přepisy a AI:** co zaznělo, se dá hledat; sledovaná slova, shrnutí pořadů, otázky k archivu s odkazy na nahrávku, vysvětlení poruch, znalostní báze, doporučení pro hudbu a umělý hlas. Vše čeká na schválení a potřebuje klíč ke službě.
- **Porovnání zvuku:** zda vstup, výstupy, FM a DAB+ hrají totéž a s jakým zpožděním, včetně srovnání zpoždění. Hledání reklam, znělek a skladeb podle zvuku.
- **Zkouška formátů:** posluchači hodnotí ukázky, aniž vědí, která je která.
- **Digital Twin:** co se stane při výpadku serveru nebo zdroje, slabá místa a včasná varování.
- **Cizí streamy:** dostupnost, změny a návrhy nových adres.
- **DAB+:** stav multiplexů jen pro čtení, vysílání na něm nezávisí.
- **Studio:** vysílání přímo z prohlížeče a program ORCA Encoder pro počítač ve studiu s podepsanými aktualizacemi.
- **Přehrávač:** poslech od začátku pořadu a AirPlay.
- **Opraveno:** název skladby z cizího systému zůstane ve streamu, i když AutoDJ začne další skladbu.

## 0.4.0
- **Více serverů:** jedna adresa pro posluchače vybere funkční server, záložní server převezme stanici po výpadku, server jde před údržbou vyprázdnit.
- **Zákazníci a fakturace:** tarify podle spotřeby, koncepty a faktury (PDF s QR platbou, ISDOC), partneři s vlastní značkou, požadavky, náklady a marže.
- **Reklama:** spoty před poslechem i ve vysílání, VAST, důkaz o odvysílání.
- **Automatizace:** pravidla s návrhem nebo zásahem, zkouška nanečisto, schvalování, naléhavá hlášení dvou lidí, přístup pro AI agenty (MCP) standardně jen ke čtení.
- **Přihlášení:** přístupové klíče, firemní účet přes OpenID Connect, seznam zařízení, kontrola zabezpečení, osobní údaje.
- **Provoz:** veřejná stránka stavu, SLA, kapacita, zkouška obnovy záloh a jejich kopie jinam, Prometheus, import z Icecastu a AzuraCastu.
- **Další servery** se instalují příkazem `./install-node.sh` a dostanou vlastní certifikát.

## 0.3.0
- **Odbavovací programy:** ORCA RadioAir se připojí jedním kódem a posílá skladby, obaly, pořady, DAB+ texty, program i log; ostatní programy použijí jednu adresu.
- **AutoDJ:** knihovna hudby, playlisty, fronta, hlášení do vysílání a nahrávání přes SFTP. Hraje i bez administrace.
- **Program a moderátoři:** týdenní program sám přepíná vysílání, moderátoři mají vlastní přihlášení a časy.
- **Názvy skladeb a napojení:** více vstupů s pravidly, sociální sítě, adresáře, měření webu a webhooky s historií.
- **Publikum, hudba a reporty:** udržení, předpověď, vliv skladeb, podklady pro OSA a INTERGRAM, pravidelné reporty PDF, XLSX a CSV.
- **Podcasty a veřejné stránky:** epizoda se vytvoří sama z pořadu; program, historie, přání a poslech na vyžádání pro web.
- **Omezení přístupu:** podle země, sítě, vstupenky a počtu spojení.
- **Vysílání:** HLS s posunem zpět, příjem přes SRT, RTMP a RTP, vícepásmový kompresor a vyrovnávání hlasitosti.
- **Oprava:** za HTTPS mohl mít posluchač ve statistikách adresu někoho jiného.

## 0.2.0
- **Monitoring Center:** všechny stanice se poslouchají a měří nepřetržitě (hlasitost, špičky, ticho, výpadek kanálu, přebuzení, protifáze, brum) a kontroluje se i veřejná adresa.
- **Incidenty:** související problémy se spojí do jednoho, mají pravděpodobnou příčinu, zvukový záznam a samy se uzavřou.
- **Upozornění:** e-mail, SMS, push, Telegram, Slack, Teams, Zabbix a webhook, s eskalací a klidnými hodinami.
- **Archiv vysílání:** nahrávání vstupu i výstupu, časová osa, exporty, sdílení odkazem, ukládání na NAS nebo S3.
- **Aktualizace jedním příkazem** se zálohou a automatickým návratem.
