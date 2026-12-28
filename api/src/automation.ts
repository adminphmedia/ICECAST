import { q, one, type Row } from './db.ts'
import { type Action, ACTIONS, perform, propose, robot } from './actions.ts'
import { settings } from './auth.ts'
import { bus, listenersOf, nodeReport } from './live.ts'

/** What can start a rule. Everything is either stored by the platform anyway or looked at every few seconds. */
export const EVENTS = ['incident-opened', 'incident-resolved', 'source-connect', 'source-disconnect', 'source-switch', 'source-held', 'node-online', 'node-offline', 'service-restart', 'service-failed', 'station-moved', 'plan-limit', 'login-failed', 'listeners-above', 'listeners-below', 'disk-above', 'time', 'mention', 'different-content'] as const
export type EventName = typeof EVENTS[number]
export const FIELDS = { stationId: ['is', 'not'], problem: ['is', 'not'], severity: ['is', 'not'], cause: ['is', 'not'], source: ['is', 'not'], listeners: ['above', 'below'], time: ['between'], weekday: ['is', 'not'] } as const
export type Condition = { field: keyof typeof FIELDS; op: 'is' | 'not' | 'above' | 'below' | 'between'; value: (string | number)[] }
export type Rule = { event: EventName; /** For listeners-above/-below and disk-above. */ threshold: number | null; /** For time. */ at: string | null; conditions: Condition[]; forSeconds: number; actions: Action[]; limit: { count: number; perMinutes: number }; mode: 'suggest' | 'run' }
export type Happened = { event: EventName; at: Date; stationId: string | null; nodeId?: string | null; incidentId?: string | null; problem?: string | null; severity?: string | null; cause?: string | null; source?: string | null; listeners?: number | null }

const clockOf = (at: Date, tz: string) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map(x => [x.type, x.value])); return { time: `${p.hour}:${p.minute}`, weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday!) + 1 } }
export function matches(r: Rule, e: Happened, tz: string): boolean {
  if (r.event !== e.event) return false
  const c = clockOf(e.at, tz), facts: Record<string, unknown> = { ...e, ...c }
  return r.conditions.every(x => {
    const v = facts[x.field]
    if (x.op === 'is' || x.op === 'not') return x.value.map(String).includes(String(v)) === (x.op === 'is')
    if (x.op === 'between') { const [a, b] = x.value.map(String) as [string, string], t = String(v); return a <= b ? t >= a && t < b : t >= a || t < b }
    return typeof v === 'number' && (x.op === 'above' ? v > Number(x.value[0]) : v < Number(x.value[0]))
  })
}
/** The event is filled into actions that do not name a station, an incident or a server themselves. */
export function fillAction(a: Action, e: Happened): Action {
  const out: Row = { ...a }
  for (const [k, v] of [['stationId', e.stationId], ['incidentId', e.incidentId], ['nodeId', e.nodeId]] as const) if (out[k] === '{event}') out[k] = v
  if (Array.isArray(out.stationIds)) out.stationIds = out.stationIds.map((x: string) => x === '{event}' ? e.stationId : x)
  if (out.targetId === '{event}') out.targetId = out.scope === 'node' ? e.nodeId : e.stationId
  if (typeof out.text === 'string') out.text = out.text.replace(/\{(\w+)\}/g, (m, k) => ({ event: e.event, problem: e.problem ?? '', severity: e.severity ?? '', listeners: String(e.listeners ?? ''), source: e.source ?? '', station: (e as Row).stationName ?? '' } as Row)[k] ?? m)
  return out as Action
}
/** Is the thing still true after the waiting time? */
async function still(e: Happened): Promise<boolean> {
  if (e.event === 'incident-opened') return !!await one("select 1 from incidents where id=$1 and state='open' and stable_since is null", [e.incidentId])
  if (e.event === 'source-disconnect' && e.stationId) return !await one("select 1 from events where station_id=$1 and type='source-connect' and time>$2 and ($3::text is null or detail->>'source'=$3)", [e.stationId, e.at, e.source ?? null])
  if (e.event === 'node-offline' && e.nodeId) return !nodeReport(e.nodeId)
  return true
}
const waiting = new Set<NodeJS.Timeout>()
async function fire(a: Row, e: Happened): Promise<void> {
  const r = a.data as Rule, tz = (await settings()).timezone, st = e.stationId ? await one('select name from stations where id=$1', [e.stationId]) : null, ev = { ...e, stationName: st?.name }
  const log = (status: string, detail: object) => q('insert into automation_runs(automation_id,event,station_id,status,detail) values ($1,$2,(select id from stations where id=$3),$4,$5)', [a.id, e.event, e.stationId, status, JSON.stringify(detail)])
  if (r.forSeconds && !await still(e)) return
  const cur = await one('select * from automations where id=$1 and enabled', [a.id])
  if (!cur || !matches(cur.data, e, tz)) return
  const done = (await one("select count(*) n from automation_runs where automation_id=$1 and status in ('done','failed','suggested') and time>now()-make_interval(mins=>$2)", [a.id, r.limit.perMinutes]))!.n
  if (done >= r.limit.count) { if (!await one("select 1 from automation_runs where automation_id=$1 and status='limited' and time>now()-make_interval(mins=>$2)", [a.id, r.limit.perMinutes])) await log('limited', { count: done }); return }
  await q('update automations set last_run_at=now() where id=$1', [a.id])
  const actions = r.actions.map(x => fillAction(x, ev)), results: { type: string; ok: boolean; error: string | null; approvalId?: string }[] = []
  for (const x of actions) try {
    if (r.mode === 'suggest') { results.push({ type: x.type, ok: true, error: null, approvalId: (await propose(x, `automation: ${a.name}`, `${e.event}${st ? ` · ${st.name}` : ''}`)).id }); continue }
    await perform(x, robot(`automation: ${a.name}`, [ACTIONS[x.type].perm ?? ''].filter(Boolean)))
    results.push({ type: x.type, ok: true, error: null })
  } catch (err) { results.push({ type: x.type, ok: false, error: (err as Error).message }) }
  await log(results.every(x => x.ok) ? r.mode === 'suggest' ? 'suggested' : 'done' : 'failed', { actions: results, event: e })
}
export async function happened(e: Happened): Promise<void> {
  const list = (await q('select * from automations where enabled')).filter(a => a.data.event === e.event)
  if (!list.length) return
  if (e.stationId && e.listeners === undefined) { const st = await one('select * from stations where id=$1', [e.stationId]); if (st) e.listeners = listenersOf(st, await q('select * from outputs where station_id=$1 and enabled', [st.id])) }
  const tz = (await settings()).timezone
  for (const a of list) if (matches(a.data, e, tz)) {
    const s = (a.data as Rule).forSeconds
    if (!s) { void fire(a, e).catch(() => {}); continue }
    const t = setTimeout(() => { waiting.delete(t); void fire(a, e).catch(() => {}) }, s * 1000)
    waiting.add(t)
  }
}

