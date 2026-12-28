import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { q, one, type Row } from './db.ts'
import { type AdPick, chooseAd, spotView } from './ads.ts'
import { bus, command, nodeOnline, waitCommand } from './live.ts'
import { env } from './env.ts'
import { spliceInsert } from './scte35.ts'
import { listenUrl } from './views.ts'
import { zoneOf } from './routes/programme.ts'

/** Advertising inserted for every listener of HLS, in place of the breaks in the broadcast. */
export const Insertion = z.object({
  enabled: z.boolean().default(false), rightsConfirmed: z.boolean().default(false), maxBreakSeconds: z.number().int().min(10).max(900).default(240),
  fromPlayout: z.boolean().default(true), fromCampaigns: z.boolean().default(true), titlePatterns: z.array(z.string().trim().min(2).max(100)).max(20).default([]), titleSeconds: z.number().int().min(10).max(900).default(120),
  scteIn: z.boolean().default(false), scteDelaySeconds: z.number().min(0).max(60).default(3), scteOut: z.boolean().default(false),
})
export type InsertionSettings = z.infer<typeof Insertion>
export const insertionOf = (st: Row): InsertionSettings => Insertion.parse(st.insertion ?? {})
export type BreakSource = 'button' | 'api' | 'playout' | 'campaign' | 'title' | 'scte35'
type Break = { id: string; number: number; stationId: string; from: number; to: number; open: boolean; source: BreakSource }

// ---- breaks ---------------------------------------------------------------------------------------------------------
const breaks = new Map<string, Break[]>()
const asBreak = (r: Row): Break => ({ id: r.id, number: r.number, stationId: r.station_id, from: r.from_at.getTime(), to: r.to_at.getTime(), open: r.open, source: r.source })
export const breakView = (r: Row) => ({ id: r.id as string, from: r.from_at as Date, to: r.to_at as Date, seconds: Math.round((r.to_at.getTime() - r.from_at.getTime()) / 100) / 10, open: r.open && r.to_at.getTime() > Date.now(), source: r.source as BreakSource, note: r.note as string, createdBy: r.created_by as string | null, inserted: (r.inserted ?? 0) as number })
const remember = (b: Break) => { const l = (breaks.get(b.stationId) ?? []).filter(x => x.id !== b.id && x.to > Date.now() - 3600e3); l.push(b); breaks.set(b.stationId, l.sort((x, y) => x.from - y.from)) }
export async function loadBreaks(): Promise<void> { for (const r of await q("select * from ad_breaks where to_at>now()-interval '1 hour'")) remember(asBreak(r)); await loadCuts() }
export const breaksOf = (stationId: string) => breaks.get(stationId) ?? []
export const activeBreak = (stationId: string, at = Date.now()) => breaksOf(stationId).find(b => b.from <= at && b.to > at) ?? null
/** Begins a break, or prolongs the one that is on air. Without a length it lasts until somebody ends it, at most as long as the station allows. */
export async function startBreak(st: Row, o: { at?: Date; seconds: number | null; source: BreakSource; note?: string; by?: string | null }): Promise<Row> {
  const s = insertionOf(st), from = o.at ?? new Date(), max = s.maxBreakSeconds * 1000, to = from.getTime() + Math.min(max, (o.seconds ?? s.maxBreakSeconds) * 1000)
  // Two spots in a row belong to one break, also with a short gap between them.
  const near = breaksOf(st.id).find(b => b.from <= to && b.to + 2500 >= from.getTime())
  let r: Row
  if (near) {
    const end = Math.min(near.from + max, near.open && o.seconds !== null && near.source === o.source ? to : Math.max(near.to, to))
    r = (await one('update ad_breaks set to_at=$2, open=$3 where id=$1 returning *', [near.id, new Date(end), o.seconds === null]))!
  } else r = (await one('insert into ad_breaks(station_id,from_at,to_at,open,source,note,created_by) values ($1,$2,$3,$4,$5,$6,$7) returning *', [st.id, from, new Date(to), o.seconds === null, o.source, o.note ?? '', o.by ?? null]))!
  remember(asBreak(r)); bus.emit('ad-break', { stationId: st.id, active: true })
  return r
}
export async function endBreak(stationId: string, at = new Date(), sources?: BreakSource[]): Promise<Row | null> {
  const b = breaksOf(stationId).find(b => b.from < at.getTime() && b.to > at.getTime() && (!sources || sources.includes(b.source))); if (!b) return null
  const r = (await one('update ad_breaks set to_at=$2, open=false where id=$1 returning *', [b.id, at]))!
  remember(asBreak(r)); bus.emit('ad-break', { stationId, active: false })
  return r
}
/** A title that says that advertising is on air opens a break, the next one closes it. */
export async function titleBreak(st: Row, title: string, at: Date): Promise<void> {
  const s = insertionOf(st); if (!s.enabled || !s.titlePatterns.length) return
  const low = title.toLowerCase()
  if (s.titlePatterns.some(p => low.includes(p.toLowerCase()))) await startBreak(st, { at, seconds: s.titleSeconds, source: 'title', note: title.slice(0, 200) })
  else await endBreak(st.id, at, ['title'])
}

