---
title: Automation and access for AI
summary: Rules, approvals, emergency announcements and MCP
category: Management
audience: admin
---
## Rule
A rule has an **event** (outage, change of source, few listeners, full disk, time…), **conditions** and **actions** (switch the source, restart, move a station, play an announcement, create a request, send a message…).

1. Create a rule and leave the mode **Suggest**: it does nothing, it only asks for approval.
2. **Dry run** shows when it would have acted in the past days.
3. Switch to **Run** when you trust it.

Every rule has a limit of how often it may act. Everything is in its history and in the audit log.

## Approvals
Suggestions wait in **Approvals**. Only a person who could do the action may approve it. A suggestion expires after a time.

## Emergency announcement on all stations
The announcement plays on chosen or all stations. It takes two people: one prepares it, another approves it within 30 minutes.

## Access for AI agents (MCP)
An agent connects to `https://your-domain/mcp` with an API key in the header `Authorization: Bearer`. By default it may **only read** what the permissions of the key allow. Single actions can be allowed in the settings, with a confirmation by a person. Every question is recorded.
