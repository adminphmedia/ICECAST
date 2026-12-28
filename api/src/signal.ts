import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { q, one, type Row } from './db.ts'
import { aiSettings } from './ai.ts'
import { accessOf, withToken } from './access.ts'
import { happened } from './automation.ts'
import { segments } from './clips.ts'
import { engineSecret, ENGINE_USER, isActive, portOf } from './compile.ts'
import { decrypt } from './crypto.ts'
import { ApiError } from './errors.ts'
import { bus, different, nodeOnline, stationReport } from './live.ts'
import { run } from './routes/nodes.ts'
import { intelligenceOf, plain } from './speech.ts'
import { listenUrl } from './views.ts'

/** Length of one number of a fingerprint: 4096 / 3 samples at 11 025 Hz. Every number describes about 2.6 seconds. */
export const ITEM = 4096 / 3 / 11_025, SPAN = 2.6
export const numbers = (b: Buffer): Uint32Array => { const out = new Uint32Array(b.length >> 2); for (let i = 0; i < out.length; i++) out[i] = b.readUInt32LE(i * 4); return out }
const bits = (x: number) => { x -= x >>> 1 & 0x55555555; x = (x & 0x33333333) + (x >>> 2 & 0x33333333); return Math.imul(x + (x >>> 4) & 0x0f0f0f0f, 0x01010101) >>> 24 }
/** Part of different bits when b starts at the given place of a: 0 = the same sound, about 0.5 = nothing in common. */
export function distance(a: Uint32Array, b: Uint32Array, at: number, step = 1): number {
  let n = 0, sum = 0
  for (let i = Math.max(0, -at); i < b.length && i + at < a.length; i += step) { sum += bits((a[i + at]! ^ b[i]!) >>> 0); n++ }
  return n ? sum / n / 32 : 1
}
/** Silence and steady tones give the same number all the time and would match everything of the kind. */
export const varied = (f: Uint32Array) => new Set(f).size > Math.max(8, f.length / 6)
const percent = (d: number) => Math.max(0, Math.round((1 - 2 * d) * 1000) / 10)