// ---- spots cut into pieces --------------------------------------------------------------------------------------------
type Cut = { seconds: number; counts: Map<number, number[]>; files: string }
const cuts = new Map<string, Cut>(), busy = new Set<string>()
export const cutKey = (source: string, gainDb: number, feed: { segmentSeconds: number; kbps: number[] }) => createHash('sha256').update(JSON.stringify([source, gainDb, feed.segmentSeconds, feed.kbps])).digest('hex').slice(0, 20)
const rememberCut = (r: Row) => cuts.set(`${r.node_id}|${r.key}`, { seconds: r.seconds, files: r.key, counts: new Map(Object.entries(r.counts as Record<string, number[]>).map(([n, d]) => [Number(n), d])) })
async function loadCuts() { for (const r of await q('select * from ad_cuts where error is null')) rememberCut(r) }
type Format = { segmentSeconds: number; kbps: number[] }
/** Has the server of the station make the pieces. They wait there, so a break never waits for them. */
export async function prepareCut(nodeId: string, key: string, format: Format, what: { file?: { id: string; sha256: string; ext: string; cueIn: number | null; cueOut: number | null }; url?: string; gainDb: number }): Promise<void> {
  const id = `${nodeId}|${key}`; if (cuts.has(id) || busy.has(id) || !nodeOnline(nodeId)) return
  busy.add(id)
  try {
    const c = await waitCommand(await command(nodeId, 'ads.cut', { key, segmentSeconds: format.segmentSeconds, kbps: format.kbps, allowPrivate: env.allowPrivateAds, gainDb: what.gainDb, ...(what.file ? { file: what.file } : { url: what.url }) }), 90_000)
    const x = c?.result as { seconds: number; counts: Record<string, number[]> } | undefined, error = c?.status === 'done' ? null : c?.error ?? 'No answer from the server'
    const r = (await one('insert into ad_cuts(node_id,key,seconds,counts,error) values ($1,$2,$3,$4,$5) on conflict (node_id,key) do update set seconds=excluded.seconds, counts=excluded.counts, error=excluded.error, created_at=now() returning *', [nodeId, key, x?.seconds ?? 0, JSON.stringify(x?.counts ?? {}), error]))!
    if (!error) rememberCut(r)
  } finally { busy.delete(id) }
}
const spotSource = (m: Row) => { const v = spotView(m); return { key: `${m.id}|${m.meta.cueIn ?? ''}|${m.meta.cueOut ?? ''}`, gainDb: v.gainDb, file: { id: m.id as string, sha256: m.sha256 as string, ext: `.${m.name.split('.').pop()!.toLowerCase()}`, cueIn: (m.meta.cueIn ?? null) as number | null, cueOut: (m.meta.cueOut ?? null) as number | null } } }
export async function hlsOf(stationId: string): Promise<(Format & { outputId: string; mountName: string; base: string; delay: number }) | null> {
  const o = await one("select o.*, i.active->'listenSockets' sockets, n.public_host from outputs o join instances i on i.id=o.instance_id join nodes n on n.id=i.node_id where o.station_id=$1 and o.enabled and o.data->>'type'='hls' order by o.position limit 1", [stationId])
  return o && { outputId: o.id, mountName: o.mount_name, base: listenUrl(o.public_host, o.sockets.find((s: Row) => s.type === 'normal').port, ''), delay: (o.data.delaySeconds ?? 0) * 1000, segmentSeconds: o.data.hls?.segmentSeconds ?? 4, kbps: [...new Set((o.data.hls?.bitratesKbps ?? [128]) as number[])].sort((a, b) => a - b) }
}
/** Spots of running campaigns for one station: which are ready to be inserted. */
export async function spotsReady(st: Row): Promise<{ id: string; name: string; ready: boolean; error: string | null }[]> {
  const f = await hlsOf(st.id); if (!f) return []
  const list = await q("select distinct m.* from campaigns c join media_files m on c.data->'spotIds' ? m.id::text where c.status='running' and c.data->>'type'='insert' and (c.data->'stationIds'='[]' or c.data->'stationIds' ? $1) and m.kind='spot' and m.meta->>'status'='approved'", [st.id])
  const known = new Map((await q('select key, error from ad_cuts where node_id=$1', [st.node_id])).map(r => [r.key as string, r.error as string | null]))
  return list.map(m => { const s = spotSource(m), k = cutKey(s.key, s.gainDb, f); return { id: m.id, name: m.name, ready: known.has(k) && !known.get(k), error: known.get(k) ?? null } })
}
export async function tendInsertion(): Promise<void> {
  for (const st of await q("select * from stations where active and (insertion->>'enabled')::boolean")) {
    const f = await hlsOf(st.id); if (!f || !nodeOnline(st.node_id)) continue
    const failed = new Set((await q("select key from ad_cuts where node_id=$1 and error is not null and created_at>now()-interval '10 minutes'", [st.node_id])).map(r => r.key as string))
    for (const m of await q("select distinct m.* from campaigns c join media_files m on c.data->'spotIds' ? m.id::text where c.status='running' and c.data->>'type'='insert' and (c.data->'stationIds'='[]' or c.data->'stationIds' ? $1) and m.kind='spot' and m.meta->>'status'='approved'", [st.id])) {
      const s = spotSource(m), k = cutKey(s.key, s.gainDb, f); if (!failed.has(k)) await prepareCut(st.node_id, k, f, s)
    }
  }
  for (const [id, s] of sessions) if (Date.now() - s.last > 120_000) sessions.delete(id)
}
/** Once a day the servers forget pieces of spots that nobody uses. */
export async function cleanInsertion(): Promise<void> {
  await q("delete from ad_breaks where to_at<now()-interval '400 days'")
  for (const n of await q("select node_id, array_agg(key) keys from ad_cuts where coalesce(used_at,created_at)<now()-interval '30 days' group by 1")) {
    if (!nodeOnline(n.node_id)) continue
    await command(n.node_id, 'ads.forget', { keys: n.keys }); await q('delete from ad_cuts where node_id=$1 and key=any($2)', [n.node_id, n.keys]); for (const k of n.keys) cuts.delete(`${n.node_id}|${k}`)
  }
}

