import { q, one, tx, type Row } from './db.ts'
import { portOf, relayPass, touchNode } from './compile.ts'
import { withToken } from './access.ts'
import { addEvent, bus, command, instanceReport, nodeOnline, nodeReport, probeReports } from './live.ts'
import { lookup } from './geo.ts'
import { listenUrl } from './views.ts'
import { ApiError, conflict, invalid } from './errors.ts'

/** Where a station is distributed besides its own server. An edge with `untilAt` only finishes serving after a move. */
export type Network = { edges: { instanceId: string; untilAt: string | null }[]; standbyNodeId: string | null; autoFailover: boolean; afterSeconds: number; homeNodeId: string | null }
export const networkDefaults: Network = { edges: [], standbyNodeId: null, autoFailover: false, afterSeconds: 60, homeNodeId: null }
export const networkOf = (st: Row): Network => ({ ...networkDefaults, ...st.network })
/** Facts about a server that only people know. */
export type NodeData = { countries: string[]; latitude: number | null; longitude: number | null; maxListeners: number | null; monthlyCost: number | null; trafficCostPerTb: number | null; drain: { from: string; until: string } | null }
export const nodeData = (n: Row): NodeData => ({ countries: [], latitude: null, longitude: null, maxListeners: null, monthlyCost: null, trafficCostPerTb: null, drain: null, ...n.data })

export type Candidate = { nodeId: string; instanceId: string; name: string; role: 'origin' | 'edge'; url: string; state: 'ok' | 'maintenance' | 'full' | 'failing' | 'offline'; listeners: number; load: number; distanceKm: number | null; preferred: boolean }
const km = (a: number, b: number, c: number, d: number) => { const r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2; return Math.round(12742 * Math.asin(Math.sqrt(x))) }

/** Every server that carries the output, the best one for this listener first. The list is never empty for an enabled output. */
export async function candidates(st: Row, output: Row, ip: string | null): Promise<Candidate[]> {
  const net = networkOf(st), ids = [output.instance_id, ...net.edges.map(e => e.instanceId)], where = ip ? lookup(ip) : null, until = new Date(Date.now() + 6 * 3600e3)
  const rows = await q('select i.*, n.name node_name, n.public_host, n.maintenance, n.max_bandwidth_bps, n.data ndata from instances i join nodes n on n.id=i.node_id where i.id=any($1)', [ids])
  const list = rows.map((i): Candidate => {
    const d = nodeData({ data: i.ndata }), rep = instanceReport(i.id), m = rep?.mounts.find(m => m.mountName === output.mount_name && m.online), all = rep?.listeners ?? 0, h = nodeReport(i.node_id)?.host, limit = Math.min(d.maxListeners ?? Infinity, i.active.limits?.clients ?? Infinity)
    const bad = probeReports(st.id).filter(p => p.id === output.id && i.id === output.instance_id), load = Math.max(Number.isFinite(limit) ? all / limit : 0, i.max_bandwidth_bps && h ? h.netOutBps / i.max_bandwidth_bps : 0, h ? h.cpuPercent / 100 : 0)
    const state = !nodeOnline(i.node_id) ? 'offline' : !m || (bad.length > 0 && bad.every(p => !p.ok && ![401, 403].includes(p.httpStatus ?? 0))) ? 'failing' : i.maintenance ? 'maintenance' : load >= 0.95 ? 'full' : 'ok'
    return { nodeId: i.node_id, instanceId: i.id, name: i.node_name, role: i.id === output.instance_id ? 'origin' : 'edge', url: withToken(listenUrl(i.public_host, portOf(i), output.mount_name), st, until), state, listeners: m?.listeners ?? 0, load: Math.round(load * 100) / 100,
      distanceKm: where?.latitude != null && where.longitude != null && d.latitude !== null && d.longitude !== null ? km(where.latitude, where.longitude, d.latitude, d.longitude) : null, preferred: !!where?.country && d.countries.includes(where.country) }
  })
  const rank = { ok: 0, full: 1, maintenance: 2, failing: 3, offline: 4 }
  // Countries first, then clearly nearer servers, then the emptier one.
  return list.sort((a, b) => rank[a.state] - rank[b.state] || Number(b.preferred) - Number(a.preferred) || (a.distanceKm !== null && b.distanceKm !== null && Math.abs(a.distanceKm - b.distanceKm) > 500 ? a.distanceKm - b.distanceKm : a.load - b.load) || Number(a.role === 'edge') - Number(b.role === 'edge'))
}

