import { EventEmitter } from 'node:events'
import { q, one, type Row } from './db.ts'
import type { MonitorReport, ProbeReport } from './monitoring.ts'

/** What the agents report. Kept in memory only: it is refreshed every two seconds. */
export type MountStat = {
  mountName: string; online: boolean; name: string | null; description: string | null; genre: string | null; url: string | null; contentType: string | null; subtype: string | null
  bitrateKbps: number | null; sampleRate: number | null; channels: number | null; public: boolean; listeners: number; listenerPeak: number; maxListeners: number | null; slowListeners: number
  title: string | null; artist: string | null; startedAt: string | null; sourceIp: string | null; sourceAgent: string | null; bytesIn: number; bytesOut: number; isRelay: boolean
}
export type InstanceReport = {
  id: string; online: boolean; version: string | null; startedAt: string | null; listeners: number; clients: number; sources: number; listenerConnections: number; sourceConnections: number
  bandwidthOutBps: number; bandwidthInBps: number; mounts: MountStat[]
}
export type Service = { name: string; kind: 'icecast' | 'engine' | 'recorder' | 'agent'; status: 'running' | 'stopped' | 'failed' | 'starting'; since: string | null; restarts: number; cpuPercent: number | null; memoryBytes: number | null; openFiles: number | null; connections: number | null; id: string | null }
export type HostStat = { cpuPercent: number; loadAverage: number; memoryUsedBytes: number; memoryTotalBytes: number; diskUsedBytes: number; diskTotalBytes: number; netOutBps: number; netInBps: number; netErrors: number; openFiles: number; connections: number; temperatures?: { name: string; celsius: number }[] }
export type SourceQuality = { score: number | null; reasons: { type: 'drops' | 'low-level' | 'channel-missing' | 'clipping' | 'bitrate' | 'links'; points: number; value: number }[]; /** Another source is used instead, when there is one. */ poor: boolean }
/** Ways over which one source is received at the same time. */
export type LinkReport = { switches: number; lastSwitchAt: number | null; links: { up: boolean; aligned: boolean; used: boolean; delayMs: number | null; error: string | null; restarts: number }[] }
export type StationReport = { id: string; running: boolean; sources: Record<string, { up: boolean; held: boolean; since: string | null; lastError: string | null; quality?: SourceQuality; links?: LinkReport }>; content?: 'music' | 'speech'; outputs: Record<string, { source: string; up: boolean }>; recorders: { point: 'input' | 'output'; running: boolean; lastSegmentAt: string | null }[]
  dj?: { now: DjItem | null; next: DjItem[] } }
export type DjItem = { id: string; trackId: string; playlistId: string | null; artist: string | null; title: string; seconds: number; playAt: number; music: boolean; by: string | null; voice?: { id: string } }
export type NodeReport = { host: HostStat; services: Service[]; instances: InstanceReport[]; stations: StationReport[]; monitors: MonitorReport[]; probes: ProbeReport[]; storage: { error: string | null; waiting: number; totalBytes: number | null; freeBytes: number | null } }

export const live = new Map<string, NodeReport & { at: number }>()
/** Places where a different programme was heard than on the station itself. Filled by the comparison of fingerprints. */
export const different = new Map<string, { since: number; places: string[] }>()
export const bus = new EventEmitter()
bus.setMaxListeners(0)

const FRESH = 15_000
export const nodeOnline = (id: string) => Date.now() - (live.get(id)?.at ?? 0) < FRESH
export const nodeReport = (id: string) => nodeOnline(id) ? live.get(id)! : null

export function instanceReport(id: string): InstanceReport | null {
  for (const [n, r] of live) if (nodeOnline(n)) { const i = r.instances.find(i => i.id === id); if (i) return i }
  return null
}
/** The same mount on all servers of a station: its own and the ones that only distribute it. */
export const listenersOf = (st: Row, outputs: Row[]): number => {
  const more = ((st.network?.edges ?? []) as { instanceId: string }[]).map(e => e.instanceId)
  return outputs.reduce((n, o) => n + [o.instance_id, ...more].reduce((k, i) => k + (i ? instanceReport(i)?.mounts.find(m => m.mountName === o.mount_name)?.listeners ?? 0 : 0), 0), 0)
}
export function stationReport(nodeId: string, id: string): StationReport | null {
  return nodeReport(nodeId)?.stations.find(s => s.id === id) ?? null
}

export function monitorReport(nodeId: string, stationId: string): MonitorReport | null {
  return nodeReport(nodeId)?.monitors?.find(m => m.id === stationId) ?? null
}
/** Results of all servers that check the address of a station, each with the server it comes from. */
export function probeReports(stationId: string): (ProbeReport & { nodeId: string })[] {
  return [...live].flatMap(([n, r]) => nodeOnline(n) ? (r.probes ?? []).filter(p => p.stationId === stationId).map(p => ({ ...p, nodeId: n })) : [])
}

