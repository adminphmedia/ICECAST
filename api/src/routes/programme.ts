import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import type { FastifyRequest } from 'fastify'
import { type App, z, Id, Paging, page, Range } from '../http.ts'
import { q, one, tx, type Row } from '../db.ts'
import { audit, settings, stationOf } from '../auth.ts'
import { encrypt, hashPassword, randomPassword } from '../crypto.ts'
import { env } from '../env.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { playlistTracks, touchNode } from '../compile.ts'
import { analyse, artworkUrl, DAMAGED, matchList, readList, readTags, review, songView, storageUse } from '../library.ts'
import { storeImage } from '../playout.ts'
import { command, stationReport } from '../live.ts'
import { mediaPath, storeMedia } from '../media.ts'
import { collisions, dateIn, occurrences, type Occurrence, type Programme, weekday, zoned } from '../schedule.ts'
import { signed } from '../clips.ts'
import { csv } from '../tables.ts'
import { run } from './nodes.ts'
import { dropTake, keepTakes, TAKES, takeView } from './takes.ts'

const R = { config: { perm: 'media:read' as const } }, W = { config: { perm: 'media:write' as const } }, SW = { config: { perm: 'stations:write' as const } }, SR = { config: { perm: 'stations:read' as const } }
const Clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use the form 14:30'), Day = z.iso.date(), Days = z.array(z.number().int().min(1).max(7)).max(7)
const text = (n: number) => z.string().trim().max(n).nullable()
const PlaylistBody = z.object({
  name: z.string().trim().min(1).max(100), enabled: z.boolean().default(true), kind: z.enum(['rotation', 'songs', 'minutes', 'hourly', 'plan']).default('rotation'), order: z.enum(['shuffle', 'random', 'sequential']).default('shuffle'), weight: z.number().int().min(1).max(100).default(10),
  everySongs: z.number().int().min(1).max(100).default(4), everyMinutes: z.number().int().min(1).max(720).default(30), atMinute: z.number().int().min(0).max(59).default(0), interrupt: z.boolean().default(false), music: z.boolean().default(true),
  days: Days.default([]), fromTime: Clock.nullable().default(null), toTime: Clock.nullable().default(null), fileIds: z.array(z.uuid()).max(20_000).default([]), categories: z.array(z.string().max(100)).max(100).default([]), folders: z.array(z.string().max(300)).max(100).default([]),
  /** A group: songs come from these playlists in turn, `songs` from each. Left out = as it was. */
  members: z.array(z.object({ playlistId: z.uuid(), songs: z.number().int().min(1).max(100).default(1) })).max(50).optional(),
})
const SongBody = z.object({
  artist: text(300), title: text(300), album: text(300), genre: text(100), year: z.number().int().min(1000).max(2100).nullable(), isrc: z.string().regex(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/, 'Twelve characters, for example CZA012400001').nullable(), composer: text(500), publisher: text(300),
  category: text(100), folder: z.string().regex(/^[^\\\0<>"|?*]{0,300}$/).refine(f => !/(^|\/)\.\.?(\/|$)|^\/|\/$|\/\//.test(f), 'Use the form Folder/Subfolder'), cueIn: z.number().min(0).nullable(), cueOut: z.number().min(0).nullable(), gainDb: z.number().min(-30).max(30), weight: z.number().min(0.1).max(10), onDemand: z.boolean(), custom: z.record(z.string().max(50), z.string().max(500)),
  fadeIn: z.number().min(0).max(15).nullable(), fadeOut: z.number().min(0).max(15).nullable(), overlap: z.number().min(0).max(15).nullable(),
}).partial()
const ProgrammeBody = z.object({
  title: z.string().trim().min(1).max(200), description: text(4000).default(null), host: text(200).default(null), artworkUrl: z.url({ protocol: /^https?$/ }).max(1000).nullable().default(null), color: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().default(null),
  kind: z.enum(['info', 'playlist', 'source', 'live']).default('info'), refId: z.uuid().nullable().default(null), outputIds: z.array(z.uuid()).min(1).nullable().default(null), days: Days.default([]), date: Day.nullable().default(null), validFrom: Day.nullable().default(null), validTo: Day.nullable().default(null),
  startTime: Clock, durationMinutes: z.number().int().min(1).max(1440), podcastId: z.uuid().nullable().default(null), recordInput: z.boolean().default(false),
}).superRefine((p, c) => {
  if (!p.days.length && !p.date) c.addIssue({ code: 'custom', path: ['date'], message: 'Choose the days or a date' })
  if (p.days.length && p.date) c.addIssue({ code: 'custom', path: ['date'], message: 'Choose either the days or a date' })
  if (p.kind !== 'info' && !p.refId) c.addIssue({ code: 'custom', path: ['refId'], message: { playlist: 'Choose a playlist', source: 'Choose a source', live: 'Choose a presenter' }[p.kind] })
})
const DjBody = z.object({ name: z.string().trim().min(1).max(100), username: z.string().regex(/^[^\s:]{1,60}$/).optional(), password: z.string().min(8).max(200).optional(), enabled: z.boolean().default(true), windows: z.array(z.object({ days: Days.min(1), from: Clock, to: Clock })).max(50).default([]), onlySchedule: z.boolean().default(false), record: z.boolean().default(false),
  /** How long recordings of the entries are kept, null = for ever. */ keepDays: z.number().int().min(1).max(3650).nullable().optional(), /** Songs of the station may be used in the web studio. */ library: z.boolean().optional() })
/** `auto` marks what the server has planned on its own. */
const programmeView = (p: Row) => ({ id: p.id, auto: false as boolean, ...(p.data as Programme) })
const playlistView = (p: Row, music: Row[], all: Row[]) => { const t = playlistTracks(p, music, all); return { id: p.id, name: p.name, enabled: p.enabled, members: [], ...p.data, trackCount: t.length, seconds: Math.round(t.reduce((n, m) => n + (m.meta.seconds ?? 0), 0)) } }

export const zoneOf = async (st: Row) => (st.data.timezone as string) || (await settings()).timezone
export async function programmeOf(st: Row, from: Date, to: Date): Promise<Occurrence[]> { return occurrences(await q('select * from programmes where station_id=$1', [st.id]), from, to, await zoneOf(st)) }

export default async function (app: App) {
  const ask = (req: FastifyRequest) => stationOf(req, (req.params as { id: string }).id), changed = (st: Row) => touchNode(st.node_id)
  const music = (st: Row) => q("select * from media_files where station_id=$1 and kind='music' order by lower(meta->>'artist'), lower(coalesce(meta->>'title',name))", [st.id])
  const lists = (st: Row) => q('select * from playlists where station_id=$1 order by position, created_at', [st.id])
  /** A song for lists, without the points for drawing. */
  const brief = (m: Row, st: Row) => { const { points: _p, ...x } = songView(m) as Row; return { ...x, artworkUrl: artworkUrl(st.slug, m) } as Row }
  const songOf = async (st: Row, id: string) => { const m = await one("select * from media_files where id=$1 and station_id=$2 and kind='music'", [id, st.id]); if (!m) throw notFound(); return m }
  const File = Id.extend({ fileId: z.uuid() })

  // ---- library --------------------------------------------------------------------------------------
  app.get('/stations/:id/library', { ...R, schema: { params: Id, querystring: Paging.extend({ search: z.string().max(100).optional(), category: z.string().max(100).optional(), folder: z.string().max(300).optional(), playlistId: z.uuid().optional(), missing: z.enum(['artist', 'isrc', 'composer', 'category']).optional(), check: z.enum(['duplicates', 'unassigned', 'unreadable']).optional(), sort: z.enum(['artist', 'title', 'created', 'seconds']).default('artist') }) } }, async req => {
    const st = await ask(req), f = req.query, p = f.playlistId ? await playlistOf(st, f.playlistId) : null, all = p || f.check ? await music(st) : [], bad = f.check && review(all, await lists(st)), found = bad && (f.check === 'duplicates' ? bad.duplicates.flatMap(d => d.songs) : bad[f.check!]).map(m => m.id), mine = p && playlistTracks(p, all, await lists(st)).map(m => m.id), ids = found && mine ? found.filter(i => mine.includes(i)) : found || mine
    const r = await page(f, "media_files where station_id=$1 and kind='music' and ($2::text is null or concat_ws(' ',name,meta->>'artist',meta->>'title',meta->>'album') ilike '%'||$2||'%') and ($3::text is null or meta->>'category'=$3) and ($4::text is null or coalesce(meta->>'folder','')=$4) and ($5::uuid[] is null or id=any($5)) and ($6::text is null or coalesce(meta->>$6,'')='')",
      { artist: "lower(meta->>'artist') nulls last, lower(coalesce(meta->>'title',name))", title: "lower(coalesce(meta->>'title',name))", created: 'created_at desc', seconds: "(meta->>'seconds')::float8 desc nulls last" }[f.sort], [st.id, f.search || null, f.category ?? null, f.folder ?? null, ids, f.missing ?? null], m => brief(m, st))
    return r
  })
  app.get('/stations/:id/library/folders', { ...R, schema: { params: Id } }, async req => {
    const m = await music(await ask(req)), count = (k: string) => [...Map.groupBy(m, x => (x.meta[k] ?? '') as string)].filter(([n]) => n || k === 'folder').map(([name, l]) => ({ name, count: l.length })).sort((a, b) => a.name.localeCompare(b.name))
    return { folders: count('folder'), categories: count('category'), genres: count('genre') }
  })
  app.get('/stations/:id/library/export.csv', { ...R, schema: { params: Id, querystring: z.object({ lang: z.enum(['cs', 'en']).default('cs') }) } }, async (req, rep) => {
    const st = await ask(req), cs = req.query.lang === 'cs', keys = ['artist', 'title', 'album', 'genre', 'year', 'isrc', 'composer', 'publisher', 'category', 'folder', 'seconds', 'cueIn', 'cueOut', 'gainDb', 'weight'] as const
    rep.type('text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${st.slug}-library.csv"`)
    return csv([['id', cs ? 'soubor' : 'file', ...keys], ...(await music(st)).map(m => [m.id, m.name, ...keys.map(k => m.meta[k] ?? '')])], cs)
  })
  app.post('/stations/:id/library', { ...W, schema: { params: Id, querystring: z.object({ folder: z.string().max(300).default(''), category: z.string().max(100).optional() }) } }, async (req, rep) => {
    const st = await ask(req), use = await storageUse(st.id), quota = st.data.storageQuotaBytes as number | null
    if (quota && use.usedBytes >= quota) throw new ApiError(409, 'quota_exceeded', 'The storage of the station is full')
    const f = await req.file()
    if (!f) throw invalid('file', 'required', 'Choose a file')
    const m = await readTags(await storeMedia(f, 'music', st.id), SongBody.shape.folder.unwrap().parse(req.query.folder), req.query.category ?? null)
    await changed(st)
    await audit(req, 'media-upload', `${st.name}: ${m.name}`)
    rep.code(201)
    return songView(m)
  })
  // ---- what needs attention ----
  app.get('/stations/:id/library/check', { ...R, schema: { params: Id } }, async req => {
    const st = await ask(req), r = review(await music(st), await lists(st)), show = (m: Row) => brief(m, st), first = (l: Row[]) => l.slice(0, 200).map(show)
    return { counts: { duplicates: r.duplicates.length, unassigned: r.unassigned.length, unreadable: r.unreadable.length }, duplicates: r.duplicates.slice(0, 200).map(d => ({ reason: d.reason, songs: d.songs.map(show) })), unassigned: first(r.unassigned), unreadable: r.unreadable.slice(0, 200).map(m => ({ ...show(m), error: m.meta.failed as string })) }
  })
  /** One copy stays and takes over the places of the others. */
  app.post('/stations/:id/library/merge', { ...W, schema: { params: Id, body: z.object({ keepId: z.uuid(), removeIds: z.array(z.uuid()).min(1).max(100) }) } }, async req => {
    const st = await ask(req), keep = await songOf(st, req.body.keepId), gone = [...new Set(req.body.removeIds)].filter(i => i !== keep.id)
    for (const id of gone) await songOf(st, id)
    await tx(async c => {
      for (const p of (await c.query('select * from playlists where station_id=$1 for update', [st.id])).rows) if (p.data.fileIds.some((i: string) => gone.includes(i))) await c.query('update playlists set data=$2 where id=$1', [p.id, JSON.stringify({ ...p.data, fileIds: [...new Set(p.data.fileIds.map((i: string) => gone.includes(i) ? keep.id : i))] })])
      for (const s of (await c.query("select * from sources where station_id=$1 and data->'playlist'->'fileIds' ?| $2 for update", [st.id, gone])).rows) await c.query('update sources set data=$2 where id=$1', [s.id, JSON.stringify({ ...s.data, playlist: { ...s.data.playlist, fileIds: [...new Set(s.data.playlist.fileIds.map((i: string) => gone.includes(i) ? keep.id : i))] } })])
      await c.query('update voice_tracks set before_file_id=case when before_file_id=any($2) then $1 else before_file_id end, after_file_id=case when after_file_id=any($2) then $1 else after_file_id end where before_file_id=any($2) or after_file_id=any($2)', [keep.id, gone])
      await c.query('update song_requests set file_id=$1 where file_id=any($2)', [keep.id, gone]); await c.query('update tracks set file_id=$1 where station_id=$3 and file_id=any($2)', [keep.id, gone, st.id])
    })
    for (const id of gone) await drop(st, id)
    await changed(st); await audit(req, 'media-merge', `${st.name}: ${keep.name}`, { removed: gone.length })
    return { removed: gone.length }
  })
  /** Tries a song that could not be read once more. */
  app.post('/stations/:id/library/:fileId/check', { ...W, schema: { params: File } }, async req => {
    const st = await ask(req), m = await songOf(st, req.params.fileId)
    try { await analyse(st, m, true) } catch (e) { if ((e as Error).message === DAMAGED) await q("update media_files set meta=meta||jsonb_build_object('failed',$2::text) where id=$1", [m.id, DAMAGED]); throw new ApiError(409, 'unreadable', (e as Error).message) }
    await changed(st)
    return brief(await songOf(st, m.id), st)
  })
  // ---- picture of a song ----
  app.post('/stations/:id/library/:fileId/artwork', { ...W, schema: { params: File } }, async req => {
    const st = await ask(req), m = await songOf(st, req.params.fileId), f = await req.file({ limits: { fileSize: 10 << 20 } })
    if (!f || !/^image\/(png|jpeg|webp)$/.test(f.mimetype)) throw invalid('file', 'unsupported_type', 'Send JPEG, PNG or WebP')
    const b = await f.toBuffer().catch(() => { throw invalid('file', 'too_large', 'The picture is larger than 10 MB') }), sha = createHash('sha256').update(b).digest('hex')
    await storeImage(sha, b)
    const meta = { ...m.meta, artworkImage: sha, embeddedArtwork: m.meta.embeddedArtwork ?? !!m.meta.hasArtwork, hasArtwork: true }
    await q('update media_files set meta=$2 where id=$1', [m.id, JSON.stringify(meta)]); await audit(req, 'artwork-update', `${st.name}: ${m.name}`)
    return { artworkUrl: artworkUrl(st.slug, { id: m.id, meta }), hasArtwork: true, ownArtwork: true }
  })
  /** Back to the picture in the file, if there is one. */
  app.delete('/stations/:id/library/:fileId/artwork', { ...W, schema: { params: File } }, async req => {
    const st = await ask(req), m = await songOf(st, req.params.fileId), { artworkImage, embeddedArtwork, ...rest } = m.meta, meta = artworkImage ? { ...rest, hasArtwork: !!embeddedArtwork } : m.meta
    if (artworkImage) { await q('update media_files set meta=$2 where id=$1', [m.id, JSON.stringify(meta)]); await audit(req, 'artwork-delete', `${st.name}: ${m.name}`) }
    return { artworkUrl: artworkUrl(st.slug, { id: m.id, meta }), hasArtwork: !!meta.hasArtwork, ownArtwork: false }
  })
  const patch = async (st: Row, id: string, b: z.infer<typeof SongBody>) => {
    const m = await songOf(st, id), meta = { ...m.meta, ...b }
    if (meta.cueIn != null && meta.cueOut != null && meta.cueOut <= meta.cueIn) throw invalid('cueOut', 'range', 'The end must be after the start')
    return (await one('update media_files set meta=$2 where id=$1 returning *', [m.id, JSON.stringify({ ...meta, ...(b.gainDb !== undefined || b.cueIn !== undefined ? { measured: true } : {}) })]))!
  }
  app.put('/stations/:id/library/:fileId', { ...W, schema: { params: File, body: SongBody } }, async req => { const st = await ask(req), m = await patch(st, req.params.fileId, req.body); await changed(st); return songView(m) })
  app.post('/stations/:id/library/bulk', { ...W, schema: { params: Id, body: z.object({ ids: z.array(z.uuid()).min(1).max(5000), set: SongBody.optional(), delete: z.boolean().default(false), addToPlaylistId: z.uuid().optional() }) } }, async req => {
    const st = await ask(req), b = req.body
    if (b.delete) { for (const id of b.ids) await drop(st, id); await audit(req, 'media-delete', st.name, { files: b.ids.length }) }
    else if (b.set) for (const id of b.ids) await patch(st, id, b.set)
    if (b.addToPlaylistId && !b.delete) { const p = await playlistOf(st, b.addToPlaylistId); if (p.data.members?.length) throw invalid('addToPlaylistId', 'group', 'A group has no songs of its own. Add them to one of its playlists'); await q('update playlists set data=$2 where id=$1', [p.id, JSON.stringify({ ...p.data, fileIds: [...new Set([...p.data.fileIds, ...b.ids])] })]) }
    await changed(st)
    return { changed: b.ids.length }
  })
  /** Tags from a table, by id or by the name of the file. */
  app.post('/stations/:id/library/import', { ...W, bodyLimit: 10 << 20, schema: { params: Id, body: z.object({ rows: z.array(SongBody.extend({ id: z.uuid().optional(), name: z.string().max(300).optional() })).max(20_000) }) } }, async req => {
    const st = await ask(req), m = await music(st), byName = new Map(m.map(x => [x.name, x.id])), missing: string[] = []
    let done = 0
    for (const { id, name, ...set } of req.body.rows) { const x = id && m.some(y => y.id === id) ? id : byName.get(name ?? ''); if (x) { await patch(st, x, set); done++ } else missing.push(name ?? id ?? '') }
    await changed(st)
    return { changed: done, missing }
  })
  const drop = async (st: Row, id: string) => {
    const m = await one("delete from media_files where id=$1 and station_id=$2 and kind='music' returning *", [id, st.id])
    if (!m) return
    for (const p of await q('select * from playlists where station_id=$1', [st.id])) if (p.data.fileIds.includes(m.id)) await q('update playlists set data=$2 where id=$1', [p.id, JSON.stringify({ ...p.data, fileIds: p.data.fileIds.filter((x: string) => x !== m.id) })])
    await rm(mediaPath(m.id), { force: true })
  }
  app.delete('/stations/:id/library/:fileId', { ...W, schema: { params: File } }, async (req, rep) => { const st = await ask(req), m = await songOf(st, req.params.fileId); await drop(st, m.id); await changed(st); await audit(req, 'media-delete', `${st.name}: ${m.name}`); rep.code(204) })
  app.get('/stations/:id/library/:fileId/waveform', { ...R, schema: { params: File } }, async req => {
    const st = await ask(req), m = await songOf(st, req.params.fileId)
    if (m.meta.points) return { seconds: m.meta.seconds, lufs: m.meta.lufs, points: m.meta.points }
    try { const a = await analyse(st, m); return { seconds: a.seconds, lufs: a.lufs, points: a.points } } catch (e) { throw new ApiError(409, 'not_ready', (e as Error).message) }
  })
  app.get('/stations/:id/library/:fileId/audio', { ...R, schema: { params: File } }, async req => { const m = await songOf(await ask(req), req.params.fileId); return signed(`/library/${m.id}`, 3600) })
  app.get('/stations/:id/storage', { ...R, schema: { params: Id } }, async req => { const st = await ask(req); return { ...await storageUse(st.id), quotaBytes: st.data.storageQuotaBytes ?? null } })
  app.put('/stations/:id/storage', { ...SW, schema: { params: Id, body: z.object({ quotaBytes: z.number().int().positive().nullable() }) } }, async req => { const st = await ask(req); await q("update stations set data=data||jsonb_build_object('storageQuotaBytes',$2::bigint) where id=$1", [st.id, req.body.quotaBytes]); await audit(req, 'storage-quota', st.name, req.body); return { ...await storageUse(st.id), ...req.body } })

  // ---- playlists ----------------------------------------------------------------------------------------
  const playlistOf = async (st: Row, id: string) => { const p = await one('select * from playlists where id=$1 and station_id=$2', [id, st.id]); if (!p) throw notFound(); return p }
  const Pl = Id.extend({ playlistId: z.uuid() })
  const known = async (st: Row, ids: string[]) => { if (!ids.length) return; const n = (await one("select count(*) n from media_files where station_id=$1 and kind='music' and id=any($2)", [st.id, ids]))!.n; if (n !== new Set(ids).size) throw invalid('fileIds', 'not_found', 'Some of the songs do not exist') }
  /** A group may contain groups, but never itself. */
  const grouped = async (st: Row, own: string | null, d: { members?: { playlistId: string }[]; fileIds: string[]; categories: string[]; folders: string[] }) => {
    if (!d.members?.length) { delete d.members; return }
    const all = await lists(st)
    const depth = (id: string, way: string[]): number => {
      if (way.includes(id)) throw invalid('members', 'circular', 'A group must not contain itself')
      const p = all.find(x => x.id === id); if (!p) throw invalid('members', 'not_found', 'Some of the playlists do not exist')
      return 1 + Math.max(0, ...((p.data.members ?? []) as { playlistId: string }[]).map(m => depth(m.playlistId, [...way, id])))
    }
    if (Math.max(...d.members.map(m => depth(m.playlistId, own ? [own] : []))) > 5) throw invalid('members', 'too_deep', 'Groups can be at most five levels deep')
    d.fileIds = []; d.categories = []; d.folders = []
  }
  app.get('/stations/:id/playlists', { ...R, schema: { params: Id } }, async req => { const st = await ask(req), m = await music(st); return (await lists(st)).map((p, _i, all) => playlistView(p, m, all)) })
  app.post('/stations/:id/playlists', { ...W, schema: { params: Id, body: PlaylistBody } }, async (req, rep) => {
    const st = await ask(req), { name, enabled, ...d } = req.body
    await known(st, d.fileIds); await grouped(st, null, d)
    const p = (await one('insert into playlists(station_id,name,enabled,data,position) values ($1,$2,$3,$4,(select coalesce(max(position),0)+1 from playlists where station_id=$1)) returning *', [st.id, name, enabled, JSON.stringify(d)]))!
    await changed(st); await audit(req, 'playlist-create', `${st.name}: ${name}`)
    rep.code(201)
    return playlistView(p, await music(st), await lists(st))
  })
  app.put('/stations/:id/playlists/:playlistId', { ...W, schema: { params: Pl, body: PlaylistBody } }, async req => {
    const st = await ask(req), old = await playlistOf(st, req.params.playlistId), { name, enabled, ...d } = req.body
    d.members ??= old.data.members
    await known(st, d.fileIds); await grouped(st, old.id, d)
    const p = (await one('update playlists set name=$2,enabled=$3,data=$4 where id=$1 returning *', [old.id, name, enabled, JSON.stringify(d)]))!
    await changed(st); await audit(req, 'playlist-update', `${st.name}: ${name}`)
    return playlistView(p, await music(st), await lists(st))
  })
  app.delete('/stations/:id/playlists/:playlistId', { ...W, schema: { params: Pl } }, async (req, rep) => {
    const st = await ask(req), p = await playlistOf(st, req.params.playlistId), used = (await q('select data from programmes where station_id=$1', [st.id])).find(x => x.data.kind === 'playlist' && x.data.refId === p.id)
    if (used) throw conflict('id', `The playlist is used by the programme ${used.data.title}`)
    const group = (await lists(st)).find(x => x.data.members?.some((m: Row) => m.playlistId === p.id))
    if (group) throw conflict('id', `The playlist is a part of the group ${group.name}`)
    await q('delete from playlists where id=$1', [p.id])
    await changed(st); await audit(req, 'playlist-delete', `${st.name}: ${p.name}`)
    rep.code(204)
  })
  app.post('/stations/:id/playlists/import', { ...W, bodyLimit: 5 << 20, schema: { params: Id, querystring: z.object({ dryRun: z.enum(['0', '1']).default('0') }), body: z.object({ name: z.string().trim().min(1).max(100), text: z.string().max(5e6) }) } }, async (req, rep) => {
    const st = await ask(req), r = matchList(readList(req.body.text), await music(st))
    if (req.query.dryRun === '1') return { found: r.ids.length, missing: r.missing, playlist: null }
    const p = (await one('insert into playlists(station_id,name,data,position) values ($1,$2,$3,(select coalesce(max(position),0)+1 from playlists where station_id=$1)) returning *', [st.id, req.body.name, JSON.stringify({ ...PlaylistBody.parse({ name: 'x', order: 'sequential', fileIds: r.ids }), name: undefined, enabled: undefined })]))!
    await changed(st); await audit(req, 'playlist-create', `${st.name}: ${p.name}`)
    rep.code(201)
    return { found: r.ids.length, missing: r.missing, playlist: playlistView(p, await music(st), []) }
  })

  // ---- queue ------------------------------------------------------------------------------------------------
  const SWITCH = { config: { perm: 'routing:switch' as const } }
  const queue = (st: Row) => { const d = stationReport(st.node_id, st.id)?.dj; return { running: !!d, now: d?.now ?? null, next: (d?.next ?? []).map(({ voice, ...i }) => ({ ...i, /** A voice recorded in advance. */ voiceId: voice?.id ?? null })) } }
  app.get('/stations/:id/queue', { ...R, schema: { params: Id } }, async req => queue(await ask(req)))
  app.post('/stations/:id/queue', { ...SWITCH, schema: { params: Id, body: z.object({ fileId: z.uuid(), position: z.number().int().min(0).max(50).default(0) }) } }, async (req, rep) => { const st = await ask(req); await songOf(st, req.body.fileId); rep.code(201); return run(st.node_id, 'autodj.enqueue', { stationId: st.id, trackId: req.body.fileId, position: req.body.position, by: req.actor.username }) })
  app.put('/stations/:id/queue/:itemId', { ...SWITCH, schema: { params: Id.extend({ itemId: z.uuid() }), body: z.object({ position: z.number().int().min(0).max(50) }) } }, async (req, rep) => { const st = await ask(req); await run(st.node_id, 'autodj.move', { stationId: st.id, itemId: req.params.itemId, position: req.body.position }); rep.code(204) })
  app.delete('/stations/:id/queue/:itemId', { ...SWITCH, schema: { params: Id.extend({ itemId: z.uuid() }) } }, async (req, rep) => { const st = await ask(req); await run(st.node_id, 'autodj.remove', { stationId: st.id, itemId: req.params.itemId }); rep.code(204) })
  app.post('/stations/:id/skip', { ...SWITCH, schema: { params: Id } }, async (req, rep) => { const st = await ask(req); await run(st.node_id, 'autodj.skip', { stationId: st.id }); await audit(req, 'autodj-skip', st.name); rep.code(204) })
  app.get('/stations/:id/queue/preview', { ...R, schema: { params: Id, querystring: z.object({ count: z.coerce.number().int().min(1).max(200).default(20), from: z.iso.datetime({ offset: true }).optional() }) } }, async req => { const st = await ask(req); return { items: await run(st.node_id, 'autodj.preview', { stationId: st.id, ...req.query }) } })

  // ---- announcements over the broadcast ------------------------------------------------------------------------
  app.post('/announcements', { ...SW, schema: { body: z.object({ stationIds: z.array(z.uuid()).min(1).max(500), fileId: z.uuid(), repeat: z.number().int().min(1).max(10).default(1) }) } }, async req => {
    // A file from Files (common to all stations), or one from the library of a station.
    const f = await one('select * from media_files where id=$1', [req.body.fileId])
    if (!f) throw invalid('fileId', 'not_found', 'Unknown file')
    if (f.station_id && req.body.stationIds.some(s => s !== f.station_id)) throw invalid('fileId', 'not_shared', 'Upload the announcement to the common files first')
    const st = await Promise.all(req.body.stationIds.map(id => stationOf(req, id))), file = { id: f.id, sha256: f.sha256, ext: `.${f.name.split('.').pop()!.toLowerCase()}`, ref: 'announcement' }
    const results = await Promise.all(st.map(async s => { try { await run(s.node_id, 'insert.play', { stationId: s.id, files: Array(req.body.repeat).fill(file) }, 60_000); return { stationId: s.id, ok: true, error: null } } catch (e) { return { stationId: s.id, ok: false, error: (e as Error).message } } }))
    await audit(req, 'announcement', f.name, { stations: st.map(s => s.name) })
    return { results }
  })
  app.post('/announcements/stop', { ...SW, schema: { body: z.object({ stationIds: z.array(z.uuid()).min(1).max(500) }) } }, async (req, rep) => { for (const id of req.body.stationIds) { const s = await stationOf(req, id); await command(s.node_id, 'insert.stop', { stationId: s.id }) } await audit(req, 'announcement-stop', null); rep.code(204) })

  // ---- programme ---------------------------------------------------------------------------------------------------
  const Pr = Id.extend({ programmeId: z.uuid() })
  const oneProgramme = async (st: Row, id: string) => { const p = await one('select * from programmes where id=$1 and station_id=$2', [id, st.id]); if (!p) throw notFound(); return p }
  const check = async (st: Row, b: z.infer<typeof ProgrammeBody>) => {
    if (b.kind === 'info') b.refId = null
    else if (b.kind === 'playlist') { if (!await one('select 1 from playlists where id=$1 and station_id=$2', [b.refId, st.id])) throw invalid('refId', 'not_found', 'Unknown playlist'); if (!await one("select 1 from sources where station_id=$1 and data->>'kind'='autodj'", [st.id])) throw invalid('refId', 'no_autodj', 'Add an AutoDJ source to the station first') }
    else { const s = await one('select data from sources where id=$1 and station_id=$2', [b.refId, st.id]); if (!s || (b.kind === 'live' && !s.data.dj)) throw invalid('refId', 'not_found', b.kind === 'live' ? 'Unknown presenter' : 'Unknown source') }
    if (b.outputIds && (await one('select count(*) n from outputs where station_id=$1 and id=any($2)', [st.id, b.outputIds]))!.n !== new Set(b.outputIds).size) throw invalid('outputIds', 'not_found', 'Unknown output')
    if (b.podcastId && !await one('select 1 from podcasts where id=$1 and station_id=$2', [b.podcastId, st.id])) throw invalid('podcastId', 'not_found', 'Unknown podcast')
  }
  app.get('/stations/:id/programmes', { ...SR, schema: { params: Id } }, async req => (await q("select * from programmes where station_id=$1 order by data->>'startTime'", [(await ask(req)).id])).map(programmeView))
  app.post('/stations/:id/programmes', { ...SW, schema: { params: Id, body: ProgrammeBody } }, async (req, rep) => { const st = await ask(req), b = { ...req.body }; await check(st, b); const p = (await one('insert into programmes(station_id,data) values ($1,$2) returning *', [st.id, JSON.stringify({ ...b, exceptions: {} })]))!; await changed(st); await audit(req, 'programme-create', `${st.name}: ${b.title}`); rep.code(201); return programmeView(p) })
  app.put('/stations/:id/programmes/:programmeId', { ...SW, schema: { params: Pr, body: ProgrammeBody } }, async req => { const st = await ask(req), old = await oneProgramme(st, req.params.programmeId), b = { ...req.body }; await check(st, b); const p = (await one('update programmes set data=$2 where id=$1 returning *', [old.id, JSON.stringify({ ...b, exceptions: old.data.exceptions ?? {} })]))!; await changed(st); await audit(req, 'programme-update', `${st.name}: ${b.title}`); return programmeView(p) })
  app.delete('/stations/:id/programmes/:programmeId', { ...SW, schema: { params: Pr } }, async (req, rep) => { const st = await ask(req), p = await oneProgramme(st, req.params.programmeId); await q('delete from programmes where id=$1', [p.id]); await changed(st); await audit(req, 'programme-delete', `${st.name}: ${p.data.title}`); rep.code(204) })
  /** One day of a regular programme: cancelled (null), changed, or back to normal (delete). */
  const On = Pr.extend({ date: Day })
  const except = async (st: Row, id: string, date: string, x: object | null | undefined) => { const p = await oneProgramme(st, id), e = { ...(p.data.exceptions ?? {}) }; if (x === undefined) delete e[date]; else e[date] = x; const n = (await one('update programmes set data=$2 where id=$1 returning *', [p.id, JSON.stringify({ ...p.data, auto: undefined, exceptions: e })]))!; await changed(st); return programmeView(n) }
  app.put('/stations/:id/programmes/:programmeId/days/:date', { ...SW, schema: { params: On, body: z.object({ cancelled: z.boolean().default(false), startTime: Clock.optional(), durationMinutes: z.number().int().min(1).max(1440).optional(), title: z.string().trim().min(1).max(200).optional(), host: text(200).optional(), refId: z.uuid().nullable().optional() }) } }, async req => { const { cancelled, ...x } = req.body; return except(await ask(req), req.params.programmeId, req.params.date, cancelled ? null : x) })
  app.delete('/stations/:id/programmes/:programmeId/days/:date', { ...SW, schema: { params: On } }, async req => except(await ask(req), req.params.programmeId, req.params.date, undefined))
  app.get('/stations/:id/schedule', { ...SR, schema: { params: Id, querystring: Range } }, async req => {
    const st = await ask(req), from = req.query.from ? new Date(req.query.from) : new Date(), to = req.query.to ? new Date(req.query.to) : new Date(from.getTime() + 7 * 86400e3)
    if (to <= from || to.getTime() - from.getTime() > 62 * 86400e3) throw invalid('to', 'range', 'At most 62 days')
    const items = await programmeOf(st, from, to), now = new Date()
    return { timezone: await zoneOf(st), items, collisions: collisions(items), current: items.find(o => o.from <= now && o.to > now) ?? null }
  })
  /** A proposal of a week made of the playlists and presenters there are. Nothing is saved until somebody confirms it. */
  app.post('/stations/:id/schedule/propose', { ...SW, schema: { params: Id } }, async req => propose(await ask(req)))
  // The server can also fill the free time on its own, every week. What people have entered stays untouched.
  const Auto = z.object({ enabled: z.boolean(), day: z.number().int().min(1).max(7).default(7), time: Clock.default('20:00'), presenters: z.boolean().default(false) })
  const autoView = (st: Row) => ({ ...Auto.parse(st.data.autoSchedule ?? { enabled: false }), lastRunAt: (st.data.autoSchedule?.lastRunAt ?? null) as string | null, lastResult: (st.data.autoSchedule?.lastResult ?? null) as { added: number; removed: number; error: string | null } | null })
  app.get('/stations/:id/schedule/auto', { ...SR, schema: { params: Id } }, async req => autoView(await ask(req)))
  app.put('/stations/:id/schedule/auto', { ...SW, schema: { params: Id, body: Auto } }, async req => {
    const st = await ask(req), was = autoView(st)
    await saveAuto(st, { ...req.body, lastRunAt: was.lastRunAt, lastResult: was.lastResult }); await audit(req, 'auto-schedule', st.name, { enabled: req.body.enabled })
    return autoView((await one('select * from stations where id=$1', [st.id]))!)
  })
  app.post('/stations/:id/schedule/auto/run', { ...SW, schema: { params: Id } }, async req => { const st = await ask(req), r = await autoSchedule(st); if (r.error) throw invalid('id', 'no_playlists', r.error); await audit(req, 'auto-schedule-run', st.name, r); return autoView((await one('select * from stations where id=$1', [st.id]))!) })

  // ---- presenters -------------------------------------------------------------------------------------------------------
  // A presenter is a source with its own address, name and password, allowed only at agreed times.
  const DjId = Id.extend({ djId: z.uuid() })
  const djOf = async (st: Row, id: string) => { const s = await one("select * from sources where id=$1 and station_id=$2 and jsonb_typeof(data->'dj')='object'", [id, st.id]); if (!s) throw notFound(); return s }
  const djView = (s: Row, st: Row) => ({ id: s.id, name: s.data.dj.displayName, username: s.data.username, mountName: s.data.mountName, enabled: s.enabled, windows: s.data.dj.windows, onlySchedule: s.data.dj.onlySchedule, record: s.data.dj.record, keepDays: (s.data.dj.keepDays === undefined ? 90 : s.data.dj.keepDays) as number | null, library: !!s.data.dj.library, live: stationReport(st.node_id, st.id)?.sources[s.id]?.up ?? false })
  app.get('/stations/:id/djs', { ...SR, schema: { params: Id } }, async req => { const st = await ask(req); return (await q("select * from sources where station_id=$1 and jsonb_typeof(data->'dj')='object' order by data->'dj'->>'displayName'", [st.id])).map(s => djView(s, st)) })
  app.post('/stations/:id/djs', { ...SW, schema: { params: Id, body: DjBody } }, async (req, rep) => {
    const st = await ask(req), b = req.body, password = b.password ?? randomPassword(), short = b.name.normalize('NFD').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase().replace(/^-|-$/g, '') || 'dj', username = b.username ?? short
    const s = (await tx(async c => {
      // Presenters come before every other source, so a live entry takes over at once.
      await c.query('update sources set priority=least(100,priority+1) where station_id=$1', [st.id])
      return (await c.query('insert into sources(station_id,priority,enabled,data,password_enc) values ($1,1,$2,$3,$4) returning *', [st.id, b.enabled, JSON.stringify({ name: b.name, kind: 'push', url: null, mountName: `/live-${st.slug}-${short}-${Math.random().toString(36).slice(2, 6)}`, username, allowLegacyShoutcast: false, playlist: null, stationSourceId: null, connectTimeout: 10, silenceThresholdDb: -50, silenceSeconds: 20, recoverySeconds: 0, demux: false, matchLufs: null, autodj: null, dj: { displayName: b.name, windows: b.windows, onlySchedule: b.onlySchedule, record: b.record, keepDays: b.keepDays === undefined ? 90 : b.keepDays, library: b.library ?? true } }), encrypt(password)])).rows[0]
    }))!
    // Routes chosen by hand would leave the new presenter out.
    const routes = (st.routing.routes ?? []) as Row[]
    if (routes.length) await q("update stations set routing=jsonb_set(routing,'{routes}',$2) where id=$1", [st.id, JSON.stringify([...new Set(routes.map(r => r.outputId))].flatMap(o => [{ sourceId: s.id, outputId: o, priority: 1 }, ...routes.filter(r => r.outputId === o).map(r => ({ ...r, priority: r.priority + 1 }))]))])
    await changed(st); await audit(req, 'dj-create', `${st.name}: ${b.name}`)
    rep.code(201)
    return { ...djView(s, st), password }
  })
  app.put('/stations/:id/djs/:djId', { ...SW, schema: { params: DjId, body: DjBody } }, async req => { const st = await ask(req), s = await djOf(st, req.params.djId), b = req.body, n = (await one('update sources set enabled=$2,data=$3,password_enc=coalesce($4,password_enc) where id=$1 returning *', [s.id, b.enabled, JSON.stringify({ ...s.data, name: b.name, username: b.username ?? s.data.username, dj: { displayName: b.name, windows: b.windows, onlySchedule: b.onlySchedule, record: b.record, keepDays: b.keepDays === undefined ? s.data.dj.keepDays : b.keepDays, library: b.library ?? s.data.dj.library } }), b.password ? encrypt(b.password) : null]))!; if (b.keepDays !== undefined) await keepTakes(st.id, s.id, b.keepDays); await changed(st); await audit(req, 'dj-update', `${st.name}: ${b.name}`); return djView(n, st) })
  app.delete('/stations/:id/djs/:djId', { ...SW, schema: { params: DjId } }, async (req, rep) => { const st = await ask(req), s = await djOf(st, req.params.djId); await q('delete from sources where id=$1', [s.id]); await q("update stations set routing=jsonb_set(routing,'{routes}',$2) where id=$1", [st.id, JSON.stringify((st.routing.routes ?? []).filter((r: Row) => r.sourceId !== s.id))]); await changed(st); await audit(req, 'dj-delete', `${st.name}: ${s.data.name}`); rep.code(204) })
  app.get('/stations/:id/dj-sessions', { ...SR, schema: { params: Id, querystring: Paging } }, async req => {
    const st = await ask(req)
    return page(req.query, "source_connections c join sources s on s.id=c.source_id where s.station_id=$1 and jsonb_typeof(s.data->'dj')='object'", 'c.id desc', [st.id], r => ({ id: String(r.id), djId: r.source_id, name: r.data.dj.displayName, from: r.connected_at, to: r.disconnected_at, recorded: r.recorded || !!r.takes, recordings: ((r.takes ?? []) as Row[]).map(c => takeView({ ...c, from_at: new Date(c.from_at), to_at: new Date(c.to_at) })) }), "c.*, s.data, (select json_agg(k order by k.from_at) from clips k where k.station_id=s.station_id and k.kind='session' and k.status='ready' and k.point=s.id::text and k.from_at<coalesce(c.disconnected_at,now())+interval '5 seconds' and k.to_at>c.connected_at+interval '2 seconds') takes, exists (select 1 from archive_segments a where a.station_id=s.station_id and a.point='output' and a.started_at<coalesce(c.disconnected_at,now()) and a.ended_at>c.connected_at) recorded")
  })

  /** Recordings of the entries themselves, without what else was on air. */
  app.get('/stations/:id/dj-recordings', { config: { perm: 'archive:read' }, schema: { params: Id, querystring: Paging.extend({ djId: z.uuid().optional() }) } }, async req => page(req.query, `${TAKES} and ($2::text is null or point=$2)`, 'from_at desc', [(await ask(req)).id, req.query.djId ?? null], takeView))
  app.delete('/stations/:id/dj-recordings/:recordingId', { ...SW, schema: { params: Id.extend({ recordingId: z.uuid() }) } }, async (req, rep) => { const st = await ask(req), c = await one("select name from clips where id=$1 and station_id=$2 and kind='session'", [req.params.recordingId, st.id]); if (!c) throw notFound(); await dropTake(st.id, req.params.recordingId); await audit(req, 'dj-recording-delete', `${st.name}: ${c.name}`); rep.code(204) })

  // ---- SFTP ----------------------------------------------------------------------------------------------------------------
  const sftpView = (u: Row) => ({ id: u.id, username: u.username, hasPassword: !!u.password_hash, publicKey: u.public_key, enabled: u.enabled, lastLoginAt: u.last_login_at, host: env.publicHost || null, port: env.sftpPublicPort, reachable: env.sftpPort > 0 && env.sftpOpen })
  const SftpBody = z.object({ username: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,50}$/, 'Three or more small letters and digits'), password: z.string().min(10).max(200).nullable().optional(), publicKey: z.string().regex(/^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp256) [A-Za-z0-9+/=]+/).max(2000).nullable().default(null), enabled: z.boolean().default(true) })
  app.get('/stations/:id/sftp-users', { ...W, schema: { params: Id } }, async req => (await q('select * from sftp_users where station_id=$1 order by username', [(await ask(req)).id])).map(sftpView))
  app.post('/stations/:id/sftp-users', { ...W, schema: { params: Id, body: SftpBody } }, async (req, rep) => { const st = await ask(req), b = req.body, pw = b.password === undefined && !b.publicKey ? randomPassword() : b.password ?? null; const u = (await one('insert into sftp_users(station_id,username,password_hash,public_key,enabled) values ($1,$2,$3,$4,$5) returning *', [st.id, b.username, pw && await hashPassword(pw), b.publicKey, b.enabled]))!; await audit(req, 'sftp-create', `${st.name}: ${b.username}`); rep.code(201); return { ...sftpView(u), password: pw } })
  app.delete('/stations/:id/sftp-users/:userId', { ...W, schema: { params: Id.extend({ userId: z.uuid() }) } }, async (req, rep) => { const st = await ask(req), u = await one('delete from sftp_users where id=$1 and station_id=$2 returning username', [req.params.userId, st.id]); if (!u) throw notFound(); await audit(req, 'sftp-delete', `${st.name}: ${u.username}`); rep.code(204) })

  // ---- requests of listeners --------------------------------------------------------------------------------------------------
  const requestView = (r: Row) => ({ id: r.id, fileId: r.file_id, artist: r.meta.artist ?? null, title: r.meta.title ?? r.fname, name: r.name, message: r.message, status: r.status, createdAt: r.created_at, decidedBy: r.decided_by })
  app.get('/stations/:id/requests', { ...R, schema: { params: Id, querystring: Paging.extend({ status: z.enum(['waiting', 'accepted', 'rejected', 'played']).optional() }) } }, async req => page(req.query, 'song_requests r join media_files m on m.id=r.file_id where r.station_id=$1 and ($2::text is null or r.status=$2)', 'r.created_at desc', [(await ask(req)).id, req.query.status ?? null], requestView, 'r.*, m.meta, m.name fname'))
  app.post('/stations/:id/requests/:requestId', { ...SWITCH, schema: { params: Id.extend({ requestId: z.uuid() }), body: z.object({ accept: z.boolean() }) } }, async req => {
    const st = await ask(req), r = await one("select * from song_requests where id=$1 and station_id=$2 and status='waiting'", [req.params.requestId, st.id])
    if (!r) throw notFound()
    if (req.body.accept) await run(st.node_id, 'autodj.enqueue', { stationId: st.id, trackId: r.file_id, position: 1, by: `request:${r.id}` })
    await q('update song_requests set status=$2, decided_by=$3 where id=$1', [r.id, req.body.accept ? 'accepted' : 'rejected', req.actor.username])
    return requestView((await one('select r.*, m.meta, m.name fname from song_requests r join media_files m on m.id=r.file_id where r.id=$1', [r.id]))!)
  })

  // ---- own part of the engine script ----------------------------------------------------------------------------------------------
  app.get('/stations/:id/custom-script', { ...SW, schema: { params: Id } }, async req => { const c = (await ask(req)).data.customScript; return { enabled: c?.enabled ?? false, code: c?.code ?? 'def custom(s) =\n  s\nend\n' } })
  const Script = z.object({ code: z.string().min(1).max(20_000), enabled: z.boolean().default(true) })
  const checkCode = async (st: Row, code: string) => await run(st.node_id, 'script.check', { code }, 70_000) as { valid: boolean; error: string | null }
  app.post('/stations/:id/custom-script/check', { ...SW, schema: { params: Id, body: Script } }, async req => { admin(req); return checkCode(await ask(req), req.body.code) })
  // It runs on the server, so only an administrator may write it, whatever other permissions somebody has.
  const admin = (req: FastifyRequest) => { if (req.actor.role !== 'admin') throw new ApiError(403, 'forbidden', 'Only for administrators') }
  app.put('/stations/:id/custom-script', { ...SW, schema: { params: Id, body: Script } }, async req => {
    admin(req)
    const st = await ask(req)
    if (req.body.enabled) { const r = await checkCode(st, req.body.code); if (!r.valid) throw invalid('code', 'invalid', r.error ?? 'The script is not valid') }
    await q("update stations set data=jsonb_set(data,'{customScript}',$2) where id=$1", [st.id, JSON.stringify(req.body)])
    await changed(st); await audit(req, 'custom-script', st.name, { enabled: req.body.enabled })
    return req.body
  })
}

