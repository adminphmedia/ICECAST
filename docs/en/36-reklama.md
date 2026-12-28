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

The server cannot insert advertisements into the middle of a live stream for each listener separately.
