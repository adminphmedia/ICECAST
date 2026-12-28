import { randomUUID } from 'node:crypto'
import { q, one, type Row } from './db.ts'
import { bus, nodeReport, probeReports, stationReport, different } from './live.ts'
import { isActive, monitoringSettings, recordingDefaults, stationRules, type MonitoringSettings } from './compile.ts'
import { mergeRules, PROBLEMS, type ProblemType, type Rule, type Severity } from './monitoring.ts'
import { causeText, RANK, title, type Lang } from './texts.ts'
import { sourceState } from './views.ts'
import { schedule } from './notify.ts'

/** Problems for which listeners hear nothing. Only these count into availability. */
export const DOWN: ProblemType[] = ['node-offline', 'offline', 'stream-down', 'silence', 'unreachable']
/** An incident closes itself after this time without problems. A problem that returns sooner continues the same incident. */
const STABLE_SECONDS = 60

// One change at a time, so two problems arriving together share one incident.
let chain: Promise<unknown> = Promise.resolve()
function locked<T>(f: () => Promise<T>): Promise<T> { const r = chain.then(f); chain = r.catch(() => {}); return r }

type Start = { id: string; type: ProblemType; origin: 'agent' | 'api'; stationId: string | null; nodeId: string; at: Date; value?: number | null; detail?: Record<string, unknown>; rule: Rule }

export async function inMaintenance(stationId: string | null, nodeId: string, at = new Date()): Promise<boolean> {
  return !!await one("select 1 from maintenance_windows where starts_at<=$3 and ends_at>$3 and (scope='all' or (scope='station' and target_id=$1) or (scope='node' and target_id=$2)) union select 1 from nodes where id=$2 and maintenance limit 1", [stationId, nodeId, at])
}
export async function note(incidentId: string, kind: string, detail: object = {}, o: { text?: string; username?: string; time?: Date } = {}): Promise<void> {
  await q('insert into incident_timeline(incident_id,time,kind,detail,text,username) values ($1,coalesce($2,now()),$3,$4,$5,$6)', [incidentId, o.time ?? null, kind, JSON.stringify(detail), o.text ?? null, o.username ?? null])
}
const announce = (id: string) => bus.emit('incident-changed', id)

/** Listeners shortly before the problem: during an outage there are none left to count. */
async function affected(stationIds: string[], at: Date): Promise<number> {
  return (await one(`select coalesce(sum(m),0)::int n from (select max(listeners_max) m from samples where station_id=any($1) and bucket between $2::timestamptz-interval '10 minutes' and $2::timestamptz+interval '1 minute' group by instance_id, mount_name) x`, [stationIds, at]))!.n
}
async function causeOf(p: Start): Promise<string | null> {
  const st = p.stationId ? await one('select * from stations where id=$1', [p.stationId]) : null, rep = st ? stationReport(p.nodeId, st.id) : null
  switch (p.type) {
    case 'node-offline': return 'node_unreachable'
    case 'service-failed': return st ? 'engine_failed' : 'icecast_failed'
    case 'stream-down': return rep && !rep.running ? 'engine_failed' : 'icecast_output'
    case 'source-held': return 'unstable_source'
    case 'disk': return 'disk'
    case 'deployment': return 'settings'
    case 'recording': return p.detail?.storage ? 'storage' : 'recorder'
    case 'unreachable': return ({ dns: 'dns', connect: 'network', tls: 'tls', http: 'http', audio: 'no_audio' } as Record<string, string>)[String(p.detail?.step)] ?? null
    case 'offline': case 'backup': case 'silence': {
      if (p.type === 'offline' && rep && !rep.running) return 'engine_failed'
      const src = await q('select * from sources where station_id=$1 and enabled order by priority, id', [p.stationId]), state = st && src[0] ? sourceState(st, src[0]).state : null
      if (p.type === 'offline' && src.length > 1) return 'all_sources_failed'
      return state === 'silent' || p.type === 'silence' ? 'studio_silent' : state === 'offline' ? 'studio_disconnected' : null
    }
  }
  return null
}