export type NowPlaying = { artist: string | null; title: string; artworkUrl: string | null; startedAt: string } & TrackDetail
/** Known only when a playout program sends it. */
export type TrackDetail = { album?: string | null; year?: number | null; isrc?: string | null; kind?: string | null; durationMs?: number | null; /** File of the library, when the AutoDJ plays it. */ fileId?: string | null }
export const nowPlaying = new Map<string, NowPlaying>()

export async function loadNowPlaying(): Promise<void> {
  for (const t of await q("select distinct on (station_id) * from tracks where time > now() - interval '1 hour' order by station_id, time desc"))
    nowPlaying.set(t.station_id, { artist: t.artist, title: t.title, artworkUrl: t.artwork_url, startedAt: t.time.toISOString() })
}

export async function setNowPlaying(stationId: string, artist: string | null, title: string, artworkUrl: string | null, at = new Date(), listeners: number | null = null, detail: TrackDetail = {}): Promise<void> {
  const prev = nowPlaying.get(stationId)
  if (prev && prev.title === title && (prev.artist ?? '') === (artist ?? '') && at.getTime() - Date.parse(prev.startedAt) < 1200e3) {
    // The picture and details often arrive a moment after the title.
    const next = { ...prev, ...detail, artworkUrl: artworkUrl ?? prev.artworkUrl }
    if (JSON.stringify(next) === JSON.stringify(prev)) return
    nowPlaying.set(stationId, next)
    if (next.artworkUrl !== prev.artworkUrl || next.fileId !== prev.fileId) await q('update tracks set artwork_url=$2, file_id=coalesce($4,file_id) where id=(select id from tracks where station_id=$1 order by time desc limit 1) and title=$3', [stationId, next.artworkUrl, title, next.fileId ?? null])
    bus.emit('track', { stationId, ...next })
    return
  }
  const now: NowPlaying = { artist: artist || null, title, artworkUrl, startedAt: at.toISOString(), ...detail }
  nowPlaying.set(stationId, now)
  await q('insert into tracks(station_id,time,artist,title,artwork_url,listeners,file_id) values ($1,$2,$3,$4,$5,$6,$7)', [stationId, at, now.artist, title, artworkUrl, listeners, detail.fileId ?? null])
  bus.emit('track', { stationId, ...now })
}

export async function addEvent(e: { type: string; time?: Date; stationId?: string | null; instanceId?: string | null; nodeId?: string | null; mountName?: string | null; detail?: Record<string, string> }): Promise<void> {
  const r = await one(`insert into events(time,type,station_id,instance_id,node_id,mount_name,detail) values (coalesce($1,now()),$2,
      (select id from stations where id=$3),(select id from instances where id=$4),(select id from nodes where id=$5),$6,$7) returning *`,
    [e.time ?? null, e.type, e.stationId ?? null, e.instanceId ?? null, e.nodeId ?? null, e.mountName ?? null, JSON.stringify(e.detail ?? {})])
  bus.emit('activity', toActivity(r!))
}
export const toActivity = (r: Row) => ({ id: String(r.id), time: r.time, stationId: r.station_id, instanceId: r.instance_id, nodeId: r.node_id, type: r.type, mountName: r.mount_name, detail: r.detail })

/** Queue a command for the agent. The agent holds an open request, so it usually starts within milliseconds. */
export async function command(nodeId: string, kind: string, args: object): Promise<string> {
  const r = await one('insert into commands(node_id,kind,args) values ($1,$2,$3) returning id', [nodeId, kind, JSON.stringify(args)])
  bus.emit(`wake:${nodeId}`)
  return r!.id
}
export function waitCommand(id: string, ms: number): Promise<Row | null> {
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(t); bus.off(`command:${id}`, done); one('select * from commands where id=$1', [id]).then(resolve, reject) }
    const t = setTimeout(done, ms)
    bus.on(`command:${id}`, done)
  })
}
export const wakeNode = (nodeId: string) => bus.emit(`wake:${nodeId}`)

/** One connected listener as the agent reads it from Icecast. */
export type LiveListenerRaw = { id: string; ip: string; userAgent: string | null; username: string | null; role: string | null; referer: string | null; connectedSeconds: number; tls: boolean; protocol: string }

/** Stations whose level meters somebody is looking at. The agents send fast measurements only for these. */
export const watchers = new Set<() => string[]>()
export const watchedStations = () => [...new Set([...watchers].flatMap(f => f()))]
