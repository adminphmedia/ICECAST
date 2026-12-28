import { XMLParser } from 'fast-xml-parser'
import type { InstanceReport, MountStat, LiveListenerRaw } from '../../../api/src/live.ts'

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', parseTagValue: false, isArray: n => n === 'source' || n === 'listener', htmlEntities: true })
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const text = (v: any): string | null => { const t = v && typeof v === 'object' ? v['#text'] : v; return t === undefined || t === null || t === '' ? null : String(t) }
const nnum = (v: unknown): number | null => { const t = text(v); return t !== null && /^\d+(\.\d+)?$/.test(t) ? Number(t) : null }
const iso = (v: any): string | null => { const t = text(v); const d = t ? new Date(t) : null; return d && !isNaN(+d) ? d.toISOString() : null }

export type Target = { id: string; port: number; adminUser: string; adminPassword: string }

export class Icecast {
  t: Target
  prev = new Map<string, { at: number; out: number; in: number }>()
  constructor(t: Target) { this.t = t }
  async get(path: string, query: Record<string, string> = {}, ms = 5000): Promise<any> {
    const res = await fetch(`http://127.0.0.1:${this.t.port}/admin/${path}?${new URLSearchParams(query)}`, { headers: { Authorization: 'Basic ' + Buffer.from(`${this.t.adminUser}:${this.t.adminPassword}`).toString('base64'), 'User-Agent': 'ORCA-Agent/1.0' }, signal: AbortSignal.timeout(ms) })
    const body = await res.text()
    const refused = /<incident>[\s\S]*?<text>([^<]*)/.exec(body)?.[1]
    if (refused) throw new Error(refused)
    if (!res.ok) throw new Error(`Icecast answered ${res.status} to ${path}`)
    const doc = parser.parse(body)
    // Refused commands also come back with status 200.
    const r = doc.iceresponse
    if (r && text(r.return) === '0') throw new Error(text(r.message) ?? 'Icecast refused the command')
    return doc
  }
  async stats(publicMounts: Record<string, unknown>): Promise<InstanceReport> {
    const s = (await this.get('stats')).icestats
    if (!s) throw new Error('Unexpected answer from Icecast')
    const mounts: MountStat[] = (s.source ?? []).map((m: any) => {
      const type = text(m.server_type) ?? text(m['content-type']), title = text(m.title), artist = text(m.artist)
      // MP3 and AAC carry "Artist - Title" in one field.
      const split = !artist && title?.includes(' - ') ? [title.slice(0, title.indexOf(' - ')), title.slice(title.indexOf(' - ') + 3)] : null
      return {
        mountName: m['@mount'], online: true, name: text(m.server_name), description: text(m.server_description), genre: text(m.genre), url: text(m.server_url), contentType: type, subtype: text(m.subtype),
        bitrateKbps: nnum(m.bitrate) ?? nnum(m.ice_bitrate) ?? nnum(m['ice-bitrate']) ?? (nnum(m.audio_bitrate) ? Math.round(nnum(m.audio_bitrate)! / 1000) : null), sampleRate: nnum(m.audio_samplerate) ?? nnum(m['ice-samplerate']) ?? nnum(m.samplerate), channels: nnum(m.audio_channels) ?? nnum(m['ice-channels']) ?? nnum(m.channels),
        public: text(m.public) === '1', listeners: num(m.listeners), listenerPeak: num(m.listener_peak), maxListeners: nnum(m.max_listeners), slowListeners: num(m.slow_listeners), title: split ? split[1]! : title, artist: split ? split[0]! : artist,
        startedAt: iso(m.stream_start_iso8601) ?? iso(m.stream_start), sourceIp: text(m.source_ip), sourceAgent: text(m.user_agent), bytesIn: num(m.total_bytes_read), bytesOut: num(m.total_bytes_sent), isRelay: /relay/i.test(text(m.source_type) ?? ''),
      }
    })
    const now = Date.now()
    let out = 0, inn = 0
    for (const m of mounts) {
      const p = this.prev.get(m.mountName)
      if (p && now > p.at && m.bytesOut >= p.out && m.bytesIn >= p.in) { out += (m.bytesOut - p.out) * 8000 / (now - p.at); inn += (m.bytesIn - p.in) * 8000 / (now - p.at) }
      this.prev.set(m.mountName, { at: now, out: m.bytesOut, in: m.bytesIn })
    }
    return { id: this.t.id, online: true, version: text(s.server_id), startedAt: iso(s.server_start_iso8601) ?? iso(s.server_start), listeners: mounts.reduce((n, m) => n + (m.mountName in publicMounts ? m.listeners : 0), 0), clients: num(s.clients), sources: num(s.sources), listenerConnections: num(s.listener_connections), sourceConnections: num(s.source_total_connections), bandwidthOutBps: Math.round(out), bandwidthInBps: Math.round(inn), mounts }
  }
  async listeners(mount: string): Promise<LiveListenerRaw[]> {
    const src = (await this.get('listclients', { mount })).icestats?.source ?? []
    return src.flatMap((s: any) => s.listener ?? []).filter((l: any) => !/^(ORCA-|Icecast)/.test(text(l.useragent) ?? text(l.UserAgent) ?? '')).map((l: any) => ({
      id: text(l.id) ?? text(l.ID) ?? l['@id'], ip: text(l.ip) ?? text(l.IP) ?? '', userAgent: text(l.useragent) ?? text(l.UserAgent), username: text(l.username), role: text(l.role), referer: text(l.referer) ?? text(l.Referer), connectedSeconds: num(text(l.connected) ?? text(l.Connected)), tls: text(l.tls) === 'true' || l.tls === '1', protocol: text(l.protocol) ?? 'http',
    }))
  }
}