export function startProblem(p: Start): Promise<void> {
  return locked(async () => {
    if (!await one('insert into problems(id,station_id,node_id,type,origin,severity,value,detail,started_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing returning id', [p.id, p.stationId, p.nodeId, p.type, p.origin, p.rule.severity, p.value ?? null, JSON.stringify(p.detail ?? {}), p.at])) return
    // Everything on a server that is not responding belongs to that one incident.
    let i = await one("select * from incidents where state<>'resolved' and node_id=$2 and type='node-offline' union all select * from incidents where state<>'resolved' and station_id is not distinct from $1 and node_id=$2 limit 1", [p.stationId, p.nodeId])
    const stations = p.stationId ? [p.stationId] : (await q('select id from stations where node_id=$1 and active', [p.nodeId])).map(s => s.id as string)
    if (!i) {
      const name = p.stationId ? (await one('select name from stations where id=$1', [p.stationId]))?.name : (await one('select name from nodes where id=$1', [p.nodeId]))?.name
      i = (await one('insert into incidents(station_id,node_id,severity,type,cause,started_at,muted,affected_listeners,params) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *', [p.stationId, p.nodeId, p.rule.severity, p.type, await causeOf(p), p.at, await inMaintenance(p.stationId, p.nodeId, p.at), DOWN.includes(p.type) ? await affected(stations, p.at) : 0, JSON.stringify({ name })]))!
    } else {
      // The worst problem gives the incident its name.
      const worse = RANK[p.rule.severity] > RANK[i.severity as Severity] || (p.rule.severity === i.severity && PROBLEMS.indexOf(p.type) < PROBLEMS.indexOf(i.type))
      await q('update incidents set stable_since=null, started_at=least(started_at,$2), severity=$3, type=$4, cause=$5, affected_listeners=greatest(affected_listeners,$6) where id=$1', [i.id, p.at, worse ? p.rule.severity : i.severity, worse ? p.type : i.type, worse ? await causeOf(p) : i.cause, DOWN.includes(p.type) ? await affected(stations, p.at) : 0])
    }
    await q('update problems set incident_id=$2 where id=$1', [p.id, i.id])
    await note(i.id, 'problem', { type: p.type, severity: p.rule.severity, value: p.value ?? null, ...p.detail }, { time: p.at })
    announce(i.id)
  })
}
export function endProblems(where: string, params: unknown[], at: Date): Promise<void> {
  return locked(async () => {
    for (const p of await q(`update problems set ended_at=greatest(started_at,$1) where ended_at is null and ${where} returning *`, [at, ...params])) {
      if (!p.incident_id) continue
      await note(p.incident_id, 'recovered', { type: p.type, seconds: Math.round((p.ended_at - p.started_at) / 1000) }, { time: p.ended_at })
      await q("update incidents set stable_since=now() where id=$1 and state<>'resolved' and not exists (select 1 from problems where incident_id=$1 and ended_at is null)", [p.incident_id])
      announce(p.incident_id)
    }
  })
}

/** Events from the agents, possibly hours old when the API was away. */
export async function agentProblem(node: Row, e: Row, time: Date): Promise<void> {
  if (e.kind === 'problems-reset') return endProblems(`origin='agent' and node_id=$2 ${e.scope === 'all' ? '' : "and type not in ('offline','backup')"}`, [node.id], time)
  if (e.kind === 'problem-end') return endProblems('id=$2', [e.id], time)
  if (!PROBLEMS.includes(e.problem)) return
  const st = await one('select * from stations where id=$1 and node_id=$2', [e.stationId, node.id])
  if (st) await startProblem({ id: e.id, type: e.problem, origin: 'agent', stationId: st.id, nodeId: node.id, at: time, value: typeof e.value === 'number' ? e.value : null, rule: stationRules(await monitoringSettings(), st)[e.problem as ProblemType] })
}

// ---- problems that only the API can see --------------------------------------------------------------

const since = new Map<string, number>(), born = Date.now()
type Found = { type: ProblemType; stationId: string | null; nodeId: string; value?: number | null; detail?: Record<string, unknown>; rule: Rule; at?: number }

