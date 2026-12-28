---
title: Listening by phone
summary: A listener calls a number and hears the broadcast
category: Broadcasting
audience: admin
---
It helps people without the internet and serves as a spare path. You need a **SIP trunk** with a phone number from an operator.

## Setting it up
1. Run `./phone.sh on` on the server. The broadcast is not interrupted.
2. In **Listening by phone**, fill in what the operator gave you: address, port, name and password. If the operator checks by address, turn off signing in and add its addresses.
3. Choose a station for each number. An asterisk stands for all other numbers.
4. You can add a greeting and a menu: **key 2** changes to another station even while listening.
5. Call the number and check the state **Signed in**.

In the firewall, allow UDP 5060 and 10000 to 10199, but **only from the operator's addresses**. A phone port open to the internet attracts fraud. The server only answers calls, it never calls anyone.

## Limits
Set the most calls at once and the longest call. The number of calls must match your contract with the operator. The sound has telephone quality.

The list shows the caller's number without the last three digits. Phone listeners are not counted in the stream audience, they have their own summary.

We tried this with our own exchange, not with a real operator.
