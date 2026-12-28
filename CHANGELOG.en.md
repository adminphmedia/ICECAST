# What is new

## 0.7.1
- **The administration on the server itself:** the command `sudo ./ui.sh setup` puts it on its own address, and every change on GitHub is installed by itself. A version that cannot be built is not used. Going back to an older one: `sudo ./ui.sh --back`.

## 0.7.0
- **Presenters:** every live entry is saved as a recording of its own, without the rest of the broadcast.
- **AutoDJ:** groups of playlists in an exact order, a fade in, fade out and overlap for every song, transitions by loudness.
- **Library:** a check for duplicate, unassigned and unreadable songs, merging of duplicates, your own cover for a song.
- **Podcasts:** upload of your own episode, scheduled publishing, season, number and kind of an episode.
- **Web studio:** songs from the library of the station under the microphone, following by themselves and going down under the voice.
- **Administration:** the command `sudo ./reset-password.sh` on the server restores a forgotten administrator password.
- **Fixed:** the AutoDJ plays on without a break even when the server takes long to apply the settings or music of another station.

## 0.6.0
- **Sources:** switching when the quality is poor, up to four links of the same programme at once, AES67 and Livewire from the studio network.
- **Sound:** Master_Me, different processing for speech and music, comparison before and after with recordings.
- **AutoDJ and schedule:** voice tracks with a preview of the transition, automatic building of the next week.
- **Advertising:** insertion into HLS for each listener separately, SCTE-35 marks in and out, monthly settlements with partners.
- **Archive:** a daily seal with a timestamp, verification and a check of the S3 lock.
- **Servers:** adding and removing by the number of listeners, within a price limit and with approval.
- **Listening by phone** over a SIP trunk, turned on with `./phone.sh on`.
- **Test environment** next to the live one: `./install-test.sh`.

## 0.5.0
- **Transcripts and AI:** what was said can be searched; watched words, summaries, questions to the archive with links to the recording, explanations of faults, a knowledge base, advice for music and a synthetic voice. Everything waits for approval and needs a key to a service.
- **Sound comparison:** whether the input, outputs, FM and DAB+ play the same and with what delay, including levelling. Spots, jingles and songs are found by their sound.
- **Test of formats:** listeners rate samples without knowing which is which.
- **Digital Twin:** what happens when a server or source fails, weak points and early warnings.
- **Streams of others:** availability, changes and proposals of new addresses.
- **DAB+:** the state of multiplexes for reading only; the broadcast does not depend on it.
- **Studio:** going live straight from a browser, and ORCA Encoder for a studio computer with signed updates.
- **Player:** listening from the start of the programme and AirPlay.
- **Fixed:** a title from another system stays in the stream when the AutoDJ starts its next song.

## 0.4.0
- **More servers:** one address for listeners chooses a working server, a standby takes a station over after a failure, a server can be emptied before maintenance.
- **Customers and billing:** plans by usage, drafts and invoices (PDF with a payment QR code, ISDOC), partners with their own brand, requests, costs and margins.
- **Advertising:** spots before listening and in the broadcast, VAST, proof of play.
- **Automation:** rules that suggest or act, dry run, approvals, emergency announcements by two people, access for AI agents (MCP) read-only by default.
- **Sign-in:** passkeys, company account over OpenID Connect, list of devices, security check, personal data.
- **Operation:** public status page, SLA, capacity, test restore of backups and their copies elsewhere, Prometheus, import from Icecast and AzuraCast.
- **Further servers** are installed with `./install-node.sh` and get their own certificate.

## 0.3.0
- **Playout programs:** ORCA RadioAir connects with one code and sends songs, covers, programmes, DAB+ texts, the schedule and the log; other programs use one address.
- **AutoDJ:** a music library, playlists, a queue, announcements and uploading over SFTP. It plays without the administration.
- **Schedule and presenters:** the weekly schedule switches the broadcast by itself, presenters have their own sign-in and times.
- **Song titles and connections:** several inputs with rules, social networks, directories, web analytics and webhooks with a history.
- **Audience, music and reports:** retention, forecast, effect of songs, data for collecting societies, regular reports in PDF, XLSX and CSV.
- **Podcasts and public pages:** an episode is made from a programme by itself; schedule, history, requests and listening on demand for the web.
- **Limits of access:** by country, network, ticket and number of connections.
- **Broadcasting:** HLS with going back in time, SRT, RTMP and RTP inputs, a multiband compressor and automatic gain.
- **Fix:** behind HTTPS a listener could appear in the statistics with the address of someone else.

## 0.2.0
- **Monitoring Center:** every station is listened to and measured all the time (loudness, peaks, silence, missing channel, clipping, phase, hum), and its public address is checked too.
- **Incidents:** related problems become one, with a probable cause and a recording, and close by themselves.
- **Notifications:** e-mail, SMS, push, Telegram, Slack, Teams, Zabbix and webhook, with escalation and quiet hours.
- **Broadcast archive:** recording of the input and the output, a timeline, exports, sharing by link, storage on a NAS or S3.
- **Update with one command,** with a backup and an automatic return.
