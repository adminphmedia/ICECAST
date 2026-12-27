import { q, one } from './db.ts'
import { geoAvailable } from './geo.ts'

/** Listening of one or more stations, per minute, all outputs together. */
const LOAD = "(select station_id, bucket, sum(listeners_sum::float8/samples) l from samples where station_id=any($1) and bucket>=$2 and bucket<$3 group by 1,2) m"
const S = 'listener_sessions where station_id=any($1) and started_at<$3 and ended_at>$2 and not bot'
const r1 = (n: number | null | undefined) => Math.round((Number(n) || 0) * 10) / 10

export async function summary(ids: string[], from: Date, to: Date) {
  const [l, s, b, hours] = await Promise.all([
    one(`select avg(t) a, max(t) mx, sum(t)/60 h from (select bucket, sum(l) t from ${LOAD} group by 1) x`, [ids, from, to]), one(`select count(*) n, count(distinct listener_hash) u, avg(duration) d, percentile_cont(0.5) within group (order by duration) md, sum(bytes_out)::bigint by, count(*) filter (where duration<60) short from ${S}`, [ids, from, to]),
    one('select count(*) n from listener_sessions where station_id=any($1) and started_at<$3 and ended_at>$2 and bot', [ids, from, to]), one(`select bucket from (select bucket, sum(l) t from ${LOAD} group by 1) x order by t desc, bucket limit 1`, [ids, from, to]),
  ])
  return { listeningHours: r1(l!.h), averageListeners: r1(l!.a), peak: Math.round(l!.mx ?? 0), peakAt: hours?.bucket ?? null, sessions: s!.n as number, uniqueListeners: s!.u as number, averageSessionSeconds: Math.round(s!.d ?? 0), medianSessionSeconds: Math.round(s!.md ?? 0), bytesOut: Number(s!.by ?? 0), shortSessions: s!.short as number, excludedBots: b!.n as number }
}
export const GROUPS = { devices: "coalesce(device,'unknown')", os: "coalesce(os,'unknown')", apps: "coalesce(player,'unknown')", countries: "coalesce(country,'??')", regions: "coalesce(region,'?')", cities: "coalesce(city,'?')" } as const
export async function group(ids: string[], by: keyof typeof GROUPS, from: Date, to: Date) {
  const rows = await q(`select ${GROUPS[by]} k, count(*) n, sum(duration)/3600.0 h, count(distinct listener_hash) u from ${S} group by 1 order by h desc limit 300`, [ids, from, to]), total = rows.reduce((n, r) => n + Number(r.h), 0)
  // Places come from the address, so they are only an estimate.
  return { items: rows.map(r => ({ key: r.k as string, value: r1(r.h), sessions: r.n as number, listeners: r.u as number, share: total ? Math.round(Number(r.h) / total * 1e4) / 1e4 : 0 })), estimated: ['regions', 'cities'].includes(by), available: ['countries', 'regions', 'cities'].includes(by) ? geoAvailable() : true }
}
/** How many of those who came are still listening after so many minutes. */
export async function retention(ids: string[], from: Date, to: Date) {
  const at = [0, 1, 2, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240], r = await one(`select count(*) n, ${at.map((m, i) => `count(*) filter (where duration>=${m * 60}) a${i}`).join(', ')} from ${S}`, [ids, from, to])
  return { sessions: r!.n as number, points: at.map((m, i) => ({ minutes: m, share: r!.n ? Math.round(r![`a${i}`] / r!.n * 1e4) / 1e4 : 0 })) }
}
/** New = nobody with this address and player in the days before. Known only as long as the connections are kept. */
export async function newReturning(ids: string[], from: Date, to: Date) {
  const r = await one(`select count(*) n, count(*) filter (where exists (select 1 from listener_sessions o where o.station_id=any($1) and o.listener_hash=x.h and o.started_at<$2)) back, count(*) filter (where c>1) again from (select listener_hash h, count(*) c from ${S} group by 1) x`, [ids, from, to]), first = await one('select min(started_at) t from listener_sessions where station_id=any($1)', [ids])
  return { listeners: r!.n as number, returning: r!.back as number, new: r!.n - r!.back, repeated: r!.again as number, historyFrom: first?.t ?? null, reliable: !!first?.t && first.t < new Date(from.getTime() - 14 * 86400e3) }
}
/** Weekday × hour, the average number of listeners. */
export async function heatmap(ids: string[], from: Date, to: Date, tz: string) {
  return (await q(`select extract(isodow from b)::int d, extract(hour from b)::int h, avg(t) a from (select bucket at time zone $4 b, sum(l) t from ${LOAD} group by 1) x group by 1,2 order by 1,2`, [ids, from, to, tz])).map(r => ({ weekday: r.d as number, hour: r.h as number, value: r1(r.a) }))
}
export async function flow(ids: string[], from: Date, to: Date, step: string, tz: string) {
  return (await q(`select t, sum(a) a, sum(b) b from (select date_trunc('${step}', started_at, $4) t, count(*) a, 0 b from listener_sessions where station_id=any($1) and started_at>=$2 and started_at<$3 and not bot group by 1 union all select date_trunc('${step}', ended_at, $4), 0, count(*) from listener_sessions where station_id=any($1) and ended_at>=$2 and ended_at<$3 and not bot group by 1) x group by 1 order by 1`, [ids, from, to, tz])).map(r => ({ time: r.t, arrived: Number(r.a), left: Number(r.b) }))
}
export async function programmes(ids: string[], from: Date, to: Date) {
  return (await q(`select t.station_id s, t.programme p, count(distinct date_trunc('day', t.time)) d, avg(m.l) a, max(m.l) mx from (select *, coalesce(lead(time) over (partition by station_id order by time), time+interval '4 minutes') e from tracks where station_id=any($1) and time>=$2 and time<$3) t join ${LOAD} on m.station_id=t.station_id and m.bucket>=date_trunc('minute',t.time) and m.bucket<t.e where t.programme is not null group by 1,2 order by 4 desc`, [ids, from, to])).map(r => ({ stationId: r.s as string, programme: r.p as string, days: r.d as number, averageListeners: r1(r.a), peak: Math.round(r.mx) }))
}
/** The usual value of the same hour of the week, newer weeks weigh more. */
export async function forecast(ids: string[], days: number, tz: string) {
  const now = new Date(), rows = await q(`select extract(isodow from b)::int d, extract(hour from b)::int h, wk, avg(t) a from (select bucket at time zone $4 b, floor(extract(epoch from ($3::timestamptz-bucket))/604800)::int wk, sum(l) t from ${LOAD} group by 1,2) x group by 1,2,3`, [ids, new Date(now.getTime() - 56 * 86400e3), now, tz])
  const known = new Map<string, { v: number; w: number }[]>()
  for (const r of rows) { const k = `${r.d}-${r.h}`; (known.get(k) ?? known.set(k, []).get(k)!).push({ v: r.a, w: 0.75 ** r.wk }) }
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', hourCycle: 'h23' }), start = Math.ceil(now.getTime() / 3600e3) * 3600e3, weeks = new Set(rows.map(r => r.wk)).size
  return {
    weeks, reliable: weeks >= 3, points: Array.from({ length: days * 24 }, (_, i) => {
      const t = new Date(start + i * 3600e3), p = Object.fromEntries(f.formatToParts(t).map(x => [x.type, x.value])), v = known.get(`${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday!) + 1}-${Number(p.hour)}`)
      if (!v) return { time: t, value: null, low: null, high: null }
      const w = v.reduce((n, x) => n + x.w, 0), avg = v.reduce((n, x) => n + x.v * x.w, 0) / w, dev = Math.sqrt(v.reduce((n, x) => n + x.w * (x.v - avg) ** 2, 0) / w)
      return { time: t, value: r1(avg), low: r1(Math.max(0, avg - 1.3 * dev)), high: r1(avg + 1.3 * dev) }
    }),
  }
}