export type Point = { id: string; kind: 'input' | 'output' | 'public' | 'remote' | 'fm' | 'dab' | 'web' | 'other'; name: string; url: string; nodeId: string }
export async function pointsOf(st: Row): Promise<Point[]> {
  const list: Point[] = [], node = st.node_id as string, host = (await one('select public_host from nodes where id=$1', [node]))?.public_host ?? null
  const rep = stationReport(node, st.id), first = await one('select * from instances where node_id=$1 order by created_at, id limit 1', [node])
  const outs = await q('select o.*, i.active from outputs o left join instances i on i.id=o.instance_id where o.station_id=$1 and o.enabled order by o.position, o.id', [st.id]), ice = outs.filter(o => o.data.type === 'icecast' && o.instance_id)
  const src = rep && await one("select * from sources where id=any($1::uuid[]) and data->>'kind'='push'", [Object.values(rep.outputs).map(o => o.source).filter(s => /^[0-9a-f-]{36}$/.test(s))])
  if (src && first) list.push({ id: 'input', kind: 'input', name: src.data.name, nodeId: node, url: `http://${ENGINE_USER}:${engineSecret(first.id)}@127.0.0.1:${portOf(first)}${encodeURI(src.data.mountName)}` })
  for (const o of ice) list.push({ id: o.id, kind: 'output', name: o.data.name, nodeId: node, url: `http://127.0.0.1:${portOf(o)}${encodeURI(o.mount_name)}` })
  if (ice[0] && host && host !== 'localhost') list.push({ id: 'public', kind: 'public', name: ice[0].data.name, nodeId: node, url: withToken(listenUrl(host, portOf(ice[0]), ice[0].mount_name), { ...st, access: accessOf(st) }, new Date(Date.now() + 3600e3)) })
  for (const o of outs) if (o.data.type === 'remote' && o.data.remote?.publicUrl) list.push({ id: o.id, kind: 'remote', name: o.data.name, nodeId: node, url: o.data.remote.publicUrl })
  for (const r of intelligenceOf(st).dna.receivers) list.push({ id: r.id, kind: r.kind, name: r.name, nodeId: r.nodeId ?? node, url: r.url })
  return list
}
export type PointResult = { id: string; kind: Point['kind']; name: string; ok: boolean; error: string | null; silent: boolean; /** Compared with the first output of the station. */ matchPercent: number | null; /** Later than the first output; the input is usually earlier, so it has a minus. */ delayMs: number | null; different: boolean }
/** The recordings end at the same moment, so the shift of the same sound between them is the delay. */
export function compareTo(ref: Uint32Array, f: Uint32Array): { distance: number; delayMs: number } {
  let best = 1, shift = 0
  const least = Math.min(48, Math.floor(Math.min(ref.length, f.length) * 0.6))
  for (let s = least - f.length; s <= ref.length - least; s++) { const d = distance(ref, f, s); if (d < best) { best = d; shift = s } }
  return { distance: best, delayMs: Math.round((ref.length - (shift + f.length)) * ITEM * 1000) }
}
const comparing = new Map<string, Promise<Row>>()
export function measure(st: Row, seconds = 35): Promise<Row> {
  const have = comparing.get(st.id)
  if (have) return have
  const p = (async () => {
    // Right after a change the server may not have said yet what is on air.
    for (let i = 0; i < 10 && !Object.values(stationReport(st.node_id, st.id)?.outputs ?? {}).some(o => o.source); i++) await new Promise(r => setTimeout(r, 500))
    const points = await pointsOf(st), ref = points.find(p => p.kind === 'output')
    if (!ref) throw new ApiError(409, 'nothing_to_compare', 'The station has no output to compare with')
    if (points.length < 2) throw new ApiError(409, 'nothing_to_compare', 'There is only one place to listen at')
    const until = Date.now() + seconds * 1000, by = Map.groupBy(points, p => p.nodeId)
    const got = (await Promise.all([...by].map(([n, l]) => run(n, 'dna.compare', { points: l.map(p => ({ id: p.id, url: p.url })), seconds, until }, seconds * 1000 + 60_000).catch(e => l.map(p => ({ id: p.id, ok: false, error: (e as Error).message })))))).flat() as { id: string; ok: boolean; error: string | null; fp?: string; peakDb?: number }[]
    const fp = (id: string) => { const g = got.find(x => x.id === id); return g?.ok && g.fp ? numbers(Buffer.from(g.fp, 'base64')) : null }, base = fp(ref.id)
    const results: PointResult[] = points.map(p => {
      const g = got.find(x => x.id === p.id), f = fp(p.id), silent = !!g?.ok && (g.peakDb ?? 0) < -50, r = { id: p.id, kind: p.kind, name: p.name, ok: !!g?.ok, error: g?.ok ? null : (g?.error ?? 'No answer').replace(/\/\/[^@/\s]*@/g, '//…@'), silent, matchPercent: null as number | null, delayMs: null as number | null, different: false }
      if (p.id === ref.id) return { ...r, matchPercent: r.ok ? 100 : null, delayMs: r.ok ? 0 : null }
      if (!f || !base || silent || f.length < 40 || base.length < 40 || !varied(base)) return r
      const c = compareTo(base, f)
      return { ...r, matchPercent: percent(c.distance), delayMs: c.distance < 0.38 ? c.delayMs : null, different: c.distance >= 0.38 }
    })
    const other = results.filter(r => r.different).map(r => r.name), ok = !other.length && results.every(r => r.ok)
    const before = await one('select results from dna_runs where station_id=$1 order by time desc limit 1', [st.id]), row = (await one('insert into dna_runs(station_id,ok,results) values ($1,$2,$3) returning *', [st.id, ok, JSON.stringify(results)]))!
    // One comparison can fall exactly on a change of the source. Only the second one in a row is an alarm.
    const twice = results.filter(r => r.different && (before?.results as PointResult[] | undefined)?.some(b => b.id === r.id && b.different)).map(r => r.name)
    if (twice.length) { if (!different.has(st.id)) await happened({ event: 'different-content', at: new Date(), stationId: st.id }); different.set(st.id, { since: different.get(st.id)?.since ?? Date.now(), places: twice }) } else different.delete(st.id)
    bus.emit('dna', st.id)
    return row
  })().finally(() => comparing.delete(st.id))
  comparing.set(st.id, p)
  return p
}
export async function tendDna(): Promise<void> {
  const on = new Set<string>()
  for (const st of await q("select s.*, (select max(time) from dna_runs d where d.station_id=s.id) last from stations s where intelligence->'dna'->>'enabled'='true'")) {
    if (!isActive(st) || !nodeOnline(st.node_id)) continue
    on.add(st.id)
    if (st.last && Date.now() - st.last.getTime() < intelligenceOf(st).dna.everyMinutes * 60e3) continue
    await measure(st).catch(() => {})
  }
  for (const id of different.keys()) if (!on.has(id)) different.delete(id)
}

