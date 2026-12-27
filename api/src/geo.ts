import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { open, type Reader, type CountryResponse, type CityResponse } from 'maxmind'
import { env } from './env.ts'

// The database is optional and is not part of this repository because of its licence (see the documentation).
let reader: Reader<CountryResponse & CityResponse> | null = null
const file = `${env.dataDir}/geoip.mmdb`
export async function loadGeo(): Promise<boolean> {
  if (!reader && existsSync(file)) reader = await open<CountryResponse & CityResponse>(file, { watchForUpdates: true })
  return !!reader
}
export const geoAvailable = () => !!reader
export const geoPath = file
let known = { at: 0, sha: null as string | null }
/** Fingerprint of the database, so that the servers fetch it only when it changes. */
export function geoSha(): string | null {
  if (!existsSync(file)) return null
  const at = statSync(file).mtimeMs
  if (known.at !== at) known = { at, sha: createHash('sha256').update(readFileSync(file)).digest('hex') }
  return known.sha
}
export function lookup(ip: string | null): { country: string | null; latitude: number | null; longitude: number | null; region: string | null; city: string | null } {
  let r = null
  try { r = ip && reader ? reader.get(ip) : null } catch { /* masked or invalid address */ }
  return { country: r?.country?.iso_code ?? null, latitude: r?.location?.latitude ?? null, longitude: r?.location?.longitude ?? null, region: r?.subdivisions?.[0]?.names.en ?? null, city: r?.city?.names?.en ?? null }
}

const PLAYERS: [RegExp, string][] = [
  [/ORCA-/i, 'ORCA'], [/sonos/i, 'Sonos'], [/alexa|echo\b/i, 'Alexa'], [/CrKey|chromecast/i, 'Chromecast'], [/tunein/i, 'TuneIn'], [/radio\.?de|radioplayer/i, 'Radioplayer'], [/VLC|LibVLC/i, 'VLC'], [/foobar/i, 'foobar2000'], [/winamp/i, 'Winamp'],
  [/iTunes/i, 'iTunes'], [/AppleCoreMedia|CFNetwork/i, 'Apple'], [/ExoPlayer|stagefright|Dalvik/i, 'Android app'], [/NSPlayer|Windows-Media/i, 'Windows Media Player'], [/mplayer|mpv/i, 'mpv'], [/Lavf|ffmpeg/i, 'FFmpeg'], [/GStreamer/i, 'GStreamer'],
  [/Edg\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari'], [/curl|wget/i, 'curl / wget'], [/Icecast/i, 'Icecast relay'],
]
export const playerOf = (ua: string | null) => !ua || ua === '-' ? 'unknown' : PLAYERS.find(([r]) => r.test(ua))?.[1] ?? ua.split(/[/ ]/)[0]!.slice(0, 40)

const DEVICES: [RegExp, string][] = [
  [/sonos|alexa|echo\b|google-?home|homepod|bose|libratone|denon|heos|squeeze/i, 'speaker'], [/CrKey|chromecast|smart-?tv|appletv|tizen|web0s|webos|roku|bravia|hbbtv|aft[a-z]/i, 'tv'], [/carplay|android auto|automotive|tesla/i, 'car'],
  [/ipad|tablet/i, 'tablet'], [/iphone|ipod|mobile|android|dalvik|exoplayer|cfnetwork|stagefright|darwin/i, 'phone'], [/windows|macintosh|mac os|x11|linux|winamp|foobar|vlc|nsplayer|itunes/i, 'computer'],
]
const SYSTEMS: [RegExp, string][] = [[/iphone|ipad|ipod|ios\b/i, 'iOS'], [/android|dalvik|exoplayer|stagefright/i, 'Android'], [/windows|nsplayer|winamp|foobar/i, 'Windows'], [/macintosh|mac os/i, 'macOS'], [/cros\b/i, 'ChromeOS'], [/tizen/i, 'Tizen'], [/web0s|webos/i, 'webOS'], [/linux|x11/i, 'Linux']]
/** Programs that are not listeners: search robots, directories that test streams, monitoring. */
const BOTS = /bot\b|crawl|spider|slurp|monitor|uptime|pingdom|nagios|zabbix|check|scan|curl|wget|python|go-http|java\/|okhttp\/\d.*probe|headless|streamripper|orca-probe|icecast.*relay|^icecast/i
export function deviceOf(ua: string | null): { device: string; os: string; bot: boolean } {
  const u = ua && ua !== '-' ? ua : ''
  return { device: DEVICES.find(([r]) => r.test(u))?.[1] ?? 'unknown', os: SYSTEMS.find(([r]) => r.test(u))?.[1] ?? 'unknown', bot: !!u && BOTS.test(u) }
}
