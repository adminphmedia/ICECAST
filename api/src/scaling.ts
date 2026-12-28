import { createHmac, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { q, one, type Row } from './db.ts'
import { decrypt, sha256, newToken } from './crypto.ts'
import { defaultConfig } from './icecast.ts'
import { touchNode } from './compile.ts'
import { addEvent, instanceReport, live, nodeOnline, nodeReport } from './live.ts'
import { checkEdges, networkOf, nodeData } from './network.ts'
import { endProblems, startProblem } from './incidents.ts'
import { conflict } from './errors.ts'
import { env } from './env.ts'

/** Servers added when there are many listeners and taken away when they leave. Never more of them, and never for more money, than the settings allow. */
export const Scaling = z.object({
  enabled: z.boolean().default(false), mode: z.enum(['propose', 'automatic']).default('propose'),
  provider: z.enum(['hetzner', 'webhook']).default('hetzner'), serverType: z.string().regex(/^[\w-]{1,40}$/).default('cx23'), location: z.string().regex(/^[\w-]{1,40}$/).default('nbg1'), image: z.string().regex(/^[\w.-]{1,80}$/).default('ubuntu-24.04'), sshKeyIds: z.array(z.number().int().positive()).max(20).default([]),
  webhookUrl: z.url({ protocol: /^https?$/ }).max(500).nullable().default(null), costPerServer: z.number().min(0).max(100_000).nullable().default(null),
  maxServers: z.number().int().min(1).max(20).default(2), maxMonthlyCost: z.number().min(0).max(100_000).default(20),
  addAtPercent: z.number().int().min(30).max(95).default(75), addAfterMinutes: z.number().int().min(1).max(60).default(5), removeAtPercent: z.number().int().min(5).max(70).default(35), removeAfterMinutes: z.number().int().min(10).max(1440).default(60), keepHours: z.number().int().min(1).max(168).default(2),
  listenersPerServer: z.number().int().min(10).max(100_000).nullable().default(null), stationIds: z.array(z.uuid()).max(1000).default([]),
  /** Name of a new server: its address with dashes and this ending. Without a name there is no HTTPS on it. */
  nameSuffix: z.string().regex(/^[a-z0-9.-]{1,200}$/).nullable().default(null), repository: z.url({ protocol: /^https$/ }).max(500).default('https://github.com/adminphmedia/ICECAST.git'),
})
export type ScalingSettings = z.infer<typeof Scaling> & { secretEnc: string | null }
export const scalingSettings = async (): Promise<ScalingSettings> => { const v = (await one("select value from settings where key='autoscaling'"))?.value ?? {}; return { ...Scaling.parse(v), secretEnc: v.secretEnc ?? null } }

// ---- providers ------------------------------------------------------------------------------------------------------------
const API = (process.env.ORCA_HETZNER_URL ?? 'https://api.hetzner.cloud/v1').replace(/\/$/, '')
async function hetzner(s: ScalingSettings, method: string, path: string, body?: object): Promise<any> {
  if (!s.secretEnc) throw new Error('The token of the provider is missing')
  const r = await fetch(API + path, { method, signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${decrypt(s.secretEnc)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), v = await r.json().catch(() => null) as any
  if (method === 'DELETE' && r.status === 404) return null
  if (!r.ok) throw new Error(`Hetzner: ${v?.error?.message ?? `HTTP ${r.status}`}`)
  return v
}
async function webhook(s: ScalingSettings, body: object): Promise<any> {
  if (!s.webhookUrl) throw new Error('The address of the webhook is missing')
  const text = JSON.stringify(body), at = String(Math.floor(Date.now() / 1000))
  const r = await fetch(s.webhookUrl, { method: 'POST', signal: AbortSignal.timeout(120_000), headers: { 'Content-Type': 'application/json', 'X-Orca-Timestamp': at, ...(s.secretEnc ? { 'X-Orca-Signature': `sha256=${createHmac('sha256', decrypt(s.secretEnc)).update(`${at}.${text}`).digest('hex')}` } : {}) }, body: text })
  if (!r.ok) throw new Error(`Webhook: HTTP ${r.status}`)
  return r.json().catch(() => null)
}
/** The price of one server for a month. Without a known price nothing is ever ordered. */
export async function priceOf(s: ScalingSettings): Promise<number> {
  if (s.provider === 'webhook') { if (s.costPerServer === null) throw new Error('Enter the price of a server'); return s.costPerServer }
  const t = (await hetzner(s, 'GET', `/server_types?name=${s.serverType}`))?.server_types?.[0], p = Number(t?.prices?.find((p: any) => p.location === s.location)?.price_monthly?.gross ?? NaN)
  if (!t) throw new Error(`Hetzner does not know the server type ${s.serverType}`)
  if (!Number.isFinite(p)) throw new Error(`The server type ${s.serverType} is not offered in ${s.location}`)
  return Math.round(p * 100) / 100
}
const q1 = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`
export function firstBoot(s: Pick<ScalingSettings, 'repository' | 'nameSuffix'>, code: string): string {
  return `#!/bin/sh
# ORCA STREAM: turns a new server into a distribution server.
set -eu
exec >/var/log/orca-install.log 2>&1
IP="$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p')"
${s.nameSuffix ? `NAME="$(echo "$IP" | tr . -).${s.nameSuffix}"` : 'NAME=""'}
export DEBIAN_FRONTEND=noninteractive
command -v git >/dev/null || { apt-get update -q; apt-get install -yq git curl ca-certificates; }
docker compose version >/dev/null 2>&1 || curl -fsSL https://get.docker.com | sh
[ -d /opt/orca/.git ] || git clone -q -b stable ${q1(s.repository)} /opt/orca
cd /opt/orca && git fetch -q origin && git merge -q --ff-only origin/stable
./install-node.sh ${q1(env.publicUrl)} ${q1(code)} "$NAME"
`
}
async function order(s: ScalingSettings, name: string, script: string): Promise<{ externalId: string; ip: string | null }> {
  if (s.provider === 'webhook') { const r = await webhook(s, { action: 'create', name, script }); if (!r?.id) throw new Error('The webhook did not return the id of the server'); return { externalId: String(r.id), ip: typeof r.ip === 'string' ? r.ip : null } }
  const r = await hetzner(s, 'POST', '/servers', { name, server_type: s.serverType, image: /^\d+$/.test(s.image) ? Number(s.image) : s.image, location: s.location, user_data: script, labels: { 'managed-by': 'orca-stream' }, ...(s.sshKeyIds.length ? { ssh_keys: s.sshKeyIds } : {}) })
  return { externalId: String(r.server.id), ip: r.server.public_net?.ipv4?.ip ?? null }
}
const cancel = (s: ScalingSettings, r: Row) => r.provider === 'webhook' ? webhook(s, { action: 'delete', id: r.external_id, name: r.name }) : hetzner(s, 'DELETE', `/servers/${r.external_id}`)

// ---- load ------------------------------------------------------------------------------------------------------------------
export const ACTIVE = "('creating','installing','ready','draining','deleting')"
const stationsOf = (s: ScalingSettings) => q("select * from stations s where s.active and ($1::uuid[]='{}' or s.id=any($1)) and exists (select 1 from outputs o where o.station_id=s.id and o.enabled and o.data->>'type'='icecast')", [s.stationIds])
/** How full the servers of the chosen stations are together. */
export async function loadNow(s: ScalingSettings) {
  const st = await stationsOf(s), homes = st.map(x => x.node_id as string), edges = st.flatMap(x => networkOf(x).edges.map(e => e.instanceId))
  const nodes = await q('select n.* from nodes n where n.id=any($1) or exists (select 1 from instances i where i.node_id=n.id and i.id=any($2)) order by n.name', [homes, edges]), out = []
  for (const n of nodes) {
    if (!nodeOnline(n.id) || n.maintenance) continue
    const inst = await q('select * from instances where node_id=$1', [n.id]), listeners = inst.reduce((a, i) => a + (instanceReport(i.id)?.listeners ?? 0), 0), limit = Math.min(nodeData(n).maxListeners ?? Infinity, inst.reduce((a, i) => a + (i.active.limits?.clients ?? 0), 0) || Infinity), h = nodeReport(n.id)?.host
    const parts = { listeners: Number.isFinite(limit) ? listeners / limit : 0, bandwidth: n.max_bandwidth_bps && h ? h.netOutBps / n.max_bandwidth_bps : 0, cpu: h ? h.cpuPercent / 100 : 0 }, top = (Object.entries(parts) as [keyof typeof parts, number][]).sort((a, b) => b[1] - a[1])[0]!
    out.push({ nodeId: n.id as string, name: n.name as string, listeners, limit: Number.isFinite(limit) ? limit : null, percent: Math.round(top[1] * 1000) / 10, because: top[0] })
  }
  return { percent: out.length ? Math.round(out.reduce((a, n) => a + n.percent, 0) / out.length * 10) / 10 : null, nodes: out }
}

// ---- life of a server --------------------------------------------------------------------------------------------------------
export const budget = async (s: ScalingSettings, cost: number) => {
  const r = (await one(`select count(*) n, coalesce(sum(monthly_cost),0)::float8 c from scale_servers where status in ${ACTIVE}`))!
  return { servers: r.n as number, cost: r.c as number, allowed: r.n < s.maxServers && r.c + cost <= s.maxMonthlyCost, limit: (r.n >= s.maxServers ? 'servers' : r.c + cost > s.maxMonthlyCost ? 'cost' : null) as 'servers' | 'cost' | null }
}
export async function propose(s: ScalingSettings, reason: object, by: string | null): Promise<Row> {
  const cost = await priceOf(s), b = await budget(s, cost); if (!b.allowed) throw conflict('limit', b.limit === 'cost' ? 'Another server would cost more than the limit' : 'The highest number of servers is already running')
  return (await one("insert into scale_servers(provider,name,status,monthly_cost,reason,created_by) values ($1,$2,'proposed',$3,$4,$5) returning *", [s.provider, `orca-edge-${randomUUID().slice(0, 6)}`, cost, JSON.stringify(reason), by]))!
}
let creating: Promise<unknown> = Promise.resolve()
/** Orders a server that was proposed. One at a time, so the limits hold also for two people who approve at once. */
export function create(id: string, by: string): Promise<Row> { const r = creating.then(() => build(id, by)); creating = r.catch(() => {}); return r }
async function build(id: string, by: string): Promise<Row> {
  const s = await scalingSettings(), r = await one("select * from scale_servers where id=$1 and status='proposed'", [id]); if (!r) throw conflict('status', 'The proposal is no longer open')
  const cost = await priceOf(s), b = await budget(s, cost); if (!b.allowed) throw conflict('limit', b.limit === 'cost' ? 'Another server would cost more than the limit' : 'The highest number of servers is already running')
  const code = newToken('orca_e_'), n = (await one("insert into nodes(name,location,public_host,enroll_hash,enroll_expires_at) values ($1,$2,null,$3,now()+interval '2 hours') returning *", [r.name, s.provider === 'hetzner' ? s.location : '', sha256(code)]))!
  await q("update nodes set data=data||$2 where id=$1", [n.id, JSON.stringify({ monthlyCost: cost, ...(s.listenersPerServer ? { maxListeners: s.listenersPerServer } : {}) })])
  await q("update scale_servers set status='creating', node_id=$2, monthly_cost=$3, approved_by=$4, started_at=now() where id=$1", [id, n.id, cost, by])
  try {
    const x = await order(s, r.name, firstBoot(s, code)), host = x.ip && (s.nameSuffix ? `${x.ip.replaceAll('.', '-')}.${s.nameSuffix}` : x.ip)
    await q('update nodes set public_host=$2 where id=$1', [n.id, host])
    await addEvent({ type: 'server-ordered', nodeId: n.id, detail: { name: r.name, cost: String(cost), by } })
    return (await one("update scale_servers set status='installing', external_id=$2, ip=$3 where id=$1 returning *", [id, x.externalId, x.ip]))!
  } catch (e) {
    await q('delete from nodes where id=$1', [n.id])
    // An answer that did not come does not mean that nothing was ordered, so a person has to look.
    await q("update scale_servers set status='failed', error=$2, node_id=null where id=$1", [id, (e as Error).message.slice(0, 500)])
    throw e
  }
}
/** The server is running: it gets an Icecast and all chosen stations. */
async function open(s: ScalingSettings, r: Row): Promise<void> {
  const n = (await one('select * from nodes where id=$1', [r.node_id]))!
  let i = await one('select * from instances where node_id=$1 order by created_at limit 1', [n.id])
  if (!i) { const cfg = defaultConfig(n.public_host ?? 'localhost', 8000), j = JSON.stringify(cfg); i = (await one("insert into instances(node_id,name,engine,role,draft,active) values ($1,$2,'icecast','edge',$3,$3) returning *", [n.id, r.name, j]))!; await q('insert into instance_revisions(instance_id,revision,config,note,created_by) values ($1,1,$2,null,$3)', [i.id, j, 'autoscaling']) }
  for (const st of await stationsOf(s)) {
    const net = networkOf(st); if (st.node_id === n.id || net.edges.some(e => e.instanceId === i!.id)) continue
    try { await checkEdges(st, [i.id]) } catch { continue }
    await q('update stations set network=$2 where id=$1', [st.id, JSON.stringify({ ...net, edges: [...net.edges, { instanceId: i.id, untilAt: null }] })]); await touchNode(st.node_id)
  }
  await touchNode(n.id)
  await q("update scale_servers set status='ready', ready_at=now() where id=$1", [r.id]); await addEvent({ type: 'server-added', nodeId: n.id, detail: { name: r.name } })
}
/** Sends its listeners elsewhere within a quarter of an hour, then the server is cancelled. */
export async function retire(r: Row, minutes = 15): Promise<void> {
  if (r.node_id && await one('select 1 from stations where node_id=$1 union all select 1 from outputs o join instances i on i.id=o.instance_id where i.node_id=$1', [r.node_id])) throw conflict('nodeId', 'A station has its home on this server. Move it first')
  const until = new Date(Date.now() + minutes * 60e3)
  if (r.node_id) await q("update nodes set maintenance=true, data=data||jsonb_build_object('drain',$2::jsonb) where id=$1", [r.node_id, JSON.stringify({ from: new Date().toISOString(), until: until.toISOString() })])
  await q("update scale_servers set status='draining', drain_until=$2 where id=$1", [r.id, r.node_id && r.status === 'ready' ? until : new Date()])
}
async function finish(s: ScalingSettings, r: Row): Promise<void> {
  await q("update scale_servers set status='deleting' where id=$1", [r.id])
  if (r.node_id) for (const st of await q("select * from stations s where exists (select 1 from jsonb_array_elements(coalesce(s.network->'edges','[]')) e join instances i on i.id=(e->>'instanceId')::uuid where i.node_id=$1)", [r.node_id])) {
    const mine = new Set((await q('select id from instances where node_id=$1', [r.node_id])).map(i => i.id as string)), net = networkOf(st)
    await q('update stations set network=$2 where id=$1', [st.id, JSON.stringify({ ...net, edges: net.edges.filter(e => !mine.has(e.instanceId)) })]); await touchNode(st.node_id)
  }
  // It costs money until the provider confirms, so this is tried every minute until it does.
  try { if (r.external_id) await cancel(s, r) } catch (e) { await q('update scale_servers set error=$2 where id=$1', [r.id, (e as Error).message.slice(0, 500)]); return }
  if (r.node_id) { await q('delete from instances where node_id=$1', [r.node_id]); await q('delete from nodes where id=$1', [r.node_id]); live.delete(r.node_id) }
  await q("update scale_servers set status='deleted', node_id=null, error=null, removed_at=now() where id=$1", [r.id]); await addEvent({ type: 'server-removed', detail: { name: r.name } })
}

let busyFor = 0, quietFor = 0, running = false
export async function tendScaling(): Promise<void> {
  if (running) return
  running = true
  try {
    const s = await scalingSettings()
    // What was started is always finished, also when the function was switched off meanwhile.
    for (const r of await q("select * from scale_servers where status in ('installing','draining','deleting')")) {
      if (r.status === 'installing') { if (nodeOnline(r.node_id)) await open(s, r); else if (Date.now() - r.started_at.getTime() > 60 * 60e3) { await q("update scale_servers set error='The server did not report within an hour' where id=$1", [r.id]); await finish(s, r) } }
      else if (r.status === 'deleting' || r.drain_until <= new Date()) await finish(s, r)
    }
    await q("update scale_servers set status='expired' where status='proposed' and created_at<now()-interval '6 hours'")
    if (!s.enabled) { busyFor = quietFor = 0; await calm(); return }
    const l = await loadNow(s), n = l.nodes.length; if (l.percent === null) return
    busyFor = l.percent >= s.addAtPercent ? busyFor + 1 : 0
    if (!busyFor) await calm()
    // Only when the others would manage without it.
    const extra = await q(`select * from scale_servers where status='ready' order by ready_at desc`), after = n > 1 ? l.percent * n / (n - 1) : Infinity
    quietFor = extra.length && after <= s.removeAtPercent ? quietFor + 1 : 0
    if (busyFor >= s.addAfterMinutes && !await one("select 1 from scale_servers where status in ('proposed','creating','installing')")) {
      busyFor = 0
      const home = (await stationsOf(s))[0]
      let p: Row | null = null, error: string | null = null; try { p = await propose(s, { percent: l.percent, nodes: l.nodes }, null) } catch (e) { error = (e as Error).message }
      if (p && s.mode === 'automatic') await create(p.id, 'automatic').catch(e => { error = (e as Error).message })
      if (home && (s.mode === 'propose' || error)) await warn(home, l.percent, error)
    } else if (quietFor >= s.removeAfterMinutes && Date.now() - extra[0]!.ready_at.getTime() > s.keepHours * 3600e3) { quietFor = 0; await retire(extra[0]!).catch(() => {}) }
  } finally { running = false }
}
const warn = async (st: Row, percent: number, error: string | null) => { if (!await one("select 1 from problems where type='capacity' and ended_at is null")) await startProblem({ id: randomUUID(), type: 'capacity', origin: 'api', stationId: null, nodeId: st.node_id, at: new Date(), value: percent, detail: error ? { error } : {}, rule: { enabled: true, threshold: null, seconds: 0, severity: 'warning' } }) }
const calm = async () => { if (await one("select 1 from problems where type='capacity' and ended_at is null")) await endProblems("type='capacity'", [], new Date()) }