// ---- known sounds in the recording ---------------------------------------------------------------------------------
const LEAD = 60
type Hit = { pattern: Row; at: number; seconds: number; match: number }
/** Which known sounds are in the period. Songs are found by numbers they share, short jingles are tried at every place. */
export function search(hay: Uint32Array, patterns: { row: Row; fp: Uint32Array }[]): Hit[] {
  const hits: Hit[] = [], where = new Map<number, number[]>()
  for (let i = 0; i < hay.length; i++) { const l = where.get(hay[i]!); if (!l) where.set(hay[i]!, [i]); else if (l.length < 40) l.push(i) }
  for (const { row, fp } of patterns) {
    if (fp.length < 8) continue
    const near: [number, number][] = [], song = fp.length > 480
    if (song) {
      const votes = new Map<number, number>()
      for (let i = 0; i < fp.length; i += 2) for (const p of where.get(fp[i]!) ?? []) votes.set(p - i, (votes.get(p - i) ?? 0) + 1)
      for (const [o, n] of [...votes].filter(([, n]) => n >= 5).sort((a, b) => b[1] - a[1]).slice(0, 5)) near.push([o, n])
    } else for (let o = 0; o + fp.length <= hay.length; o++) if (distance(hay, fp, o, 4) < 0.34) near.push([o, 0])
    const found: Hit[] = []
    for (const [o] of near) {
      // A song may be cut or mixed at its ends: the middle decides.
      const f = song ? fp.subarray(Math.floor(fp.length * 0.1), Math.floor(fp.length * 0.8)) : fp, at = song ? o + Math.floor(fp.length * 0.1) : o
      const inside = Math.min(hay.length, at + f.length) - Math.max(0, at)
      if (inside < (song ? 80 : fp.length)) continue
      const d = distance(hay, f, at)
      if (d < (song ? 0.3 : 0.22)) found.push({ pattern: row, at: o, seconds: fp.length * ITEM + SPAN, match: percent(d) })
    }
    for (const h of found.sort((a, b) => b.match - a.match)) if (!hits.some(x => x.pattern === row && Math.abs(x.at - h.at) < Math.max(8, fp.length / 2))) hits.push(h)
  }
  return hits.sort((a, b) => a.at - b.at)
}
const loaded = async (stationId: string) => (await q('select * from patterns where fp is not null and (station_id=$1 or station_id is null)', [stationId])).map(row => ({ row, fp: numbers(row.fp) })).filter(p => varied(p.fp))
const pause = () => new Promise<void>(r => setImmediate(r))

