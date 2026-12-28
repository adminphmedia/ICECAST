import { createHmac, randomInt } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { FastifyRequest } from 'fastify'
import { type App, z, Id, page, Paging } from '../http.ts'
import { q, one, tx, type Row } from '../db.ts'
import { audit, stationOf } from '../auth.ts'
import { decrypt, derive, newToken, safeEqual, sha256 } from '../crypto.ts'
import { signed } from '../clips.ts'
import { playlistTracks } from '../compile.ts'
import { env } from '../env.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { nodeOnline, setNowPlaying } from '../live.ts'
import { artworkUrl, readTags, songView } from '../library.ts'
import { storeMedia } from '../media.ts'
import { WebmToOgg } from '../ogg.ts'
import { serve, sessions, studioPackage, updateKey } from '../studio.ts'
import { command } from '../live.ts'
import { encoderOf } from './playout.ts'

const Uuid = z.uuid(), LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const newCode = () => Array.from({ length: 12 }, (_, i) => (i && i % 4 === 0 ? '-' : '') + LETTERS[randomInt(LETTERS.length)]).join(''), codeHash = (c: string) => sha256('studio:' + c.toUpperCase().replace(/[^A-Z0-9]/g, ''))
const recordingPath = (id: string) => `${env.dataDir}/studio/${id}.mp3`
const libraryKey = derive('studio-library')
const SW = { config: { perm: 'stations:write' as const } }, SR = { config: { perm: 'monitoring:read' as const } }, LIVE = { config: { perm: 'routing:switch' as const } }

const Config = z.object({
  enabled: z.boolean().default(true),
  input: z.object({ type: z.enum(['device', 'url', 'test']), /** What ffmpeg calls the sound system; empty = the usual one of the computer. */ format: z.enum(['alsa', 'pulse', 'dshow', 'avfoundation']).nullable().default(null), device: z.string().max(300).nullable().default(null), url: z.string().regex(/^(https?|rtp|udp|srt|rtsp):\/\/\S+$/).max(1000).nullable().default(null), frequency: z.number().int().min(50).max(5000).nullable().default(null) }).refine(i => i.type !== 'url' || i.url, { path: ['url'], message: 'Enter the address' }),
  codec: z.enum(['mp3', 'aac', 'opus', 'flac']).default('mp3'), bitrateKbps: z.number().int().min(32).max(320).default(256), sampleRate: z.union([z.literal(44100), z.literal(48000)]).default(48000), channels: z.union([z.literal(1), z.literal(2)]).default(2), gainDb: z.number().min(-30).max(30).default(0),
})
const Body = z.object({ name: z.string().trim().min(1).max(120), sourceId: Uuid.nullable().default(null), config: Config })
const agentView = (a: Row) => ({
  id: a.id as string, stationId: a.station_id as string, stationName: (a.station ?? null) as string | null, name: a.name as string, sourceId: a.source_id as string | null, sourceName: (a.source ?? null) as string | null, paired: !!a.token_hash, codeExpiresAt: a.code_until as Date | null, online: !!a.last_seen_at && Date.now() - a.last_seen_at.getTime() < 15_000, lastSeenAt: a.last_seen_at as Date | null,
  config: a.config as z.infer<typeof Config>, revision: a.revision as number, appliedRevision: a.applied_revision as number, version: a.version as string | null, newestVersion: studioPackage().version, updateAvailable: !!a.version && a.version !== studioPackage().version,
  computer: (a.report.computer ?? null) as string | null, platform: (a.report.platform ?? null) as string | null, sending: !!a.report.running, sendingSince: (a.report.since ?? null) as string | number | null, restarts: (a.report.restarts ?? 0) as number, error: (a.report.error ?? null) as string | null, levelLeftDb: (a.report.levelLeftDb ?? null) as number | null, levelRightDb: (a.report.levelRightDb ?? null) as number | null, onStandbyServer: !!a.report.standby, allowRecording: !!a.report.allowRecording, canRollback: !!a.report.canRollback,
})
const cmdView = (c: Row) => ({ id: c.id as string, kind: c.kind as string, args: c.args as Row, status: c.status as string, result: c.result as unknown, recordingUrl: c.kind === 'test-recording' && c.status === 'done' ? `${env.publicUrl}/api/v1/studio-agents/${c.agent_id}/recordings/${c.id}` : null, createdBy: c.created_by as string, createdAt: c.created_at as Date, finishedAt: c.finished_at as Date | null })
const SELECT = "select a.*, s.name station, x.data->>'name' source from studio_agents a join stations s on s.id=a.station_id left join sources x on x.id=a.source_id"