/** Moves a station to another server with everything that belongs to it. The old one can keep serving its listeners as an edge for some time. */
export async function moveStation(st: Row, nodeId: string, o: { by: string; reason: 'manual' | 'failover'; keepMinutes?: number }): Promise<void> {
  if (nodeId === st.node_id) throw invalid('nodeId', 'same', 'The station is already on this server')
  const outs = await q('select o.*, i.engine from outputs o left join instances i on i.id=o.instance_id where station_id=$1', [st.id]), there = await q('select * from instances where node_id=$1 order by created_at, id', [nodeId]), node = await one('select * from nodes where id=$1', [nodeId])
  if (!node) throw invalid('nodeId', 'not_found', 'Unknown server')
  if (!there.length && outs.some(x => x.instance_id)) throw conflict('nodeId', 'There is no Icecast on the server yet')
  const target = (x: Row) => (there.find(i => i.engine === x.engine) ?? there[0])!.id as string, net = networkOf(st), old = [...new Set(outs.map(x => x.instance_id).filter(Boolean))] as string[]
  const edges = net.edges.filter(e => !there.some(i => i.id === e.instanceId)), stay = o.keepMinutes ? old.map(instanceId => ({ instanceId, untilAt: new Date(Date.now() + o.keepMinutes! * 60e3).toISOString() })) : []
  try {
    await tx(async c => {
      for (const x of outs) if (x.instance_id) await c.query('update outputs set instance_id=$2 where id=$1', [x.id, target(x)])
      const next: Network = { ...net, edges: [...edges, ...stay], standbyNodeId: net.standbyNodeId === nodeId ? st.node_id : net.standbyNodeId, autoFailover: o.reason === 'failover' ? false : net.autoFailover, homeNodeId: o.reason === 'failover' ? st.node_id : null }
      await c.query('update stations set node_id=$2, network=$3 where id=$1', [st.id, nodeId, JSON.stringify(next)])
    })
  } catch (e) { if ((e as { code?: string }).code === '23505') throw conflict('nodeId', 'A mount with the same name is already used on the server'); throw e }
  await addEvent({ type: 'station-moved', stationId: st.id, nodeId, detail: { from: (await one('select name from nodes where id=$1', [st.node_id]))?.name ?? '', to: node.name, reason: o.reason, by: o.by } })
  await touchNode(nodeId); await touchNode(st.node_id)
  bus.emit('station-moved', { stationId: st.id, nodeId, reason: o.reason })
}