/** The recorded period as numbers, with a minute before it, so that nothing is lost on the border of two files. */
async function printSegment(a: Row): Promise<void> {
  const from = new Date(a.started_at.getTime() - LEAD * 1000), parts = (await segments(a.station_id, a.point, from, a.ended_at)).filter(s => s.node_id === a.node_id && s.started_at <= a.started_at), before = parts.length > 1 && a.started_at - parts.at(-2)!.ended_at < 1500, start = before ? new Date(Math.max(from.getTime(), parts[0]!.started_at.getTime())) : a.started_at as Date
  const r = await run(a.node_id, 'dna.print', { segments: (before ? parts : [a]).map(s => ({ path: s.path, startedAt: s.started_at, endedAt: s.ended_at, codec: s.codec })), from: start, to: a.ended_at, sound: true }, 600_000), fp = Buffer.from(r.fp, 'base64')
  await q('insert into prints values ($1,$2,$3,$4,$5,$6,$7) on conflict (segment_id) do nothing', [a.id, a.station_id, start, r.seconds, fp, r.floorDb ?? null, r.crestDb ?? null])
  await store(a.station_id, start, numbers(fp), await loaded(a.station_id))
}
async function store(stationId: string, start: Date, hay: Uint32Array, patterns: { row: Row; fp: Uint32Array }[]): Promise<void> {
  for (const h of search(hay, patterns)) {
    const time = new Date(start.getTime() + h.at * ITEM * 1000)
    // The minute shared by two files is seen twice, and songs reach over the border.
    if (await one("select 1 from pattern_hits where pattern_id=$1 and station_id=$2 and time between $3::timestamptz-interval '20 seconds' and $3::timestamptz+interval '20 seconds'", [h.pattern.id, stationId, time])) continue
    await q('insert into pattern_hits(pattern_id,station_id,time,seconds,match) values ($1,$2,$3,$4,$5) on conflict do nothing', [h.pattern.id, stationId, time, h.seconds, h.match])
  }
}
export async function printPattern(p: Row, node: string): Promise<void> {
  try {
    const m = await one('select * from media_files where id=$1', [p.file_id]), r = await run(node, 'dna.print', { fileId: m!.id, sha256: m!.sha256, ext: `.${m!.name.split('.').pop()!.toLowerCase()}` }, 180_000), fp = Buffer.from(r.fp, 'base64')
    const why = r.seconds < 4 ? 'The sound is too short, at least 4 seconds are needed' : !varied(numbers(fp)) ? 'The sound is too steady to be recognised (silence or one tone)' : null
    await q('update patterns set fp=$2, seconds=$3, error=$4 where id=$1', [p.id, why ? null : fp, r.seconds, why])
  } catch (e) { await q('update patterns set error=$2 where id=$1', [p.id, (e as Error).message.slice(0, 300)]) }
}
let turn = 0
export async function tendPrints(): Promise<void> {
  const st = (await q("select * from stations where intelligence->>'prints'='true' order by id")).filter(isActive), online = st.filter(s => nodeOnline(s.node_id))
  if (!online.length) return
  // Songs of the library and spots are known sounds by themselves.
  await q("insert into patterns(station_id,kind,name,file_id) select m.station_id, case m.kind when 'spot' then 'spot' else 'song' end, m.name, m.id from media_files m where (m.station_id=any($1) and m.kind='music' or m.kind='spot') and not exists (select 1 from patterns p where p.file_id=m.id) limit 200 on conflict do nothing", [online.map(s => s.id)])
  for (const p of await q('select * from patterns where fp is null and error is null and file_id is not null order by created_at limit 5')) await printPattern(p, (online.find(s => s.id === p.station_id) ?? online[0]!).node_id)
  for (let i = 0; i < online.length; i++) {
    const s = online[(turn + i) % online.length]!, point = (await one("select point from archive_segments where station_id=$1 and started_at>now()-interval '1 day' order by point desc limit 1", [s.id]))?.point
    for (const a of point ? await q("select * from archive_segments a where station_id=$1 and point=$2 and started_at>now()-interval '1 day' and not exists (select 1 from prints p where p.segment_id=a.id) order by started_at desc limit 3", [s.id, point]) : []) if (nodeOnline(a.node_id)) await printSegment(a).catch(() => q('insert into prints values ($1,$2,$3,0,$4) on conflict do nothing', [a.id, a.station_id, a.started_at, Buffer.alloc(0)]))
  }
  turn++
}
/** Looks for a new pattern in what has already been recorded. */
export async function searchBack(p: Row, days: number): Promise<number> {
  const before = (await one('select count(*)::int n from pattern_hits where pattern_id=$1', [p.id]))!.n, only = [{ row: p, fp: numbers(p.fp) }]
  for (const s of await q('select segment_id, station_id, from_at from prints where from_at>now()-make_interval(days=>$1) and ($2::uuid is null or station_id=$2) order by from_at', [days, p.station_id])) {
    const x = await one('select fp from prints where segment_id=$1', [s.segment_id])
    if (x) await store(s.station_id, s.from_at, numbers(x.fp), only)
    await pause()
  }
  return (await one('select count(*)::int n from pattern_hits where pattern_id=$1', [p.id]))!.n - before
}
/** Where else the same sound was on air. */
export async function findSound(st: Row, point: string, from: Date, to: Date, stations: string[], days: number): Promise<{ stationId: string; time: Date; matchPercent: number }[]> {
  const parts = await segments(st.id, point, from, to), node = parts[0]?.node_id
  if (!node) throw new ApiError(409, 'no_recording', 'Nothing was recorded in this period')
  const r = await run(node, 'dna.print', { segments: parts.filter(s => s.node_id === node).map(s => ({ path: s.path, startedAt: s.started_at, endedAt: s.ended_at, codec: s.codec })), from, to }, 120_000), fp = numbers(Buffer.from(r.fp, 'base64'))
  if (fp.length < 12 || !varied(fp)) throw new ApiError(400, 'too_steady', 'The sound is too short or too steady to be found')
  const out: { stationId: string; time: Date; matchPercent: number }[] = []
  for (const s of await q('select segment_id, station_id, from_at from prints where station_id=any($1) and from_at>now()-make_interval(days=>$2) order by from_at desc', [stations, days])) {
    const x = await one('select fp from prints where segment_id=$1', [s.segment_id])
    for (const h of x ? search(numbers(x.fp), [{ row: { id: randomUUID() }, fp }]) : []) { const time = new Date(s.from_at.getTime() + h.at * ITEM * 1000); if (!out.some(o => o.stationId === s.station_id && Math.abs(o.time.getTime() - time.getTime()) < 5000)) out.push({ stationId: s.station_id, time, matchPercent: h.match }) }
    if (out.length >= 500) break
    await pause()
  }
  return out.sort((a, b) => b.time.getTime() - a.time.getTime())
}