// ---- lists for listeners ------------------------------------------------------------------------------------------------
export const Feed = z.object({ stationId: z.uuid(), outputId: z.uuid(), segmentSeconds: z.number(), streams: z.array(z.object({ name: z.string().regex(/^a\d+$/), bandwidth: z.number(), codecs: z.string().max(100) })).max(10), sequence: z.number().int(), discontinuity: z.number().int(), pieces: z.array(z.object({ name: z.string().regex(/^\d+$/), seconds: z.number(), endedAt: z.number(), gap: z.boolean() })).max(5000) })
type Feed = z.infer<typeof Feed>
const feeds = new Map<string, Feed & { at: number; hls: NonNullable<Awaited<ReturnType<typeof hlsOf>>> }>()
export async function setFeed(f: Feed): Promise<void> { const old = feeds.get(f.stationId), hls = old && Date.now() - old.at < 30_000 && old.outputId === f.outputId ? old.hls : await hlsOf(f.stationId); if (hls) feeds.set(f.stationId, { ...f, hls, at: Date.now() }) }
export const feedOf = (stationId: string) => { const f = feeds.get(stationId); return f && Date.now() - f.at < Math.max(20_000, f.segmentSeconds * 5000) ? f : null }

type Put = { token: string; key: string; n: number; i: number; seconds: number }
type Session = { id: string; stationId: string; ip: string; agent: string; platform: string; last: number; put: Map<number, Put | null>; now: { token: string; key: string; durations: number[]; next: number } | null; drift: number; cut: number; busy: Promise<unknown> }
const sessions = new Map<string, Session>()
export const sessionsOf = (stationId: string) => [...sessions.values()].filter(s => s.stationId === stationId && Date.now() - s.last < 30_000).length
export const newSession = () => randomBytes(9).toString('base64url')
export async function sessionOf(id: string, st: Row, who: { ip: string; agent: string; platform: string }): Promise<Session> {
  let s = sessions.get(id)
  if (!s || s.stationId !== st.id) {
    s = { id, stationId: st.id, ...who, last: Date.now(), put: new Map(), now: null, drift: 0, cut: 0, busy: Promise.resolve() }
    // Somebody who comes in the middle of a break hears the broadcast as it is.
    const f = feedOf(st.id); if (f) f.pieces.forEach((_, i) => s!.put.set(f.sequence + i, null))
    sessions.set(id, s)
  }
  s.last = Date.now()
  return s
}
/** How many pieces a spot takes. The broadcast goes on meanwhile, so the difference in length is balanced by the next spots. */
export function slots(seconds: number, segment: number, drift: number, have: Iterable<number>): number | null {
  let best: number | null = null, off = Infinity
  for (const n of have) { const d = Math.abs(drift + seconds - n * segment); if (Math.round(seconds / n) <= Math.ceil(segment) && d < off) { best = n; off = d } }
  return best
}
async function decide(s: Session, st: Row, f: NonNullable<ReturnType<typeof feedOf>>): Promise<void> {
  const list = breaksOf(st.id)
  for (let i = 0; i < f.pieces.length; i++) {
    const seq = f.sequence + i; if (s.put.has(seq)) continue
    if (s.now) {
      const a = s.now, k = a.next++
      s.put.set(seq, { token: a.token, key: a.key, n: a.durations.length, i: k, seconds: a.durations[k]! })
      if (a.next >= a.durations.length) s.now = null
      continue
    }
    const p = f.pieces[i]!, start = p.endedAt - p.seconds * 1000 - f.hls.delay, b = list.find(b => b.from <= start + p.seconds * 500 && b.to > start + p.seconds * 500)
    s.put.set(seq, null)
    if (!b) continue
    const room = (b.to - start) / 1000 + f.segmentSeconds / 2, format = f.hls, choice: AdPick = {
      type: 'insert',
      ready: (source, gainDb, media) => {
        const key = cutKey(source, gainDb, format), c = cuts.get(`${st.node_id}|${key}`)
        if (!c) { if (media.url) void prepareCut(st.node_id, key, format, { url: media.url, gainDb }).catch(() => {}); return false }
        const n = slots(c.seconds, f.segmentSeconds, s.drift, c.counts.keys()); return n !== null && n * f.segmentSeconds <= room
      },
      source: m => spotSource(m).key,
    }
    const a = await chooseAd(st, await zoneOf(st), s, choice).catch(() => null)
    if (!a?.source) continue
    const key = cutKey(a.source, a.gainDb, format), c = cuts.get(`${st.node_id}|${key}`)!, n = slots(c.seconds, f.segmentSeconds, s.drift, c.counts.keys())!
    s.drift += c.seconds - n * f.segmentSeconds
    const d = c.counts.get(n)!
    s.put.set(seq, { token: a.token, key, n, i: 0, seconds: d[0]! }); s.now = d.length > 1 ? { token: a.token, key, durations: d, next: 1 } : null
    void q('update ad_breaks set inserted=inserted+1 where id=$1', [b.id]).catch(() => {}); void q("update ad_cuts set used_at=now() where node_id=$1 and key=$2 and (used_at is null or used_at<now()-interval '1 day')", [st.node_id, key]).catch(() => {})
  }
}
const same = (a: Put | null | undefined, b: Put | null | undefined) => (a?.token ?? null) === (b?.token ?? null)
/** The list of one listener. Numbers of the pieces stay the same as in the broadcast, only some of the pieces are different. */
export async function playlist(s: Session, st: Row, stream: string): Promise<string | null> {
  const f = feedOf(st.id); if (!f || !f.streams.some(x => x.name === stream)) return null
  const turn = s.busy.then(() => decide(s, st, f)); s.busy = turn.catch(() => {}); await turn
  const cutAt = (seq: number, gap: boolean) => (s.put.has(seq - 1) && !same(s.put.get(seq - 1), s.put.get(seq))) || gap
  // Joins that have already left the list are counted, so that players can still line up the rest.
  for (const seq of [...s.put.keys()].filter(k => k < f.sequence - 1)) { if (!same(s.put.get(seq), s.put.get(seq + 1)) && s.put.has(seq + 1) && seq + 1 < f.sequence) s.cut++; s.put.delete(seq) }
  const target = Math.max(Math.ceil(f.segmentSeconds), ...f.pieces.map((p, i) => Math.round(s.put.get(f.sequence + i)?.seconds ?? p.seconds)))
  const L = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`, `#EXT-X-MEDIA-SEQUENCE:${f.sequence}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${f.discontinuity + s.cut}`]
  f.pieces.forEach((p, i) => {
    const seq = f.sequence + i, x = s.put.get(seq)
    if (cutAt(seq, p.gap)) L.push('#EXT-X-DISCONTINUITY')
    L.push(`#EXTINF:${(x?.seconds ?? p.seconds).toFixed(3)},`, x ? `${env.publicUrl}/ssai/${st.slug}/p/${x.token}/${x.key}/${x.n}/${stream}/${x.i}.ts` : `${f.hls.base}${f.hls.mountName}/${stream}_${p.name}.ts`)
  })
  return `${L.join('\n')}\n`
}
/** The broadcast itself with marks of the breaks, for partners who insert their own advertising. */
export function marked(st: Row, stream: string): string | null {
  const f = feedOf(st.id); if (!f || !f.streams.some(x => x.name === stream)) return null
  const L = ['#EXTM3U', '#EXT-X-VERSION:6', `#EXT-X-TARGETDURATION:${Math.max(Math.ceil(f.segmentSeconds), ...f.pieces.map(p => Math.round(p.seconds)))}`, `#EXT-X-MEDIA-SEQUENCE:${f.sequence}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${f.discontinuity}`], iso = (t: number) => new Date(t).toISOString(), hex = (b: Buffer) => `0x${b.toString('hex').toUpperCase()}`
  const at = (p: Feed['pieces'][number]) => p.endedAt - p.seconds * 500 - f.hls.delay, of = (p: Feed['pieces'][number] | undefined) => p && breaksOf(st.id).find(b => b.from <= at(p) && b.to > at(p))
  f.pieces.forEach((p, i) => {
    if (p.gap) L.push('#EXT-X-DISCONTINUITY')
    L.push(`#EXT-X-PROGRAM-DATE-TIME:${iso(p.endedAt - p.seconds * 1000)}`)
    const b = of(p), before = i ? of(f.pieces[i - 1]) : b, seconds = b && !b.open ? (b.to - b.from) / 1000 : null
    if (b && (b !== before || !i)) {
      L.push(`#EXT-X-DATERANGE:ID="break-${b.number}",START-DATE="${iso(b.from + f.hls.delay)}"${seconds === null ? '' : `,PLANNED-DURATION=${seconds.toFixed(3)}`},SCTE35-OUT=${hex(spliceInsert({ eventId: b.number, out: true, seconds }))}`)
      L.push(i && b !== before ? `#EXT-X-CUE-OUT${seconds === null ? '' : `:DURATION=${seconds.toFixed(3)}`}` : `#EXT-X-CUE-OUT-CONT:ElapsedTime=${Math.max(0, (at(p) - b.from) / 1000).toFixed(3)}${seconds === null ? '' : `,Duration=${seconds.toFixed(3)}`}`)
    } else if (before && !b) L.push(`#EXT-X-DATERANGE:ID="break-${before.number}",START-DATE="${iso(before.from + f.hls.delay)}",END-DATE="${iso(before.to + f.hls.delay)}",SCTE35-IN=${hex(spliceInsert({ eventId: before.number, out: false, seconds: null }))}`, '#EXT-X-CUE-IN')
    L.push(`#EXTINF:${p.seconds.toFixed(3)},`, `${f.hls.base}${f.hls.mountName}/${stream}_${p.name}.ts`)
  })
  return `${L.join('\n')}\n`
}
