import { q, type Row } from './db.ts'
import { isActive, routesFor } from './compile.ts'
import { instanceReport, nodeOnline, stationReport } from './live.ts'
import { networkOf } from './network.ts'

export type Off = { type: 'node' | 'instance' | 'source' | 'output' | 'station'; id: string }
type World = { nodes: Row[]; instances: Row[]; stations: Row[]; sources: Row[]; outputs: Row[] }
const world = async (): Promise<World> => {
  const [nodes, instances, stations, sources, outputs] = await Promise.all([q('select * from nodes order by created_at, id'), q('select id, node_id, name, engine from instances order by created_at, id'), q('select * from stations order by lower(name)'), q('select * from sources where enabled'), q('select * from outputs where enabled order by position, id')])
  return { nodes, instances, stations: stations.filter(isActive), sources, outputs }
}
/** Everything that a broadcast depends on, as points and lines for drawing. */
export async function graph(only: Set<string> | null) {
  const w = await world(), st = w.stations.filter(s => !only || only.has(s.id)), of = (r: Row) => st.some(s => s.id === r.station_id), src = w.sources.filter(of), outs = w.outputs.filter(of)
  const ingest = (node: string) => w.instances.find(i => i.node_id === node)?.id as string | undefined, nodes: { id: string; type: Off['type'] | 'external'; name: string; state: 'ok' | 'failed' | 'unknown'; stationId: string | null }[] = [], links: { from: string; to: string; kind: string }[] = []
  const usedI = new Set([...outs.map(o => o.instance_id), ...st.flatMap(s => networkOf(s).edges.map(e => e.instanceId)), ...st.map(s => ingest(s.node_id))].filter(Boolean)), insts = w.instances.filter(i => !only || usedI.has(i.id)), usedN = new Set([...insts.map(i => i.node_id), ...st.flatMap(s => [s.node_id, networkOf(s).standbyNodeId])])
  for (const n of w.nodes) if (!only || usedN.has(n.id)) nodes.push({ id: n.id, type: 'node', name: n.name, state: nodeOnline(n.id) ? 'ok' : 'failed', stationId: null })
  for (const i of insts) { nodes.push({ id: i.id, type: 'instance', name: i.name, state: !nodeOnline(i.node_id) ? 'unknown' : instanceReport(i.id)?.online ? 'ok' : 'failed', stationId: null }); links.push({ from: i.node_id, to: i.id, kind: 'runs' }) }
  for (const s of st) {
    const rep = stationReport(s.node_id, s.id), net = networkOf(s)
    nodes.push({ id: s.id, type: 'station', name: s.name, state: !rep ? 'unknown' : rep.running ? 'ok' : 'failed', stationId: s.id }); links.push({ from: s.node_id, to: s.id, kind: 'runs' })
    if (net.standbyNodeId) links.push({ from: net.standbyNodeId, to: s.id, kind: 'standby' })
    for (const e of net.edges) links.push({ from: s.id, to: e.instanceId, kind: 'distribution' })
    for (const x of src.filter(x => x.station_id === s.id)) {
      nodes.push({ id: x.id, type: 'source', name: x.data.name, state: !rep ? 'unknown' : rep.sources[x.id]?.up || ['playlist', 'autodj'].includes(x.data.kind) ? 'ok' : 'failed', stationId: s.id }); links.push({ from: x.id, to: s.id, kind: 'plays' })
      if (x.data.kind === 'push' && ingest(s.node_id)) links.push({ from: ingest(s.node_id)!, to: x.id, kind: 'receives' })
      if (x.data.kind === 'station' && (!only || only.has(x.data.stationSourceId))) links.push({ from: x.data.stationSourceId, to: x.id, kind: 'takes-over' })
    }
    for (const o of outs.filter(o => o.station_id === s.id)) { nodes.push({ id: o.id, type: 'output', name: o.data.name, state: !rep ? 'unknown' : rep.outputs[o.id]?.up ? 'ok' : 'failed', stationId: s.id }); links.push({ from: s.id, to: o.id, kind: 'produces' }); if (o.instance_id) links.push({ from: o.instance_id, to: o.id, kind: 'serves' }) }
  }
  return { nodes, links: links.filter(l => nodes.some(n => n.id === l.from) && nodes.some(n => n.id === l.to)) }
}

