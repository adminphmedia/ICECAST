import { createReadStream } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { type App, z, Id } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, stationOf } from '../auth.ts'
import { touchNode } from '../compile.ts'
import { invalid, notFound } from '../errors.ts'
import { mediaPath, storeMedia } from '../media.ts'
import { speechPath } from '../speech.ts'
import { run } from './nodes.ts'

const When = z.iso.datetime({ offset: true }), Uuid = z.uuid(), num = (a: number, b: number, d: number) => z.number().min(a).max(b).default(d)
/** Times are in seconds. The overlaps say how long the voice lies over the end of one song and over the beginning of the next. */
const Cut = z.object({
  fileId: Uuid, beforeFileId: Uuid.nullable().default(null), afterFileId: Uuid.nullable().default(null), cueIn: z.number().min(0).max(3600).default(0), cueOut: z.number().min(0.1).max(3600).nullable().default(null), gainDb: z.number().min(-24).max(24).nullable().default(null),
  overlapStart: num(0, 60, 3), overlapEnd: num(0, 60, 5), duckDb: num(-40, 0, -14), fadeSeconds: num(0.05, 5, 0.6),
})
const Body = Cut.extend({ name: z.string().trim().min(1).max(200), playAt: When.nullable().default(null) })
const ext = (m: Row) => `.${m.name.split('.').pop()!.toLowerCase()}`

