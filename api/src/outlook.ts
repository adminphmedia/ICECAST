import { q, type Row } from './db.ts'
import { nodeOnline, nodeReport } from './live.ts'
import { capacity } from './operations.ts'

const HOUR = 3600e3, WEEK = 168
const median = (l: number[]) => { const s = [...l].sort((a, b) => a - b); return s.length ? (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2 : 0 }
const round = (n: number) => Math.round(n * 10) / 10
/** Average listeners of whole hours, numbered from 1970. Hours without measuring are missing. */
export async function hours(stationId: string, weeks: number): Promise<Map<number, number>> {
  const r = await q("select date_trunc('hour',bucket) h, sum(l)/count(*) n from (select bucket, sum(listeners_sum::float8/greatest(samples,1)) l from samples where station_id=$1 and bucket>=date_trunc('hour',now())-make_interval(weeks=>$2) and bucket<date_trunc('hour',now()) group by 1) x group by 1", [stationId, weeks])
  return new Map(r.map(x => [x.h.getTime() / HOUR, x.n as number]))
}
/** Hours that differ from the same hour of past weeks more than is usual for them. */
export async function unusual(stationId: string, back = 48) {
  const h = await hours(stationId, 10), now = Math.floor(Date.now() / HOUR), out = []
  for (let i = now - back; i < now; i++) {
    const x = h.get(i), past = Array.from({ length: 8 }, (_, w) => h.get(i - (w + 1) * WEEK)).filter(v => v !== undefined)
    if (x === undefined || past.length < 3) continue
    const m = median(past), usual = median(past.map(v => Math.abs(v - m))) * 1.48, d = x - m
    if (Math.abs(d) > Math.max(5, m * 0.3, 3 * usual)) out.push({ time: new Date(i * HOUR), listeners: round(x), usual: round(m), changePercent: m ? Math.round(d / m * 100) : null, direction: d > 0 ? 'up' as const : 'down' as const })
  }
  return out
}
export type Warning = { kind: 'disk-full' | 'bandwidth-full' | 'reconnects' | 'temperature' | 'noise' | 'distortion' | 'audience' | 'player'; severity: 'info' | 'warning'; stationId: string | null; nodeId: string | null; name: string; at: Date | null; value: number | null; usual: number | null; /** Worked out from few or indirect data. */ estimate: boolean }
/** What is not broken yet, but goes the wrong way. */
export async function warnings(only: Set<string> | null): Promise<Warning[]> {
  const out: Warning[] = [], add = (w: Partial<Warning> & Pick<Warning, 'kind' | 'name'>) => out.push({ severity: 'warning', stationId: null, nodeId: null, at: null, value: null, usual: null, estimate: true, ...w }), soon = (d: Date | null) => d && d.getTime() - Date.now() < 30 * 86400e3
  if (!only) {
    for (const n of (await capacity()).nodes) { if (soon(n.diskFullAt)) add({ kind: 'disk-full', nodeId: n.nodeId, name: n.name, at: n.diskFullAt, value: n.diskPercent }); if (soon(n.bandwidthFullAt)) add({ kind: 'bandwidth-full', nodeId: n.nodeId, name: n.name, at: n.bandwidthFullAt }) }
    for (const n of await q('select id, name from nodes')) if (nodeOnline(n.id)) for (const t of nodeReport(n.id)?.host.temperatures ?? []) if (t.celsius >= 80) add({ kind: 'temperature', nodeId: n.id, name: `${n.name}: ${t.name}`, value: t.celsius, estimate: false })
  }
  const st: Row[] = await q('select id, name from stations where active and ($1::uuid[] is null or id=any($1)) order by lower(name)', [only ? [...only] : null]), ids = st.map(s => s.id)
  for (const r of await q("select s.station_id, s.data->>'name' source, t.name, count(*) filter (where c.connected_at>now()-interval '1 day')::int today, count(*) filter (where c.connected_at<=now()-interval '1 day')::float8/13 usual, min(c.connected_at) since from source_connections c join sources s on s.id=c.source_id join stations t on t.id=s.station_id where c.connected_at>now()-interval '14 days' and s.station_id=any($1) group by 1,2,3", [ids]))
    if (r.today >= 5 && r.today > r.usual * 3 && r.since < new Date(Date.now() - 3 * 86400e3)) add({ kind: 'reconnects', stationId: r.station_id, name: `${r.name}: ${r.source}`, value: r.today, usual: round(r.usual), estimate: false })
  // The quietest moments and the height of peaks belong to a station like a signature.
  for (const r of await q("select station_id, percentile_cont(0.5) within group (order by floor_db) filter (where from_at>now()-interval '6 hours') f1, percentile_cont(0.5) within group (order by floor_db) filter (where from_at<=now()-interval '6 hours') f0, percentile_cont(0.5) within group (order by crest_db) filter (where from_at>now()-interval '6 hours') c1, percentile_cont(0.5) within group (order by crest_db) filter (where from_at<=now()-interval '6 hours') c0, count(*) filter (where from_at<=now()-interval '6 hours') n from prints where from_at>now()-interval '14 days' and floor_db is not null and station_id=any($1) group by 1", [ids])) {
    const name = st.find(s => s.id === r.station_id)!.name as string
    if (r.n < 100) continue
    if (r.f1 !== null && r.f1 - r.f0 > 10) add({ kind: 'noise', stationId: r.station_id, name, value: round(r.f1), usual: round(r.f0) })
    if (r.c1 !== null && r.c0 - r.c1 > 3) add({ kind: 'distortion', stationId: r.station_id, name, value: round(r.c1), usual: round(r.c0) })
  }
  for (const s of st) { const u = (await unusual(s.id, 3)).at(-1); if (u?.direction === 'down') add({ kind: 'audience', severity: 'info', stationId: s.id, name: s.name, at: u.time, value: u.listeners, usual: u.usual }) }
  return out
}
/** What kind of music a station plays. Year and genre come from the library, or from the playout program. */
export async function repertoire(stationId: string, from: Date, to: Date) {
  const rows = await q("select lower(coalesce(t.artist,'')||'|'||t.title) k, count(*)::int n, max(m.meta->>'genre') genre, max((m.meta->>'year')::int) y from tracks t left join media_files m on m.id=t.file_id where t.station_id=$1 and t.time>=$2 and t.time<$3 group by 1", [stationId, from, to]), plays = rows.reduce((n, r) => n + r.n, 0)
  const by = (f: (r: Row) => string | number | null) => [...Map.groupBy(rows, f)].map(([key, l]) => ({ key: key === null ? null : String(key), plays: l.reduce((n, r) => n + r.n, 0), songs: l.length })).sort((a, b) => b.plays - a.plays), years = rows.filter(r => r.y).flatMap(r => Array<number>(Math.min(r.n, 1000)).fill(r.y))
  return { plays, songs: rows.length, genres: by(r => r.genre?.split(/[;,/]/)[0].trim() || null).slice(0, 50), decades: by(r => r.y ? Math.floor(r.y / 10) * 10 : null).sort((a, b) => (a.key ?? '~') < (b.key ?? '~') ? -1 : 1), medianYear: years.length ? Math.round(median(years)) : null, knownYearPercent: plays ? Math.round(years.length / plays * 100) : null, keys: rows.map(r => ({ k: r.k as string, n: r.n as number })) }
}
/** Songs that two stations share, measured on their plays. */
export function overlap(a: { k: string; n: number }[], b: { k: string; n: number }[]) {
  const y = new Map(b.map(x => [x.k, x.n])), all = (l: { n: number }[]) => l.reduce((n, x) => n + x.n, 0), both = a.filter(x => y.has(x.k))
  return { songs: both.length, playsPercent: all(a) ? Math.round(all(both) / all(a) * 1000) / 10 : 0, otherPlaysPercent: all(b) ? Math.round(both.reduce((n, x) => n + y.get(x.k)!, 0) / all(b) * 1000) / 10 : 0, common: both.sort((p, q) => q.n + y.get(q.k)! - p.n - y.get(p.k)!).slice(0, 50).map(x => ({ song: x.k.replace('|', ' – ').replace(/^ – /, ''), plays: x.n, otherPlays: y.get(x.k)! })) }
}
