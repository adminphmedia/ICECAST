import type { FastifyRequest } from 'fastify'
import { type App, z, Id, Paging, page, Range, range } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, settings, stationOf } from '../auth.ts'
import { encrypt, hashPassword, verifyPassword } from '../crypto.ts'
import { ApiError, invalid, notFound } from '../errors.ts'
import { checkSigned, cut, deleteClips, sendClip, segments, shareId, shareToken, signed, waitClip } from '../clips.ts'
import { archiveStorage, recordingDefaults, touchNode } from '../compile.ts'
import { env } from '../env.ts'
import { MASK } from '../icecast.ts'
import { length, subtract, union } from '../incidents.ts'
import { nodeOnline, nodeReport, stationReport } from '../live.ts'
import type { ArchiveStorage } from '../monitoring.ts'
import { sharePage } from '../player.ts'
import { title } from '../texts.ts'
import { langOf } from './monitoring.ts'
import { run } from './nodes.ts'

const R = { config: { perm: 'archive:read' as const } }, X = { config: { perm: 'archive:export' as const } }, W = { config: { perm: 'archive:write' as const } }, SYS = { config: { perm: 'system:write' as const } }
const Point = z.enum(['output', 'input']).default('output')
const At = z.iso.datetime({ offset: true })
/** Neighbouring files do not touch exactly; up to this many seconds it is not a gap. */
const TOLERANCE = 2
type Span = [number, number]

async function covered(stationId: string, point: string, from: Date, to: Date): Promise<Span[]> {
  return union((await segments(stationId, point, from, to)).filter(s => !s.damaged).map(s => [s.started_at.getTime(), s.ended_at.getTime() + TOLERANCE * 1000] as Span))
}
/** From when a recording can be expected: the first one that was ever made, but nothing older than the retention. */
async function begin(st: Row, point: string, from: Date): Promise<number> {
  const f = (await one('select min(started_at) t from archive_segments where station_id=$1 and point=$2', [st.id, point]))?.t
  return f ? Math.max(from.getTime(), f.getTime(), Date.now() - (st.recording?.retentionDays ?? 30) * 86400e3) : Infinity
}
/** The file being recorded right now is listed only when it is finished. */
const writing = (st: Row, to: Date) => Math.min(to.getTime(), Date.now() - ((st.recording?.segmentMinutes ?? 10) * 60 + 60) * 1000)
export async function completeness(st: Row, point: string, from: Date, to: Date): Promise<{ percent: number | null; missingSeconds: number }> {
  const a = await begin(st, point, from), b = writing(st, to)
  if (a >= b) return { percent: null, missingSeconds: 0 }
  const miss = length(subtract([[a, b]], await covered(st.id, point, from, to)))
  return { percent: Math.round((1 - miss / (b - a)) * 1e4) / 100, missingSeconds: Math.round(miss / 1000) }
}
/** A recording that somebody may still need is never deleted by itself. */
export const PROTECTED = 'exists (select 1 from protected_ranges r where r.station_id=a.station_id and r.from_at<a.ended_at and r.to_at>a.started_at and (r.until_at is null or r.until_at>now()))'

const RecordingBody = z.object({
  enabled: z.boolean(), points: z.array(z.enum(['input', 'output'])).min(1).max(2), mode: z.enum(['copy', 'encode']).default('copy'), profileId: z.uuid().nullable().default(null),
  segmentMinutes: z.number().int().refine(n => [1, 5, 10, 15, 30, 60].includes(n), 'Use 1, 5, 10, 15, 30 or 60').default(10), retentionDays: z.number().int().min(1).max(3650), storage: z.enum(['local', 'remote', 'both']).default('local'),
}).refine(b => b.mode === 'copy' || b.profileId, { path: ['profileId'], message: 'Choose the format of the recording' })
const StorageBody = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }), z.object({ type: z.literal('nas') }),
  z.object({ type: z.literal('s3'), endpoint: z.url({ protocol: /^https?$/ }).max(500), region: z.string().min(1).max(60).default('us-east-1'), bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,62}$/), prefix: z.string().regex(/^([\w.-]+\/)*$/, 'Letters and digits, ending with /').max(200).default(''), accessKey: z.string().min(1).max(200), secretKey: z.string().min(1).max(200), lockDays: z.number().int().min(1).max(3650).nullable().default(null) }),
])
const Period = z.object({ from: At, to: At, point: Point })
function period(b: { from: string; to: string }, maxHours: number): { from: Date; to: Date } {
  const from = new Date(b.from), to = new Date(b.to)
  if (to <= from) throw invalid('to', 'range', 'The end must be after the start')
  if (to.getTime() - from.getTime() > maxHours * 3600e3) throw invalid('to', 'too_long', `At most ${maxHours} hours at once`)
  return { from, to }
}