const was = new Map<string, boolean>(), clock = { last: '' }
/** Limits that are watched, and rules started by the clock. */
export async function watchRules(): Promise<void> {
  const list = (await q("select * from automations where enabled and data->>'event' in ('listeners-above','listeners-below','disk-above','time')"))
  if (!list.length) return
  const now = new Date(), c = clockOf(now, (await settings()).timezone)
  if (c.time !== clock.last) {
    const first = !clock.last
    clock.last = c.time
    if (!first) for (const a of list) if (a.data.event === 'time' && a.data.at === c.time && matches(a.data, { event: 'time', at: now, stationId: null }, (await settings()).timezone)) void fire(a, { event: 'time', at: now, stationId: null }).catch(() => {})
  }
  const stations = await q('select s.* from stations s where active'), outs = await q('select * from outputs where enabled')
  for (const a of list) {
    const r = a.data as Rule, edge = async (key: string, on: boolean, e: Happened) => { const k = `${a.id}|${key}`, old = was.get(k); was.set(k, on); if (on && old === false && matches(r, e, (await settings()).timezone)) { const go = () => { if (was.get(k)) void fire(a, e).catch(() => {}) }; if (r.forSeconds) setTimeout(go, r.forSeconds * 1000).unref(); else go() } }
    if (r.event === 'disk-above') for (const n of await q('select id from nodes')) { const h = nodeReport(n.id)?.host; if (h?.diskTotalBytes) await edge(n.id, h.diskUsedBytes / h.diskTotalBytes * 100 > (r.threshold ?? 90), { event: r.event, at: now, stationId: null, nodeId: n.id }) }
    if (r.event.startsWith('listeners')) for (const s of stations) { const l = listenersOf(s, outs.filter(o => o.station_id === s.id)); await edge(s.id, r.event === 'listeners-above' ? l > (r.threshold ?? 0) : l < (r.threshold ?? 0), { event: r.event, at: now, stationId: s.id, listeners: l }) }
  }
}
const seen = new Map<string, string>()
const ofIncident = (i: Row, event: EventName, at: Date): Happened => ({ event, at, stationId: i.station_id, nodeId: i.node_id, incidentId: i.id, problem: i.type, severity: i.severity, cause: i.cause, listeners: i.affected_listeners })
export function startAutomation(): void {
  bus.on('incident-changed', (id: string) => void (async () => {
    const i = await one('select * from incidents where id=$1', [id])
    if (!i || seen.get(id) === i.state) return
    const before = seen.get(id); seen.set(id, i.state)
    if (seen.size > 2000) seen.delete(seen.keys().next().value!)
    // After a restart of the API old incidents must not look like new ones.
    if (i.state === 'open' && !before && Date.now() - i.noticed_at.getTime() > 120e3) return
    await happened(ofIncident(i, i.state === 'resolved' ? 'incident-resolved' : 'incident-opened', new Date()))
  })().catch(() => {}))
  bus.on('activity', (e: { type: string; time: Date; stationId: string | null; instanceId: string | null; detail: Row }) => {
    if (!(EVENTS as readonly string[]).includes(e.type)) return
    void (async () => happened({ event: e.type as EventName, at: new Date(e.time), stationId: e.stationId, nodeId: (e as Row).nodeId ?? null, source: e.detail.source ?? e.detail.to ?? null }))().catch(() => {})
  })
}
/** What the rule would have done in the past days. Nothing is carried out. */
export async function dryRun(r: Rule, days: number): Promise<{ checked: number; matched: { at: Date; stationId: string | null; station: string | null; problem: string | null; limited: boolean; actions: Action[] }[] }> {
  const tz = (await settings()).timezone, from = new Date(Date.now() - days * 86400e3), names = new Map((await q('select id, name from stations')).map(s => [s.id, s.name as string]))
  let list: Happened[] = []
  if (r.event.startsWith('incident-')) list = (await q(`select * from incidents where ${r.event === 'incident-opened' ? 'noticed_at' : 'ended_at'}>$1 order by started_at`, [from])).filter(i => r.event !== 'incident-opened' || !i.ended_at || (i.ended_at - i.noticed_at) / 1000 >= r.forSeconds).map(i => ofIncident(i, r.event, r.event === 'incident-opened' ? i.noticed_at : i.ended_at))
  else if (r.event === 'time') for (let t = Math.ceil(from.getTime() / 60e3) * 60e3; t < Date.now(); t += 60e3) { if (clockOf(new Date(t), tz).time === r.at) list.push({ event: 'time', at: new Date(t), stationId: null }) }
  else if (r.event.startsWith('listeners')) {
    const rows = await q('select station_id s, bucket b, sum(listeners_sum::float8/samples) l from samples where bucket>$1 and station_id is not null group by 1,2 order by 1,2', [from]), above = r.event === 'listeners-above', t = r.threshold ?? 0; let prev: Row | null = null
    for (const x of rows) { const on = above ? x.l > t : x.l < t, before: boolean = prev?.s === x.s && prev?.on; if (on && !before && prev?.s === x.s) list.push({ event: r.event, at: x.b, stationId: x.s, listeners: Math.round(x.l) }); prev = { s: x.s, on } }
  } else if (r.event === 'disk-above') { const rows = await q("select node_id n, bucket b, (data->>'diskPercent')::float8 d from node_samples where bucket>$1 order by 1,2", [from]); let prev: Row | null = null; for (const x of rows) { const on = x.d > (r.threshold ?? 90); if (on && prev?.n === x.n && !prev?.on) list.push({ event: r.event, at: x.b, stationId: null, nodeId: x.n }); prev = { n: x.n, on } } }
  else list = (await q('select * from events where type=$1 and time>$2 order by time', [r.event, from])).map(e => ({ event: r.event, at: e.time, stationId: e.station_id, nodeId: e.node_id, source: e.detail.source ?? e.detail.to ?? null }))
  const times: number[] = [], matched = list.sort((a, b) => a.at.getTime() - b.at.getTime()).filter(e => matches(r, e, tz)).map(e => {
    const at = e.at.getTime() + r.forSeconds * 1000, limited = times.filter(t => at - t < r.limit.perMinutes * 60e3).length >= r.limit.count
    if (!limited) times.push(at)
    return { at: new Date(at), stationId: e.stationId, station: e.stationId ? names.get(e.stationId) ?? null : null, problem: e.problem ?? null, limited, actions: r.actions.map(a => fillAction(a, { ...e, stationName: names.get(e.stationId!) } as Happened)) }
  })
  return { checked: list.length, matched: matched.slice(-200).reverse() }
}