const born = Date.now()
/** Checks the servers of stations with a standby. Nothing happens when the administration itself has just started or sees no server at all. */
export async function failover(): Promise<void> {
  if (Date.now() - born < 60_000) return
  for (const st of await q("select s.*, n.last_seen_at from stations s join nodes n on n.id=s.node_id where s.active and (s.network->>'autoFailover')::boolean and s.network->>'standbyNodeId' is not null")) {
    const net = networkOf(st), away = (Date.now() - (st.last_seen_at?.getTime() ?? 0)) / 1000
    if (nodeOnline(st.node_id) || away < net.afterSeconds || !nodeOnline(net.standbyNodeId!)) continue
    // The server may only have lost the administration. Another server that still hears the station has the last word.
    if (probeReports(st.id).some(p => p.nodeId !== st.node_id && p.ok)) continue
    await moveStation(st, net.standbyNodeId!, { by: 'failover', reason: 'failover' })
  }
}
/** Ends the edges of finished moves and empties servers before maintenance, a part of the listeners at a time. */
export async function tendNetwork(): Promise<void> {
  await failover()
  for (const st of await q("select * from stations where exists (select 1 from jsonb_array_elements(coalesce(network->'edges','[]')) e where (e->>'untilAt')::timestamptz<now())")) {
    const net = networkOf(st), gone = net.edges.filter(e => e.untilAt && Date.parse(e.untilAt) < Date.now())
    await q("update stations set network=jsonb_set(network,'{edges}',$2) where id=$1", [st.id, JSON.stringify(net.edges.filter(e => !gone.includes(e)))])
    for (const n of await q('select distinct node_id from instances where id=any($1)', [gone.map(e => e.instanceId)])) await touchNode(n.node_id)
  }
  for (const n of await q("select * from nodes where maintenance and jsonb_typeof(data->'drain')='object'")) {
    const d = nodeData(n).drain!, left = Math.max(1, Math.ceil((Date.parse(d.until) - Date.now()) / 10_000))
    if (!nodeOnline(n.id)) continue
    for (const i of await q('select id from instances where node_id=$1', [n.id])) for (const m of instanceReport(i.id)?.mounts ?? []) {
      if (!m.listeners) continue
      const o = await one("select o.*, to_jsonb(s) st from outputs o join stations s on s.id=o.station_id where o.mount_name=$2 and (o.instance_id=$1 or s.network->'edges' @> jsonb_build_array(jsonb_build_object('instanceId',$1::text)))", [i.id, m.mountName])
      // Without another working server they stay: listening here is better than silence.
      if (o && (await candidates(o.st, o, null)).some(c => c.nodeId !== n.id && c.state === 'ok')) await command(n.id, 'mount.drain', { instanceId: i.id, mount: m.mountName, count: Math.ceil(m.listeners / left) })
    }
  }
}

/** Outputs of other servers' stations that this server also offers. */
export async function edgeOutputs(nodeId: string): Promise<Row[]> {
  return q(`select o.*, e.instance_id edge_instance, to_jsonb(s) st, i.active origin_active, i.id origin_instance, n.public_host origin_host, b.public_host standby_host, (select active from instances x where x.node_id=b.id order by x.created_at, x.id limit 1) standby_active
    from (select s.id station_id, i.id instance_id from stations s, jsonb_array_elements(coalesce(s.network->'edges','[]')) e join instances i on i.id=(e->>'instanceId')::uuid where i.node_id=$1 and s.node_id<>$1) e
    join stations s on s.id=e.station_id join outputs o on o.station_id=s.id and o.enabled and o.data->>'type'='icecast' join instances i on i.id=o.instance_id join nodes n on n.id=i.node_id left join nodes b on b.id=(s.network->>'standbyNodeId')::uuid order by o.position, o.id`, [nodeId])
}
/** Servers speak to each other straight on the port of Icecast. */
export function relayAddresses(o: Row): string[] {
  const at = (host: string | null, active: Row | null) => host && active ? [`http://${host}:${portOf({ active })}${encodeURI(o.mount_name)}?relay=${relayPass(o.st)}`] : []
  return [...at(o.origin_host, o.origin_active), ...at(o.standby_host, o.standby_active)]
}
export async function checkEdges(st: Row, ids: string[]): Promise<void> {
  for (const id of ids) {
    const i = await one('select i.*, n.public_host from instances i join nodes n on n.id=i.node_id where i.id=$1', [id])
    if (!i) throw invalid('edgeInstanceIds', 'not_found', 'Unknown Icecast')
    if (i.node_id === st.node_id) throw invalid('edgeInstanceIds', 'same', 'The station already broadcasts from this server')
    if (i.engine !== 'icecast') throw invalid('edgeInstanceIds', 'engine', 'Only Icecast can be a distribution server')
    if (await one('select 1 from outputs a join outputs b on b.mount_name=a.mount_name and b.station_id<>a.station_id where a.station_id=$1 and b.instance_id=$2', [st.id, id])) throw conflict('edgeInstanceIds', 'A mount with the same name is already used on the server')
  }
  if (ids.length && !(await one('select public_host h from nodes where id=$1', [st.node_id]))?.h) throw new ApiError(409, 'no_public_host', 'Set the public address of the main server first')
}
