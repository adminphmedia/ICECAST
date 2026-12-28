import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import type { FastifyRequest } from 'fastify'
import { type App, z, Id, Paging, Range, page, range } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, stationOf } from '../auth.ts'
import { touchNode } from '../compile.ts'
import { encrypt } from '../crypto.ts'
import { segments } from '../clips.ts'
import { DabData, type DabSettings, dabSettings, dabView, readDab } from '../dab.ts'
import { env } from '../env.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { nodeOnline } from '../live.ts'
import { mediaPath, storeMedia } from '../media.ts'
import { look, observatorySettings, readList } from '../observatory.ts'
import { overlap, repertoire, unusual, warnings } from '../outlook.ts'
import { esc } from '../pages.ts'
import { findSound, identify, measure, numbers, type PointResult, printPattern, sameSong, searchBack, varied } from '../signal.ts'
import { speechPath } from '../speech.ts'
import { graph, simulate, weakPoints } from '../twin.ts'
import { addTool } from './automation.ts'
import { run } from './nodes.ts'

const Uuid = z.uuid(), str = (n: number) => z.string().trim().min(1).max(n), Url = z.string().trim().regex(/^https?:\/\/\S+$/).max(1000), When = z.iso.datetime({ offset: true })
const M = { config: { perm: 'monitoring:read' as const } }, SR = { config: { perm: 'system:read' as const } }, SYS = { config: { perm: 'system:write' as const } }, SW = { config: { perm: 'stations:write' as const } }, A = { config: { perm: 'archive:read' as const } }, AW = { config: { perm: 'archive:write' as const } }, S = { config: { perm: 'stats:read' as const } }
addTool({ name: 'signal_comparison', description: 'The latest comparison of the sound at several places: studio input, outputs, receivers of FM and DAB+. Shows delays and different content.', perm: 'monitoring:read', input: z.object({ stationId: Uuid }), path: a => `/stations/${a.stationId}/dna` })
addTool({ name: 'weak_points', description: 'Servers, instances and sources whose failure alone would take a station off the air.', perm: 'routing:read', input: z.object({}), path: () => '/twin/weak-points' })
addTool({ name: 'foreign_streams', description: 'Watched streams of other stations with their state and format.', perm: 'system:read', input: z.object({ state: z.enum(['ok', 'failed', 'new']).optional(), page: z.number().int().min(1).optional() }), path: a => `/observatory?page=${a.page ?? 1}&pageSize=100${a.state ? `&state=${a.state}` : ''}` })

