import { readFile } from 'node:fs/promises'
import type { FastifyRequest } from 'fastify'
import { type App, z, Id, Range, range } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, settings, stationOf } from '../auth.ts'
import { encrypt } from '../crypto.ts'
import { env } from '../env.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { bus, live, listenersOf, nodeOnline, nodeReport } from '../live.ts'
import { isActive, monitoringSettings, touchNode } from '../compile.ts'
import { availability, incidentView, note } from '../incidents.ts'
import { capacity, copyBackup, remoteSettings, tryBackup, type Remote } from '../operations.ts'
import { stationLive } from '../views.ts'
import { esc, type Lang } from '../pages.ts'
import { incidentsVisible, quality, qualityDefaults, qualityWeights } from './monitoring.ts'
import { run } from './nodes.ts'

const save = (key: string, v: object) => q('insert into settings values ($1,$2) on conflict (key) do update set value=excluded.value', [key, JSON.stringify(v)])
const setting = async (key: string) => (await one('select value from settings where key=$1', [key]))?.value
const Lng = z.object({ lang: z.enum(['cs', 'en']).default('cs') })

// ---- public page with the state of the service ---------------------------------------------------------------------
type StatusPage = { enabled: boolean; title: string; description: string; stationIds: string[]; showMaintenance: boolean; days: number }
const statusDefaults: StatusPage = { enabled: false, title: 'ORCA STREAM', description: '', stationIds: [], showMaintenance: true, days: 90 }
const statusPage = async (): Promise<StatusPage> => ({ ...statusDefaults, ...await setting('status-page') })
const past = new Map<string, { at: number; percent: number | null; days: { date: string; percent: number | null }[] }>()
async function publicStatus() {
  const p = await statusPage()
  if (!p.enabled) throw notFound()
  const st = (await q('select * from stations where id=any($1) order by lower(name)', [p.stationIds])).filter(isActive), items = []
  for (const s of st) {
    let h = past.get(s.id)
    if (!h || h.at < Date.now() - 600e3) { const a = await availability(s, new Date(Date.now() - p.days * 86400e3), new Date()); h = { at: Date.now(), percent: a.percent, days: a.days.map(({ date, percent }) => ({ date, percent })) }; past.set(s.id, h) }
    const l = stationLive(s, await q('select * from sources where station_id=$1', [s.id]), await q('select * from outputs where station_id=$1', [s.id])).status
    // How a station works inside is nobody's business: listeners hear something or they do not.
    items.push({ name: s.name as string, state: !nodeOnline(s.node_id) ? 'unknown' as const : l === 'offline' ? 'outage' as const : 'working' as const, percent: h.percent, days: h.days })
  }
  const inc = await q("select number, state, started_at, ended_at, public_text from incidents where public_text is not null and started_at>now()-interval '90 days' and (station_id=any($1) or station_id is null) order by started_at desc limit 50", [p.stationIds])
  const plan = p.showMaintenance ? await q("select scope, target_id, starts_at, ends_at from maintenance_windows where ends_at>now() and starts_at<now()+interval '30 days' and (scope='all' or (scope='station' and target_id=any($1)) or (scope='node' and target_id in (select node_id from stations where id=any($1)))) order by starts_at", [p.stationIds]) : []
  const bad = items.filter(i => i.state === 'outage').length
  return { title: p.title, description: p.description, state: !items.length ? 'unknown' as const : bad === 0 ? items.some(i => i.state === 'unknown') ? 'unknown' as const : 'working' as const : bad === items.length ? 'outage' as const : 'partial' as const, days: p.days, updatedAt: new Date(), stations: items,
    incidents: inc.map(i => ({ number: i.number, resolved: i.state === 'resolved', startedAt: i.started_at, endedAt: i.ended_at, text: i.public_text })), maintenance: plan.map(m => ({ from: m.starts_at, to: m.ends_at, stations: m.scope === 'all' ? null : st.filter(s => s.id === m.target_id || s.node_id === m.target_id).map(s => s.name as string) })) }
}
const T = {
  cs: { working: 'Všechno funguje', partial: 'Část služeb nefunguje', outage: 'Služba nefunguje', unknown: 'Stav se zjišťuje', s: { working: 'Vysílá', outage: 'Nevysílá', unknown: 'Zjišťuje se' }, history: 'Hlášení', none: 'Za posledních 90 dní žádné hlášení.', maintenance: 'Plánovaná údržba', all: 'všechny stanice', solved: 'vyřešeno', open: 'řeší se', days: (n: number) => `Dostupnost za ${n} dní`, measured: 'neměřeno', updated: 'Aktualizováno' },
  en: { working: 'Everything works', partial: 'Some services do not work', outage: 'The service does not work', unknown: 'The state is being found out', s: { working: 'On air', outage: 'Off air', unknown: 'Being found out' }, history: 'Reports', none: 'No reports in the last 90 days.', maintenance: 'Planned maintenance', all: 'all stations', solved: 'solved', open: 'being solved', days: (n: number) => `Availability over ${n} days`, measured: 'not measured', updated: 'Updated' },
}
function statusHtml(d: Awaited<ReturnType<typeof publicStatus>>, lang: Lang, tz: string): string {
  const t = T[lang], when = (x: Date) => new Intl.DateTimeFormat(lang === 'cs' ? 'cs-CZ' : 'en-GB', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(x), pc = (n: number | null) => n === null ? t.measured : `${n.toLocaleString(lang === 'cs' ? 'cs-CZ' : 'en-GB', { maximumFractionDigits: 2 })} %`
  const mark = { working: '●', outage: '▲', unknown: '○', partial: '▲' }
  return `<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="60"><title>${esc(d.title)}</title><style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#15181d;--muted:#5b6472;--line:#dfe3e8;--ok:#137a3f;--bad:#c2261b;--un:#8a5a00}@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--text:#eef1f5;--muted:#a0a8b5;--line:#2b303a;--ok:#4cc37e;--bad:#ff7b6e;--un:#e0b050}}
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif}main{max-width:820px;margin:auto}section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin:0 0 14px}h1{font-size:22px;margin:8px 0}h2{font-size:17px;margin:0 0 8px}p{margin:4px 0}.m{color:var(--muted);font-size:14px}
.working{color:var(--ok)}.outage,.partial{color:var(--bad)}.unknown{color:var(--un)}.big{font-size:20px;font-weight:600}.row{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}.bar{display:flex;gap:2px;height:28px;margin:6px 0 14px}.bar i{flex:1;border-radius:2px;background:var(--line)}.bar .a{background:var(--ok)}.bar .b{background:var(--un)}.bar .c{background:var(--bad)}article{border-top:1px solid var(--line);padding:10px 0}article:first-of-type{border:0}
</style></head><body><main><h1>${esc(d.title)}</h1>${d.description ? `<p class="m">${esc(d.description)}</p>` : ''}<section><p class="big ${d.state}">${mark[d.state]} ${t[d.state]}</p><p class="m">${t.updated} ${when(d.updatedAt)}</p></section>
${d.maintenance.length ? `<section><h2>${t.maintenance}</h2>${d.maintenance.map(m => `<p>${when(m.from)} – ${when(m.to)} · ${m.stations ? esc(m.stations.join(', ')) : t.all}</p>`).join('')}</section>` : ''}
<section><h2>${t.days(d.days)}</h2>${d.stations.map(s => `<div class="row"><b>${esc(s.name)}</b><span><span class="${s.state}">${mark[s.state]} ${t.s[s.state]}</span> · ${pc(s.percent)}</span></div><div class="bar" role="img" aria-label="${esc(s.name)} ${pc(s.percent)}">${s.days.map(x => `<i class="${x.percent === null ? '' : x.percent >= 99.9 ? 'a' : x.percent >= 98 ? 'b' : 'c'}" title="${x.date} ${pc(x.percent)}"></i>`).join('')}</div>`).join('')}</section>
<section><h2>${t.history}</h2>${d.incidents.length ? d.incidents.map(i => `<article><p class="m">${when(i.startedAt)}${i.endedAt ? ` – ${when(i.endedAt)}` : ''} · ${i.resolved ? t.solved : t.open}</p><p>${esc(i.text[lang] || i.text.cs || i.text.en)}</p></article>`).join('') : `<p class="m">${t.none}</p>`}</section></main></body></html>`
}
export async function statusPages(app: App) {
  app.get('/status', { config: { perm: 'public' }, schema: { hide: true, querystring: z.object({ lang: z.enum(['cs', 'en']).optional() }) } }, async (req, rep) => {
    const lang = req.query.lang ?? (/^\s*(cs|sk)/i.test(req.headers['accept-language'] ?? 'cs') ? 'cs' : 'en')
    rep.type('text/html; charset=utf-8').header('Cache-Control', 'public, max-age=30').header('Vary', 'Accept-Language')
    return statusHtml(await publicStatus(), lang, (await settings()).timezone)
  })
}

// ---- numbers for Prometheus ---------------------------------------------------------------------------------------
export async function metrics(app: App) {
  app.get('/api/v1/metrics', { config: { perm: 'system:read' } }, async (_req, rep) => {
    const out: string[] = [], v = (s: unknown) => String(s).replace(/[\\"\n]/g, c => c === '\n' ? '\\n' : `\\${c}`)
    const put = (name: string, help: string, rows: [Record<string, unknown>, number | null | undefined][], type = 'gauge') => { out.push(`# HELP orca_${name} ${help}`, `# TYPE orca_${name} ${type}`, ...rows.filter(r => typeof r[1] === 'number' && Number.isFinite(r[1])).map(([l, n]) => `orca_${name}{${Object.entries(l).map(([k, x]) => `${k}="${v(x)}"`).join(',')}} ${n}`)) }
    const nodes = await q('select * from nodes'), st = (await q('select * from stations')).filter(isActive), src = await q('select * from sources'), outs = await q('select * from outputs'), nl = (n: Row) => ({ node: n.name }), h = (n: Row) => nodeReport(n.id)?.host
    put('node_up', 'The server reports itself', nodes.map(n => [nl(n), nodeOnline(n.id) ? 1 : 0]))
    put('node_cpu_percent', 'Processor load', nodes.map(n => [nl(n), h(n)?.cpuPercent])); put('node_memory_used_bytes', 'Used memory', nodes.map(n => [nl(n), h(n)?.memoryUsedBytes])); put('node_memory_total_bytes', 'Memory', nodes.map(n => [nl(n), h(n)?.memoryTotalBytes]))
    put('node_disk_used_bytes', 'Used disk', nodes.map(n => [nl(n), h(n)?.diskUsedBytes])); put('node_disk_total_bytes', 'Disk', nodes.map(n => [nl(n), h(n)?.diskTotalBytes])); put('node_network_out_bps', 'Outgoing traffic', nodes.map(n => [nl(n), h(n)?.netOutBps])); put('node_temperature_celsius', 'Sensors', nodes.flatMap(n => (h(n)?.temperatures ?? []).map(t => [{ ...nl(n), sensor: t.name }, t.celsius] as [Record<string, unknown>, number])))
    const of = st.map(s => ({ s, l: stationLive(s, src.filter(x => x.station_id === s.id), outs.filter(x => x.station_id === s.id)), n: listenersOf(s, outs.filter(x => x.station_id === s.id)) }))
    put('station_on_air', '1 when listeners hear the station', of.map(x => [{ station: x.s.slug }, x.l.status === 'offline' ? 0 : 1])); put('station_on_backup', '1 when a backup source plays', of.map(x => [{ station: x.s.slug }, x.l.status === 'backup' ? 1 : 0])); put('station_listeners', 'Listeners now', of.map(x => [{ station: x.s.slug }, x.n]))
    put('mount_listeners', 'Listeners of a mount', [...live.entries()].filter(([id]) => nodeOnline(id)).flatMap(([id, r]) => r.instances.flatMap(i => i.mounts.map(m => [{ node: nodes.find(n => n.id === id)?.name ?? id, mount: m.mountName }, m.listeners] as [Record<string, unknown>, number]))))
    put('incidents_open', 'Open incidents', (await q("select severity, count(*) n from incidents where state<>'resolved' group by 1")).map(r => [{ severity: r.severity }, r.n]))
    rep.type('text/plain; version=0.0.4; charset=utf-8')
    return out.join('\n') + '\n'
  })
}

export default async function (app: App) {
  const SYS = { config: { perm: 'system:write' as const } }, SR = { config: { perm: 'system:read' as const } }, M = { config: { perm: 'stations:read' as const } }, IW = { config: { perm: 'incidents:write' as const } }

  app.get('/system/status-page', SR, async () => ({ ...await statusPage(), url: `${env.publicUrl}/status` }))
  app.put('/system/status-page', { ...SYS, schema: { body: z.object({ enabled: z.boolean(), title: z.string().trim().min(1).max(120), description: z.string().max(1000).default(''), stationIds: z.array(z.uuid()).max(1000), showMaintenance: z.boolean().default(true), days: z.number().int().min(7).max(365).default(90) }) } }, async req => { await save('status-page', req.body); past.clear(); await audit(req, 'status-page', null, { enabled: req.body.enabled }); return { ...await statusPage(), url: `${env.publicUrl}/status` } })
  app.get('/public/status', { config: { perm: 'public' } }, async (_req, rep) => { rep.header('Access-Control-Allow-Origin', '*').header('Cache-Control', 'public, max-age=30'); return publicStatus() })

  // ---- incidents: public text, final report, splitting ---------------------------------------------------------------
  const incidentOf = async (req: FastifyRequest) => { const i = await one(`select * from incidents where ${incidentsVisible} and id=$2`, [req.actor.stationIds ? [...req.actor.stationIds] : null, (req.params as { id: string }).id]); if (!i) throw notFound(); return i }
  const Txt = z.object({ cs: z.string().trim().max(5000), en: z.string().trim().max(5000) })
  app.put('/incidents/:id/public-text', { ...IW, schema: { params: Id, body: z.object({ text: Txt.nullable() }) } }, async req => { const i = await incidentOf(req); await q('update incidents set public_text=$2 where id=$1', [i.id, req.body.text && JSON.stringify(req.body.text)]); await audit(req, 'incident-public-text', `#${i.number}`); bus.emit('incident-changed', i.id); return { text: req.body.text } })
  app.get('/incidents/:id/postmortem', { config: { perm: 'incidents:read' }, schema: { params: Id, querystring: Lng } }, async req => {
    const i = await incidentOf(req), cs = req.query.lang === 'cs', v = await incidentView(i, req.query.lang, req.actor.stationIds), tz = (await settings()).timezone, when = (d: Date) => new Intl.DateTimeFormat(cs ? 'cs-CZ' : 'en-GB', { timeZone: tz, dateStyle: 'medium', timeStyle: 'medium' }).format(d)
    const names = (await q('select name from stations where id=any($1) order by name', [v.stationIds])).map(s => s.name).join(', '), line = await q('select * from incident_timeline where incident_id=$1 order by time, id', [i.id]), min = Math.max(1, Math.round(((i.ended_at ?? new Date()).getTime() - i.started_at.getTime()) / 60e3))
    // Only what was measured. What people have to think of stays empty and says so.
    const draft = [`# ${cs ? 'Zpráva o incidentu' : 'Incident report'} #${i.number}: ${v.title}`, '', `- ${cs ? 'Začátek' : 'Start'}: ${when(i.started_at)}`, `- ${cs ? 'Konec' : 'End'}: ${i.ended_at ? when(i.ended_at) : cs ? 'trvá' : 'still open'}`, `- ${cs ? 'Trvání' : 'Duration'}: ${min} min`, `- ${cs ? 'Stanice' : 'Stations'}: ${names || '–'}`, `- ${cs ? 'Dotčení posluchači' : 'Affected listeners'}: ${i.affected_listeners}`, '', `## ${cs ? 'Příčina' : 'Cause'}`, '', v.cause ?? (cs ? '(doplňte)' : '(to be added)'), '', `## ${cs ? 'Průběh' : 'Timeline'}`, '',
      ...line.map(e => `- ${when(e.time)} – ${e.kind}${e.text ? `: ${e.text}` : ''}${e.username ? ` (${e.username})` : ''}`), '', `## ${cs ? 'Co pomohlo' : 'What helped'}`, '', cs ? '(doplňte)' : '(to be added)', '', `## ${cs ? 'Co uděláme, aby se to neopakovalo' : 'What we will do to prevent it'}`, '', cs ? '(doplňte)' : '(to be added)', ''].join('\n')
    return { text: i.postmortem as string | null, draft }
  })
  app.put('/incidents/:id/postmortem', { ...IW, schema: { params: Id, body: z.object({ text: z.string().max(50_000).nullable() }) } }, async req => { const i = await incidentOf(req); await q('update incidents set postmortem=$2 where id=$1', [i.id, req.body.text || null]); await audit(req, 'incident-postmortem', `#${i.number}`); return { text: req.body.text || null } })
  /** An alarm that has nothing to do with the rest becomes an incident of its own. */
  app.post('/incidents/:id/split', { ...IW, schema: { params: Id, querystring: Lng, body: z.object({ problemId: z.uuid() }) } }, async (req, rep) => {
    const i = await incidentOf(req), all = await q('select * from problems where incident_id=$1', [i.id]), p = all.find(x => x.id === req.body.problemId)
    if (!p) throw notFound()
    if (all.length < 2) throw conflict('problemId', 'The incident has only one alarm')
    const n = (await one("insert into incidents(station_id,node_id,severity,type,cause,state,started_at,ended_at,stable_since,params) values ($1,$2,$3,$4,null,$5,$6,$7,$8,$9) returning *", [p.station_id, p.node_id ?? i.node_id, p.severity, p.type, i.state, p.started_at, i.state === 'resolved' ? p.ended_at ?? i.ended_at : null, p.ended_at, JSON.stringify(i.params)]))!
    await q('update problems set incident_id=$2 where id=$1', [p.id, n.id])
    if (all.every(x => x.id === p.id || x.ended_at) && i.state !== 'resolved') await q('update incidents set stable_since=coalesce(stable_since,now()) where id=$1', [i.id])
    await note(i.id, 'split', { number: n.number, type: p.type }, { username: req.actor.username }); await note(n.id, 'split', { number: i.number }, { username: req.actor.username })
    for (const id of [i.id, n.id]) bus.emit('incident-changed', id)
    await audit(req, 'incident-split', `#${i.number}`, { to: n.number })
    rep.code(201)
    return incidentView(n, req.query.lang, req.actor.stationIds)
  })

  // ---- quality and availability --------------------------------------------------------------------------------------
  app.get('/quality/weights', M, qualityWeights)
  const W = z.number().int().min(0).max(100)
  app.put('/quality/weights', { ...SYS, schema: { body: z.object({ availability: W, audio: W, source: W, metadata: W, archive: W }).refine(b => Object.values(b).some(Boolean), 'At least one must count') } }, async req => { await save('quality-weights', req.body); await audit(req, 'quality-weights', null, req.body); return { ...qualityDefaults, ...req.body } })
  app.get('/stations/:id/quality/history', { ...M, schema: { params: Id, querystring: Range } }, async req => { const st = await stationOf(req, req.params.id), r = range(req.query); return (await q('select day, score, parts from quality_daily where station_id=$1 and day>=$2 and day<$3 order by day', [st.id, r.from, r.to])).map(d => ({ date: d.day, score: d.score, parts: d.parts })) })
  const allowed = async (req: FastifyRequest) => (await q('select * from stations where $1::uuid[] is null or id=any($1) order by lower(name)', [req.actor.stationIds ? [...req.actor.stationIds] : null])).filter(isActive)
  const table = async (req: FastifyRequest, from: Date, to: Date) => { const g = await monitoringSettings(), out = []; for (const s of await allowed(req)) { const target = s.monitoring?.slaTargetPercent ?? g.slaTargetPercent, a = await availability(s, from, to), x = await quality(s, from, to, target); out.push({ stationId: s.id as string, name: s.name as string, score: x.score, targetPercent: target as number, percent: a.percent, met: a.percent === null ? null : a.percent >= target, downSeconds: a.downSeconds, outages: a.outages, mttrSeconds: a.mttrSeconds, mtbfSeconds: a.mtbfSeconds }) } return out }
  app.get('/quality/ranking', { ...M, schema: { querystring: Range } }, async req => { const r = range(req.query); return (await table(req, r.from, r.to)).sort((a, b) => (b.score ?? -1) - (a.score ?? -1)) })
  app.get('/sla', { ...M, schema: { querystring: Range.extend({ format: z.enum(['json', 'csv']).default('json') }) } }, async (req, rep): Promise<any> => {
    const r = range(req.query), rows = await table(req, r.from, r.to)
    if (req.query.format === 'json') return { from: r.from, to: r.to, items: rows }
    const cell = (x: unknown) => { const s = String(x ?? ''), safe = /^[=+\-@\t]/.test(s) && typeof x === 'string' ? `'${s}` : s; return /[";\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe }
    rep.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="sla.csv"')
    return '\ufeff' + [['station', 'target_percent', 'availability_percent', 'met', 'down_seconds', 'outages', 'mttr_seconds', 'mtbf_seconds', 'quality'], ...rows.map(x => [x.name, x.targetPercent, x.percent, x.met, x.downSeconds, x.outages, x.mttrSeconds, x.mtbfSeconds, x.score])].map(l => l.map(cell).join(';')).join('\r\n') + '\r\n'
  })

  /** Reported by the player of this server only; other players say nothing. */
  app.get('/stations/:id/experience', { ...M, schema: { params: Id, querystring: Range } }, async req => {
    const st = await stationOf(req, req.params.id), r = range(req.query), p = [st.id, r.from, r.to], tz = (await settings()).timezone
    const cols = 'count(*)::int plays, count(*) filter (where failed)::int failed, percentile_cont(0.5) within group (order by start_ms) start_median, percentile_cont(0.95) within group (order by start_ms) start95, coalesce(sum(stalls),0)::int stalls, coalesce(sum(stalled_ms),0)::float8/1000 stalled, coalesce(sum(seconds),0)::float8 seconds'
    const v = (x: Row) => ({ plays: x.plays as number, failedStarts: x.failed as number, startMedianMs: x.start_median === null ? null : Math.round(x.start_median), start95Ms: x.start95 === null ? null : Math.round(x.start95), stallsPerHour: x.seconds > 0 ? Math.round(x.stalls / x.seconds * 36000) / 10 : null, bufferingPercent: x.seconds > 0 ? Math.round(x.stalled / x.seconds * 1e4) / 100 : null }), w = 'from experience where station_id=$1 and time>=$2 and time<$3'
    const by = async (c: string) => (await q(`select ${c} k, ${cols} ${w} group by 1 order by count(*) desc limit 50`, p)).map(x => ({ key: x.k as string | null, ...v(x) }))
    return { from: r.from, to: r.to, total: v((await one(`select ${cols} ${w}`, p))!), days: (await q(`select (time at time zone $4)::date::text k, ${cols} ${w} group by 1 order by 1`, [...p, tz])).map(x => ({ date: x.k as string, ...v(x) })), byCodec: await by('codec'), byCountry: await by('country') }
  })

  // ---- servers -------------------------------------------------------------------------------------------------------
  app.get('/capacity', SR, capacity)
  /** Written every five minutes by the server itself, because containers cannot see disks and other containers. */
  app.get('/system/host', SR, async () => { try { const h = JSON.parse(await readFile(`${env.stateDir}/host.json`, 'utf8')); return { available: true, stale: Date.now() - Date.parse(h.checkedAt) > 900e3, checkedAt: h.checkedAt, disks: h.disks ?? [], containers: h.containers ?? [] } } catch { return { available: false, stale: true, checkedAt: null, disks: [], containers: [] } } })
  app.get('/logs/search', { config: { perm: 'system:write' }, schema: { querystring: z.object({ search: z.string().trim().min(2).max(200), nodeId: z.uuid().optional(), source: z.enum(['agent', 'engine', 'icecast-error', 'icecast-access']).optional(), lines: z.coerce.number().int().min(1).max(500).default(100) }) } }, async req => {
    const nodes = await q('select id, name from nodes where $1::uuid is null or id=$1', [req.query.nodeId ?? null]), on = nodes.filter(n => nodeOnline(n.id))
    const failed: string[] = [], found = await Promise.all(on.map(async n => (await run(n.id, 'logs.search', { search: req.query.search, source: req.query.source ?? null, lines: req.query.lines }, 20_000).catch((e: Error) => { req.log.warn(`Search in the logs of ${n.name}: ${e.message}`); failed.push(n.name); return [] })).map((l: Row) => ({ nodeId: n.id, node: n.name, ...l }))))
    return { items: found.flat(), notReached: [...nodes.filter(n => !on.includes(n)).map(n => n.name as string), ...failed] }
  })
  const shield = async () => (await monitoringSettings()).shield
  app.get('/security/shield', SR, async () => { const s = await shield(); return { active: !!s && Date.parse(s.until) > Date.now(), until: s?.until ?? null, maxPerIp: s?.maxPerIp ?? null, by: s?.by ?? null } })
  const all = async () => { for (const n of await q('select id from nodes')) await touchNode(n.id) }
  app.post('/security/shield', { ...SYS, schema: { body: z.object({ minutes: z.number().int().min(5).max(1440).default(60), maxPerIp: z.number().int().min(1).max(1000).default(5) }) } }, async req => { const v = { until: new Date(Date.now() + req.body.minutes * 60e3).toISOString(), maxPerIp: req.body.maxPerIp, by: req.actor.username }; await save('shield', v); await all(); await audit(req, 'shield-on', null, req.body); return { active: true, ...v } })
  app.delete('/security/shield', SYS, async (req, rep) => { await q("delete from settings where key='shield'"); await all(); await audit(req, 'shield-off', null); rep.code(204) })

  // ---- backups ---------------------------------------------------------------------------------------------------------
  const remoteView = async () => { const r = await remoteSettings(), l = await setting('backup-copy'); return { type: r?.type ?? 'none', endpoint: r?.endpoint ?? null, region: r?.region ?? null, bucket: r?.bucket ?? null, prefix: r?.prefix ?? '', accessKey: r?.accessKey ?? null, secretKeySet: !!r?.secretKeyEnc, keep: r?.keep ?? 30, last: l ?? null } }
  const newest = async () => { const b = await one('select * from backups order by created_at desc limit 1'); if (!b) throw conflict('backup', 'There is no backup yet'); return b }
  app.get('/backups/remote', SYS, remoteView)
  app.put('/backups/remote', { ...SYS, schema: { body: z.object({ type: z.enum(['none', 's3', 'folder']), endpoint: z.url({ protocol: /^https?$/ }).max(500).nullable().optional(), region: z.string().max(60).nullable().optional(), bucket: z.string().min(1).max(100).nullable().optional(), prefix: z.string().regex(/^[A-Za-z0-9._/-]{0,200}$/).default(''), accessKey: z.string().max(300).nullable().optional(), secretKey: z.string().max(500).optional(), keep: z.number().int().min(1).max(3650).default(30) }) } }, async req => {
    const { type, secretKey, ...b } = req.body, old = await remoteSettings()
    if (type === 'none') { await q("delete from settings where key in ('backup-remote','backup-copy')"); await audit(req, 'backup-remote', type); return remoteView() }
    const secretKeyEnc = secretKey ? encrypt(secretKey) : old?.secretKeyEnc ?? null
    if (type === 's3') for (const k of ['endpoint', 'bucket', 'accessKey'] as const) if (!b[k]) throw invalid(k, 'required', 'Fill it in')
    if (type === 's3' && !secretKeyEnc) throw invalid('secretKey', 'required', 'Fill it in')
    await save('backup-remote', { type, ...b, secretKeyEnc } as Remote); await audit(req, 'backup-remote', type)
    return remoteView()
  })
  app.post('/backups/remote/copy', SYS, async req => { if (!await remoteSettings()) throw conflict('type', 'Choose the other place first'); try { await copyBackup(await newest()) } catch (e) { throw new ApiError(502, 'storage_failed', (e as Error).message) } await audit(req, 'backup-copy', null); return remoteView() })
  app.get('/backups/test', SYS, async () => (await setting('backup-test')) ?? null)
  app.post('/backups/test', SYS, async req => { const r = await tryBackup(await newest()); await audit(req, 'backup-test', null, r); return r })

  // ---- many changes at once ----------------------------------------------------------------------------------------------
  /** Requests that the interface would send one after another. Rights and records are the same as if each came alone. */
  app.post('/bulk', { config: { perm: 'any' }, bodyLimit: 4e6, schema: { body: z.object({ requests: z.array(z.object({ method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), path: z.string().regex(/^\/[A-Za-z0-9/_.~%?&=:+-]+$/).max(1000), body: z.any().optional() })).min(1).max(200), stopOnError: z.boolean().default(false) }) } }, async req => {
    const items: { status: number; body: unknown }[] = []
    for (const r of req.body.requests) {
      if (/^\/(bulk|auth|emergency-announcements|mcp)\b/.test(r.path) || decodeURIComponent(r.path).includes('..')) { items.push({ status: 400, body: { error: { code: 'not_allowed', message: 'Not allowed in a bulk change' } } }); if (req.body.stopOnError) break; continue }
      const a = await app.inject({ method: r.method, url: `/api/v1${r.path}`, remoteAddress: req.ip, headers: { authorization: req.headers.authorization ?? '', 'x-forwarded-for': req.ip }, ...(r.body === undefined ? {} : { payload: r.body }) })
      let body: unknown = null; try { body = a.body ? JSON.parse(a.body) : null } catch { body = null }
      items.push({ status: a.statusCode, body })
      if (a.statusCode >= 400 && req.body.stopOnError) break
    }
    return { items, failed: items.filter(i => i.status >= 400).length, notRun: req.body.requests.length - items.length }
  })

  // ---- moving from another server --------------------------------------------------------------------------------------------
  app.post('/import/preview', { ...SYS, schema: { body: z.object({ url: z.url({ protocol: /^https?$/ }).max(500) }) } }, async req => {
    const base = req.body.url.replace(/\/(status-json\.xsl|status\.xsl|api\/nowplaying|public\/.*)?$/, '').replace(/\/$/, '')
    const get = async (p: string): Promise<any> => { try { const r = await fetch(base + p, { signal: AbortSignal.timeout(8000) }); if (!r.ok || Number(r.headers.get('content-length') ?? 0) > 5e6) return null; const t = await r.text(); try { return JSON.parse(t) } catch { return JSON.parse(t.replace(/:\s*-\s*([,}])/g, ':null$1')) } } catch { return null } }
    type Found = { name: string; slug: string; description: string | null; genre: string | null; website: string | null; streams: { url: string; mountName: string | null; codec: string | null; bitrateKbps: number | null; listeners: number | null }[]; matchingStationId: string | null }
    const slug = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'radio', codec = (t: string | null) => /opus/i.test(t ?? '') ? 'opus' : /ogg/i.test(t ?? '') ? 'vorbis' : /aac/i.test(t ?? '') ? 'aac' : /mpeg|mp3/i.test(t ?? '') ? 'mp3' : null
    let kind: 'azuracast' | 'icecast', stations: Found[]
    const az = await get('/api/nowplaying')
    if (Array.isArray(az) && az[0]?.station) {
      kind = 'azuracast'
      stations = az.map(x => x.station).map(s => ({ name: String(s.name), slug: slug(String(s.shortcode ?? s.name)), description: s.description || null, genre: null, website: s.url || null, matchingStationId: null, streams: [...s.mounts ?? [], ...s.remotes ?? []].map((m: any) => ({ url: String(m.url), mountName: m.path ?? null, codec: codec(m.format), bitrateKbps: Number(m.bitrate) || null, listeners: m.listeners?.current ?? null })) }))
    } else {
      const ic = (await get('/status-json.xsl'))?.icestats
      if (!ic) throw invalid('url', 'unknown_server', 'Neither Icecast nor AzuraCast answers at this address')
      kind = 'icecast'
      const list = (Array.isArray(ic.source) ? ic.source : ic.source ? [ic.source] : []) as Record<string, any>[], by = new Map<string, Found>()
      for (const m of list) {
        const u = String(m.listenurl ?? ''), path = /^https?:\/\/[^/]+(\/.*)$/.exec(u)?.[1] ?? null, name = String(m.server_name && m.server_name !== 'Unspecified name' ? m.server_name : path?.replace(/^\/|\.\w+$/g, '') ?? 'radio')
        const f: Found = by.get(name) ?? { name, slug: slug(name), description: m.server_description || null, genre: m.genre || null, website: m.server_url || null, matchingStationId: null, streams: [] }
        // The public address is the one that was entered; servers often tell their inner name.
        f.streams.push({ url: path ? base + path : u, mountName: path, codec: codec(m.server_type), bitrateKbps: Number(m.bitrate ?? m['ice-bitrate']) || null, listeners: Number(m.listeners) || 0 }); by.set(name, f)
      }
      stations = [...by.values()]
    }
    const mine = await q('select id, slug from stations')
    return { kind, stations: stations.map(s => ({ ...s, matchingStationId: mine.find(x => x.slug === s.slug)?.id ?? null })), notCarriedOver: kind === 'azuracast' ? ['media', 'playlists', 'schedule', 'users', 'statistics'] : ['passwords', 'users', 'statistics', 'fallbacks'] }
  })
}