/** A file with seeking. */
export function sendRange(req: FastifyRequest, rep: any, file: string, size: number, type: string) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  rep.type(type).header('Accept-Ranges', 'bytes')
  if (!m || (!m[1] && !m[2])) { rep.header('Content-Length', size); return rep.send(createReadStream(file)) }
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])), end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1
  if (start > end) return rep.code(416).header('Content-Range', `bytes */${size}`).send()
  rep.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`).header('Content-Length', end - start + 1)
  return rep.send(createReadStream(file, { start, end }))
}
const saveAuto = (st: Row, a: object) => q("update stations set data=data||jsonb_build_object('autoSchedule',$2::jsonb) where id=$1", [st.id, JSON.stringify(a)])
/** A week made of the playlists and presenters of a station. */
async function propose(st: Row) {
  const lists = (await q('select * from playlists where station_id=$1 and enabled order by position', [st.id])).filter(p => ['rotation', 'plan'].includes(p.data.kind)), djs = (await q("select * from sources where station_id=$1 and enabled and data->'dj' is not null and data->>'dj'<>'null' order by priority", [st.id])), hours = await q("select extract(hour from bucket at time zone $2)::int h, avg(l) a from (select bucket, sum(listeners_sum::float8/samples) l from samples where station_id=$1 and bucket>now()-interval '28 days' group by 1) x group by 1", [st.id, await zoneOf(st)])
  if (!lists.length) throw invalid('id', 'no_playlists', 'Create at least one playlist first')
  const slots = [[0, 6], [6, 10], [10, 14], [14, 18], [18, 22], [22, 24]] as const, loud = slots.map(([a, b]) => hours.filter(h => h.h >= a && h.h < b).reduce((n, h) => n + h.a, 0) / (b - a)), best = loud.indexOf(Math.max(...loud)) || 1
  return { programmes: slots.map(([a, b], i) => {
    const dj = i === best ? djs[0] : i === (best === 3 ? 1 : 3) ? djs[1] : undefined, p = lists[i % lists.length]!
    return ProgrammeBody.parse({ title: dj ? dj.data.dj.displayName : p.name, host: dj?.data.dj.displayName ?? null, kind: dj ? 'live' : 'playlist', refId: dj?.id ?? p.id, days: dj ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, 6, 7], startTime: `${String(a).padStart(2, '0')}:00`, durationMinutes: (b - a) * 60 })
  }), basedOn: { listenersKnown: hours.length > 0 } }
}
/** Puts the proposal into the hours of the coming week that nobody has planned, in place of what was put there the last time. */
export async function autoSchedule(st: Row): Promise<{ added: number; removed: number; error: string | null }> {
  const a = st.data.autoSchedule ?? { enabled: false }, tz = await zoneOf(st)
  let r = { added: 0, removed: 0, error: null as string | null }
  if (!await one("select 1 from playlists where station_id=$1 and enabled and data->>'kind' in ('rotation','plan')", [st.id])) r.error = 'Create at least one playlist first'
  else if (!await one("select 1 from sources where station_id=$1 and enabled and data->>'kind'='autodj'", [st.id])) r.error = 'Add an AutoDJ source to the station first'
  else {
    const week = (await propose(st)).programmes.filter(p => p.kind === 'playlist' || a.presenters), min = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))
    r = await tx(async c => {
      const removed = (await c.query("delete from programmes where station_id=$1 and data->>'auto'='true' returning id", [st.id])).rowCount ?? 0, now = new Date()
      const own = occurrences((await c.query('select * from programmes where station_id=$1', [st.id])).rows, now, new Date(now.getTime() + 8 * 86400e3), tz).filter(o => o.kind !== 'info')
      let added = 0
      // Every day on its own, because the free time differs from day to day.
      for (let d = 1; d <= 7; d++) {
        const date = dateIn(now.getTime() + d * 86400e3, tz), wd = weekday(date)
        const busy = own.map(o => [Math.max(0, (o.from.getTime() - zoned(date, '00:00', tz).getTime()) / 60e3), Math.min(1440, (o.to.getTime() - zoned(date, '00:00', tz).getTime()) / 60e3)] as const).filter(([x, y]) => y > 0 && x < 1440 && y > x).sort((x, y) => x[0] - y[0])
        for (const p of week.filter(p => p.days.includes(wd))) {
          let at = min(p.startTime); const end = at + p.durationMinutes, free: [number, number][] = []
          for (const [x, y] of busy) { if (y <= at || x >= end) continue; if (x > at) free.push([at, x]); at = Math.max(at, y) }
          if (at < end) free.push([at, end])
          for (const [x, y] of free) if (y - x >= 15) { added++; await c.query('insert into programmes(station_id,data) values ($1,$2)', [st.id, JSON.stringify({ ...p, days: [], date, startTime: `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(Math.floor(x % 60)).padStart(2, '0')}`, durationMinutes: Math.round(y - x), exceptions: {}, auto: true })]) }
        }
      }
      return { added, removed, error: null }
    })
    await touchNode(st.node_id)
  }
  await saveAuto(st, { ...a, lastRunAt: new Date().toISOString(), lastResult: r })
  return r
}
export async function tendSchedules(): Promise<void> {
  for (const st of await q("select * from stations where active and (data->'autoSchedule'->>'enabled')::boolean")) {
    const a = st.data.autoSchedule, tz = await zoneOf(st), today = dateIn(Date.now(), tz), at = zoned(today, a.time ?? '20:00', tz)
    if (weekday(today) === (a.day ?? 7) && Date.now() >= at.getTime() && (!a.lastRunAt || Date.parse(a.lastRunAt) < at.getTime())) await autoSchedule(st)
  }
}
