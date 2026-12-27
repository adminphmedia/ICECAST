import type { FastifyRequest } from 'fastify'
import { type App, z, Id, Paging, page, Range, range, Step, stepOf } from '../http.ts'
import { q, one } from '../db.ts'
import { isStaff, maskIp, settings, stationOf } from '../auth.ts'
import { instanceReport, type LiveListenerRaw, nodeOnline } from '../live.ts'
import { liveMounts, toListener } from '../views.ts'
import { run } from './nodes.ts'
import { stationViews } from './stations.ts'

const P = Id, S = { config: { perm: 'stats:read' as const } }
const Q = Range.extend({ mount: z.string().max(300).optional() })
const DIMS = { country: "coalesce(country,'??')", player: "coalesce(player,'unknown')", mount: 'mount_name', codec: "coalesce(codec,'?')", bitrate: "coalesce(bitrate::text,'?')", instance: "(select name from instances i where i.id=instance_id)", referer: "coalesce(nullif(substring(referer from '^https?://([^/]+)'),''),'-')" } as const
const TIMES = { hour: "to_char(x,'HH24')", weekday: "to_char(x,'ID')", 'weekday-hour': "to_char(x,'ID-HH24')" } as const
const By = z.enum([...Object.keys(DIMS), ...Object.keys(TIMES)] as [keyof typeof DIMS | keyof typeof TIMES])

/** Listeners of a station per minute. Several mounts of one station are added up. */
const MINUTES = `(select bucket, sum(listeners_sum::float8/samples) l, sum(listeners_max) mx, sum(bytes_out) b from samples where station_id=$1 and bucket>=$2 and bucket<$3 and ($4::text is null or mount_name=$4) group by bucket) m`

export async function timeseries(stationId: string, from: Date, to: Date, step: string, mount: string | null, tz: string) {
  return (await q(`select date_trunc('${step}', bucket, $5) t, avg(l) a, max(mx) mx, sum(b) b from ${MINUTES} group by 1 order by 1`, [stationId, from, to, mount, tz])).map(r => ({ time: r.t, avgListeners: Math.round(r.a * 10) / 10, maxListeners: Number(r.mx), bytesOut: Number(r.b) }))
}
async function breakdown(stationId: string, by: z.infer<typeof By>, from: Date, to: Date, mount: string | null, tz: string) {
  const args = [stationId, from, to, mount]
  let rows
  if (by in DIMS) {
    rows = await q(`select ${DIMS[by as keyof typeof DIMS]} k, count(*) n, sum(duration)/3600.0 h from listener_sessions where station_id=$1 and started_at>=$2 and started_at<$3 and ($4::text is null or mount_name=$4) group by 1`, args)
  } else {
    const e = TIMES[by as keyof typeof TIMES], at = (c: string) => e.replace('x', `${c} at time zone $5`)
    rows = await q(`select k, sum(n) n, sum(h) h from (select ${at('bucket')} k, 0 n, l/60 h from ${MINUTES} union all select ${at('started_at')}, 1, 0 from listener_sessions where station_id=$1 and started_at>=$2 and started_at<$3 and ($4::text is null or mount_name=$4)) u group by k`, [...args, tz])
  }
  const total = rows.reduce((s, r) => s + Number(r.h), 0)
  const items = rows.map(r => ({ key: r.k as string, sessions: Number(r.n), listeningHours: Math.round(Number(r.h) * 100) / 100, share: total ? Math.round(Number(r.h) / total * 10000) / 10000 : 0 }))
  return by in DIMS ? items.sort((a, b) => b.listeningHours - a.listeningHours).slice(0, 500) : items.sort((a, b) => a.key < b.key ? -1 : 1)
}