async function look(general: MonitoringSettings): Promise<{ found: Found[]; frozen: Set<string> }> {
  const found: Found[] = [], frozen = new Set<string>(), rules = mergeRules(general.rules)
  const nodes = await q('select * from nodes where last_seen_at is not null'), stations = await q('select * from stations')
  for (const n of nodes) {
    const rep = nodeReport(n.id), add = (type: ProblemType, x: Partial<Found> = {}) => found.push({ type, stationId: null, nodeId: n.id, rule: rules[type], ...x })
    if (!rep) { frozen.add(n.id); if (Date.now() - born > 30_000) add('node-offline', { at: n.last_seen_at.getTime() }); continue }
    const disk = rep.host.diskTotalBytes ? rep.host.diskUsedBytes / rep.host.diskTotalBytes * 100 : 0
    if (disk > rules.disk.threshold!) add('disk', { value: Math.round(disk) })
    if (n.apply_error) add('deployment', { detail: { error: n.apply_error } })
    if (rep.storage?.error) add('recording', { detail: { storage: true, error: rep.storage.error } })
    for (const s of rep.services) if (s.status === 'failed' && s.kind === 'icecast') add('service-failed', { detail: { service: s.name } })
    for (const st of stations) if (st.node_id === n.id && isActive(st)) {
      const own = stationRules(general, st), r = rep.stations.find(x => x.id === st.id), here = (type: ProblemType, x: Partial<Found> = {}) => add(type, { stationId: st.id, rule: own[type], ...x })
      if (rep.services.some(s => s.kind === 'engine' && s.id === st.id && s.status === 'failed')) here('service-failed', { detail: { service: 'engine' } })
      if (r && Object.values(r.sources).some(s => s.held)) here('source-held')
      // Behind a password or unreachable from one place only: not an outage for everybody.
      const probes = probeReports(st.id), byOutput = Map.groupBy(probes, p => p.id), bad = [...byOutput.values()].filter(l => l.every(p => !p.ok && ![401, 403].includes(p.httpStatus ?? 0))), first = bad[0]?.find(p => p.nodeId === n.id) ?? bad[0]?.[0]
      if (first) here('unreachable', { at: Date.parse(first.failingSince ?? first.checkedAt), detail: { step: first.step, error: first.error, url: first.url } })
      const ends = probes.map(p => p.certificateNotAfter).filter(x => x !== null).sort()[0], days = ends ? (Date.parse(ends) - Date.now()) / 86400e3 : Infinity
      if (days < own.certificate.threshold!) here('certificate', { value: Math.floor(days), detail: { notAfter: ends } })
      const other = different.get(st.id)
      if (other) here('different-content', { at: other.since, detail: { places: other.places } })
      const rec = { ...recordingDefaults, ...st.recording }
      if (rec.enabled && rec.points.includes('output') && r && !r.recorders?.some(x => x.point === 'output' && x.running)) here('recording')
    }
  }
  return { found, frozen }
}

export async function checkProblems(): Promise<void> {
  const general = await monitoringSettings(), { found, frozen } = await look(general), now = Date.now(), seen = new Set<string>()
  const open = await q("select id, type, station_id, node_id from problems where origin='api' and type<>'capacity' and ended_at is null")
  for (const f of found) {
    const key = `${f.type}|${f.stationId}|${f.nodeId}`
    if (!f.rule.enabled || seen.has(key)) continue
    seen.add(key)
    if (!since.has(key)) since.set(key, Math.min(now, f.at ?? now))
    if (now - since.get(key)! >= f.rule.seconds * 1000 && !open.some(p => `${p.type}|${p.station_id}|${p.node_id}` === key)) await startProblem({ ...f, id: randomUUID(), origin: 'api', at: new Date(since.get(key)!) })
  }
  for (const k of since.keys()) if (!seen.has(k)) since.delete(k)
  // Nothing is known about a server that does not report, so its other problems stay as they were.
  for (const p of open) if (!seen.has(`${p.type}|${p.station_id}|${p.node_id}`) && !(frozen.has(p.node_id) && (p.type !== 'node-offline' || Date.now() - born < 30_000))) await endProblems('id=$2', [p.id], new Date())
  await locked(async () => {
    for (const i of await q(`update incidents set state='resolved', ended_at=(select max(ended_at) from problems where incident_id=incidents.id) where state<>'resolved' and stable_since < now()-interval '${STABLE_SECONDS} seconds' returning id`)) { await note(i.id, 'resolved'); announce(i.id) }
  })
  await schedule()
}
/** The server was away, together with the API that would have noticed. The gap still belongs into the statistics. */
export async function recordGap(node: Row): Promise<void> {
  if (!node.last_seen_at || Date.now() - node.last_seen_at.getTime() < 60_000 || await one("select 1 from problems where node_id=$1 and type='node-offline' and ended_at is null", [node.id])) return
  await q("insert into problems(id,node_id,type,origin,severity,started_at,ended_at) values ($1,$2,'node-offline','api','critical',$3,now())", [randomUUID(), node.id, node.last_seen_at])
}

// ---- views -----------------------------------------------------------------------------------------------