export default async function (app: App) {
  const ask = (req: FastifyRequest) => stationOf(req, (req.params as { id: string }).id)
  const log = (req: FastifyRequest, action: string, st: Row, d: object = {}) => audit(req, `archive-${action}`, st.name, { stationId: st.id, ...d })
  const nameOf = (st: Row, from: Date) => `${st.slug} ${new Intl.DateTimeFormat('sv-SE', { timeZone: st.data.timezone || 'Europe/Prague', dateStyle: 'short', timeStyle: 'medium' }).format(from).replaceAll(':', '-')}`

  // ---- settings -----------------------------------------------------------------------------------
  const recording = async (st: Row) => {
    const u = await q('select point, count(*) n, sum(size_bytes)::bigint b, sum(size_bytes) filter (where local)::bigint l, sum(size_bytes) filter (where remote)::bigint r, min(started_at) f, max(ended_at) t from archive_segments where station_id=$1 group by point', [st.id]), day = await one("select sum(size_bytes)::float8 b, sum(extract(epoch from ended_at-started_at))::float8 s from archive_segments where station_id=$1 and ended_at>now()-interval '2 days'", [st.id])
    const rec = { ...recordingDefaults, ...st.recording }, perDay = day?.s ? day.b / day.s * 86400 * rec.points.length : null
    return { ...rec, recorders: stationReport(st.node_id, st.id)?.recorders ?? [], usage: { bytes: u.reduce((n, x) => n + x.b, 0), localBytes: u.reduce((n, x) => n + (x.l ?? 0), 0), remoteBytes: u.reduce((n, x) => n + (x.r ?? 0), 0), oldest: u.map(x => x.f).sort((a, b) => a - b)[0] ?? null, newest: u.map(x => x.t).sort((a, b) => b - a)[0] ?? null, bytesPerDay: perDay === null ? null : Math.round(perDay), expectedBytes: perDay === null ? null : Math.round(perDay * rec.retentionDays) } }
  }
  app.get('/stations/:id/recording', { ...R, schema: { params: Id } }, async req => recording(await ask(req)))
  app.put('/stations/:id/recording', { ...W, schema: { params: Id, querystring: z.object({ dryRun: z.enum(['0', '1']).default('0') }), body: RecordingBody } }, async req => {
    const st = await ask(req), b = req.body
    if (b.profileId && !await one('select 1 from encoder_profiles where id=$1', [b.profileId])) throw invalid('profileId', 'not_found', 'Unknown profile')
    if (b.storage !== 'local' && !await archiveStorage()) throw invalid('storage', 'not_configured', 'Set up the NAS or S3 storage first')
    // Sealed recordings stay as long as was promised, so the retention cannot be made shorter than that.
    const sealed = st.recording?.seal as { enabled: boolean; keepDays: number } | undefined
    if (sealed?.enabled && (!b.enabled || b.retentionDays < sealed.keepDays)) throw invalid(b.enabled ? 'retentionDays' : 'enabled', 'sealed', `The sealed archive keeps recordings for ${sealed.keepDays} days. Turn it off first`)
    // Said before saving: a shorter retention deletes recordings.
    const less = (await one(`select count(*) n, coalesce(sum(size_bytes),0)::bigint b from archive_segments a where station_id=$1 and ended_at<now()-make_interval(days=>$2) and (keep_until is null or keep_until<now()) and not ${PROTECTED}`, [st.id, b.retentionDays]))!
    if (req.query.dryRun === '1') return { wouldDelete: { files: less.n, bytes: less.b } }
    const s = (await one('update stations set recording=$2 where id=$1 returning *', [st.id, JSON.stringify({ ...b, ...(sealed ? { seal: sealed } : {}) })]))!
    await touchNode(st.node_id)
    await log(req, 'settings', st, b)
    return recording(s)
  })
  const storageView = async () => {
    const v = (await one("select value from settings where key='archive-storage'"))?.value ?? { type: 'none' }
    return { ...v, ...(v.secretKey ? { secretKey: MASK } : {}), nodes: (await q('select id, name from nodes order by created_at')).map(n => {
      const r = nodeReport(n.id)
      return { nodeId: n.id, name: n.name, localTotalBytes: r?.host.diskTotalBytes ?? null, localFreeBytes: r ? r.host.diskTotalBytes - r.host.diskUsedBytes : null, remoteTotalBytes: r?.storage?.totalBytes ?? null, remoteFreeBytes: r?.storage?.freeBytes ?? null, waitingFiles: r?.storage?.waiting ?? null, error: r?.storage?.error ?? null }
    }) }
  }
  const readStorage = async (b: z.infer<typeof StorageBody>): Promise<ArchiveStorage | null> => {
    if (b.type !== 's3') return b.type === 'nas' ? b : null
    const old = await archiveStorage()
    if (b.secretKey === MASK) { if (old?.type !== 's3') throw invalid('secretKey', 'required', 'Enter the secret key'); return { ...b, secretKey: old.secretKey } }
    return b
  }
  app.get('/archive/storage', SYS, storageView)
  app.put('/archive/storage', { ...SYS, schema: { body: StorageBody } }, async req => {
    const s = await readStorage(req.body)
    if ((s?.type ?? 'none') !== ((await archiveStorage())?.type ?? 'none') && await one('select 1 from archive_segments where remote and not local limit 1')) throw new ApiError(409, 'conflict', 'Some recordings are only on the present storage')
    if (!s) await q("update stations set recording=recording||'{\"storage\":\"local\"}' where recording->>'storage'<>'local'")
    await q("insert into settings values ('archive-storage',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify(!s ? { type: 'none' } : s.type === 's3' ? { ...s, secretKey: encrypt(s.secretKey) } : s)])
    for (const n of await q('select id from nodes')) await touchNode(n.id)
    await audit(req, 'archive-storage', s?.type ?? 'none')
    return storageView()
  })
  /** Writes, reads and deletes a small file from every server. */
  app.post('/archive/storage/test', { ...SYS, schema: { body: StorageBody } }, async req => {
    const s = await readStorage(req.body)
    if (!s) throw invalid('type', 'required', 'Choose a storage')
    return { results: await Promise.all((await q('select id, name from nodes order by created_at')).map(async n => { try { const r = await run(n.id, 'archive.test-storage', { storage: s }, 60_000) as { totalBytes?: number; freeBytes?: number; lock?: boolean } | null; return { nodeId: n.id, name: n.name, ok: true, error: null, freeBytes: r?.freeBytes ?? null, lock: r?.lock ?? null } } catch (e) { return { nodeId: n.id, name: n.name, ok: false, error: (e as Error).message, freeBytes: null, lock: null } } })) }
  })

  // ---- timeline -------------------------------------------------------------------------------------
  const Look = Range.extend({ point: Point, lang: z.enum(['cs', 'en']).optional() })
  app.get('/stations/:id/archive/timeline', { ...R, schema: { params: Id, querystring: Look } }, async req => {
    const st = await ask(req), { from, to } = range(req.query), p = req.query.point, lang = langOf(req)
    if (to.getTime() - from.getTime() > 8 * 86400e3) throw invalid('from', 'range', 'At most 8 days at once')
    const [seg, tracks, inc, prot, a] = await Promise.all([
      segments(st.id, p, from, to), q('select time, artist, title from tracks where station_id=$1 and time>=$2 and time<$3 order by time limit 5000', [st.id, from, to]),
      q("select * from incidents where (station_id=$1 or (station_id is null and node_id=$2 and type='node-offline')) and started_at<$4 and coalesce(ended_at,now())>$3 order by started_at", [st.id, st.node_id, from, to]), q('select * from protected_ranges where station_id=$1 and from_at<$3 and to_at>$2', [st.id, from, to]), begin(st, p, from),
    ])
    const span = (x: Span) => ({ from: new Date(x[0]), to: new Date(x[1]) }), have = await covered(st.id, p, from, to), b = writing(st, to)
    return {
      segments: [...have.map(x => ({ from: new Date(Math.max(x[0], from.getTime())), to: new Date(Math.min(x[1] - TOLERANCE * 1000, to.getTime())), ok: true })), ...seg.filter(s => s.damaged).map(s => ({ from: s.started_at, to: s.ended_at, ok: false }))], gaps: st.recording?.enabled && a < b ? subtract([[a, b]], have).map(span) : [], recordedUntil: seg.at(-1)?.ended_at ?? null,
      tracks: tracks.map(t => ({ time: t.time, artist: t.artist, title: t.title })), incidents: inc.map(i => ({ id: i.id, from: i.started_at, to: i.ended_at, severity: i.severity, title: title(i.type, i.params.name ?? '', lang) })), protected: prot.map(r => ({ id: r.id, from: r.from_at, to: r.to_at, reason: r.reason })), programmes: [],
    }
  })
  app.get('/stations/:id/archive/completeness', { ...R, schema: { params: Id, querystring: Look } }, async req => {
    const st = await ask(req), { from, to } = range(req.query), p = req.query.point, a = await begin(st, p, from), b = writing(st, to), tz = st.data.timezone || (await settings()).timezone, day = new Intl.DateTimeFormat('sv-SE', { timeZone: tz })
    if (to.getTime() - from.getTime() > 100 * 86400e3) throw invalid('from', 'range', 'At most 100 days at once')
    const miss = a < b ? subtract([[a, b]], await covered(st.id, p, from, to)) : [], days = new Map<string, { total: number; missing: number }>()
    for (let t = a; t < b;) { const e = Math.min(b, Math.floor(t / 3600e3) * 3600e3 + 3600e3), k = day.format(t), d = days.get(k) ?? { total: 0, missing: 0 }; d.total += e - t; d.missing += (e - t) - length(subtract([[t, e]], miss)); days.set(k, d); t = e }
    const bad = await q('select started_at, ended_at from archive_segments where station_id=$1 and point=$2 and damaged and started_at<$4 and ended_at>$3 order by started_at', [st.id, p, from, to]), checked = await one('select count(*) n, count(checked_at) c from archive_segments where station_id=$1 and point=$2 and started_at<$4 and ended_at>$3', [st.id, p, from, to])
    return { ...await completeness(st, p, from, to), days: [...days].map(([date, d]) => ({ date, percent: Math.round((1 - d.missing / d.total) * 1e4) / 100, missingSeconds: Math.round(d.missing / 1000) })), gaps: miss.slice(-500).map(([x, y]) => ({ from: new Date(x), to: new Date(y), seconds: Math.round((y - x) / 1000) })), damaged: bad.map(s => ({ from: s.started_at, to: s.ended_at })), files: checked!.n, verifiedFiles: checked!.c }
  })
  /** Reads the files again and compares their checksums. All of them are also checked once a week. */
  app.post('/stations/:id/archive/verify', { ...X, schema: { params: Id, body: Period } }, async req => {
    const st = await ask(req), { from, to } = period(req.body, 31 * 24), list = await segments(st.id, req.body.point, from, to)
    void verify(list).catch(err => req.log.error({ err }, 'verify'))
    await log(req, 'verify', st, { from, to })
    return { files: list.length }
  })

  // ---- playing and exporting ----------------------------------------------------------------------------
  const own = (c: Row) => ({ id: c.id, name: c.name, point: c.point, format: c.format, from: c.from_at, to: c.to_at, status: c.status, error: c.error, sizeBytes: c.size_bytes, createdBy: c.created_by, createdAt: c.created_at, expiresAt: c.expires_at, url: c.status === 'ready' ? signed(`/clips/${c.id}`, 3600).url : null })
  app.get('/stations/:id/archive/play', { ...R, schema: { params: Id, querystring: Period } }, async req => {
    const st = await ask(req), p = req.query, { from, to } = period(p, 1)
    // The end of a period that is still being recorded may be missing, so only finished ones are kept for the next listener.
    const have = await one("select * from clips where station_id=$1 and kind='play' and point=$2 and from_at=$3 and to_at=$4 and status<>'failed' and expires_at>now()+interval '1 hour' and to_at<created_at-interval '2 hours'", [st.id, p.point, from, to])
    const c = await waitClip((have ?? await cut({ station: st, kind: 'play', point: p.point, from, to, format: 'original', name: nameOf(st, from), createdBy: req.actor.username, expiresAt: new Date(Date.now() + 6 * 3600e3) })).id, 50_000)
    if (c.status !== 'ready') throw new ApiError(504, 'timeout', 'Reading the recording takes too long, try a shorter period')
    await log(req, 'play', st, { from, to })
    return { ...signed(`/clips/${c.id}`, 3600), from, to }
  })
  app.get('/clips/:id', { config: { perm: 'public' }, schema: { hide: true, params: Id, querystring: z.object({ exp: z.coerce.number(), sig: z.string().max(100), download: z.enum(['0', '1']).default('0') }) } }, async (req, rep) => {
    checkSigned(`/clips/${req.params.id}`, req.query)
    const c = await one("select * from clips where id=$1 and status='ready'", [req.params.id])
    if (!c) throw notFound()
    return sendClip(req, rep, c, req.query.download === '1')
  })
  app.get('/stations/:id/spectrogram', { ...R, schema: { params: Id, querystring: Period } }, async (req, rep) => {
    const st = await ask(req), { from, to } = period(req.query, 1), c = await waitClip((await cut({ station: st, kind: 'spectrogram', point: req.query.point, from, to, format: 'png', name: `${nameOf(st, from)} spectrogram`, createdBy: req.actor.username, expiresAt: new Date(Date.now() + 3600e3) })).id, 50_000)
    if (c.status !== 'ready') throw new ApiError(504, 'timeout', 'Try a shorter period')
    return sendClip(req, rep, c, false)
  })
  app.get('/stations/:id/archive/exports', { ...X, schema: { params: Id } }, async req => (await q("select * from clips where station_id=$1 and kind='export' order by created_at desc limit 200", [(await ask(req)).id])).map(own))
  app.post('/stations/:id/archive/exports', { ...X, schema: { params: Id, body: Period.extend({ format: z.enum(['original', 'mp3', 'aac', 'wav', 'flac']).default('original'), name: z.string().trim().min(1).max(150).optional() }) } }, async (req, rep) => {
    const st = await ask(req), b = req.body, { from, to } = period(b, 24), c = await cut({ station: st, kind: 'export', point: b.point, from, to, format: b.format, name: b.name ?? nameOf(st, from), createdBy: req.actor.username, expiresAt: new Date(Date.now() + 7 * 86400e3) })
    await log(req, 'export', st, { from, to, format: b.format })
    rep.code(202)
    return own(c)
  })
  app.get('/stations/:id/archive/exports/:clipId', { ...X, schema: { params: Id.extend({ clipId: z.uuid() }) } }, async req => { const c = await one("select * from clips where id=$1 and station_id=$2 and kind='export'", [req.params.clipId, (await ask(req)).id]); if (!c) throw notFound(); return own(c) })
  app.delete('/stations/:id/archive/exports/:clipId', { ...X, schema: { params: Id.extend({ clipId: z.uuid() }) } }, async (req, rep) => { const st = await ask(req); await deleteClips("id=$1 and station_id=$2 and kind='export'", [req.params.clipId, st.id]); rep.code(204) })

  // ---- sharing --------------------------------------------------------------------------------------------
  const share = (c: Row) => ({ ...own(c), url: `${env.publicUrl}/share/${shareToken(c.id)}`, hasPassword: !!c.password_hash, allowDownload: c.downloadable, opens: c.opens })
  app.get('/stations/:id/archive/shares', { ...X, schema: { params: Id } }, async req => (await q("select * from clips where station_id=$1 and kind='share' order by created_at desc limit 200", [(await ask(req)).id])).map(share))
  app.post('/stations/:id/archive/shares', { ...X, schema: { params: Id, body: Period.extend({ expiresAt: At, password: z.string().min(4).max(200).nullable().default(null), allowDownload: z.boolean().default(false), name: z.string().trim().min(1).max(150).optional() }) } }, async (req, rep) => {
    const st = await ask(req), b = req.body, { from, to } = period(b, 6), until = new Date(b.expiresAt)
    if (until <= new Date() || until.getTime() > Date.now() + 366 * 86400e3) throw invalid('expiresAt', 'range', 'Choose a date within a year')
    const c = await cut({ station: st, kind: 'share', point: b.point, from, to, format: 'mp3', name: b.name ?? nameOf(st, from), createdBy: req.actor.username, expiresAt: until, passwordHash: b.password ? await hashPassword(b.password) : null, downloadable: b.allowDownload })
    await log(req, 'share', st, { from, to, until })
    rep.code(201)
    return share(c)
  })
  app.delete('/stations/:id/archive/shares/:clipId', { ...X, schema: { params: Id.extend({ clipId: z.uuid() }) } }, async (req, rep) => { const st = await ask(req); await deleteClips("id=$1 and station_id=$2 and kind='share'", [req.params.clipId, st.id]); await log(req, 'share-delete', st); rep.code(204) })

  // ---- protection and access log ------------------------------------------------------------------------------
  const prot = (r: Row) => ({ id: r.id, from: r.from_at, to: r.to_at, reason: r.reason, until: r.until_at, createdBy: r.created_by, createdAt: r.created_at })
  app.get('/stations/:id/archive/protect', { ...R, schema: { params: Id } }, async req => (await q('select * from protected_ranges where station_id=$1 order by from_at desc', [(await ask(req)).id])).map(prot))
  app.post('/stations/:id/archive/protect', { ...W, schema: { params: Id, body: z.object({ from: At, to: At, reason: z.string().trim().min(1).max(500), until: At.nullable().default(null) }) } }, async (req, rep) => {
    const st = await ask(req), b = req.body, { from, to } = period(b, 366 * 24), r = await one('insert into protected_ranges(station_id,from_at,to_at,reason,until_at,created_by) values ($1,$2,$3,$4,$5,$6) returning *', [st.id, from, to, b.reason, b.until, req.actor.username])
    await log(req, 'protect', st, b)
    rep.code(201)
    return prot(r!)
  })
  app.delete('/stations/:id/archive/protect/:rangeId', { ...W, schema: { params: Id.extend({ rangeId: z.uuid() }) } }, async (req, rep) => { const st = await ask(req), r = await one('delete from protected_ranges where id=$1 and station_id=$2 returning *', [req.params.rangeId, st.id]); if (!r) throw notFound(); await log(req, 'unprotect', st, { from: r.from_at, to: r.to_at }); rep.code(204) })
  app.get('/stations/:id/archive/access', { ...W, schema: { params: Id, querystring: Paging } }, async req => page(req.query, "audit_log where action like 'archive-%' and detail->>'stationId'=$1", 'id desc', [(await ask(req)).id], a => { const { stationId: _s, ...detail } = a.detail; return { time: a.time, username: a.username, action: a.action.slice(8), detail, ip: a.ip } }))
}

/** Public page of a shared piece. It has its own address, outside /api. */
export async function shares(app: App): Promise<void> {
  const o = { config: { perm: 'public' as const, rateLimit: { max: 30, timeWindow: '1 minute' } } }, T = z.object({ token: z.string().max(100) })
  const get = async (token: string) => { const id = shareId(token), c = id ? await one("select c.*, s.name station, s.data->>'color' color, s.data->>'timezone' timezone from clips c join stations s on s.id=c.station_id where c.id=$1 and c.kind='share' and c.expires_at>now()", [id]) : null; if (!c) throw notFound(); return c }
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 2000 }, (_r, b, done) => done(null, Object.fromEntries(new URLSearchParams(b as string))))
  const show = async (req: FastifyRequest, c: Row, open: boolean, wrong = false) => {
    if (open && c.status === 'ready') await q('update clips set opens=opens+1 where id=$1', [c.id])
    const left = Math.min(6 * 3600, Math.floor((c.expires_at.getTime() - Date.now()) / 1000))
    return sharePage({ name: c.name, station: c.station, color: c.color, timezone: c.timezone || 'Europe/Prague', from: c.from_at, to: c.to_at, status: c.status, audioUrl: open && c.status === 'ready' ? signed(`/clips/${c.id}`, left).url : null, download: c.downloadable, wrong, lang: /^\s*(cs|sk)/i.test(req.headers['accept-language'] ?? '') ? 'cs' : 'en' })
  }
  app.get('/share/:token', { ...o, schema: { hide: true, params: T } }, async (req, rep) => { const c = await get(req.params.token); rep.type('text/html; charset=utf-8').header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex'); return show(req, c, !c.password_hash) })
  app.post('/share/:token', { config: { perm: 'public', rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { hide: true, params: T, body: z.object({ password: z.string().max(200) }) } }, async (req, rep) => {
    const c = await get(req.params.token), ok = !c.password_hash || await verifyPassword(req.body.password, c.password_hash)
    rep.code(ok ? 200 : 403).type('text/html; charset=utf-8').header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
    return show(req, c, ok, !ok)
  })
}

// ---- upkeep ---------------------------------------------------------------------------------------------------

async function verify(list: Row[]): Promise<void> {
  for (const [node, all] of Map.groupBy(list, s => s.node_id as string)) for (let i = 0; i < all.length && nodeOnline(node); i += 20) {
    const part = all.slice(i, i + 20), bad = await run(node, 'archive.verify', { files: part.map(s => ({ path: s.path, sha256: s.sha256, local: s.local })) }, 900_000) as string[]
    await q('update archive_segments set checked_at=now(), damaged=(path=any($2)) where id=any($1)', [part.map(s => s.id), bad])
  }
}
/** Retention. A row disappears only after the server has confirmed that the file is gone. */
export async function upkeep(): Promise<void> {
  await q('update archive_segments a set orphaned_at=now() where orphaned_at is null and not exists (select 1 from stations s where s.id=a.station_id)')
  await q('update archive_segments a set orphaned_at=null where orphaned_at is not null and exists (select 1 from stations s where s.id=a.station_id)')
  for (const n of await q('select id from nodes')) for (let round = 0; round < 50 && nodeOnline(n.id); round++) {
    const old = await q(`select a.* from archive_segments a left join stations s on s.id=a.station_id where a.node_id=$1 and (a.keep_until is null or a.keep_until<now()) and (a.orphaned_at<now()-interval '7 days' or (s.id is not null and s.recording ? 'retentionDays' and a.ended_at<now()-make_interval(days=>(s.recording->>'retentionDays')::int) and not ${PROTECTED})) order by a.ended_at limit 200`, [n.id])
    if (!old.length) break
    const gone = await run(n.id, 'archive.delete', { files: old.map(s => ({ path: s.path, local: s.local, remote: s.remote })) }, 600_000) as string[]
    await q('delete from archive_segments where node_id=$1 and path=any($2)', [n.id, gone])
    if (!gone.length) break
  }
  await deleteClips('expires_at<now()')
  await deleteClips("kind='incident' and created_at<now()-interval '400 days'")
  await deleteClips("status='failed' and created_at<now()-interval '1 day' and kind<>'share'")
  await verify(await q("select * from archive_segments where ended_at<now()-interval '1 day' and (checked_at is null or checked_at<now()-interval '7 days') order by checked_at nulls first limit 400"))
}