// ---- music ------------------------------------------------------------------------------------------------
const T = "tracks where station_id=any($1) and time>=$2 and time<$3"
export async function songs(ids: string[], from: Date, to: Date, by: 'tracks' | 'artists') {
  const cols = by === 'tracks' ? 'lower(artist), lower(title)' : 'lower(artist)'
  return (await q(`select min(artist) a, ${by === 'tracks' ? 'min(title)' : 'null'} t, count(*) n, avg(listeners) l, min(time) f, max(time) z, count(distinct lower(title)) ts from ${T} ${by === 'artists' ? "and artist is not null" : ''} group by ${cols} order by n desc, 1 limit 1000`, [ids, from, to]))
    .map(r => ({ artist: r.a as string | null, title: r.t as string | null, plays: r.n as number, titles: r.ts as number, averageListeners: r.l === null ? null : r1(r.l), firstAt: r.f, lastAt: r.z }))
}
export async function rotation(ids: string[], from: Date, to: Date) {
  const [g, r, h] = await Promise.all([
    one(`select count(*) n, count(distinct (lower(artist),lower(title))) t, count(distinct lower(artist)) a from ${T}`, [ids, from, to]),
    q(`select a, t, count(*) n, min(gap) mn, avg(gap) av from (select min(artist) over w a, title t, lower(artist) la, lower(title) lt, extract(epoch from time-lag(time) over w)/3600 gap from ${T} window w as (partition by station_id, lower(artist), lower(title) order by time)) x where gap is not null group by la, lt, a, t order by mn limit 100`, [ids, from, to]),
    q(`select extract(hour from time)::int h, count(*) n, count(distinct lower(artist)) a from ${T} group by 1 order by 1`, [ids, from, to]),
  ])
  return { plays: g!.n as number, titles: g!.t as number, artists: g!.a as number, playsPerTitle: g!.t ? r1(g!.n / g!.t) : 0, shortestRepeats: r.map(x => ({ artist: x.a, title: x.t, plays: x.n + 1, shortestHours: r1(x.mn), averageHours: r1(x.av) })), hours: h.map(x => ({ hour: x.h, plays: x.n, artists: x.a })) }
}
/**
 * Do people leave when a song plays? The change over the song is compared with the usual change at the same hour.
 * With few plays or few listeners the numbers say nothing, and the answer admits it.
 */