export default async function (app: App) {
  const ask = async (req: FastifyRequest) => {
    const st = await stationOf(req, (req.params as { id: string }).id), qs = req.query as z.infer<typeof Q>
    return { st, ...range(qs), mount: qs.mount ?? null, tz: (st.data.timezone as string) || (await settings()).timezone }
  }
  app.get('/stations/:id/overview', { ...S, schema: { params: P, querystring: Q } }, async req => {
    const { st, from, to, mount } = await ask(req)
    const [s, pk, ss, up, inst] = await Promise.all([
      one(`select avg(l) a, sum(l)/60 h, sum(b) b from ${MINUTES}`, [st.id, from, to, mount]), one(`select bucket, mx from ${MINUTES} order by mx desc, bucket limit 1`, [st.id, from, to, mount]),
      one('select count(*) n, count(distinct listener_hash) u, avg(duration) d from listener_sessions where station_id=$1 and started_at>=$2 and started_at<$3 and ($4::text is null or mount_name=$4)', [st.id, from, to, mount]),
      one(`select 100.0*count(*) filter (where o)/nullif(count(*),0) p from (select bucket, bool_or(online_samples>0) o from samples where station_id=$1 and bucket>=$2 and bucket<$3 and ($4::text is null or mount_name=$4) group by bucket) x`, [st.id, from, to, mount]),
      q('select distinct i.* from instances i join outputs o on o.instance_id=i.id where o.station_id=$1', [st.id]),
    ])
    const live = (await Promise.all(inst.map(i => liveMounts(i, new Set([st.id]))))).flat()
    return {
      live, listenersNow: live.reduce((n, m) => n + m.listeners, 0), peak: Number(pk?.mx ?? 0), peakAt: pk?.bucket ?? null, averageListeners: Math.round((s!.a ?? 0) * 10) / 10, listeningHours: Math.round((s!.h ?? 0) * 10) / 10,
      sessions: ss!.n, uniqueListeners: ss!.u, averageSessionSeconds: Math.round(ss!.d ?? 0), bytesOut: Number(s!.b ?? 0), uptimePercent: up?.p === null || up?.p === undefined ? null : Math.round(up.p * 100) / 100,
    }
  })
  app.get('/stations/:id/timeseries', { ...S, schema: { params: P, querystring: Q.extend({ step: Step }) } }, async req => {
    const { st, from, to, mount, tz } = await ask(req)
    return { points: await timeseries(st.id, from, to, stepOf(req.query.step, from, to), mount, tz) }
  })
  app.get('/stations/:id/listeners', { ...S, schema: { params: P } }, async req => {
    const st = await stationOf(req, req.params.id)
    const outs = (await q('select o.instance_id, o.mount_name, i.node_id from outputs o join instances i on i.id=o.instance_id where o.station_id=$1', [st.id])).filter(o => nodeOnline(o.node_id) && instanceReport(o.instance_id)?.mounts.some(m => m.mountName === o.mount_name && m.online))
    const all = await Promise.all(outs.map(async o => ((await run(o.node_id, 'mount.listeners', { instanceId: o.instance_id, mount: o.mount_name })) as LiveListenerRaw[]).map(l => ({ mountName: o.mount_name as string, ...toListener(l, !isStaff(req.actor) || req.actor.role !== 'admin') }))))
    return all.flat()
  })
  app.get('/stations/:id/sessions', { ...S, schema: { params: P, querystring: Q.extend(Paging.shape) } }, async req => {
    const { st, from, to, mount } = await ask(req), full = req.actor.role === 'admin'
    return page(req.query, 'listener_sessions where station_id=$1 and started_at>=$2 and started_at<$3 and ($4::text is null or mount_name=$4)', 'started_at desc, id desc', [st.id, from, to, mount],
      r => ({ id: String(r.id), mountName: r.mount_name, startedAt: r.started_at, endedAt: r.ended_at, durationSeconds: r.duration, ip: full ? r.ip : maskIp(r.ip), country: r.country, player: r.player, bytesOut: r.bytes_out, username: r.username }))
  })
  app.get('/stations/:id/breakdown', { ...S, schema: { params: P, querystring: Q.extend({ by: By }) } }, async req => {
    const { st, from, to, mount, tz } = await ask(req)
    return { items: await breakdown(st.id, req.query.by, from, to, mount, tz) }
  })
  app.get('/stations/:id/tracks', { ...S, schema: { params: P, querystring: Q.extend(Paging.shape) } }, async req => {
    const { st, from, to } = await ask(req)
    return page(req.query, 'tracks where station_id=$1 and time>=$2 and time<$3', 'time desc', [st.id, from, to], r => ({ time: r.time, mountName: null, artist: r.artist, title: r.title, artworkUrl: r.artwork_url, listeners: r.listeners }))
  })
  app.get('/stations/:id/top-tracks', { ...S, schema: { params: P, querystring: Q } }, async req => {
    const { st, from, to } = await ask(req)
    return (await q('select artist, title, count(*) n, avg(listeners) a from tracks where station_id=$1 and time>=$2 and time<$3 group by 1,2 order by n desc, title limit 100', [st.id, from, to])).map(r => ({ artist: r.artist, title: r.title, plays: r.n, avgListeners: r.a === null ? null : Math.round(r.a * 10) / 10 }))
  })
  app.get('/stations/:id/outages', { ...S, schema: { params: P, querystring: Q } }, async req => {
    const { st, from, to, mount } = await ask(req)
    // Consecutive minutes without a single good measurement form one outage. Missing measurements are not counted as outages.
    return (await q(`select mount_name, min(bucket) a, max(bucket) + interval '1 minute' b, max(bucket) = max(last) running from (
        select mount_name, bucket, max(bucket) over (partition by mount_name) last, online_samples, bucket - row_number() over (partition by mount_name, online_samples=0 order by bucket) * interval '1 minute' g
        from samples where station_id=$1 and bucket>=$2 and bucket<$3 and ($4::text is null or mount_name=$4)) x where online_samples=0 group by mount_name, g order by a desc limit 500`, [st.id, from, to, mount]))
      .map(r => ({ mountName: r.mount_name, startedAt: r.a, endedAt: r.running && Date.now() - r.b.getTime() < 180e3 ? null : r.b, durationSeconds: Math.round((r.b - r.a) / 1000) }))
  })
  app.get('/stations/:id/export', { ...S, schema: { params: P, querystring: Q.extend({ dataset: z.enum(['timeseries', 'sessions', 'tracks', 'breakdown']), by: By.default('country'), step: Step, lang: z.enum(['cs', 'en']).default('cs') }) } }, async (req, rep) => {
    const { st, from, to, mount, tz } = await ask(req), { dataset, lang } = req.query, cs = lang === 'cs'
    const time = (d: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'medium' }).format(d), num = (n: number) => cs ? String(n).replace('.', ',') : String(n)
    const cell = (v: unknown) => {
      let s = v === null || v === undefined ? '' : String(v)
      // Listener-controlled text must not become a formula in a spreadsheet.
      if (/^[=+@\t\r-]/.test(s) && !/^-?\d+([.,]\d+)?$/.test(s)) s = `'${s}`
      return /[;"\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
    }
    let head: string[], rows: unknown[][]
    if (dataset === 'timeseries') {
      head = cs ? ['Čas', 'Průměr posluchačů', 'Maximum posluchačů', 'Přeneseno (bajty)'] : ['Time', 'Average listeners', 'Maximum listeners', 'Transferred (bytes)']
      rows = (await timeseries(st.id, from, to, stepOf(req.query.step, from, to), mount, tz)).map(p => [time(p.time), num(p.avgListeners), p.maxListeners, p.bytesOut])
    } else if (dataset === 'breakdown') {
      head = cs ? ['Skupina', 'Připojení', 'Hodiny poslechu', 'Podíl (%)'] : ['Group', 'Sessions', 'Listening hours', 'Share (%)']
      rows = (await breakdown(st.id, req.query.by, from, to, mount, tz)).map(i => [i.key, i.sessions, num(i.listeningHours), num(Math.round(i.share * 10000) / 100)])
    } else if (dataset === 'tracks') {
      head = cs ? ['Čas', 'Interpret', 'Skladba', 'Posluchačů'] : ['Time', 'Artist', 'Title', 'Listeners']
      rows = (await q('select * from tracks where station_id=$1 and time>=$2 and time<$3 order by time limit 200000', [st.id, from, to])).map(r => [time(r.time), r.artist, r.title, r.listeners])
    } else {
      head = cs ? ['Začátek', 'Konec', 'Délka (s)', 'Mount', 'IP', 'Země', 'Přehrávač', 'Přeneseno (bajty)'] : ['Start', 'End', 'Duration (s)', 'Mount', 'IP', 'Country', 'Player', 'Transferred (bytes)']
      rows = (await q('select * from listener_sessions where station_id=$1 and started_at>=$2 and started_at<$3 and ($4::text is null or mount_name=$4) order by started_at limit 200000', [st.id, from, to, mount]))
        .map(r => [time(r.started_at), time(r.ended_at), r.duration, r.mount_name, req.actor.role === 'admin' ? r.ip : maskIp(r.ip), r.country, r.player, r.bytes_out])
    }
    rep.type('text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${st.slug}-${dataset}.csv"`)
    return '\uFEFF' + [head, ...rows].map(r => r.map(cell).join(';')).join('\r\n') + '\r\n'
  })

  // ---- dashboard and history over everything ---------------------------------------------------
  app.get('/dashboard', { config: { perm: 'system:read' } }, () => dashboard())
  app.get('/dashboard/history', { config: { perm: 'system:read' }, schema: { querystring: Range.extend({ step: Step, by: z.enum(['total', 'station', 'instance']).default('total') }) } }, async req => {
    const { from, to } = range(req.query), step = stepOf(req.query.step, from, to), by = req.query.by, tz = (await settings()).timezone
    const col = by === 'total' ? "'total'" : by === 'station' ? "coalesce(station_id::text,'')" : 'instance_id::text'
    const rows = await q(`select k, date_trunc('${step}', bucket, $3) t, avg(l) l, avg(s) s, sum(b)*8.0/(count(*)*60) bps from (select ${col} k, bucket, sum(listeners_sum::float8/samples) l, count(*) filter (where online_samples>0) s, sum(bytes_out) b from samples where bucket>=$1 and bucket<$2 group by 1,2) x group by 1,2 order by 1,2`, [from, to, tz])
    const names = new Map((by === 'total' ? [] : await q(`select id::text, name from ${by === 'station' ? 'stations' : 'instances'}`)).map(r => [r.id, r.name]))
    const series = new Map<string, { time: Date; listeners: number; sources: number; bandwidthOutBps: number }[]>()
    for (const r of rows) (series.get(r.k) ?? series.set(r.k, []).get(r.k)!).push({ time: r.t, listeners: Math.round(r.l * 10) / 10, sources: Math.round(Number(r.s) * 10) / 10, bandwidthOutBps: Math.round(Number(r.bps)) })
    return { series: [...series].map(([key, points]) => ({ key, label: names.get(key) ?? key, points })) }
  })
  app.get('/nodes/:id/history', { config: { perm: 'system:read' }, schema: { params: P, querystring: Range.extend({ step: Step }) } }, async req => {
    const { from, to } = range(req.query), f = (k: string) => `round(avg((data->>'${k}')::float8)::numeric,1)::float8 "${k}"`
    return { points: await q(`select date_trunc('${stepOf(req.query.step, from, to)}', bucket, $4) time, ${['cpuPercent', 'memoryPercent', 'netOutBps', 'netInBps', 'diskPercent'].map(f).join(', ')} from node_samples where node_id=$1 and bucket>=$2 and bucket<$3 group by 1 order by 1`, [req.params.id, from, to, (await settings()).timezone]) }
  })
  app.get('/activity', { config: { perm: 'stations:read' }, schema: { querystring: Paging.extend({ stationId: z.uuid().optional(), type: z.string().max(40).optional() }) } }, async req => {
    const { toActivity } = await import('../live.ts')
    return page(req.query, 'events where ($1::uuid[] is null or station_id=any($1)) and ($2::uuid is null or station_id=$2) and ($3::text is null or type=$3)', 'id desc', [req.actor.stationIds && [...req.actor.stationIds], req.query.stationId ?? null, req.query.type || null], toActivity)
  })
}

export async function dashboard() {
  const { allNodes } = await import('./nodes.ts'), { serverStatus } = await import('../views.ts')
  const [nodes, instances, stations] = await Promise.all([allNodes(), q('select * from instances'), q('select * from stations').then(stationViews)])
  const status = await Promise.all(instances.map(serverStatus)), on = stations.filter(s => s.active)
  const { trackPeak } = await import('../views.ts')
  const listeners = status.reduce((n, s) => n + s.listeners, 0)
  return {
    listeners, listenersPeakToday: trackPeak('total', listeners), stationsOnline: on.filter(s => ['online', 'backup'].includes(s.live.status)).length, stationsTotal: on.length, stationsOnBackup: on.filter(s => s.live.status === 'backup').length,
    bandwidthOutBps: status.reduce((n, s) => n + s.bandwidthOutBps, 0), nodesOnline: nodes.filter(n => n.online).length, nodesTotal: nodes.length, openIncidents: 0, warnings: status.flatMap((s, i) => s.warnings.map(w => ({ ...w, instanceId: instances[i]!.id }))),
    topStations: stations.map(s => ({ stationId: s.id, name: s.name, listeners: s.live.listeners })).sort((a, b) => b.listeners - a.listeners).slice(0, 10),
  }
}
