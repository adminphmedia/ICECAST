---
title: Advertising
summary: Spots before listening and in the broadcast, with a proof of play
category: Business
audience: admin
---
## Two kinds of campaigns
- **Before listening:** the spot plays in our player before the stream starts. Your own application can ask for it through the API or VAST.
- **In the broadcast:** the AutoDJ plays the spot at the chosen interval. A station broadcast only from a studio plans its spots in the playout program.

## Campaign step by step
1. Upload a **spot**. The server measures its length and levels its loudness.
2. Listen to it and **approve** it. Without approval it is not played.
3. Create a campaign: stations, dates, days and hours, countries, the most plays per listener and day, priority and price.
4. The **estimate** shows how many plays to expect from the past weeks.
5. **Start** the campaign.

## Proof of play
Every play has its time, station, spot, number of listeners and, before listening, whether the listener heard it to the end. When the station records its archive, the proof shows that the sound exists. Download it as PDF, XLSX or CSV.

## Advertising networks
Enter the VAST address of the network instead of your own spot and try it with the button. When the network has no advertisement, the listener hears the stream at once.

## Different advertisements for each listener
During an advertising break each listener can hear a different spot. It works only in an **HLS** stream. People listening to Icecast still hear what the studio plays, and the spot before listening.

1. Add an HLS output with 2-second segments to the station. With longer segments the start of the break is less exact.
2. In **Advertising → Insertion into the broadcast**, confirm that you may replace advertisements in the broadcast, and turn it on.
3. Create a campaign of the type **Inserted into the broadcast**.
4. Choose what starts a break: the **Start an advertising break** button, the playout program, an AutoDJ campaign, a song title (such as "Advertisement") or an SCTE-35 mark in the incoming stream.

When there is no spot for a listener, the original broadcast is heard. A break without a stated length ends after the time you set at the latest. If the insertion fails, the player goes to the direct stream.

**Marks for partners:** with **Send marks** on, a partner finds a stream with SCTE-35 marks at `/ssai/station/marked.m3u8` and inserts its own advertisements.

## Monthly settlements with partners
**Advertising → Settlements** shows how much each partner is owed for the month.

1. Fill in the partners in the settings: the same name as in the campaign, an e-mail address and an account.
2. After the end of the month, click **Close the month**, or let the server close it on a set day.
3. Download the statement as PDF, XLSX or CSV, or send it by e-mail.
4. After paying, click **Mark as paid**.

Closed amounts do not change any more. A settlement that has not been paid can be opened again. The statement is a basis for accounting, not a tax document.