export async function incidentStations(i: Row): Promise<string[]> { return i.station_id ? [i.station_id] : (await q('select id from stations where node_id=$1 and active order by name', [i.node_id])).map(s => s.id) }
export async function incidentView(i: Row, lang: Lang, only: Set<string> | null = null) {
  const [ids, problems, clip] = await Promise.all([incidentStations(i), q('select id, type, severity, value, detail, started_at, ended_at from problems where incident_id=$1 order by started_at', [i.id]), one("select id from clips where incident_id=$1 and status='ready' and kind='incident' order by created_at limit 1", [i.id])])
  return {
    id: i.id as string, number: i.number as number, severity: i.severity as Severity, state: i.state as 'open' | 'acknowledged' | 'resolved', type: i.type as string, title: title(i.type, i.params.name ?? '', lang), causeCode: i.cause as string | null, cause: causeText(i.cause, lang),
    stationIds: only ? ids.filter(x => only.has(x)) : ids, nodeId: i.node_id as string, affectedListeners: i.affected_listeners as number, startedAt: i.started_at as Date, endedAt: i.ended_at as Date | null, acknowledgedBy: i.acknowledged_by as string | null, muted: i.muted as boolean,
    mergedAlarms: problems.length, active: problems.some(p => !p.ended_at), problems: problems.map(p => ({ id: p.id as string, type: p.type as string, severity: p.severity as string, value: p.value as number | null, detail: p.detail as Record<string, unknown>, startedAt: p.started_at as Date, endedAt: p.ended_at as Date | null })), hasRecording: !!clip, publicText: i.public_text as { cs: string; en: string } | null, hasPostmortem: !!i.postmortem,
  }
}

// ---- availability ------------------------------------------------------------------------------------------

type Span = [number, number]
export function union(l: Span[]): Span[] { const out: Span[] = []; for (const [a, b] of l.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) { const e = out.at(-1); if (e && a <= e[1]) e[1] = Math.max(e[1], b); else out.push([a, b]) } return out }
export function subtract(l: Span[], cut: Span[]): Span[] {
  const c = union(cut)
  return union(l).flatMap(([a, b]) => { const out: Span[] = []; for (const [x, y] of c) { if (y <= a || x >= b) continue; if (x > a) out.push([a, x]); a = Math.max(a, y); if (a >= b) break } if (a < b) out.push([a, b]); return out })
}
export const length = (l: Span[]) => l.reduce((n, [a, b]) => n + b - a, 0)
const clip = (l: Span[], a: number, b: number): Span[] => l.map(([x, y]) => [Math.max(a, x), Math.min(b, y)] as Span).filter(([x, y]) => y > x)

export async function availability(st: Row, from: Date, to: Date, countMaintenance = false, timezone = 'Europe/Prague') {
  const a = Math.max(from.getTime(), st.created_at.getTime()), b = Math.min(to.getTime(), Date.now())
  const rows = await q('select type, started_at, ended_at from problems where (station_id=$1 or (station_id is null and node_id=$2)) and type=any($3) and started_at<$5 and coalesce(ended_at,now())>$4', [st.id, st.node_id, DOWN, new Date(a), new Date(b)])
  const spans = (away: boolean) => rows.filter(r => (r.type === 'node-offline') === away).map(r => [r.started_at.getTime(), r.ended_at?.getTime() ?? Date.now()] as Span)
  // Only the connection to the server may have failed. Minutes measured meanwhile prove that it was on air.
  let away = spans(true)
  if (away.length) away = subtract(away, (await q('select bucket from levels where station_id=$1 and seconds>=30 and bucket between $2 and $3', [st.id, new Date(Math.min(...away.map(x => x[0])) - 60e3), new Date(b)])).map(r => [r.bucket.getTime(), r.bucket.getTime() + 60e3]))
  let down = clip(union([...away, ...spans(false)]), a, b), total: Span[] = b > a ? [[a, b]] : []
  if (!countMaintenance) {
    const m = (await q("select starts_at, ends_at from maintenance_windows where (scope='all' or (scope='station' and target_id=$1) or (scope='node' and target_id=$2)) and starts_at<$4 and ends_at>$3", [st.id, st.node_id, new Date(a), new Date(b)])).map(w => [w.starts_at.getTime(), w.ends_at.getTime()] as Span)
    down = subtract(down, m); total = subtract(total, m)
  }
  const pct = (d: number, t: number) => t > 0 ? Math.round((1 - d / t) * 1e5) / 1e3 : null, days: { date: string; percent: number | null; downSeconds: number }[] = []
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }), hours = new Map<string, Span[]>()
  for (let t = a; t < b;) { const e = Math.min(b, Math.floor(t / 3600e3) * 3600e3 + 3600e3), k = day.format(t); hours.set(k, [...hours.get(k) ?? [], [t, e]]); t = e }
  for (const [date, h] of hours) { const x = h[0]![0], y = h.at(-1)![1], d = length(clip(down, x, y)); days.push({ date, percent: pct(d, length(clip(total, x, y))), downSeconds: Math.round(d / 1000) }) }
  const sum = length(down), all = length(total)
  return { percent: pct(sum, all), downSeconds: Math.round(sum / 1000), outages: down.length, mttrSeconds: down.length ? Math.round(sum / down.length / 1000) : null, mtbfSeconds: down.length ? Math.round((all - sum) / down.length / 1000) : null, days }
}