export async function impact(ids: string[], from: Date, to: Date) {
  const rows = await q(`with m as (select station_id, bucket, l from ${LOAD}), t as (select station_id, artist, title, time, least(coalesce(lead(time) over (partition by station_id order by time), time+interval '4 minutes'), time+interval '10 minutes') e from tracks where station_id=any($1) and time>=$2 and time<$3),
    c as (select t.*, a.l l0, b.l l1, extract(hour from t.time) h from t join m a on a.station_id=t.station_id and a.bucket=date_trunc('minute',t.time) join m b on b.station_id=t.station_id and b.bucket=date_trunc('minute',t.e) where a.l>0),
    u as (select station_id, h, avg((l1-l0)/l0) x from c group by 1,2)
    select min(artist) artist, min(title) title, count(*) n, avg((l1-l0)/l0) d, avg(u.x) x, avg(l0) l, stddev_samp((l1-l0)/l0-u.x) sd from c join u using (station_id, h) group by lower(artist), lower(title) order by n desc limit 1000`, [ids, from, to])
  return rows.map(r => { const n = r.n as number, change = r.d - r.x, se = n > 1 ? r.sd / Math.sqrt(n) : Infinity; return { artist: r.artist as string | null, title: r.title as string, plays: n, listenerChange: Math.round(r.d * 1e4) / 1e4, expectedChange: Math.round(r.x * 1e4) / 1e4, difference: Math.round(change * 1e4) / 1e4, averageListeners: r1(r.l), samples: n, reliable: n >= 8 && r.l >= 10 && Math.abs(change) > 2 * se } }).sort((a, b) => Number(b.reliable) - Number(a.reliable) || a.difference - b.difference)
}
/** Every song on air with what collecting societies need. The playout log and the library know more than the title in the stream. */
export async function playLog(ids: string[], from: Date, to: Date) {
  const log = await q("select station_id, started_at t, artist, title, album, isrc, composer, lyricist, publisher, label, duration_ms, played_ms from as_run where station_id=any($1) and started_at>=$2 and started_at<$3 and kind='song'", [ids, from, to]), covered = new Set(log.map(l => `${l.station_id}|${l.t.toISOString().slice(0, 13)}`))
  const rows = await q(`select t.station_id, t.time t, t.artist, t.title, f.meta, extract(epoch from coalesce(lead(t.time) over (partition by t.station_id order by t.time), t.time)-t.time) gap from tracks t left join media_files f on f.id=t.file_id where t.station_id=any($1) and t.time>=$2 and t.time<$3 order by t.time`, [ids, from, to])
  // Hours described by the playout program are taken from its log only, so that nothing is counted twice.
  return [...log.map(l => ({ stationId: l.station_id as string, time: l.t as Date, artist: l.artist, title: l.title, album: l.album, isrc: l.isrc, composer: l.composer, lyricist: l.lyricist, publisher: l.publisher ?? l.label, seconds: Math.round((l.played_ms ?? l.duration_ms ?? 0) / 1000) || null, source: 'playout' as const })),
    ...rows.filter(r => !covered.has(`${r.station_id}|${r.t.toISOString().slice(0, 13)}`)).map(r => { const m = r.meta ?? {}; return { stationId: r.station_id as string, time: r.t as Date, artist: r.artist, title: r.title, album: m.album ?? null, isrc: m.isrc ?? null, composer: m.composer ?? null, lyricist: null, publisher: m.publisher ?? null, seconds: r.gap > 0 && r.gap < 900 ? Math.round(m.seconds ? Math.min(m.seconds, r.gap) : r.gap) : m.seconds ? Math.round(m.seconds) : null, source: r.meta ? 'library' as const : 'stream' as const } })]
    .sort((a, b) => a.time.getTime() - b.time.getTime())
}
export type Played = Awaited<ReturnType<typeof playLog>>[number]
export const missingOf = (p: Played, type: 'osa' | 'intergram') => [...(!p.artist ? ['artist'] : []), ...(!p.title ? ['title'] : []), ...(!p.seconds ? ['seconds'] : []), ...(type === 'osa' ? (!p.composer ? ['composer'] : []) : !p.isrc && !p.publisher ? ['isrc'] : [])]
/** One row for each song: number of plays and total time, as the reports of the societies are made. */
export function societyRows(log: Played[]) {
  const by = Map.groupBy(log, p => `${(p.artist ?? '').toLowerCase()}|${(p.title ?? '').toLowerCase()}`)
  return [...by.values()].map(l => { const best = [...l].sort((a, b) => Number(!!b.composer) + Number(!!b.isrc) - Number(!!a.composer) - Number(!!a.isrc))[0]!; return { ...best, plays: l.length, totalSeconds: l.reduce((n, p) => n + (p.seconds ?? 0), 0), seconds: best.seconds } }).sort((a, b) => b.plays - a.plays)
}
