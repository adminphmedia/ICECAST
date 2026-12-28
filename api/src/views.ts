import { q, type Row } from './db.ts'
import { maskIp } from './auth.ts'
import { instanceReport, listenersOf, live, nodeOnline, nodeReport, nowPlaying, stationReport, type LinkReport, type LiveListenerRaw, type MountStat, type SourceQuality } from './live.ts'
import { lookup, playerOf } from './geo.ts'
import { routesFor } from './compile.ts'
import type { IcecastConfig } from './icecast.ts'

/** Public address of a mount: through HTTPS when the node has a public name, otherwise directly on the port. */
export function listenUrl(host: string | null, port: number, mount: string): string {
  // A bare address cannot have a certificate.
  if (host && /^[\d.]+$|:/.test(host)) return `http://${host.includes(':') ? `[${host}]` : host}:${port}${encodeURI(mount)}`
  return host && host !== 'localhost' ? `https://${host}${port === 8000 ? '' : `/_${port}`}${encodeURI(mount)}` : `http://localhost:${port}${encodeURI(mount)}`
}
const mainPort = (c: IcecastConfig) => c.listenSockets.find(s => s.type === 'normal')?.port ?? 8000

export async function liveMounts(i: Row, onlyStations?: Set<string> | null) {
  const r = instanceReport(i.id), cfg = i.active as IcecastConfig
  const [node, outs, ingest] = await Promise.all([
    q('select public_host from nodes where id=$1', [i.node_id]), q('select mount_name, station_id from outputs where instance_id=$1 and enabled', [i.id]),
    q("select s.data->>'mountName' mount_name, s.station_id from sources s join stations t on t.id=s.station_id where t.node_id=$1 and s.data->>'kind'='push' and s.enabled", [i.node_id]),
  ])
  const owner = new Map<string, string>([...ingest, ...outs].map(o => [o.mount_name, o.station_id])), port = mainPort(cfg), hidden = new Set(ingest.map(x => x.mount_name))
  const names = new Set([...outs.map(o => o.mount_name as string), ...cfg.mounts.filter(m => m.mountName).map(m => m.mountName!), ...(r?.mounts.map(m => m.mountName) ?? [])])
  return [...names].filter(n => !hidden.has(n) || !onlyStations).filter(n => !onlyStations || onlyStations.has(owner.get(n) ?? '')).sort().map(name => {
    const m: MountStat = r?.mounts.find(m => m.mountName === name) ?? {
      mountName: name, online: false, name: null, description: null, genre: null, url: null, contentType: null, subtype: null, bitrateKbps: null, sampleRate: null, channels: null, public: false, listeners: 0, listenerPeak: 0, maxListeners: null, slowListeners: 0,
      title: null, artist: null, startedAt: null, sourceIp: null, sourceAgent: null, bytesIn: 0, bytesOut: 0, isRelay: false,
    }
    const conf = cfg.mounts.find(x => x.mountName === name)
    return { ...m, sourceIp: onlyStations ? maskIp(m.sourceIp) : m.sourceIp, instanceId: i.id as string, stationId: owner.get(name) ?? null, listenUrl: listenUrl(node[0]?.public_host ?? null, port, name), hasAuth: !!conf?.roles.length || hidden.has(name), fallbackMount: conf?.fallbackMount ?? null }
  })
}

const peaks = new Map<string, { day: string; peak: number }>()
export function trackPeak(key: string, value: number): number {
  const day = new Date().toDateString(), p = peaks.get(key)
  if (!p || p.day !== day || value > p.peak) peaks.set(key, { day, peak: Math.max(value, p?.day === day ? p.peak : 0) })
  return peaks.get(key)!.peak
}

