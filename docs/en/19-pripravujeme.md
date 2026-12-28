---
title: What waits for an outside service
summary: Functions that are finished but need an account, a key or a device
category: Management
audience: admin
---
No part of the menu is empty any more. Some functions, however, start working only when you give them what the server does not have.

| Function | What it needs |
|---|---|
| Transcripts of speech | the address of a speech recognition service, paid or on your own computer |
| Summaries, questions to the archive, explanations of faults | a key to a language model |
| Synthetic voice | the address of a text-to-speech service |
| Recognising a song with AcoustID | an AcoustID key (paid for commercial use) |
| Comparison with FM and DAB+ | a receiver that sends its sound as a stream |
| State of DAB+ | the address where the multiplex system offers it |
| Listening by phone | a SIP trunk with a number from an operator |
| Adding servers automatically | a token from a provider, such as Hetzner |
| Timestamps for the archive | the address of an RFC 3161 service |
| Lock of the archive against deletion | S3 storage with Object Lock turned on |
| AES67 and Livewire | a server in the studio network with multicast |

Everything else works without them and each page says what is missing.