export type Outcome = { stationId: string; name: string; result: 'plays' | 'backup' | 'stops'; reasons: string[]; from: string | null; to: string | null; listeners: number; lostListeners: number; outputs: { id: string; name: string; result: 'plays' | 'backup' | 'stops'; from: string | null; to: string | null; listeners: number }[]; recoverySeconds: number | null; advice: string[] }
/** What would happen if some parts stopped. It only counts: nothing on the air is touched. */
export async function simulate(off: Off[], only: Set<string> | null): Promise<{ stations: Outcome[]; totals: { plays: number; backup: number; stops: number; listeners: number; lostListeners: number } }> {
  const w = await world(), gone = (type: Off['type'], id: string | null) => !!id && off.some(o => o.type === type && o.id === id), nodeOff = (id: string) => gone('node', id) || !nodeOnline(id), instOff = (id: string | null) => { const i = w.instances.find(i => i.id === id); return !i || gone('instance', i.id) || nodeOff(i.node_id) || instanceReport(i.id)?.online === false }
  const ingest = (node: string) => w.instances.find(i => i.node_id === node)?.id as string | undefined
  // A station can take its programme from another one, so the state is worked out again until nothing changes.
  const dead = new Set<string>()
  const ready = (s: Row, x: Row, now: boolean) => {
    if (!now && (gone('source', x.id) || (x.data.kind === 'push' && instOff(ingest(s.node_id) ?? null)))) return false
    if (x.data.kind === 'station') return !(now ? !w.stations.some(t => t.id === x.data.stationSourceId) : dead.has(x.data.stationSourceId) || !w.stations.some(t => t.id === x.data.stationSourceId))
    if (x.data.kind === 'playlist') return (x.data.playlist?.fileIds.length ?? 0) > 0
    return x.data.kind === 'autodj' || !!stationReport(s.node_id, s.id)?.sources[x.id]?.up
  }
  const judge = (s: Row): Outcome => {
    const net = networkOf(s), src = w.sources.filter(x => x.station_id === s.id), outs = w.outputs.filter(o => o.station_id === s.id), rep = stationReport(s.node_id, s.id), node = nodeOff(s.node_id), own = gone('station', s.id)
    const standby = node && !own && net.standbyNodeId && !nodeOff(net.standbyNodeId) ? net.standbyNodeId : null, moves = !!standby && net.autoFailover, reasons = new Set<string>(), advice = new Set<string>()
    const list = outs.map(o => {
      const order = routesFor(s, o.id, src), at = rep?.outputs[o.id]?.source, now = src.find(x => x.id === at) ?? order.find(x => ready(s, x, true)) ?? null, listeners = [o.instance_id, ...net.edges.map(e => e.instanceId)].reduce((n, i) => n + (i ? instanceReport(i)?.mounts.find(m => m.mountName === o.mount_name)?.listeners ?? 0 : 0), 0)
      const r = (result: 'plays' | 'backup' | 'stops', to: Row | null) => ({ id: o.id as string, name: o.data.name as string, result, from: (now?.data.name ?? null) as string | null, to: (to?.data.name ?? null) as string | null, listeners })
      if (own) { reasons.add('station-off'); return r('stops', null) }
      if (gone('output', o.id)) { reasons.add('output-off'); return r('stops', null) }
      if (node && !moves) { reasons.add('server-off'); advice.add(standby ? 'turn-on-automatic-takeover' : 'add-standby-server'); return r('stops', null) }
      if (node) { reasons.add('server-off'); reasons.add('standby-takes-over'); const x = order.find(x => x.data.kind !== 'push' && ready(s, x, false)) ?? order.find(x => x.data.kind === 'autodj') ?? null; if (order[0]?.data.kind === 'push') advice.add('studio-needs-second-address'); return x || order.some(x => x.data.kind === 'push') ? r('backup', x) : (advice.add('add-backup-source'), r('stops', null)) }
      // Distribution servers take the sound from the main one, so they cannot replace it.
      if (o.data.type === 'icecast' && instOff(o.instance_id)) { reasons.add('icecast-off'); advice.add('add-standby-server'); return r('stops', null) }
      const next = order.find(x => ready(s, x, false)) ?? null
      if (!next) { reasons.add('no-source'); advice.add('add-backup-source'); return r('stops', null) }
      if (now && next.id !== now.id) { reasons.add('source-off'); return r('backup', next) }
      return r('plays', now)
    })
    const listeners = list.reduce((n, o) => n + o.listeners, 0), lost = list.filter(o => o.result === 'stops').reduce((n, o) => n + o.listeners, 0), heard = list.filter(o => o.result !== 'stops'), result = !heard.length ? 'stops' as const : heard.some(o => o.result === 'backup') ? 'backup' as const : 'plays' as const, main = heard[0] ?? list[0]
    if (result !== 'stops' && list.some(o => o.result === 'stops')) reasons.add('some-outputs-stop')
    return { stationId: s.id, name: s.name, result, reasons: [...reasons], from: main?.from ?? null, to: result === 'backup' ? heard.find(o => o.result === 'backup')?.to ?? null : null, listeners, lostListeners: node ? listeners : lost, outputs: list, recoverySeconds: result === 'backup' ? node ? net.afterSeconds + 40 : 5 : null, advice: [...advice] }
  }
  let all: Outcome[] = []
  for (let i = 0; i < 10; i++) { all = w.stations.map(judge); const n = dead.size; for (const o of all) if (o.result === 'stops') dead.add(o.stationId); if (dead.size === n) break }
  const list = all.filter(o => !only || only.has(o.stationId)), sum = (r: string) => list.filter(o => o.result === r).length
  return { stations: list.sort((a, b) => ['stops', 'backup', 'plays'].indexOf(a.result) - ['stops', 'backup', 'plays'].indexOf(b.result) || b.listeners - a.listeners), totals: { plays: sum('plays'), backup: sum('backup'), stops: sum('stops'), listeners: list.reduce((n, o) => n + o.listeners, 0), lostListeners: list.reduce((n, o) => n + o.lostListeners, 0) } }
}
/** Parts whose failure alone takes a station off the air. */
export async function weakPoints(only: Set<string> | null): Promise<{ type: Off['type']; id: string; name: string; stations: string[]; listeners: number }[]> {
  const w = await world(), out = [], parts: (Off & { name: string })[] = [...w.nodes.map(n => ({ type: 'node' as const, id: n.id, name: n.name })), ...w.instances.map(i => ({ type: 'instance' as const, id: i.id, name: i.name })), ...w.sources.filter(s => !only || only.has(s.station_id)).map(s => ({ type: 'source' as const, id: s.id, name: `${w.stations.find(t => t.id === s.station_id)?.name ?? ''}: ${s.data.name}` }))]
  const base = new Set((await simulate([], only)).stations.filter(s => s.result === 'stops').map(s => s.stationId))
  for (const p of parts) { const r = (await simulate([p], only)).stations.filter(s => s.result === 'stops' && !base.has(s.stationId)); if (r.length) out.push({ type: p.type, id: p.id, name: p.name, stations: r.map(s => s.name), listeners: r.reduce((n, s) => n + s.listeners, 0) }) }
  return out.sort((a, b) => b.stations.length - a.stations.length || b.listeners - a.listeners)
}
