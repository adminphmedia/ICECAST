import { existsSync } from 'node:fs'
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
export function lookup(ip: string | null): { country: string | null; latitude: number | null; longitude: number | null } {
  let r = null
  try { r = ip && reader ? reader.get(ip) : null } catch { /* masked or invalid address */ }
  return { country: r?.country?.iso_code ?? null, latitude: r?.location?.latitude ?? null, longitude: r?.location?.longitude ?? null }
}

const PLAYERS: [RegExp, string][] = [
  [/ORCA-/i, 'ORCA'], [/sonos/i, 'Sonos'], [/alexa|echo\b/i, 'Alexa'], [/CrKey|chromecast/i, 'Chromecast'], [/tunein/i, 'TuneIn'], [/radio\.?de|radioplayer/i, 'Radioplayer'], [/VLC|LibVLC/i, 'VLC'], [/foobar/i, 'foobar2000'], [/winamp/i, 'Winamp'],
  [/iTunes/i, 'iTunes'], [/AppleCoreMedia|CFNetwork/i, 'Apple'], [/ExoPlayer|stagefright|Dalvik/i, 'Android app'], [/NSPlayer|Windows-Media/i, 'Windows Media Player'], [/mplayer|mpv/i, 'mpv'], [/Lavf|ffmpeg/i, 'FFmpeg'], [/GStreamer/i, 'GStreamer'],
  [/Edg\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari'], [/curl|wget/i, 'curl / wget'], [/Icecast/i, 'Icecast relay'],
]
export const playerOf = (ua: string | null) => !ua || ua === '-' ? 'unknown' : PLAYERS.find(([r]) => r.test(ua))?.[1] ?? ua.split(/[/ ]/)[0]!.slice(0, 40)
