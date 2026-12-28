import type { FastifyRequest } from 'fastify'
import { type App, z, Id } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, stationOf } from '../auth.ts'
import { ApiError, invalid, notFound } from '../errors.ts'
import { nodeOnline } from '../live.ts'
import { touchNode } from '../compile.ts'
import { candidates, checkEdges, moveStation, networkOf, nodeData } from '../network.ts'
import { nodeStatus, run } from './nodes.ts'

const outputsOf = (st: Row) => q("select * from outputs where station_id=$1 and enabled and data->>'type'='icecast' order by position, id", [st.id])

export default async function (app: App) {
  const R = { config: { perm: 'stations:read' as const } }, W = { config: { perm: 'stations:write' as const } }, NR = { config: { perm: 'system:read' as const } }, NW = { config: { perm: 'system:write' as const } }
  const ask = (req: FastifyRequest) => stationOf(req, (req.params as { id: string }).id)
  const nodeOf = async (id: string) => { const n = await one('select * from nodes where id=$1', [id]); if (!n) throw notFound(); return n }

  // ---- one station on more servers ------------------------------------------------------------------
  const view = async (st: Row) => {
    const n = networkOf(st), names = new Map((await q('select i.id, i.name, i.node_id, n.name node from instances i join nodes n on n.id=i.node_id')).map(i => [i.id, i]))
    return {
      nodeId: st.node_id as string, edges: n.edges.map(e => ({ ...e, nodeId: names.get(e.instanceId)?.node_id ?? null, name: names.get(e.instanceId)?.node ?? null })), standbyNodeId: n.standbyNodeId, autoFailover: n.autoFailover, afterSeconds: n.afterSeconds, homeNodeId: n.homeNodeId,
      outputs: await Promise.all((await outputsOf(st)).map(async o => ({ outputId: o.id as string, name: o.data.name as string, mountName: o.mount_name as string, servers: (await candidates(st, o, null)).map(({ url: _u, ...c }) => c) }))), listenPath: `/listen/${st.slug}`,
      // Files of HLS stay on the main server.
      notCovered: await one("select 1 from outputs where station_id=$1 and enabled and data->>'type'='hls'", [st.id]) ? ['hls'] : [],
    }
  }
  app.get('/stations/:id/network', { ...R, schema: { params: Id } }, async req => view(await ask(req)))
  app.put('/stations/:id/network', { ...W, schema: { params: Id, body: z.object({ edgeInstanceIds: z.array(z.uuid()).max(100).default([]), standbyNodeId: z.uuid().nullable().default(null), autoFailover: z.boolean().default(false), afterSeconds: z.number().int().min(20).max(3600).default(60) }) } }, async req => {
    const st = await ask(req), b = req.body, old = networkOf(st)
    await checkEdges(st, b.edgeInstanceIds)
    if (b.standbyNodeId === st.node_id) throw invalid('standbyNodeId', 'same', 'The standby must be another server')
    if (b.standbyNodeId && !await one('select 1 from instances where node_id=$1', [b.standbyNodeId])) throw invalid('standbyNodeId', 'no_icecast', 'There is no Icecast on the server yet')
    if (b.autoFailover && !b.standbyNodeId) throw invalid('standbyNodeId', 'required', 'Choose the standby server')
    const edges = [...b.edgeInstanceIds.map(instanceId => ({ instanceId, untilAt: null })), ...old.edges.filter(e => e.untilAt && !b.edgeInstanceIds.includes(e.instanceId))]
    const s = (await one('update stations set network=$2 where id=$1 returning *', [st.id, JSON.stringify({ ...old, edges, standbyNodeId: b.standbyNodeId, autoFailover: b.autoFailover, afterSeconds: b.afterSeconds })]))!
    const ids = [...new Set([...old.edges, ...edges].map(e => e.instanceId))], nodes = new Set([st.node_id, old.standbyNodeId, b.standbyNodeId, ...(await q('select node_id from instances where id=any($1)', [ids])).map(i => i.node_id)].filter(Boolean))
    for (const n of nodes) await touchNode(n)
    await audit(req, 'network-update', st.name, b)
    return view(s)
  })
  /** Listeners are disconnected for a moment; the studio has to send to the new server. */
  app.post('/stations/:id/move', { ...W, schema: { params: Id, body: z.object({ nodeId: z.uuid(), keepMinutes: z.number().int().min(0).max(10_080).default(60), confirm: z.literal(true) }) } }, async req => {
    const st = await ask(req)
    if (!nodeOnline(req.body.nodeId)) throw new ApiError(502, 'node_offline', 'The server is not responding')
    await moveStation(st, req.body.nodeId, { by: req.actor.username, reason: 'manual', keepMinutes: req.body.keepMinutes })
    await audit(req, 'station-move', st.name, req.body)
    return view((await one('select * from stations where id=$1', [st.id]))!)
  })

  // ---- servers ---------------------------------------------------------------------------------------------
  const Data = z.object({ countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(250), latitude: z.number().min(-90).max(90).nullable(), longitude: z.number().min(-180).max(180).nullable(), maxListeners: z.number().int().positive().nullable(), monthlyCost: z.number().min(0).nullable(), trafficCostPerTb: z.number().min(0).nullable() }).partial()
  app.get('/nodes/:id/distribution', { ...NR, schema: { params: Id } }, async req => nodeData(await nodeOf(req.params.id)))
  app.put('/nodes/:id/distribution', { ...NW, schema: { params: Id, body: Data } }, async req => { const n = await nodeOf(req.params.id); await audit(req, 'node-distribution', n.name, req.body); return nodeData((await one('update nodes set data=data||$2::jsonb where id=$1 returning *', [n.id, JSON.stringify(req.body)]))!) })
  app.post('/nodes/:id/drain', { ...NW, schema: { params: Id, body: z.object({ minutes: z.number().int().min(1).max(720).default(15) }) } }, async req => {
    const n = await nodeOf(req.params.id), drain = { from: new Date().toISOString(), until: new Date(Date.now() + req.body.minutes * 60e3).toISOString() }
    const alone = await q("select s.id, s.name from stations s where s.active and s.node_id=$1 and not exists (select 1 from jsonb_array_elements(coalesce(s.network->'edges','[]')) e join instances i on i.id=(e->>'instanceId')::uuid where i.node_id<>$1) order by name", [n.id])
    const r = (await one("update nodes set maintenance=true, data=data||jsonb_build_object('drain',$2::jsonb) where id=$1 returning *", [n.id, JSON.stringify(drain)]))!
    await audit(req, 'node-drain', n.name, req.body)
    return { ...await nodeStatus(r), drain, stationsWithoutOtherServer: alone }
  })
  app.delete('/nodes/:id/drain', { ...NW, schema: { params: Id } }, async req => { const n = (await one("update nodes set maintenance=false, data=data-'drain' where id=$1 returning *", [req.params.id])); if (!n) throw notFound(); await audit(req, 'node-drain-end', n.name); return nodeStatus(n) })
  /** The way packets take from one of our servers, to tell a fault of the network from a fault of a server. */
  app.post('/nodes/:id/trace', { ...NR, schema: { params: Id, body: z.object({ host: z.string().regex(/^[A-Za-z0-9.:-]{1,253}$/) }) } }, async req => { const n = await nodeOf(req.params.id); return run(n.id, 'net.trace', { host: req.body.host }, 40_000) })

  app.get('/balancer', { ...R }, async req => {
    const st = await q("select * from stations where active and ($1::uuid[] is null or id=any($1)) and jsonb_array_length(coalesce(network->'edges','[]'))>0 order by name", [req.actor.stationIds && [...req.actor.stationIds]])
    return { nodes: req.actor.permissions.has('system:read') ? await Promise.all((await q('select * from nodes order by name')).map(async n => ({ ...await nodeStatus(n), ...nodeData(n) }))) : [], stations: await Promise.all(st.map(async s => ({ id: s.id, name: s.name, ...await view(s) }))) }
  })
}
/** One address for listeners. It sends each of them to the best server that works. */
export async function listen(app: App) {
  const o = { config: { perm: 'public' as const }, schema: { hide: true } }
  const go = async (req: FastifyRequest, slug: string, mount: string | null) => {
    const st = await one('select * from stations where slug=$1 and active and (expires_at is null or expires_at>now())', [slug])
    if (!st) throw notFound()
    const outs = await outputsOf(st), out = mount ? outs.find(x => x.mount_name === mount || x.mount_name === `/${mount}`) : outs[0]
    if (!out) throw notFound()
    return (await candidates(st, out, req.ip))[0]!.url
  }
  for (const path of ['/listen/:slug', '/listen/:slug/*']) app.get(path, o, async (req, rep) => {
    const p = req.params as { slug: string; '*'?: string }
    rep.header('Cache-Control', 'no-store').header('Access-Control-Allow-Origin', '*')
    return rep.redirect(await go(req, p.slug, p['*'] || null), 302)
  })
}