export default async function (app: App) {
  const only = (req: FastifyRequest) => req.actor.stationIds, mine = (req: FastifyRequest) => req.actor.stationIds ? [...req.actor.stationIds] : null
  // ---- the same sound at several places ------------------------------------------------------------------------------
  const runView = (r: Row | null) => r && { id: r.id as string, time: r.time as Date, ok: r.ok as boolean, points: r.results as PointResult[] }
  app.get('/stations/:id/dna', { ...M, schema: { params: Id } }, async req => runView(await one('select * from dna_runs where station_id=$1 order by time desc limit 1', [(await stationOf(req, req.params.id)).id])))
  app.get('/stations/:id/dna/history', { ...M, schema: { params: Id, querystring: Paging.extend(Range.shape) } }, async req => { const st = await stationOf(req, req.params.id), r = range(req.query); return page(req.query, 'dna_runs where station_id=$1 and time>=$2 and time<$3', 'time desc', [st.id, r.from, r.to], x => runView(x)!) })
  app.post('/stations/:id/dna/run', { config: { perm: 'monitoring:read', rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { params: Id } }, async req => runView(await measure(await stationOf(req, req.params.id))))
  /** Outputs that are ahead get a delay, so that all places play the same moment. A delay can only be added, never taken away from the slowest. */
  const levels = async (st: Row, target: string | null) => {
    const r = await one("select * from dna_runs where station_id=$1 and time>now()-interval '1 day' order by time desc limit 1", [st.id])
    if (!r) throw new ApiError(409, 'not_measured', 'Compare the places first')
    const outs = await q('select * from outputs where station_id=$1 and enabled', [st.id]), p = (r.results as PointResult[]).filter(x => x.delayMs !== null), own = p.filter(x => outs.some(o => o.id === x.id && o.data.type === 'icecast')), to = target ? p.find(x => x.id === target) : own.reduce<PointResult | undefined>((a, x) => !a || x.delayMs! > a.delayMs! ? x : a, undefined)
    if (!to) throw invalid('targetId', 'not_measured', 'The delay of this place is not known')
    return { measuredAt: r.time as Date, targetId: to.id, targetName: to.name, outputs: own.map(x => { const o = outs.find(o => o.id === x.id)!, now = (o.data.delaySeconds ?? 0) as number, next = Math.round((now + (to.delayMs! - x.delayMs!) / 1000) * 10) / 10; return { id: x.id, name: x.name, measuredDelayMs: x.delayMs!, delaySeconds: now, newDelaySeconds: Math.min(300, Math.max(0, next)), possible: next >= 0 && next <= 300 } }) }
  }
  app.get('/stations/:id/dna/level', { ...M, schema: { params: Id, querystring: z.object({ targetId: z.string().max(60).optional() }) } }, async req => levels(await stationOf(req, req.params.id), req.query.targetId ?? null))
  app.post('/stations/:id/dna/level', { ...SW, schema: { params: Id, body: z.object({ targetId: z.string().max(60).nullable().default(null) }) } }, async req => {
    const st = await stationOf(req, req.params.id), l = await levels(st, req.body.targetId), change = l.outputs.filter(o => Math.abs(o.newDelaySeconds - o.delaySeconds) >= 0.2)
    for (const o of change) await q("update outputs set data=data||jsonb_build_object('delaySeconds',$2::float8) where id=$1", [o.id, o.newDelaySeconds])
    if (change.length) await touchNode(st.node_id)
    await audit(req, 'outputs-level', st.name, { target: l.targetName, outputs: change.map(o => ({ name: o.name, from: o.delaySeconds, to: o.newDelaySeconds })) })
    return { ...l, changed: change.length }
  })

  // ---- known sounds --------------------------------------------------------------------------------------------------
  const pv = (p: Row) => ({ id: p.id as string, stationId: p.station_id as string | null, kind: p.kind as string, name: p.name as string, seconds: p.seconds as number | null, ready: !!p.ready, error: p.error as string | null, hits: (p.n ?? 0) as number, lastAt: (p.last ?? null) as Date | null, createdAt: p.created_at as Date }), cols = "p.*, p.fp is not null ready, (select count(*)::int from pattern_hits h where h.pattern_id=p.id and h.time>now()-interval '30 days' and ($1::uuid[] is null or h.station_id=any($1))) n, (select max(time) from pattern_hits h where h.pattern_id=p.id and ($1::uuid[] is null or h.station_id=any($1))) last"
  const Pattern = z.object({ name: str(200), kind: z.enum(['jingle', 'spot', 'signature', 'other']) })
  app.get('/patterns', { ...A, schema: { querystring: z.object({ stationId: Uuid.optional(), kind: z.enum(['jingle', 'spot', 'signature', 'other', 'song']).optional() }) } }, async req => { if (req.query.stationId) await stationOf(req, req.query.stationId); return (await q(`select ${cols} from patterns p where ($1::uuid[] is null or station_id=any($1)) and ($2::uuid is null or station_id=$2 or station_id is null) and (case when $3::text is null then kind<>'song' else kind=$3 end) order by lower(name) limit 2000`, [mine(req), req.query.stationId ?? null, req.query.kind ?? null])).map(pv) })
  /** From a period of the recording, or from an uploaded file (POST /patterns/upload). */
  app.post('/patterns', { ...AW, schema: { body: Pattern.extend({ stationId: Uuid, from: When, to: When, point: z.enum(['output', 'input']).default('output') }) } }, async (req, rep) => {
    const b = req.body, st = await stationOf(req, b.stationId), from = new Date(b.from), to = new Date(b.to), s = (to.getTime() - from.getTime()) / 1000
    if (s < 4 || s > 180) throw invalid('to', 'range', 'Choose 4 to 180 seconds')
    const parts = await segments(st.id, b.point, from, to), node = parts[0]?.node_id
    if (!node) throw invalid('from', 'no_recording', 'Nothing was recorded in this period')
    const r = await run(node, 'dna.print', { segments: parts.filter(p => p.node_id === node).map(p => ({ path: p.path, startedAt: p.started_at, endedAt: p.ended_at, codec: p.codec })), from, to }, 60_000), fp = Buffer.from(r.fp, 'base64')
    if (!varied(numbers(fp))) throw invalid('from', 'too_steady', 'The sound is too steady to be recognised (silence or one tone)')
    const p = (await one("insert into patterns(station_id,kind,name,fp,seconds) values ($1,$2,$3,$4,$5) returning *, true ready", [st.id, b.kind, b.name, fp, r.seconds]))!
    await audit(req, 'pattern-create', p.name); void searchBack(p, 30).catch(() => {}); rep.code(201)
    return pv(p)
  })
  app.post('/patterns/upload', { ...AW, schema: { querystring: Pattern.extend({ stationId: Uuid }) } }, async (req, rep) => {
    const st = await stationOf(req, req.query.stationId), f = await req.file()
    if (!f) throw invalid('file', 'required', 'Choose a file')
    const m = await storeMedia(f, 'pattern', st.id), p = (await one('insert into patterns(station_id,kind,name,file_id) values ($1,$2,$3,$4) returning *', [st.id, req.query.kind, req.query.name, m.id]))!
    await printPattern(p, st.node_id)
    const r = (await one('select *, fp is not null ready from patterns where id=$1', [p.id]))!
    if (r.fp) void searchBack(r, 30).catch(() => {})
    await audit(req, 'pattern-create', p.name); rep.code(201)
    return pv(r)
  })
  app.delete('/patterns/:id', { ...AW, schema: { params: Id } }, async (req, rep) => { const p = await one("delete from patterns where id=$1 and kind<>'song' and ($2::uuid[] is null or station_id=any($2)) returning *", [req.params.id, mine(req)]); if (!p) throw notFound(); if (p.kind !== 'spot' && p.file_id) { await q('delete from media_files where id=$1', [p.file_id]); await rm(mediaPath(p.file_id), { force: true }) } await audit(req, 'pattern-delete', p.name); rep.code(204) })
  app.get('/stations/:id/pattern-hits', { ...A, schema: { params: Id, querystring: Paging.extend(Range.shape).extend({ patternId: Uuid.optional(), kind: z.enum(['jingle', 'spot', 'signature', 'other', 'song']).optional() }) } }, async req => {
    const st = await stationOf(req, req.params.id), r = range(req.query)
    return page(req.query, 'pattern_hits h join patterns p on p.id=h.pattern_id where h.station_id=$1 and h.time>=$2 and h.time<$3 and ($4::uuid is null or p.id=$4) and ($5::text is null or p.kind=$5)', 'h.time desc', [st.id, r.from, r.to, req.query.patternId ?? null, req.query.kind ?? null], h => ({ patternId: h.pattern_id, name: h.name, kind: h.kind, time: h.time, seconds: h.seconds, matchPercent: h.match }), 'h.*, p.name, p.kind')
  })
  /** Songs recognised by their sound, next to the title that was shown to listeners at that time. */
  app.get('/stations/:id/recognised', { ...A, schema: { params: Id, querystring: Paging.extend(Range.shape) } }, async req => {
    const st = await stationOf(req, req.params.id), r = range(req.query)
    return page(req.query, "pattern_hits h join patterns p on p.id=h.pattern_id and p.kind='song' left join media_files m on m.id=p.file_id left join lateral (select artist, title from tracks t where t.station_id=h.station_id and t.time between h.time-interval '15 minutes' and h.time+interval '40 seconds' order by t.time desc limit 1) t on true where h.station_id=$1 and h.time>=$2 and h.time<$3", 'h.time desc', [st.id, r.from, r.to],
      h => { const song = { artist: (h.meta?.artist ?? null) as string | null, title: (h.meta?.title ?? h.name.replace(/\.[^.]+$/, '')) as string }, shown = h.stitle ? { artist: h.sartist as string | null, title: h.stitle as string } : null; return { fileId: h.file_id, time: h.time, matchPercent: h.match, ...song, shown, state: !shown ? 'missing' as const : sameSong(song, shown) ? 'ok' as const : 'different' as const } }, 'h.*, p.name, p.file_id, m.meta, t.artist sartist, t.title stitle')
  })
  app.post('/stations/:id/archive/find-sound', { config: { perm: 'archive:read', rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { params: Id, body: z.object({ from: When, to: When, point: z.enum(['output', 'input']).default('output'), stationIds: z.array(Uuid).max(200).nullable().default(null), days: z.number().int().min(1).max(90).default(30) }) } }, async req => {
    const b = req.body, st = await stationOf(req, req.params.id), from = new Date(b.from), to = new Date(b.to), s = (to.getTime() - from.getTime()) / 1000
    if (s < 5 || s > 180) throw invalid('to', 'range', 'Choose 5 to 180 seconds')
    for (const id of b.stationIds ?? []) await stationOf(req, id)
    const names = new Map((await q('select id, name from stations')).map(x => [x.id, x.name]))
    return { items: (await findSound(st, b.point, from, to, b.stationIds ?? [st.id], b.days)).map(x => ({ ...x, stationName: names.get(x.stationId) })) }
  })
  app.post('/stations/:id/library/:fileId/identify', { config: { perm: 'media:write', rateLimit: { max: 60, timeWindow: '1 minute' } }, schema: { params: Id.extend({ fileId: Uuid }) } }, async req => { const st = await stationOf(req, req.params.id), m = await one("select * from media_files where id=$1 and station_id=$2 and kind='music'", [req.params.fileId, st.id]); if (!m) throw notFound(); return identify(st.node_id, m) })

  // ---- simulation ----------------------------------------------------------------------------------------------------
  const T = { config: { perm: 'routing:read' as const } }
  app.get('/twin', T, async req => graph(only(req)))
  app.get('/twin/weak-points', T, async req => weakPoints(only(req)))
  app.post('/twin/simulate', { ...T, schema: { body: z.object({ off: z.array(z.object({ type: z.enum(['node', 'instance', 'source', 'output', 'station']), id: Uuid })).max(100) }) } }, async req => simulate(req.body.off, only(req)))

  // ---- outlook -------------------------------------------------------------------------------------------------------
  app.get('/stations/:id/audience/unusual', { ...S, schema: { params: Id, querystring: z.object({ hours: z.coerce.number().int().min(1).max(336).default(48) }) } }, async req => unusual((await stationOf(req, req.params.id)).id, req.query.hours))
  app.get('/warnings', M, async req => warnings(only(req)))
  app.get('/stations/:id/music/repertoire', { ...S, schema: { params: Id, querystring: Range.extend({ withStationId: Uuid.optional() }) } }, async req => {
    const st = await stationOf(req, req.params.id), r = range(req.query), { keys, ...v } = await repertoire(st.id, r.from, r.to), o = req.query.withStationId ? await stationOf(req, req.query.withStationId) : null, other = o && await repertoire(o.id, r.from, r.to)
    return { from: r.from, to: r.to, ...v, comparison: o && other ? { stationId: o.id as string, name: o.name as string, medianYear: other.medianYear, ...overlap(keys, other.keys) } : null }
  })

  // ---- streams of others ---------------------------------------------------------------------------------------------
  const ov = (o: Row) => ({ id: o.id, name: o.name, url: o.url, group: o.group_name, enabled: o.enabled, state: o.state, error: o.state === 'ok' ? null : o.data.error ?? null, httpStatus: o.data.httpStatus ?? null, codec: o.data.codec ?? null, bitrateKbps: o.data.bitrateKbps ?? null, server: o.data.server ?? null, streamName: o.data.name ?? null, title: o.data.title ?? null, firstAudioMs: o.data.firstAudioMs ?? null, finalUrl: o.data.finalUrl ?? null, proposedUrl: o.proposed_url, checkedAt: o.checked_at, okAt: o.ok_at })
  const Observed = z.object({ name: str(200), url: Url, group: z.string().trim().max(100).default(''), enabled: z.boolean().default(true) }), of = async (id: string) => { const o = await one('select * from observed where id=$1', [id]); if (!o) throw notFound(); return o }
  app.get('/observatory/settings', SR, observatorySettings)
  app.put('/observatory/settings', { ...SYS, schema: { body: z.object({ everyMinutes: z.number().int().min(5).max(1440), nodeIds: z.array(Uuid).min(1).max(50).nullable(), directory: z.boolean(), allowPrivate: z.boolean().default(false) }) } }, async req => { await q("insert into settings values ('observatory',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify(req.body)]); await q('update observed set next_at=least(next_at,now()+make_interval(secs=>random()*$1))', [req.body.everyMinutes * 60]); await audit(req, 'observatory-settings', null, req.body); return observatorySettings() })
  app.get('/observatory', { ...SR, schema: { querystring: Paging.extend({ search: z.string().max(100).optional(), group: z.string().max(100).optional(), state: z.enum(['new', 'ok', 'failed']).optional(), proposed: z.enum(['0', '1']).optional() }) } }, async req => ({ ...await page(req.query, "observed where ($1::text is null or name||' '||url ilike '%'||$1||'%') and ($2::text is null or group_name=$2) and ($3::text is null or state=$3) and ($4::text is distinct from '1' or proposed_url is not null)", "state='failed' desc, lower(name), id", [req.query.search?.replace(/[\\%_]/g, '\\$&') ?? null, req.query.group ?? null, req.query.state ?? null, req.query.proposed ?? null], ov),
    counts: (await one("select count(*)::int total, count(*) filter (where state='ok')::int ok, count(*) filter (where state='failed')::int failed, count(*) filter (where proposed_url is not null)::int proposed from observed"))!, groups: (await q('select group_name g, count(*)::int n from observed group by 1 order by 1')).map(g => ({ name: g.g, count: g.n })) }))
  app.post('/observatory', { ...SYS, schema: { body: Observed } }, async (req, rep) => { const b = req.body, o = (await one('insert into observed(name,url,group_name,enabled) values ($1,$2,$3,$4) returning *', [b.name, b.url, b.group, b.enabled]))!; await audit(req, 'observed-create', o.name); void look([o]).catch(() => {}); rep.code(201); return ov(o) })
  app.post('/observatory/import', { ...SYS, bodyLimit: 5 << 20, schema: { body: z.object({ text: z.string().min(1).max(4_000_000), group: z.string().trim().max(100).nullable().default(null), dryRun: z.boolean().default(false) }) } }, async req => {
    const l = readList(req.body.text).slice(0, 5000), have = new Set((await q('select url from observed where url=any($1)', [l.map(x => x.url)])).map(x => x.url)), fresh = l.filter(x => !have.has(x.url) && x.url.length <= 1000)
    if (!l.length) throw invalid('text', 'nothing', 'No stream addresses were found')
    if (!req.body.dryRun) { await q("insert into observed(name,url,group_name,next_at) select n,u,g,now()+make_interval(secs=>random()*600) from unnest($1::text[],$2::text[],$3::text[]) x(n,u,g) on conflict do nothing", [fresh.map(x => x.name.slice(0, 200)), fresh.map(x => x.url), fresh.map(x => (req.body.group ?? x.group).slice(0, 100))]); await audit(req, 'observed-import', null, { count: fresh.length }) }
    return { found: l.length, known: have.size, added: req.body.dryRun ? 0 : fresh.length, items: fresh.slice(0, 200) }
  })
  app.put('/observatory/:id', { ...SYS, schema: { params: Id, body: Observed } }, async req => { const b = req.body, o = await of(req.params.id), r = (await one("update observed set name=$2,url=$3,group_name=$4,enabled=$5,proposed_url=case when url=$3 then proposed_url end,next_at=now(),state=case when url=$3 then state else 'new' end,failures=0 where id=$1 returning *", [o.id, b.name, b.url, b.group, b.enabled]))!; await audit(req, 'observed-update', b.name); return ov(r) })
  app.delete('/observatory/:id', { ...SYS, schema: { params: Id } }, async (req, rep) => { const o = await of(req.params.id); await q('delete from observed where id=$1', [o.id]); await audit(req, 'observed-delete', o.name); rep.code(204) })
  app.post('/observatory/:id/check', { config: { perm: 'system:read', rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { params: Id } }, async req => { const o = await of(req.params.id); await look([o]); return ov(await of(o.id)) })
  app.post('/observatory/:id/accept', { ...SYS, schema: { params: Id } }, async req => { const o = await of(req.params.id); if (!o.proposed_url) throw conflict('proposedUrl', 'No new address is proposed'); const r = (await one("update observed set url=proposed_url, proposed_url=null, state='new', failures=0, next_at=now() where id=$1 returning *", [o.id]))!; await q("insert into observed_changes(observed_id,kind,before,after) values ($1,'address-changed',$2,$3)", [o.id, o.url, r.url]); await audit(req, 'observed-accept', o.name, { from: o.url, to: r.url }); return ov(r) })
  app.get('/observatory/changes', { ...SR, schema: { querystring: Paging.extend({ observedId: Uuid.optional() }) } }, async req => page(req.query, 'observed_changes c join observed o on o.id=c.observed_id where ($1::uuid is null or o.id=$1)', 'c.id desc', [req.query.observedId ?? null], c => ({ id: String(c.id), observedId: c.observed_id, name: c.name, time: c.time, kind: c.kind, before: c.before, after: c.after }), 'c.*, o.name'))

  // ---- DAB+ ----------------------------------------------------------------------------------------------------------
  const Dab = z.object({ enabled: z.boolean(), url: Url.or(z.literal('')), key: z.string().max(500).nullable().optional(), everySeconds: z.number().int().min(5).max(3600).default(15) }).refine(d => !d.enabled || d.url, { path: ['url'], message: 'Enter the address' })
  const dabNext = async (b: z.infer<typeof Dab>): Promise<DabSettings> => ({ enabled: b.enabled, url: b.url, everySeconds: b.everySeconds, keyEnc: b.key === undefined ? (await dabSettings()).keyEnc : b.key ? encrypt(b.key) : null }), dabPublic = ({ keyEnc, ...s }: DabSettings) => ({ ...s, hasKey: !!keyEnc })
  app.get('/dab', M, async req => dabView(only(req)))
  app.get('/dab/settings', SYS, async () => ({ ...dabPublic(await dabSettings()), schema: z.toJSONSchema(DabData, { io: 'input', unrepresentable: 'any' }) as Row }))
  app.put('/dab/settings', { ...SYS, schema: { body: Dab } }, async req => { const s = await dabNext(req.body); await q("insert into settings values ('dab',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify(s)]); await audit(req, 'dab-settings', null, { enabled: s.enabled }); return dabPublic(s) })
  app.post('/dab/test', { ...SYS, schema: { body: Dab } }, async req => { try { const d = await readDab(await dabNext(req.body)); return { ok: true, error: null, multiplexes: d.multiplexes.length, services: d.multiplexes.reduce((n, m) => n + m.services.length, 0), encoders: d.encoders.length, transmitters: d.transmitters.length } } catch (e) { return { ok: false, error: (e as Error).message, multiplexes: 0, services: 0, encoders: 0, transmitters: 0 } } })

  // ---- blind test of formats -----------------------------------------------------------------------------------------
  const Codec = z.object({ codec: z.enum(['mp3', 'aac', 'he-aac', 'he-aac-v2', 'opus', 'vorbis']), bitrateKbps: z.number().int().min(16).max(320) }).refine(v => !(v.codec === 'he-aac' && v.bitrateKbps > 96 || v.codec === 'he-aac-v2' && v.bitrateKbps > 56), { path: ['bitrateKbps'], message: 'This format is not made for such a bitrate' })
  const tv = async (t: Row) => {
    const votes = await q('select scores from codec_votes where test_id=$1', [t.id]), list = t.data.variants as { id: string; codec: string; bitrateKbps: number | null }[]
    return { id: t.id as string, name: t.name as string, status: t.status as string, open: t.open as boolean, error: t.error as string | null, createdAt: t.created_at as Date, url: `${env.publicUrl}/codec-test/${t.token}`, votes: votes.length, variants: list.map(v => { const s = votes.map(x => x.scores[v.id] as number).filter(n => typeof n === 'number'), m = s.length ? s.reduce((a, b) => a + b, 0) / s.length : null, d = s.length > 1 ? Math.sqrt(s.reduce((a, b) => a + (b - m!) ** 2, 0) / (s.length - 1)) : null; return { ...v, average: m === null ? null : Math.round(m * 100) / 100, /** Half of the interval in which the real average lies with 95 % certainty. */ margin: d === null ? null : Math.round(1.96 * d / Math.sqrt(s.length) * 100) / 100 } }) }
  }, testOf = async (id: string) => { const t = await one('select * from codec_tests where id=$1', [id]); if (!t) throw notFound(); return t }
  app.get('/codec-tests', M, async () => Promise.all((await q('select * from codec_tests order by created_at desc limit 200')).map(tv)))
  app.get('/codec-tests/:id', { ...M, schema: { params: Id } }, async req => tv(await testOf(req.params.id)))
  app.post('/codec-tests', { ...SW, schema: { body: z.object({ name: str(200), stationId: Uuid, fileId: Uuid, fromSeconds: z.number().min(0).max(7200).default(30), seconds: z.number().min(5).max(30).default(15), variants: z.array(Codec).min(1).max(7) }) } }, async (req, rep) => {
    const b = req.body, st = await stationOf(req, b.stationId), m = await one('select * from media_files where id=$1 and station_id=$2', [b.fileId, st.id])
    if (!m) throw invalid('fileId', 'not_found', 'Unknown file')
    if (!nodeOnline(st.node_id)) throw new ApiError(502, 'node_offline', 'The server is not responding')
    const variants = [{ codec: 'original', bitrateKbps: null as number | null }, ...b.variants].map(v => ({ ...v, id: crypto.randomUUID() })).sort((x, y) => x.id < y.id ? -1 : 1)
    const t = (await one('insert into codec_tests(name,token,data) values ($1,$2,$3) returning *', [b.name, randomBytes(9).toString('base64url'), JSON.stringify({ variants, seconds: b.seconds, stationId: st.id })]))!
    void (async () => { for (const v of variants) await run(st.node_id, 'codec.sample', { fileId: m.id, sha256: m.sha256, ext: `.${m.name.split('.').pop()!.toLowerCase()}`, from: b.fromSeconds, seconds: b.seconds, codec: v.codec, bitrateKbps: v.bitrateKbps, uploadId: v.id }, 120_000); await q("update codec_tests set status='ready' where id=$1", [t.id]) })().catch(e => q("update codec_tests set status='failed', error=$2 where id=$1", [t.id, (e as Error).message.slice(0, 300)]).catch(() => {}))
    await audit(req, 'codec-test-create', t.name); rep.code(202)
    return tv(t)
  })
  app.put('/codec-tests/:id', { ...SW, schema: { params: Id, body: z.object({ open: z.boolean() }) } }, async req => tv((await one('update codec_tests set open=$2 where id=$1 returning *', [(await testOf(req.params.id)).id, req.body.open]))!))
  app.delete('/codec-tests/:id', { ...SW, schema: { params: Id } }, async (req, rep) => { const t = await testOf(req.params.id); await q('delete from codec_tests where id=$1', [t.id]); for (const v of t.data.variants) await rm(speechPath(v.id), { force: true }); await audit(req, 'codec-test-delete', t.name); rep.code(204) })
}

/** The page for the people who listen. It does not say which sample is which. */
export async function codecPages(app: App) {
  const o = { config: { perm: 'public' as const, rateLimit: { max: 120, timeWindow: '1 minute' } } }, Tok = z.object({ token: z.string().max(40) }), of = async (token: string) => { const t = await one("select * from codec_tests where token=$1 and status='ready' and open", [token]); if (!t) throw notFound(); return t }
  app.get('/codec-test/:token', { ...o, schema: { hide: true, params: Tok, querystring: z.object({ lang: z.enum(['cs', 'en']).optional() }) } }, async (req, rep) => {
    const t = await of(req.params.token), cs = (req.query.lang ?? (/^\s*(cs|sk)/i.test(req.headers['accept-language'] ?? 'cs') ? 'cs' : 'en')) === 'cs', w = cs ? { how: 'Pusťte si postupně všechny ukázky, nejlépe ve sluchátkách, a ohodnoťte zvuk každé z nich.', sample: 'Ukázka', send: 'Odeslat hodnocení', done: 'Děkujeme, hodnocení je uložené.', all: 'Ohodnoťte prosím všechny ukázky.', bad: 'Hodnocení se nepodařilo odeslat.', s: ['velmi špatný', 'špatný', 'ujde', 'dobrý', 'výborný'] } : { how: 'Play all samples one after another, best with headphones, and rate the sound of each.', sample: 'Sample', send: 'Send the rating', done: 'Thank you, your rating is saved.', all: 'Please rate all samples.', bad: 'The rating could not be sent.', s: ['very bad', 'bad', 'fair', 'good', 'excellent'] }
    const v = (t.data.variants as { id: string }[]).map(x => x.id).sort(() => Math.random() - 0.5)
    rep.type('text/html; charset=utf-8').header('Cache-Control', 'no-store').header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src 'self'; connect-src 'self'")
    return `<!DOCTYPE html><html lang="${cs ? 'cs' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(t.name)}</title><style>:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#15181d;--line:#dfe3e8;--a:#1f5fbf}@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--text:#eef1f5;--line:#2b303a;--a:#7fb0ff}}body{margin:0;padding:16px;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif}main{max-width:640px;margin:auto}fieldset{background:var(--card);border:1px solid var(--line);border-radius:14px;margin:0 0 14px;padding:14px}legend{font-weight:600}audio{width:100%;margin-bottom:8px}label{display:inline-block;padding:8px 14px 8px 0}button{font:inherit;font-weight:600;padding:12px 20px;border:0;border-radius:10px;background:var(--a);color:var(--bg)}</style></head><body><main><h1>${esc(t.name)}</h1><p>${w.how}</p><form>${v.map((id, i) => `<fieldset><legend>${w.sample} ${String.fromCharCode(65 + i)}</legend><audio controls preload="none" src="/codec-test/${t.token}/${id}.flac"></audio><div>${w.s.map((s, n) => `<label><input type="radio" name="${id}" value="${n + 1}"> ${s}</label>`).join('')}</div></fieldset>`).join('')}<button>${w.send}</button><p role="status"></p></form><script>
const f=document.querySelector('form'),p=document.querySelector('[role=status]'),n=${v.length};document.querySelectorAll('audio').forEach(a=>a.addEventListener('play',()=>document.querySelectorAll('audio').forEach(b=>b!==a&&b.pause())));
f.addEventListener('submit',async e=>{e.preventDefault();const s=Object.fromEntries([...new FormData(f)].map(([k,v])=>[k,Number(v)]));if(Object.keys(s).length<n){p.textContent=${JSON.stringify(w.all)};return}let id;try{id=localStorage.orcaTest||=crypto.randomUUID()}catch{id=crypto.randomUUID()}const r=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({visitor:id,scores:s})}).catch(()=>null);p.textContent=r&&r.ok?${JSON.stringify(w.done)}:${JSON.stringify(w.bad)};if(r&&r.ok)f.querySelector('button').remove()})</script></main></body></html>`
  })
  app.get('/codec-test/:token/:file', { ...o, schema: { hide: true, params: Tok.extend({ file: z.string().max(60) }) } }, async (req, rep) => { const t = await of(req.params.token), v = (t.data.variants as { id: string }[]).find(x => `${x.id}.flac` === req.params.file); if (!v) throw notFound(); rep.type('audio/flac'); return rep.send(createReadStream(speechPath(v.id))) })
  app.post('/codec-test/:token', { ...o, schema: { hide: true, params: Tok, body: z.object({ visitor: Uuid, scores: z.record(Uuid, z.number().int().min(1).max(5)) }) } }, async req => {
    const t = await of(req.params.token), ids = (t.data.variants as { id: string }[]).map(v => v.id)
    if (ids.some(i => !(i in req.body.scores)) || Object.keys(req.body.scores).length !== ids.length) throw invalid('scores', 'incomplete', 'Rate all samples')
    await q('insert into codec_votes(test_id,visitor,scores,device) values ($1,$2,$3,$4) on conflict (test_id,visitor) do update set scores=excluded.scores, time=now()', [t.id, req.body.visitor, JSON.stringify(req.body.scores), /mobile|android|iphone/i.test(req.headers['user-agent'] ?? '') ? 'mobile' : 'desktop'])
    return { ok: true }
  })
}