export async function serverStatus(i: Row) {
  const r = instanceReport(i.id), c = i.active as IcecastConfig, warnings: { code: string; params?: Record<string, string> }[] = []
  const near = (v: number, max: number) => v >= max * 0.9
  if (c.general.hostname === 'localhost') warnings.push({ code: 'hostname_localhost' })
  if (r && near(r.clients, c.limits.clients)) warnings.push({ code: 'clients_near_limit', params: { used: String(r.clients), limit: String(c.limits.clients) } })
  if (r && near(r.sources, c.limits.sources)) warnings.push({ code: 'sources_near_limit', params: { used: String(r.sources), limit: String(c.limits.sources) } })
  const h = nodeReport(i.node_id)?.host
  if (h && h.diskTotalBytes && h.diskUsedBytes / h.diskTotalBytes > 0.9) warnings.push({ code: 'disk_low', params: { percent: String(Math.round(h.diskUsedBytes / h.diskTotalBytes * 100)) } })
  if (c.security.tlsCertificateId) {
    const cert = (await q('select info from certificates where id=$1', [c.security.tlsCertificateId]))[0]
    if (!cert) warnings.push({ code: 'tls_certificate_missing' })
    else if (Date.parse(cert.info.notAfter) < Date.now() + 21 * 86400e3) warnings.push({ code: 'tls_certificate_expiring', params: { notAfter: cert.info.notAfter } })
  }
  if (c.directories.length && /example\.|localhost/.test(c.general.admin)) warnings.push({ code: 'yp_admin_email_invalid' })
  return {
    online: !!r?.online, version: r?.version ?? null, startedAt: r?.startedAt ?? null, host: c.general.hostname, location: c.general.location, admin: c.general.admin, listeners: r?.listeners ?? 0,
    listenersPeakToday: trackPeak(`i:${i.id}`, r?.listeners ?? 0), clients: r?.clients ?? 0, clientsLimit: c.limits.clients, sources: r?.sources ?? 0, sourcesLimit: c.limits.sources, listenerConnections: r?.listenerConnections ?? 0,
    sourceConnections: r?.sourceConnections ?? 0, bandwidthOutBps: r?.bandwidthOutBps ?? 0, bandwidthInBps: r?.bandwidthInBps ?? 0, restartRequired: false, warnings,
  }
}

export function toListener(l: LiveListenerRaw, hideIp: boolean) {
  return { ...l, ip: hideIp ? maskIp(l.ip)! : l.ip, username: l.username, player: playerOf(l.userAgent), ...lookup(l.ip) }
}

export type StationLive = { status: 'online' | 'backup' | 'silent' | 'offline' | 'disabled'; activeSourceId: string | null; listeners: number; title: string | null; artist: string | null }

/** Live state of many stations at once; needs the rows of their sources and outputs. */
export function stationLive(st: Row, sources: Row[], outputs: Row[]): StationLive {
  const np = nowPlaying.get(st.id), rep = stationReport(st.node_id, st.id)
  const listeners = listenersOf(st, outputs)
  const first = outputs.find(o => o.enabled && rep?.outputs[o.id]?.source !== undefined)
  const active = first ? rep!.outputs[first.id]!.source || null : null
  let status: StationLive['status'] = 'offline'
  if (!st.active || (st.expires_at && st.expires_at < new Date())) status = 'disabled'
  else if (rep?.running && first) {
    const order = routesFor(st, first.id, sources)
    status = active ? (order[0]?.id === active ? 'online' : 'backup') : Object.keys(rep.sources).some(id => sourceState(st, sources.find(s => s.id === id)).state === 'silent') ? 'silent' : 'offline'
  } else if (nodeOnline(st.node_id) && outputs.some(o => !o.profile_id && o.instance_id && instanceReport(o.instance_id)?.mounts.some(m => m.mountName === o.mount_name && m.online))) status = 'online'
  return { status, activeSourceId: active, listeners, title: np?.title ?? null, artist: np?.artist ?? null }
}

export function sourceState(st: Row, s: Row | undefined) {
  const none = { state: 'offline' as 'connected' | 'connecting' | 'silent' | 'offline', since: null as string | null, codec: null as string | null, bitrateKbps: null as number | null, sampleRate: null as number | null, channels: null as number | null, ip: null as string | null, userAgent: null as string | null, lastError: null as string | null, quality: null as SourceQuality | null, links: null as LinkReport | null }
  if (!s) return none
  const rep = stationReport(st.node_id, st.id)?.sources[s.id]
  const mount = s.data.kind === 'push' ? [...live.entries()].filter(([n]) => n === st.node_id && nodeOnline(n)).flatMap(([, r]) => r.instances.flatMap(i => i.mounts)).find(m => m.mountName === s.data.mountName && m.online) : undefined
  const state = rep?.up ? 'connected' : mount ? 'silent' : s.data.kind === 'pull' && rep && s.enabled ? 'connecting' : 'offline'
  return { state: state as typeof none.state, since: mount?.startedAt ?? rep?.since ?? null, codec: mount?.contentType ? codecOf(mount.contentType, mount.subtype) : null, bitrateKbps: mount?.bitrateKbps ?? null, sampleRate: mount?.sampleRate ?? null, channels: mount?.channels ?? null, ip: mount?.sourceIp ?? null, userAgent: mount?.sourceAgent ?? null, lastError: rep?.held ? 'too_many_outages' : rep?.lastError ?? null, quality: rep?.quality ?? null, links: rep?.links ?? null }
}
export const codecOf = (type: string, sub: string | null) => /mpeg/.test(type) ? 'mp3' : /aac/.test(type) ? 'aac' : /ogg/.test(type) ? (sub?.toLowerCase().split('/')[0] || 'ogg') : type