// ---- which song is it ----------------------------------------------------------------------------------------------
const Found = z.object({ status: z.string(), error: z.looseObject({ message: z.string() }).optional(), results: z.array(z.looseObject({ score: z.number(), recordings: z.array(z.looseObject({ id: z.string(), title: z.string().optional(), artists: z.array(z.looseObject({ name: z.string() })).optional(), releasegroups: z.array(z.looseObject({ title: z.string().optional() })).optional() })).optional() })).default([]) })
export const ACOUSTID = process.env.ORCA_ACOUSTID_URL ?? 'https://api.acoustid.org/v2/lookup'
export async function identify(node: string, m: Row) {
  const s = (await aiSettings()).acoustid
  if (!s.enabled || !s.keyEnc) throw new ApiError(409, 'ai_not_configured', 'The AcoustID service is not set up')
  const r = await run(node, 'dna.acoustid', { fileId: m.id, sha256: m.sha256, ext: `.${m.name.split('.').pop()!.toLowerCase()}` }, 120_000), seconds = Math.round(m.meta?.seconds ?? 0)
  if (!seconds) throw new ApiError(409, 'no_length', 'The length of the song is not known yet')
  const res = await fetch(ACOUSTID, { method: 'POST', body: new URLSearchParams({ client: decrypt(s.keyEnc), format: 'json', duration: String(seconds), fingerprint: r.fingerprint, meta: 'recordings releasegroups compress' }), signal: AbortSignal.timeout(20_000) }).catch(() => null), d = Found.safeParse(await res?.json().catch(() => null))
  if (!d.success || d.data.status !== 'ok') throw new ApiError(502, 'acoustid_failed', d.success ? d.data.error?.message ?? 'AcoustID refused the question' : 'AcoustID does not answer')
  const items = d.data.results.flatMap(x => (x.recordings ?? []).filter(y => y.title).map(y => ({ score: Math.round(x.score * 100), artist: y.artists?.map(a => a.name).join(', ') ?? null, title: y.title!, album: y.releasegroups?.find(g => g.title)?.title ?? null, musicbrainzId: y.id }))).sort((a, b) => b.score - a.score).slice(0, 10)
  return { items, differs: items.length > 0 && !!m.meta?.title && !items.some(i => sameSong(i, { artist: m.meta.artist ?? null, title: m.meta.title })) }
}
const core = (s: string | null | undefined) => plain(s ?? '').replace(/\(.*?\)|\[.*?\]|\b(feat|ft|featuring)\b.*$/g, '').replace(/[^\p{L}\p{N}]+/gu, '')
export function sameSong(a: { artist?: string | null; title: string }, b: { artist?: string | null; title: string }): boolean {
  const near = (x: string, y: string) => !x || !y || x.includes(y) || y.includes(x)
  const [x, y] = [core(a.title), core(b.title)]
  // Some stations send "Artist - Title" in one field.
  return !!x && !!y && (near(x, y) && near(core(a.artist), core(b.artist)) || y.includes(x) && y.includes(core(a.artist)) || x.includes(y) && x.includes(core(b.artist)))
}
