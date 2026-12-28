import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import type { MountStat } from '../../../api/src/live.ts'
import { DATA } from './util.ts'

type Target = { outputId: string; instanceId: string; mountName: string; segmentSeconds: number; bitrateKbps: number }
type Seen = { first: number; last: number; bytes: number; ua: string | null; referer: string | null }
const seen = new Map<string, Map<string, Seen>>(), sent = new Map<string, number>()
/** HLS has no lasting connections. A listener is an address with a player that keeps fetching pieces. */
export function hlsRequest(mount: string, at: number, ip: string, ua: string | null, referer: string | null, bytes: number): void {
  const m = seen.get(mount) ?? seen.set(mount, new Map()).get(mount)!, k = `${ip}|${ua}`, s = m.get(k)
  sent.set(mount, (sent.get(mount) ?? 0) + bytes)
  if (s) { s.last = Math.max(s.last, at); s.bytes += bytes } else m.set(k, { first: at, last: at, bytes, ua, referer })
}
export function hlsEnded(t: Target): { ip: string; userAgent: string | null; referer: string | null; endedAt: number; duration: number; bytesOut: number }[] {
  const out = [], quiet = Math.max(20, t.segmentSeconds * 5) * 1000, m = seen.get(t.mountName)
  for (const [k, s] of m ?? []) if (Date.now() - s.last > quiet) { m!.delete(k); out.push({ ip: k.slice(0, k.indexOf('|')), userAgent: s.ua, referer: s.referer, endedAt: s.last + t.segmentSeconds * 1000, duration: Math.round((s.last - s.first) / 1000) + t.segmentSeconds, bytesOut: s.bytes }) }
  return out
}
const born = new Map<string, number>()
export function hlsStat(t: Target): MountStat | null {
  const f = `${DATA}/web${t.mountName}/live.m3u8`, dir = `${DATA}/web${t.mountName}`
  if (!existsSync(f)) return null
  // The main list is written once; the pieces tell whether it is alive.
  const newest = Math.max(0, ...readdirSync(dir).filter(x => x.endsWith('.m3u8')).map(x => statSync(`${dir}/${x}`).mtimeMs))
  if (Date.now() - newest > Math.max(15, t.segmentSeconds * 4) * 1000) { born.delete(t.mountName); return null }
  if (!born.has(t.mountName)) born.set(t.mountName, Date.now())
  const n = seen.get(t.mountName)?.size ?? 0
  return { mountName: t.mountName, online: true, name: null, description: null, genre: null, url: null, contentType: 'application/vnd.apple.mpegurl', subtype: null, bitrateKbps: t.bitrateKbps, sampleRate: 48000, channels: 2, public: false, listeners: n, listenerPeak: n, maxListeners: null, slowListeners: 0, title: null, artist: null, startedAt: new Date(born.get(t.mountName)!).toISOString(), sourceIp: null, sourceAgent: null, bytesIn: 0, bytesOut: sent.get(t.mountName) ?? 0, isRelay: false }
}
/** Folders of outputs that no longer exist. */
export function hlsClean(keep: Set<string>): void {
  const root = `${DATA}/web/hls`
  if (existsSync(root)) for (const d of readdirSync(root)) if (d !== '_ads' && !keep.has(`/hls/${d}`)) rmSync(`${root}/${d}`, { recursive: true, force: true })
}
