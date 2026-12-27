---
title: Notifications
summary: Setting up e-mail, SMS, push, Telegram, Slack, Teams, Zabbix and webhooks
category: Supervision
audience: admin
---
First create a **channel** (where to send) and then a **rule** (what, when and to whom). Click **Send a test** at every channel. If it fails, you will see why.

## Channels
| Channel | What you need |
|---|---|
| E-mail | a mailbox to send from: SMTP server, port, name and password in **Settings → Outgoing mail** |
| Telegram | a bot and a chat number |
| Slack | an Incoming Webhook address |
| Teams | the address of a workflow for the channel |
| SMS | an account at GoSMS, SMSbrána or Twilio, or any other gateway with HTTP |
| Browser push | nothing, every user turns it on for their device |
| Phone push | the ntfy application (free) or Pushover |
| Zabbix | the server address, host name and an item of the type *Zabbix trapper* |
| Webhook | the address of your own service |

### Telegram step by step
1. In Telegram, send **@BotFather** the command `/newbot` and copy the token.
2. Add the bot to a group, or send it a message.
3. Find the chat number at `https://api.telegram.org/botTOKEN/getUpdates` in the field `chat.id`. For groups it starts with a minus.
4. Put both into the channel and send a test.

### Slack
Create an application at `api.slack.com/apps`, turn on **Incoming Webhooks**, add a webhook for your channel and copy its address.

### Teams
Open **Workflows** at the channel and choose the template that posts a message to the channel when a webhook is received. Copy its address.

### SMS
Write numbers in the international form, for example `+420601234567`. The message is sent without accents to keep the price low. It is better to leave SMS for a later escalation step.

Set up any other gateway with the option *HTTP*. Write `{to}` for the number and `{text}` for the message into the address or the body.

### Webhook
The server sends JSON with the fields `event` (`opened`, `raised`, `repeat-N`, `resolved`), `severity`, `subject`, `text` and `incident`. If you fill in a secret, there is also the header `X-Orca-Signature` with an HMAC-SHA256 signature of the whole body.

## Rules
1. Choose a station, or leave the rule for all. **Rules of a station replace the general ones.**
2. Choose the lowest severity.
3. Add steps, for example: Telegram to the technician at once, SMS to the manager after 10 minutes. The steps stop as soon as somebody takes the incident over.
4. Set quiet hours if you like. Critical incidents come through even then.

One incident sends one message to a channel, and another one only when it gets worse, when repeating is set, and after it is resolved. If sending fails, it is tried three more times. Everything is in the history of notifications.