/** Commands nobody answered, and test recordings older than a week. */
export async function tendStudio(): Promise<void> {
  await q("update studio_commands set status='failed', finished_at=now(), result=$1 where status in ('queued','sent') and created_at<now()-interval '3 minutes'", [JSON.stringify({ error: 'The computer did not answer' })])
  await q("delete from studio_commands where created_at<now()-interval '30 days'")
  for (const f of await readdir(`${env.dataDir}/studio`).catch(() => [])) { const p = `${env.dataDir}/studio/${f}`; if (Date.now() - (await stat(p)).mtimeMs > 7 * 864e5) await rm(p, { force: true }) }
}

export default async function (app: App) {
  // ---- from a browser ------------------------------------------------------------------------------------------------
  const tickets = new Map<string, { until: number; stationId: string; sourceId: string; username: string }>()
  // Lists and songs are asked for during the whole broadcast, so this access lasts longer than the ticket. It opens nothing else.
  const mark = (s: string) => createHmac('sha256', libraryKey).update(s).digest('base64url').slice(0, 32)
  const libraryToken = (st: Row, s: Row, account: boolean) => { const t = `${st.id}.${s.id}.${account ? 'a' : 'd'}.${Math.floor(Date.now() / 1000) + 12 * 3600}`; return `orca_l_${t}.${mark(t)}` }
  const issue = (st: Row, s: Row, username: string, library: 'account' | 'presenter' | null) => {
    for (const [k, t] of tickets) if (t.until < Date.now()) tickets.delete(k)
    const ticket = newToken('orca_live_')
    tickets.set(sha256(ticket), { until: Date.now() + 60_000, stationId: st.id, sourceId: s.id, username })
    return { ticket, url: `${env.publicUrl.replace(/^http/, 'ws')}/api/v1/studio/live?ticket=${ticket}`, expiresInSeconds: 60, stationId: st.id as string, stationName: st.name as string, sourceId: s.id as string, sourceName: s.data.name as string, /** For GET /studio/library, null = songs are not allowed. */ libraryToken: library && libraryToken(st, s, library === 'account') }
  }
  app.post('/stations/:id/studio/ticket', { ...LIVE, schema: { params: Id, body: z.object({ sourceId: Uuid }) } }, async req => {
    const st = await stationOf(req, req.params.id), s = await one("select * from sources where id=$1 and station_id=$2 and data->>'kind'='push'", [req.body.sourceId, st.id])
    if (!s) throw invalid('sourceId', 'not_found', 'Choose a source for a studio')
    await audit(req, 'studio-open', `${st.name}: ${s.data.name}`)
    return issue(st, s, req.actor.username, req.actor.permissions.has('media:read') ? 'account' : null)
  })
  /** A presenter signs in with the name and password from the section Presenters, without an account in the administration. */
  app.post('/studio/sign-in', { config: { perm: 'public', rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { body: z.object({ station: z.string().max(100), username: z.string().max(100), password: z.string().max(200) }) } }, async req => {
    const b = req.body, st = await one('select * from stations where slug=$1 and active', [b.station]), list = st ? await q("select * from sources where station_id=$1 and enabled and data->>'kind'='push' and data->>'username'=$2 and password_enc is not null", [st.id, b.username]) : [], s = list.find(x => safeEqual(decrypt(x.password_enc), b.password))
    if (!st || !s) throw new ApiError(401, 'invalid_credentials', 'Wrong station, name or password')
    return issue(st, s, b.username, s.data.dj?.library ? 'presenter' : null)
  })
  app.get('/studio/live', { websocket: true, config: { perm: 'public' }, schema: { hide: true, querystring: z.object({ ticket: z.string().max(200) }) } }, (ws, req) => {
    const k = sha256((req.query as { ticket: string }).ticket), t = tickets.get(k), early: [Buffer, boolean][] = [], keep = (d: Buffer, bin: boolean) => { if (early.length < 100) early.push([d, bin]) }
    tickets.delete(k); ws.on('message', keep)
    void (async () => {
      const st = t && t.until > Date.now() ? await one('select * from stations where id=$1 and active', [t.stationId]) : null, s = st && await one('select * from sources where id=$1 and station_id=$2', [t!.sourceId, st.id])
      if (!st || !s) { ws.send(JSON.stringify({ type: 'error', code: 'invalid_ticket', message: 'Open the studio again' })); return ws.close(4401) }
      serve(ws, { id: crypto.randomUUID(), st, s, username: t!.username }, async (artist, title, fileId) => { const m = fileId ? await one('select * from media_files where id=$1 and station_id=$2', [fileId, st.id]) : null; await setNowPlaying(st.id, artist, title, m && artworkUrl(st.slug, m), new Date(), null, m ? { album: m.meta.album ?? null, year: m.meta.year ?? null, isrc: m.meta.isrc ?? null, durationMs: m.meta.seconds ? Math.round(m.meta.seconds * 1000) : null, fileId: m.id } : undefined); if (nodeOnline(st.node_id)) await command(st.node_id, 'engine.meta', { stationId: st.id, artist: artist ?? '', title }) })
      ws.off('message', keep); for (const [d, bin] of early) ws.emit('message', d, bin)
    })().catch(() => ws.close(1011))
  })
  /** Songs of the station for the decks of the web studio. */
  const studioStation = async (req: FastifyRequest): Promise<Row> => {
    const [, station, source, who, exp, sig] = /^Bearer orca_l_([0-9a-f-]{36})\.([0-9a-f-]{36})\.([ad])\.(\d+)\.([\w-]+)$/i.exec(req.headers.authorization ?? '') ?? [], bad = () => new ApiError(401, 'invalid_ticket', 'Open the studio again')
    if (!sig || !safeEqual(sig, mark(`${station}.${source}.${who}.${exp}`)) || Number(exp) * 1000 < Date.now()) throw bad()
    const st = await one("select t.*, s.data->'dj' dj, s.enabled on_air from stations t join sources s on s.station_id=t.id where t.id=$1 and s.id=$2 and t.active", [station, source])
    // Taking the permission away works at once.
    if (!st || (who === 'd' && !(st.on_air && st.dj?.library))) throw bad()
    return st
  }
  const LIB = { config: { perm: 'public' as const, rateLimit: { max: 120, timeWindow: '1 minute' } } }
  app.get('/studio/library', { ...LIB, schema: { querystring: Paging.extend({ search: z.string().max(100).optional(), playlistId: Uuid.optional(), folder: z.string().max(300).optional(), category: z.string().max(100).optional(), ids: z.string().max(4000).regex(/^[0-9a-f-]{36}(,[0-9a-f-]{36})*$/).optional() }) } }, async req => {
    const st = await studioStation(req), f = req.query, lists = f.playlistId ? await q('select * from playlists where station_id=$1', [st.id]) : [], p = lists.find(l => l.id === f.playlistId)
    if (f.playlistId && !p) throw notFound()
    const ids = p ? playlistTracks(p, await q("select * from media_files where station_id=$1 and kind='music' order by lower(meta->>'artist'), lower(coalesce(meta->>'title',name))", [st.id]), lists).map(m => m.id) : f.ids?.split(',') ?? null
    return page(f, "media_files where station_id=$1 and kind='music' and not (meta ? 'failed') and ($2::text is null or concat_ws(' ',name,meta->>'artist',meta->>'title',meta->>'album') ilike '%'||$2||'%') and ($3::text is null or meta->>'category'=$3) and ($4::text is null or coalesce(meta->>'folder','')=$4) and ($5::uuid[] is null or id=any($5))",
      ids ? 'array_position($5::uuid[],id)' : "lower(meta->>'artist') nulls last, lower(coalesce(meta->>'title',name))", [st.id, f.search || null, f.category ?? null, f.folder ?? null, ids],
      m => ({ id: m.id as string, artist: (m.meta.artist ?? null) as string | null, title: (m.meta.title ?? m.name.replace(/\.[^.]+$/, '')) as string, seconds: (m.meta.seconds ?? null) as number | null, category: (m.meta.category ?? null) as string | null, cueIn: (m.meta.cueIn ?? 0) as number, cueOut: (m.meta.cueOut ?? m.meta.seconds ?? null) as number | null, gainDb: (m.meta.gainDb ?? 0) as number, fadeIn: (m.meta.fadeIn ?? null) as number | null, fadeOut: (m.meta.fadeOut ?? null) as number | null, overlap: (m.meta.overlap ?? null) as number | null, artworkUrl: artworkUrl(st.slug, m), audioUrl: env.publicUrl + signed(`/library/${m.id}`, 12 * 3600).url }))
  })
  app.get('/studio/library/lists', LIB, async req => {
    const st = await studioStation(req), m = await q("select id, meta from media_files where station_id=$1 and kind='music'", [st.id]), lists = await q('select * from playlists where station_id=$1 order by position, created_at', [st.id]), names = (k: string) => [...new Set(m.map(x => x.meta[k] as string).filter(Boolean))].sort((a, b) => a.localeCompare(b))
    return { playlists: lists.map(p => ({ id: p.id as string, name: p.name as string, music: p.data.music !== false, trackCount: playlistTracks(p, m, lists).length })), folders: names('folder'), categories: names('category') }
  })
  const sesView = (s: { id: string; stationId: string; stationName: string; sourceId: string; sourceName: string; username: string; startedAt: Date; bytes: number }) => ({ id: s.id, stationId: s.stationId, stationName: s.stationName, sourceId: s.sourceId, sourceName: s.sourceName, username: s.username, startedAt: s.startedAt, bytes: s.bytes })
  app.get('/studio/sessions', SR, async req => [...sessions.values()].filter(s => !req.actor.stationIds || req.actor.stationIds.has(s.stationId)).map(sesView))
  app.delete('/studio/sessions/:id', { ...LIVE, schema: { params: Id } }, async (req, rep) => { const s = sessions.get(req.params.id); if (!s) throw notFound(); await stationOf(req, s.stationId); await audit(req, 'studio-stop', `${s.stationName}: ${s.username}`); s.close('stopped_by_admin'); rep.code(204) })
  /** What was recorded in the browser goes to the library. Browsers record webm, which players and the engine do not like. */
  app.post('/stations/:id/studio/recordings', { config: { perm: 'media:write' }, schema: { params: Id, querystring: z.object({ name: z.string().trim().min(1).max(150), folder: z.string().trim().max(200).default('Studio') }) } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), f = await req.file()
    if (!f) throw invalid('file', 'required', 'Choose a file')
    const webm = /webm/i.test(f.mimetype) || /\.webm$/i.test(f.filename), conv = new WebmToOgg(), out = webm ? f.file.pipe(new Transform({ transform(d: Buffer, _e, cb) { try { cb(null, conv.push(d)) } catch (e) { cb(e as Error) } }, flush(cb) { try { cb(null, conv.end()) } catch (e) { cb(e as Error) } } })) : f.file
    f.file.on('error', e => out.destroy(e))
    const m = await readTags(await storeMedia({ filename: `${req.query.name.replace(/\.(ogg|webm|opus)$/i, '')}.${webm ? 'ogg' : f.filename.split('.').pop()}`, file: out as Readable }, 'music', st.id), req.query.folder)
    await audit(req, 'studio-recording', `${st.name}: ${m.name}`); rep.code(201)
    return songView(m)
  })

  // ---- the program on a computer in the studio -----------------------------------------------------------------------
  const own = async (req: FastifyRequest, id: string) => { const a = await one(`${SELECT} where a.id=$1`, [id]); if (!a) throw notFound(); await stationOf(req, a.station_id); return a }
  const checkSource = async (stationId: string, id: string | null) => { if (id && !await one("select 1 from sources where id=$1 and station_id=$2 and data->>'kind'='push'", [id, stationId])) throw invalid('sourceId', 'not_found', 'Choose a source for a studio of this station') }
  const setCode = async (id: string) => { const code = newCode(); const r = (await one("update studio_agents set code_hash=$2, code_until=now()+interval '24 hours' where id=$1 returning code_until", [id, codeHash(code)]))!; return { code, expiresAt: r.code_until as Date, command: `node orca-encoder.mjs pair ${env.publicUrl} ${code}`, downloadUrl: `${env.publicUrl}/api/v1/public/orca-encoder.mjs` } }
  app.get('/studio-agents', { ...SR, schema: { querystring: z.object({ stationId: Uuid.optional() }) } }, async req => (await q(`${SELECT} where ($1::uuid[] is null or a.station_id=any($1)) and ($2::uuid is null or a.station_id=$2) order by lower(s.name), lower(a.name)`, [req.actor.stationIds ? [...req.actor.stationIds] : null, req.query.stationId ?? null])).map(agentView))
  app.get('/studio-agents/:id', { ...SR, schema: { params: Id } }, async req => agentView(await own(req, req.params.id)))
  app.post('/studio-agents', { ...SW, schema: { body: Body.extend({ stationId: Uuid }) } }, async (req, rep) => {
    const b = req.body, st = await stationOf(req, b.stationId)
    await checkSource(st.id, b.sourceId)
    const a = (await one('insert into studio_agents(station_id,source_id,name,config) values ($1,$2,$3,$4) returning id', [st.id, b.sourceId, b.name, JSON.stringify(b.config)]))!
    await q('insert into studio_revisions(agent_id,revision,config,username) values ($1,1,$2,$3)', [a.id, JSON.stringify(b.config), req.actor.username])
    await audit(req, 'studio-agent-create', `${st.name}: ${b.name}`); rep.code(201)
    return { ...await setCode(a.id), agent: agentView(await own(req, a.id)) }
  })
  /** New settings are kept as a new revision, so that the ones before can be returned. */
  const change = async (req: FastifyRequest, a: Row, b: { name: string; sourceId: string | null; config: object }) => {
    await checkSource(a.station_id, b.sourceId)
    await tx(async c => { const r = (await one('update studio_agents set name=$2, source_id=$3, config=$4, revision=revision+1 where id=$1 returning revision', [a.id, b.name, b.sourceId, JSON.stringify(b.config)], c))!; await q('insert into studio_revisions(agent_id,revision,config,username) values ($1,$2,$3,$4)', [a.id, r.revision, JSON.stringify(b.config), req.actor.username], c) })
    return agentView(await own(req, a.id))
  }
  app.put('/studio-agents/:id', { ...SW, schema: { params: Id, body: Body } }, async req => { const a = await own(req, req.params.id), r = await change(req, a, req.body); await audit(req, 'studio-agent-update', `${a.station}: ${req.body.name}`); return r })
  app.delete('/studio-agents/:id', { ...SW, schema: { params: Id } }, async (req, rep) => { const a = await own(req, req.params.id); await q('delete from studio_agents where id=$1', [a.id]); await audit(req, 'studio-agent-delete', `${a.station}: ${a.name}`); rep.code(204) })
  app.post('/studio-agents/:id/code', { ...SW, schema: { params: Id } }, async req => { const a = await own(req, req.params.id), r = await setCode(a.id); await audit(req, 'studio-agent-code', `${a.station}: ${a.name}`); return r })
  app.get('/studio-agents/:id/revisions', { ...SR, schema: { params: Id } }, async req => { const a = await own(req, req.params.id); return (await q('select * from studio_revisions where agent_id=$1 order by revision desc limit 100', [a.id])).map(r => ({ revision: r.revision as number, config: r.config as z.infer<typeof Config>, username: r.username as string, createdAt: r.created_at as Date })) })
  app.post('/studio-agents/:id/revisions/:revision/restore', { ...SW, schema: { params: Id.extend({ revision: z.coerce.number().int() }) } }, async req => { const a = await own(req, req.params.id), r = await one('select config from studio_revisions where agent_id=$1 and revision=$2', [a.id, req.params.revision]); if (!r) throw notFound(); const v = await change(req, a, { name: a.name, sourceId: a.source_id, config: r.config }); await audit(req, 'studio-agent-restore', `${a.station}: ${a.name}`, { revision: req.params.revision }); return v })
  app.get('/studio-agents/:id/commands', { ...SR, schema: { params: Id } }, async req => { const a = await own(req, req.params.id); return (await q('select * from studio_commands where agent_id=$1 order by created_at desc limit 50', [a.id])).map(cmdView) })
  app.post('/studio-agents/:id/commands', { ...SW, schema: { params: Id, body: z.object({ kind: z.enum(['restart', 'devices', 'test-recording', 'update', 'rollback']), seconds: z.number().int().min(3).max(20).default(10) }) } }, async (req, rep) => {
    const a = await own(req, req.params.id), v = agentView(a), k = req.body.kind
    if (!v.online) throw conflict('agent', 'The computer is not connected')
    if (k === 'test-recording' && !v.allowRecording) throw conflict('allowRecording', 'Recording was not allowed on this computer when it was paired')
    if (k === 'rollback' && !v.canRollback) throw conflict('canRollback', 'There is no previous version')
    const c = (await one('insert into studio_commands(agent_id,kind,args,created_by) values ($1,$2,$3,$4) returning *', [a.id, k, JSON.stringify(k === 'test-recording' ? { seconds: req.body.seconds } : {}), req.actor.username]))!
    await audit(req, `studio-agent-${k}`, `${a.station}: ${a.name}`); rep.code(202)
    return cmdView(c)
  })
  app.get('/studio-agents/:id/recordings/:commandId', { ...SR, schema: { params: Id.extend({ commandId: Uuid }) } }, async (req, rep) => {
    const a = await own(req, req.params.id), c = await one("select id from studio_commands where id=$1 and agent_id=$2 and kind='test-recording'", [req.params.commandId, a.id]), s = c && await stat(recordingPath(c.id)).catch(() => null)
    if (!c || !s) throw notFound()
    rep.type('audio/mpeg').header('Content-Length', s.size)
    return rep.send(createReadStream(recordingPath(c.id)))
  })

  // ---- for the program itself ----------------------------------------------------------------------------------------
  const pub = { config: { perm: 'public' as const, rateLimit: { max: 240, timeWindow: '1 minute' } } }
  const agentOf = async (req: FastifyRequest) => { const t = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1], a = t?.startsWith('orca_s_') ? await one('select a.* from studio_agents a join stations s on s.id=a.station_id where a.token_hash=$1 and s.active', [sha256(t)]) : null; if (!a) throw new ApiError(401, 'unauthenticated', 'This computer is not paired'); return a }
  app.get('/public/orca-encoder.mjs', { ...pub, schema: { hide: true } }, async (_req, rep) => { rep.type('text/javascript').header('Content-Disposition', 'attachment; filename="orca-encoder.mjs"'); return rep.send(studioPackage().body) })
  app.post('/studio-agent/pair', { config: { perm: 'public', rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { hide: true, body: z.object({ code: z.string().max(40), version: z.string().max(40).optional(), platform: z.string().max(40).optional(), computer: z.string().max(200).optional() }) } }, async req => {
    const token = newToken('orca_s_'), b = req.body, a = await one("update studio_agents set token_hash=$2, code_hash=null, code_until=null, version=$3, report=$4, applied_revision=0 where code_hash=$1 and code_until>now() returning *", [codeHash(b.code), sha256(token), b.version ?? null, JSON.stringify({ computer: b.computer, platform: b.platform })])
    if (!a) throw new ApiError(400, 'invalid_code', 'The code is not valid or has expired. Create a new one.')
    return { token, updateKey: updateKey(), station: (await one('select name from stations where id=$1', [a.station_id]))!.name as string }
  })
  const Sync = z.object({ version: z.string().max(40), revision: z.union([z.string().max(60), z.number()]), report: z.record(z.string(), z.unknown()).refine(r => JSON.stringify(r).length < 10_000), results: z.array(z.object({ id: Uuid, ok: z.boolean(), result: z.unknown().optional(), error: z.string().max(2000).optional() })).max(50) })
  app.post('/studio-agent/sync', { ...pub, schema: { hide: true, body: Sync } }, async req => {
    const a = await agentOf(req), b = req.body
    for (const r of b.results) await q("update studio_commands set status=$3, result=$4, finished_at=now() where id=$1 and agent_id=$2", [r.id, a.id, r.ok ? 'done' : 'failed', JSON.stringify(r.ok ? r.result ?? null : { error: r.error })])
    await q('update studio_agents set version=$2, report=$3, applied_revision=$4, last_seen_at=now() where id=$1', [a.id, b.version, JSON.stringify(b.report), parseInt(String(b.revision), 10) || 0])
    const link = { station_id: a.station_id, source_id: a.source_id }, encoder = await encoderOf(link), second = await encoderOf(link, true), standby = second?.host ? second : null
    // Another password or address has to reach the studio too, although nobody touched the settings of the program.
    return { revision: `${a.revision}-${sha256(JSON.stringify([encoder, standby])).slice(0, 12)}`, config: a.config, encoder, standby, commands: (await q("update studio_commands set status='sent' where agent_id=$1 and status='queued' returning id, kind, args", [a.id])).map(c => ({ id: c.id, kind: c.kind, args: c.args })) }
  })
  app.get('/studio-agent/package', { ...pub, schema: { hide: true } }, async (req, rep) => { await agentOf(req); const p = studioPackage(); rep.type('application/octet-stream').header('X-Orca-Signature', p.signature).header('X-Orca-Version', p.version); return rep.send(p.body) })
  await app.register(async plugin => {
    const up = plugin as App
    up.removeAllContentTypeParsers(); up.addContentTypeParser('application/octet-stream', (_r, body, done) => done(null, body))
    up.post('/studio-agent/recordings/:id', { ...pub, bodyLimit: 5 << 20, schema: { hide: true, params: Id } }, async req => {
      const a = await agentOf(req), c = await one("select id from studio_commands where id=$1 and agent_id=$2 and kind='test-recording' and status='sent'", [req.params.id, a.id])
      if (!c) { (req.body as Readable).resume(); throw notFound() }
      await mkdir(`${env.dataDir}/studio`, { recursive: true })
      let size = 0
      await pipeline(req.body as Readable, new Transform({ transform(d: Buffer, _e, cb) { size += d.length; cb(size > 5 << 20 ? new Error('Too large') : null, d) } }), createWriteStream(`${recordingPath(c.id)}.part`)); await rename(`${recordingPath(c.id)}.part`, recordingPath(c.id))
      return { ok: true }
    })
  })
}