/** Voices that presenters record in advance; the AutoDJ mixes them between two songs. */
export default async function (app: App) {
  const R = { config: { perm: 'media:read' as const } }, W = { config: { perm: 'media:write' as const } }, One = Id.extend({ voiceId: Uuid })
  const voiceFile = async (st: Row, id: string) => { const m = await one("select * from media_files where id=$1 and station_id=$2 and kind='voicetrack'", [id, st.id]); if (!m) throw invalid('fileId', 'not_found', 'Upload the recording first'); return m }
  const song = async (st: Row, path: string, id: string | null) => { if (!id) return null; const m = await one("select * from media_files where id=$1 and station_id=$2 and kind='music'", [id, st.id]); if (!m) throw invalid(path, 'not_found', 'The song is not in the library'); if (!(m.meta.cueOut ?? m.meta.seconds)) throw invalid(path, 'not_measured', 'The song is still being measured, try again in a minute'); return m }
  const load = async (st: Row, b: z.infer<typeof Cut>) => {
    const m = await voiceFile(st, b.fileId), end = Math.min(b.cueOut ?? Infinity, m.meta.seconds ?? Infinity)
    if (!(end > b.cueIn + 0.1)) throw invalid('cueIn', 'range', 'The beginning must be before the end')
    if (!await one("select 1 from sources where station_id=$1 and data->>'kind'='autodj'", [st.id])) throw invalid('fileId', 'no_autodj', 'Add an AutoDJ source to the station first')
    return { m, end: Number.isFinite(end) ? end : 0, before: await song(st, 'beforeFileId', b.beforeFileId), after: await song(st, 'afterFileId', b.afterFileId) }
  }
  const titleOf = (m: Row | undefined) => m ? { fileId: m.id as string, artist: (m.meta.artist ?? null) as string | null, title: (m.meta.title ?? m.name.replace(/\.[^.]+$/, '')) as string } : null
  const views = async (rows: Row[]) => {
    const files = new Map((await q('select id, name, meta from media_files where id=any($1)', [rows.flatMap(r => [r.file_id, r.before_file_id, r.after_file_id]).filter(Boolean)])).map(m => [m.id as string, m]))
    return rows.map(r => ({ id: r.id as string, name: r.name as string, fileId: r.file_id as string, status: r.status as 'ready' | 'played' | 'missed', playAt: r.play_at as Date | null, playedAt: r.played_at as Date | null, seconds: Math.round((r.data.cueOut - r.data.cueIn) * 100) / 100, ...r.data, rev: undefined, gainDb: (r.data.gainDb ?? files.get(r.file_id)?.meta.gainDb ?? 0) as number, before: titleOf(files.get(r.before_file_id)), after: titleOf(files.get(r.after_file_id)), beforeFileId: r.before_file_id as string | null, afterFileId: r.after_file_id as string | null, error: (r.data.error ?? null) as string | null, createdBy: r.created_by as string, createdAt: r.created_at as Date }))
  }
  const of = async (st: Row, id: string) => { const r = await one('select * from voice_tracks where id=$1 and station_id=$2', [id, st.id]); if (!r) throw notFound(); return r }
  const values = (b: z.infer<typeof Body>, end: number) => { const { name: _n, playAt: _p, fileId: _f, beforeFileId: _b, afterFileId: _a, gainDb, ...d } = b; return JSON.stringify({ ...d, rev: Date.now(), cueOut: end, ...(gainDb === null ? {} : { gainDb }) }) }

  app.post('/stations/:id/voice-recordings', { ...W, schema: { params: Id } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), f = await req.file(); if (!f) throw invalid('file', 'required', 'Choose a file')
    const m = await storeMedia(f, 'voicetrack', st.id)
    let a: { seconds: number; lufs: number | null; cueIn: number; cueOut: number; points: number[] }
    try { a = await run(st.node_id, 'media.analyse', { fileId: m.id, sha256: m.sha256, ext: ext(m) }, 60_000) } catch (e) { await q('delete from media_files where id=$1', [m.id]); await rm(mediaPath(m.id), { force: true }); throw e }
    // Speech a little above the music sounds equally loud.
    const gainDb = a.lufs === null ? 0 : Math.max(-12, Math.min(15, Math.round((-15 - a.lufs) * 10) / 10))
    await q('update media_files set meta=$2 where id=$1', [m.id, JSON.stringify({ seconds: a.seconds, lufs: a.lufs, gainDb, by: req.actor.username })])
    rep.code(201)
    return { fileId: m.id as string, seconds: a.seconds, lufs: a.lufs, gainDb, cueIn: a.cueIn, cueOut: a.cueOut, points: a.points }
  })
  app.get('/stations/:id/voice-tracks', { ...R, schema: { params: Id, querystring: z.object({ status: z.enum(['ready', 'played', 'missed']).optional() }) } }, async req => views(await q("select * from voice_tracks where station_id=$1 and ($2::text is null or status=$2) order by status='ready' desc, coalesce(played_at,play_at,created_at) desc limit 300", [(await stationOf(req, req.params.id)).id, req.query.status ?? null])))
  app.post('/stations/:id/voice-tracks', { ...W, schema: { params: Id, body: Body } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), b = req.body, l = await load(st, b)
    if (b.playAt && Date.parse(b.playAt) < Date.now() - 60e3) throw invalid('playAt', 'past', 'Choose a time in the future')
    const r = (await one('insert into voice_tracks(station_id,name,file_id,before_file_id,after_file_id,play_at,data,created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning *', [st.id, b.name, l.m.id, b.beforeFileId, b.afterFileId, b.playAt, values(b, l.end), req.actor.username]))!
    await touchNode(st.node_id); await audit(req, 'voice-track-create', `${st.name}: ${b.name}`); rep.code(201)
    return (await views([r]))[0]!
  })
  /** Saving one that has been on air already puts it on air again. */
  app.put('/stations/:id/voice-tracks/:voiceId', { ...W, schema: { params: One, body: Body } }, async req => {
    const st = await stationOf(req, req.params.id), old = await of(st, req.params.voiceId), b = req.body, l = await load(st, b)
    const r = (await one("update voice_tracks set name=$2,file_id=$3,before_file_id=$4,after_file_id=$5,play_at=$6,data=$7,status='ready',played_at=null where id=$1 returning *", [old.id, b.name, l.m.id, b.beforeFileId, b.afterFileId, b.playAt, values(b, l.end)]))!
    if (old.file_id !== l.m.id) await dropFile(old.file_id)
    await touchNode(st.node_id); await audit(req, 'voice-track-update', `${st.name}: ${b.name}`)
    return (await views([r]))[0]!
  })
  app.delete('/stations/:id/voice-tracks/:voiceId', { ...W, schema: { params: One } }, async (req, rep) => { const st = await stationOf(req, req.params.id), r = await of(st, req.params.voiceId); await q('delete from voice_tracks where id=$1', [r.id]); await dropFile(r.file_id); await touchNode(st.node_id); await audit(req, 'voice-track-delete', `${st.name}: ${r.name}`); rep.code(204) })
  app.get('/stations/:id/voice-tracks/:voiceId/audio', { ...R, schema: { params: One } }, async (req, rep) => { const st = await stationOf(req, req.params.id), m = await voiceFile(st, (await of(st, req.params.voiceId)).file_id); rep.type(m.content_type).header('Content-Length', m.size_bytes); return rep.send(createReadStream(mediaPath(m.id))) })
  /** The transition as it will sound, with eight seconds more on both sides. */
  app.post('/stations/:id/voice-tracks/preview', { config: { perm: 'media:write', rateLimit: { max: 60, timeWindow: '1 minute' } }, schema: { params: Id, body: Cut } }, async req => {
    const st = await stationOf(req, req.params.id), b = req.body, l = await load(st, b), side = (m: Row | null) => m && { id: m.id, ext: ext(m), cueIn: m.meta.cueIn ?? 0, cueOut: m.meta.cueOut ?? m.meta.seconds, gainDb: m.meta.gainDb ?? 0 }
    const id = (await one("insert into uploads(station_id,kind) values ($1,'preview') returning id", [st.id]))!.id as string
    const { fileId: _f, beforeFileId: _b, afterFileId: _a, gainDb, ...cut } = b
    const r = await run(st.node_id, 'voice.preview', { stationId: st.id, uploadId: id, before: side(l.before), after: side(l.after), voice: { ...cut, cueOut: l.end, gainDb: gainDb ?? l.m.meta.gainDb ?? 0, fileId: l.m.id, sha256: l.m.sha256, ext: ext(l.m) } }, 60_000) as { seconds: number; voiceAt: number; afterAt: number | null }
    return { ...r, audioUrl: `/api/v1/stations/${st.id}/voice-previews/${id}.mp3` }
  })
  app.get('/stations/:id/voice-previews/:file', { ...R, schema: { params: Id.extend({ file: z.string().regex(/^[0-9a-f-]{36}\.mp3$/) }) } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), u = await one("select id from uploads where id=$1 and station_id=$2 and kind='preview'", [req.params.file.slice(0, 36), st.id]); if (!u) throw notFound()
    const s = await stat(speechPath(u.id)).catch(() => { throw notFound() }); rep.type('audio/mpeg').header('Content-Length', s.size); return rep.send(createReadStream(speechPath(u.id)))
  })
}
const dropFile = async (id: string) => { if (await one('select 1 from voice_tracks where file_id=$1', [id])) return; await q("delete from media_files where id=$1 and kind='voicetrack'", [id]); await rm(mediaPath(id), { force: true }) }
/** What the server reports about a voice that was planned. */
export async function voiceEvent(stationId: string, id: string, played: boolean, at: Date, error: string | null): Promise<void> {
  await q("update voice_tracks set status=$3, played_at=$4, data=case when $5::text is null then data-'error' else data||jsonb_build_object('error',$5::text) end where id=$1 and station_id=$2 and status='ready'", [id, stationId, played ? 'played' : 'missed', played ? at : null, error])
}
export async function tendVoices(): Promise<void> {
  for (const r of await q("delete from voice_tracks where status<>'ready' and coalesce(played_at,play_at,created_at)<now()-interval '30 days' returning file_id")) await dropFile(r.file_id)
  for (const m of await q("select id from media_files m where kind='voicetrack' and created_at<now()-interval '1 day' and not exists (select 1 from voice_tracks v where v.file_id=m.id)")) await dropFile(m.id)
  for (const u of await q("delete from uploads where created_at<now()-interval '1 day' returning id")) await rm(speechPath(u.id), { force: true })
}
