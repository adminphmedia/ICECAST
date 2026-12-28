import type { ProblemType, Severity } from './monitoring.ts'

/** Texts that leave the server without the administration: e-mails, messages and incident titles. */
export type Lang = 'cs' | 'en'
type T = { cs: string; en: string }
export const TITLES: Record<ProblemType, T> = {
  'node-offline': { cs: 'Server {name} neodpovídá', en: 'Server {name} does not respond' },
  offline: { cs: '{name}: vysílání stojí', en: '{name}: off air' },
  'stream-down': { cs: '{name}: stream nejde přehrát', en: '{name}: the stream cannot be played' },
  silence: { cs: '{name}: ticho ve vysílání', en: '{name}: silence on air' },
  unreachable: { cs: '{name}: veřejná adresa nefunguje', en: '{name}: the public address does not work' },
  'service-failed': { cs: '{name}: služba opakovaně padá', en: '{name}: a service keeps failing' },
  'source-held': { cs: '{name}: nestabilní zdroj je vyřazený', en: '{name}: an unstable source is held back' },
  backup: { cs: '{name}: vysílá záložní zdroj', en: '{name}: the backup source is on air' },
  'channel-missing': { cs: '{name}: chybí jeden zvukový kanál', en: '{name}: one audio channel is missing' },
  clipping: { cs: '{name}: zvuk je přebuzený', en: '{name}: the audio is clipping' },
  'low-level': { cs: '{name}: nízká hlasitost', en: '{name}: low loudness' },
  'high-level': { cs: '{name}: vysoká hlasitost', en: '{name}: high loudness' },
  antiphase: { cs: '{name}: kanály jsou v protifázi', en: '{name}: the channels are out of phase' },
  repeating: { cs: '{name}: stále se opakuje stejný zvuk', en: '{name}: the same audio keeps repeating' },
  format: { cs: '{name}: stream má jiný formát, než je nastaveno', en: '{name}: the stream format differs from the settings' },
  bitrate: { cs: '{name}: datový tok neodpovídá nastavení', en: '{name}: the bitrate differs from the settings' },
  reconnects: { cs: '{name}: stream se opakovaně přerušuje', en: '{name}: the stream keeps breaking' },
  recording: { cs: '{name}: záznam vysílání má problém', en: '{name}: a problem with recording' },
  disk: { cs: 'Server {name}: dochází místo na disku', en: 'Server {name}: the disk is almost full' },
  certificate: { cs: '{name}: brzy vyprší certifikát HTTPS', en: '{name}: the HTTPS certificate expires soon' },
  'different-content': { cs: '{name}: některé místo hraje něco jiného', en: '{name}: something else plays at one of the places' },
  deployment: { cs: 'Server {name}: nastavení se nepodařilo použít', en: 'Server {name}: the settings could not be applied' },
  mono: { cs: '{name}: stereo stanice vysílá mono', en: '{name}: a stereo station sounds mono' },
  hum: { cs: '{name}: ve zvuku je brum', en: '{name}: hum in the audio' },
  capacity: { cs: 'Dochází místo pro posluchače. Podívejte se na návrh nového serveru', en: 'Running out of room for listeners. See the proposal of a new server' },
}
export const CAUSES: Record<string, T> = {
  node_unreachable: { cs: 'Server je vypnutý nebo bez spojení. Vysílání na něm může běžet dál, jen o něm nejsou zprávy.', en: 'The server is off or not connected. It may still be broadcasting, but it cannot report.' },
  all_sources_failed: { cs: 'Není připojený žádný zdroj zvuku, ani záložní.', en: 'No audio source is connected, not even a backup.' },
  studio_disconnected: { cs: 'Studio se odpojilo od serveru. Zkontrolujte enkodér a internet ve studiu.', en: 'The studio is disconnected from the server. Check the encoder and the internet connection in the studio.' },
  studio_silent: { cs: 'Studio je připojené, ale posílá ticho. Zkontrolujte mixpult a vstup enkodéru.', en: 'The studio is connected but sends silence. Check the mixer and the input of the encoder.' },
  engine_failed: { cs: 'Zvukový program stanice skončil a restartuje se.', en: 'The audio engine of the station has stopped and is restarting.' },
  icecast_failed: { cs: 'Icecast neodpovídá.', en: 'Icecast does not respond.' },
  icecast_output: { cs: 'Stanice hraje, ale výstup na Icecastu není dostupný.', en: 'The station is playing but its output on Icecast is not available.' },
  dns: { cs: 'Doménu se nepodařilo přeložit na adresu. Zkontrolujte záznam DNS.', en: 'The domain name could not be resolved. Check the DNS record.' },
  network: { cs: 'K serveru se nelze připojit. Zkontrolujte síť, firewall a porty.', en: 'The server cannot be connected to. Check the network, the firewall and the ports.' },
  tls: { cs: 'Zabezpečené spojení se nepodařilo navázat. Zkontrolujte certifikát.', en: 'The secure connection failed. Check the certificate.' },
  http: { cs: 'Veřejný webový server odpovídá chybou.', en: 'The public web server answers with an error.' },
  no_audio: { cs: 'Adresa odpovídá, ale neposílá přehratelný zvuk.', en: 'The address responds but does not send playable audio.' },
  storage: { cs: 'Úložiště záznamů (NAS nebo S3) není dostupné. Záznamy zatím zůstávají na serveru a zkopírují se, až se vrátí.', en: 'The storage for recordings (NAS or S3) is not available. Recordings stay on the server for now and will be copied when it returns.' },
  recorder: { cs: 'Nahrávání neběží.', en: 'Recording is not running.' },
  disk: { cs: 'Zkraťte dobu uložení záznamů, přesuňte je na NAS, nebo zvětšete disk.', en: 'Shorten the retention of recordings, move them to a NAS, or enlarge the disk.' },
  settings: { cs: 'Nové nastavení obsahuje něco, co server nepřijal. Vysílá se dál podle předchozího.', en: 'The server refused something in the new settings. Broadcasting goes on with the previous ones.' },
  unstable_source: { cs: 'Zdroj se často odpojoval, proto byl na čas vyřazen. Uvolnit ho můžete na stránce zdrojů.', en: 'The source kept disconnecting and is held back for a while. You can release it on the page of sources.' },
}
export const WORDS = {
  critical: { cs: 'KRITICKÉ', en: 'CRITICAL' }, warning: { cs: 'VAROVÁNÍ', en: 'WARNING' }, info: { cs: 'INFORMACE', en: 'INFO' }, resolved: { cs: 'VYŘEŠENO', en: 'RESOLVED' }, test: { cs: 'ZKOUŠKA', en: 'TEST' },
  started: { cs: 'Začátek', en: 'Started' }, ended: { cs: 'Konec', en: 'Ended' }, duration: { cs: 'Doba trvání', en: 'Duration' }, cause: { cs: 'Pravděpodobná příčina', en: 'Probable cause' }, listeners: { cs: 'Dotčení posluchači', en: 'Affected listeners' }, stations: { cs: 'Dotčené stanice', en: 'Affected stations' }, incident: { cs: 'Incident', en: 'Incident' },
  testText: { cs: 'Zkušební zpráva z ORCA STREAM. Upozornění na tento kanál fungují.', en: 'Test message from ORCA STREAM. Notifications to this channel work.' },
} satisfies Record<string, T>
export const title = (type: string, name: string, lang: Lang) => (TITLES[type as ProblemType]?.[lang] ?? type).replace('{name}', name)
export const causeText = (code: string | null, lang: Lang) => code ? CAUSES[code]?.[lang] ?? null : null
export const RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 }
export const duration = (s: number) => s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min`
