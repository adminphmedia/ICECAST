---
title: Upozornění
summary: Nastavení e-mailu, SMS, push, Telegramu, Slacku, Teams, Zabbixu a webhooku
category: Dohled
audience: admin
---
Nejdřív založ **kanál** (kam se posílá) a potom **pravidlo** (co, kdy a komu). U každého kanálu klikni na **Poslat zkoušku**. Když neprojde, uvidíš důvod.

## Kanály
| Kanál | Co potřebuješ |
|---|---|
| E-mail | schránku pro odesílání: server SMTP, port, jméno a heslo v **Nastavení → Odchozí pošta** |
| Telegram | robota a číslo chatu |
| Slack | adresu Incoming Webhook |
| Teams | adresu pracovního postupu pro kanál |
| SMS | účet u GoSMS, SMSbrána nebo Twilio, případně jinou bránu s HTTP |
| Push do prohlížeče | nic, každý uživatel ho zapne na svém zařízení |
| Push do telefonu | aplikaci ntfy (zdarma) nebo Pushover |
| Zabbix | adresu serveru, název hostitele a položku typu *Zabbix trapper* |
| Webhook | adresu vlastní služby |

### Telegram krok za krokem
1. V Telegramu napiš uživateli **@BotFather** příkaz `/newbot` a zkopíruj token.
2. Přidej robota do skupiny, nebo mu napiš zprávu.
3. Číslo chatu zjistíš na adrese `https://api.telegram.org/botTOKEN/getUpdates`, je v poli `chat.id`. U skupin začíná mínusem.
4. Obojí vlož do kanálu a pošli zkoušku.

### Slack
Na `api.slack.com/apps` založ aplikaci, zapni **Incoming Webhooks**, přidej webhook pro svůj kanál a zkopíruj adresu.

### Teams
U kanálu otevři **Pracovní postupy** a vyber šablonu, která po přijetí webhooku odešle zprávu do kanálu. Zkopíruj její adresu.

### SMS
Čísla piš v mezinárodním tvaru, například `+420601234567`. Zpráva se odesílá bez diakritiky, aby stála co nejméně. SMS nech raději až na další krok eskalace.

Jinou bránu nastavíš volbou *HTTP*. Do adresy nebo těla napiš `{to}` pro číslo a `{text}` pro zprávu.

### Webhook
Server pošle JSON s poli `event` (`opened`, `raised`, `repeat-N`, `resolved`), `severity`, `subject`, `text` a `incident`. Když vyplníš tajný klíč, přijde i hlavička `X-Orca-Signature` s podpisem HMAC-SHA256 celého těla.

## Pravidla
1. Vyber stanici, nebo nech pravidlo pro všechny. **Vlastní pravidla stanice nahrazují obecná.**
2. Zvol nejnižší závažnost.
3. Přidej kroky, například: hned Telegram technikovi, po 10 minutách SMS vedoucímu. Kroky se zastaví, jakmile někdo incident převezme.
4. Podle potřeby nastav klidné hodiny. Kritické incidenty přijdou i během nich.

Jeden incident pošle do jednoho kanálu jednu zprávu, další jen při zhoršení, při nastaveném opakování a po vyřešení. Když se odeslání nepodaří, zkusí se ještě třikrát. Vše najdeš v historii odeslání.
