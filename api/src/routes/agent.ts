import { createHmac } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { FastifyRequest } from 'fastify'
import { type App, z, Id } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { newToken, sha256, derive } from '../crypto.ts'
import { ApiError, notFound } from '../errors.ts'
import { playoutLeads, publish } from '../playout.ts'
import { addEvent, bus, watchedStations, listenersOf, live, nowPlaying, setNowPlaying, type NodeReport, type TrackDetail } from '../live.ts'
import { desiredState } from '../compile.ts'
import { deviceOf, geoAvailable, geoPath, lookup, playerOf } from '../geo.ts'
import { mediaPath } from '../media.ts'
import { env } from '../env.ts'
import { metadataOf, offer } from '../metadata.ts'
import { MIME, storeClip } from '../clips.ts'
import { artworkUrl } from '../library.ts'
import { expectTake } from './takes.ts'
import { endBreak, Feed, insertionOf, setFeed, startBreak, titleBreak } from '../insertion.ts'
import { voiceEvent } from './voice.ts'
import { speechPath } from '../speech.ts'
import { spotOnAir } from '../ads.ts'
import { agentProblem, recordGap } from '../incidents.ts'
import type { LevelFrame, LevelMinute, SegmentReport } from '../monitoring.ts'

export type SyncBody = {
  agentVersion: string; appliedRevision: number; applyError: string | null; report: NodeReport
  events: { seq: number; at: number; kind: string; stationId?: string; instanceId?: string; [k: string]: unknown }[]
  minutes: { bucket: string; instanceId: string; mountName: string; stationId: string | null; samples: number; listenersSum: number; listenersMax: number; bytesOut: number; onlineSamples: number }[]
  hosts: { bucket: string; cpuPercent: number; memoryPercent: number; netOutBps: number; netInBps: number; diskPercent: number }[]
  sessions: { instanceId: string; mountName: string; stationId: string | null; codec: string | null; bitrate: number | null; endedAt: string; duration: number; ip: string; username: string | null; userAgent: string | null; referer: string | null; bytesOut: number }[]
  levels: LevelMinute[]; segments: SegmentReport[]
  failedRevision?: number
    results: { id: string; ok: boolean; result?: unknown; error?: string }[]
}

const hashKey = derive('listener-hash')
const uuid = z.uuid()
const known = (id: unknown) => uuid.safeParse(id).success ? id as string : null

export default async function (app: App) {
  const pub = { config: { perm: 'public' as const } }
  const nodeOf = async (req: FastifyRequest): Promise<Row> => {
    const t = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]
    const n = t ? await one('select * from nodes where token_hash=$1', [sha256(t)]) : null
    if (!n) throw new ApiError(401, 'unauthenticated', 'Unknown node')
    return n
  }
  app.post('/agent/enroll', { config: { perm: 'public', rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { hide: true, body: z.object({ code: z.string().max(200) }) } }, async req => {
    const token = newToken('orca_n_')
    const n = await one('update nodes set token_hash=$2, enroll_hash=null, enroll_expires_at=null where enroll_hash=$1 and enroll_expires_at>now() returning id', [sha256(req.body.code), sha256(token)])
    if (!n) throw new ApiError(401, 'unauthenticated', 'The code has expired')
    return { token, nodeId: n.id }
  })

  app.post('/agent/sync', { ...pub, bodyLimit: 20 << 20, schema: { hide: true } }, async req => {
    const n = await nodeOf(req), b = { ...(req.body as SyncBody) }
    // An older agent, during an update, does not know these yet.
    b.levels ??= []; b.segments ??= []
    if (!live.has(n.id)) await recordGap(n)
    const wasOffline = Date.now() - (live.get(n.id)?.at ?? 0) > 15_000
    live.set(n.id, { ...b.report, at: Date.now() })
    await q('update nodes set last_seen_at=now(), agent_version=$2, applied_revision=$3, apply_error=$4 where id=$1', [n.id, b.agentVersion, b.appliedRevision, b.applyError])
    if (wasOffline) await addEvent({ type: 'node-online', nodeId: n.id, detail: { node: n.name } })
    if (b.appliedRevision !== n.applied_revision || b.applyError !== n.apply_error) bus.emit(`applied:${n.id}`)

    // Statistics are buffered by the agent and may be sent twice; every insert is therefore repeatable.
    if (b.minutes.length) await q(`insert into samples select * from (select x.bucket, i.id, x."mountName", s.id sid, x.samples, x."listenersSum", x."listenersMax", x."bytesOut", x."onlineSamples"
        from jsonb_to_recordset($1::jsonb) x(bucket timestamptz, "instanceId" uuid, "mountName" text, "stationId" uuid, samples int, "listenersSum" bigint, "listenersMax" int, "bytesOut" bigint, "onlineSamples" int)
        join instances i on i.id=x."instanceId" and i.node_id=$2 left join stations s on s.id=x."stationId") z on conflict do nothing`, [JSON.stringify(b.minutes), n.id])
    for (const h of b.hosts) { const { bucket, ...d } = h; await q('insert into node_samples values ($1,$2,$3) on conflict do nothing', [bucket, n.id, JSON.stringify(d)]) }
    if (b.sessions.length) {
      const rows = b.sessions.map(s => {
        const ended = new Date(s.endedAt)
        return { i: s.instanceId, st: s.stationId, m: s.mountName, a: new Date(ended.getTime() - s.duration * 1000), b: ended, d: s.duration, ip: s.ip, h: createHmac('sha256', hashKey).update(`${s.ip}|${s.userAgent}`).digest('base64url').slice(0, 22), c: lookup(s.ip).country, rg: lookup(s.ip).region, ct: lookup(s.ip).city, dv: deviceOf(s.userAgent).device, os: deviceOf(s.userAgent).os, bt: deviceOf(s.userAgent).bot, p: playerOf(s.userAgent), ua: s.userAgent?.slice(0, 500), r: s.referer?.slice(0, 500), u: s.username, o: s.bytesOut, k: s.codec, br: s.bitrate, x: sha256(JSON.stringify([s.instanceId, s.mountName, s.endedAt, s.ip, s.userAgent, s.duration, s.bytesOut])) }
      })
      await q(`insert into listener_sessions(instance_id,station_id,mount_name,started_at,ended_at,duration,ip,listener_hash,country,player,user_agent,referer,username,bytes_out,codec,bitrate,dedupe,region,city,device,os,bot)
        select i.id,s.id,x.m,x.a,x.b,x.d,x.ip,x.h,x.c,x.p,x.ua,x.r,x.u,x.o,x.k,x.br,x.x,x.rg,x.ct,x.dv,x.os,x.bt from jsonb_to_recordset($1::jsonb) x(i uuid,st uuid,m text,a timestamptz,b timestamptz,d int,ip text,h text,c text,p text,ua text,r text,u text,o bigint,k text,br int,x text,rg text,ct text,dv text,os text,bt boolean)
        join instances i on i.id=x.i and i.node_id=$2 left join stations s on s.id=x.st on conflict do nothing`, [JSON.stringify(rows), n.id])
      for (const r of rows) if (r.st && !r.bt) bus.emit('listener-session', { stationId: r.st, visitor: r.h, seconds: r.d, country: r.c, player: r.p })
    }
    if (b.levels.length) await q(`insert into levels select s.id, x.bucket, x.lufs, x.peak, x."lufsAvg", x."peakMax", x."silentSeconds", x."badSeconds", x.seconds, x."bitrateKbps"
        from jsonb_to_recordset($1::jsonb) x(bucket timestamptz, "stationId" uuid, lufs real[], peak real[], "lufsAvg" real, "peakMax" real, "silentSeconds" int, "badSeconds" int, seconds int, "bitrateKbps" int) join stations s on s.id=x."stationId" and s.node_id=$2 on conflict do nothing`, [JSON.stringify(b.levels), n.id])
    // Reported again when the file has been copied to the remote storage.
    if (b.segments.length) await q(`insert into archive_segments(id,station_id,node_id,point,started_at,ended_at,path,size_bytes,sha256,codec,local,remote) select distinct on (x.id) x.id, x."stationId", $2, x.point, x."startedAt", x."endedAt", x.path, x."sizeBytes", x.sha256, x.codec, x.local, x.remote
        from jsonb_array_elements($1::jsonb) with ordinality e(v, o), jsonb_to_record(e.v) x(id uuid, "stationId" uuid, point text, "startedAt" timestamptz, "endedAt" timestamptz, path text, "sizeBytes" bigint, sha256 text, codec text, local boolean, remote boolean) order by x.id, e.o desc
        on conflict (id) do update set local=excluded.local, remote=excluded.remote where archive_segments.node_id=$2`, [JSON.stringify(b.segments), n.id])
    const fresh = b.events.filter(e => e.seq > n.last_event_seq)
    if (fresh.length) await q('update nodes set last_event_seq=$2 where id=$1', [n.id, fresh.at(-1)!.seq])
    for (const e of fresh) await onEvent(n, e).catch(err => req.log.error({ err, event: e }, 'event'))
    for (const r of b.results) {
      await q("update commands set status=$2, result=$3, error=$4, finished_at=now() where id=$1 and node_id=$5", [r.id, r.ok ? 'done' : 'failed', JSON.stringify(r.result ?? null), r.error ?? null, n.id])
      bus.emit(`command:${r.id}`)
    }
    bus.emit('live', n.id)
    return { state: b.appliedRevision !== n.desired_revision && !(b.applyError && b.failedRevision === n.desired_revision) ? await desiredState(n.id) : null, watch: watchedStations() }
  })

  /** Held open until there is something to do, so commands start at once. */
  app.get('/agent/commands', { ...pub, schema: { hide: true, querystring: z.object({ revision: z.coerce.number().int().default(0) }) } }, async req => {
    const n = await nodeOf(req), until = Date.now() + 25_000
    for (;;) {
      const cmds = await q("update commands set status='running' where id in (select id from commands where node_id=$1 and status='queued' order by created_at limit 20) returning id, kind, args, created_at", [n.id])
      const rev = (await one('select desired_revision r from nodes where id=$1', [n.id]))?.r
      if (cmds.length || rev !== req.query.revision || Date.now() > until || req.raw.destroyed) return { commands: cmds.sort((a, b) => a.created_at - b.created_at).map(c => ({ id: c.id, kind: c.kind, args: c.args })), revision: rev }
      await new Promise<void>(r => { const done = () => { clearTimeout(t); bus.off(`wake:${n.id}`, done); r() }, t = setTimeout(done, Math.max(1, until - Date.now())); bus.on(`wake:${n.id}`, done) })
    }
  })
  app.post('/agent/hls', { ...pub, schema: { hide: true, body: Feed } }, async req => { const n = await nodeOf(req); if (!await one('select 1 from stations where id=$1 and node_id=$2', [req.body.stationId, n.id])) throw notFound(); await setFeed(req.body); return { ok: true } })
  app.post('/agent/levels', { ...pub, schema: { hide: true } }, async req => { await nodeOf(req); bus.emit('levels', (req.body as { frames: LevelFrame[] }).frames); return { ok: true } })
  await app.register(async plugin => {
    const up = plugin as App
    up.removeAllContentTypeParsers()
    up.addContentTypeParser('application/octet-stream', (_r, body, done) => done(null, body))
    up.post('/agent/clips/:id', { ...pub, bodyLimit: 20 * 2 ** 30, schema: { hide: true, params: Id, querystring: z.object({ stationId: z.uuid(), kind: z.enum(['incident', 'clip', 'take']), seconds: z.coerce.number().optional(), ext: z.string().default('mp3'), sourceId: z.uuid().optional(), from: z.iso.datetime().optional(), to: z.iso.datetime().optional() }) } }, async (req, rep) => {
      const n = await nodeOf(req), { stationId, kind, ext } = req.query, id = req.params.id
      if (!(ext in MIME) || !await one('select 1 from stations where id=$1 and node_id=$2', [stationId, n.id]) && kind !== 'clip') { (req.body as Readable).resume(); return { ok: false } }
      if (kind === 'incident') {
        const p = await one('select incident_id, type, started_at from problems where id=$1', [id])
        await q("insert into clips(id,station_id,incident_id,kind,name) values ($1,$2,$3,'incident',$4) on conflict do nothing", [id, stationId, p?.incident_id ?? null, `incident ${p?.type ?? ''} ${p?.started_at?.toISOString().slice(0, 19).replaceAll(':', '-') ?? ''}`])
      } else if (kind === 'take') { if (!await expectTake(id, req.query)) { (req.body as Readable).resume(); return { ok: false } }
      } else if (!await one("select 1 from clips where id=$1 and status='preparing'", [id])) { (req.body as Readable).resume(); return { ok: false } }
      await storeClip(id, req.body as Readable, ext)
      rep.code(201)
      return { ok: true }
    })
    /** Speech to be written down, and samples of a listening test. Only what was asked for is accepted. */
    up.post('/agent/audio/:id', { ...pub, bodyLimit: 500 << 20, schema: { hide: true, params: Id } }, async req => {
      await nodeOf(req)
      const id = req.params.id
      if (!await one("select 1 from transcripts where id=$1 and status='working' union all select 1 from codec_tests where status='preparing' and data->'variants' @> $2::jsonb union all select 1 from sound_checks where status='working' and $1::text in (data->'uploads'->>'before', data->'uploads'->>'after') union all select 1 from uploads where id=$1", [id, JSON.stringify([{ id }])])) { (req.body as Readable).resume(); throw notFound() }
      await mkdir(`${env.dataDir}/speech`, { recursive: true })
      await pipeline(req.body as Readable, createWriteStream(`${speechPath(id)}.part`)); await rename(`${speechPath(id)}.part`, speechPath(id))
      return { ok: true }
    })
  })
  app.get('/agent/media/geo', { ...pub, schema: { hide: true } }, async (req, rep) => { await nodeOf(req); if (!geoAvailable()) throw notFound(); rep.type('application/octet-stream'); return rep.send(createReadStream(geoPath)) })
  app.get('/agent/media/:id', { ...pub, schema: { hide: true, params: Id } }, async (req, rep) => {
    const n = await nodeOf(req)
    const m = await one('select m.* from media_files m left join stations s on s.id=m.station_id where m.id=$1 and (m.station_id is null or s.node_id=$2 or s.network->>\'standbyNodeId\'=$2::text)', [req.params.id, n.id])
    if (!m) throw notFound()
    rep.type('application/octet-stream').header('Content-Length', m.size_bytes)
    return rep.send(createReadStream(mediaPath(m.id)))
  })
}

/** The last song the AutoDJ of each station has started. */
const playing = new Map<string, { at: number; title: string; detail: TrackDetail & { artworkUrl?: string } }>()

async function onEvent(n: Row, e: SyncBody['events'][number]) {
  const time = new Date(e.at * 1000), stationId = known(e.stationId), instanceId = known(e.instanceId), str = (k: string) => typeof e[k] === 'string' ? (e[k] as string).slice(0, 500) : ''
  const base = { time, stationId, instanceId, nodeId: n.id }
  switch (e.kind) {
    case 'problems-reset': case 'problem-start': case 'problem-end': return agentProblem(n, e, time)
    case 'switch': {
      const names = new Map((await q('select id, data from sources where station_id=$1', [stationId])).map(s => [s.id, s.data.name as string]))
      const from = str('from'), to = str('to')
      if (from === '?') return   // first choice after start, nothing was switched
      const o = await one('select data, position, (select min(position) from outputs x where x.station_id=o.station_id and x.enabled and x.profile_id is not null) first from outputs o where id=$1', [known(e.output)])
      bus.emit('source-switch', { stationId, outputId: e.output, fromSourceId: from || null, toSourceId: to || null, reason: str('reason'), at: time.toISOString() })
      // The report with the new state follows in the same moment; then the program's own titles apply again.
      if (stationId) setTimeout(() => void publish(stationId, true).catch(() => {}), 2500)
      // All outputs normally switch together: one line in the activity list is enough.
      if (o && (o.position === o.first || str('reason') === 'manual')) await addEvent({ ...base, type: 'source-switch', detail: { from: names.get(from) ?? '', to: names.get(to) ?? '', reason: str('reason'), output: o.data.name } })
      return
    }
    case 'metadata': {
      const title = str('title'), artist = str('artist')
      if (!stationId || !title) return
      const outs = await q('select id, instance_id, mount_name from outputs where station_id=$1 and enabled order by position', [stationId])
      if (outs[0]?.id !== e.output || await playoutLeads(stationId)) return
      const st = (await one('select * from stations where id=$1', [stationId]))!
      // The engine shows the name of the station while nothing has a title. That is not a song.
      if (!artist && title === st.name) return
      await titleBreak(st, artist ? `${artist} - ${title}` : title, time)
      const listeners = listenersOf(st, outs)
      const song = playing.get(stationId), stream = metadataOf(st).inputs.find(i => i.type === 'icy')
      // A song of the AutoDJ is known in detail from the library.
      const known = song && time.getTime() - song.at < 20e3 && song.title === title ? song.detail : {}
      if (stream) await offer(st, stream.id, { artist, title, ...known }, time, listeners)
      return
    }
    case 'ad-mark': {
      const st = stationId && await one('select * from stations where id=$1', [stationId]); if (!st) return
      const s = insertionOf(st), at = new Date(time.getTime() + s.scteDelaySeconds * 1000); if (!s.enabled || !s.scteIn) return
      if (e.out) await startBreak(st, { at, seconds: typeof e.seconds === 'number' ? e.seconds : null, source: 'scte35', note: `SCTE-35 ${e.eventId ?? ''}` })
      // The end counts from its moment, also when it is still to come.
      else setTimeout(() => void endBreak(st.id, at, ['scte35']).catch(() => {}), Math.max(0, at.getTime() - Date.now()))
      return
    }
    case 'voice-played': case 'voice-missed': if (stationId) await voiceEvent(stationId, str('voiceId'), e.kind === 'voice-played', time, str('error') || null); return
    case 'dj-track': {
      const f = stationId && await one("select m.*, s.slug, s.data sdata from media_files m join stations s on s.id=$2 where m.id=$1 and (m.station_id=s.id or m.kind='spot')", [known(e.trackId), stationId]), by = str('by')
      if (!f) return
      if (f.kind === 'spot') {
        const st = (await one('select * from stations where id=$1', [stationId]))!, outs = await q('select id, instance_id, mount_name from outputs where station_id=$1 and enabled', [stationId]), ins = insertionOf(st)
        if (ins.enabled && ins.fromCampaigns && f.meta.seconds) await startBreak(st, { at: time, seconds: (f.meta.cueOut ?? f.meta.seconds) - (f.meta.cueIn ?? 0), source: 'campaign', note: f.meta.title ?? f.name })
        return spotOnAir(st.id, known(e.playlistId), f.id, time, listenersOf(st, outs))
      }
      if (by.startsWith('request:')) await q("update song_requests set status='played' where id=$1", [known(by.slice(8))])
      const title = f.meta.title ?? f.name.replace(/\.[^.]+$/, '')
      const detail = { album: f.meta.album ?? null, year: f.meta.year ?? null, isrc: f.meta.isrc ?? null, durationMs: f.meta.seconds ? Math.round(f.meta.seconds * 1000) : null, fileId: f.id as string, ...(f.meta.hasArtwork ? { artworkUrl: artworkUrl(f.slug, f)! } : {}) }
      playing.set(stationId!, { at: time.getTime(), title, detail })
      // The title may have come a moment earlier than this message.
      const n = nowPlaying.get(stationId!)
      if (n && n.title === title && time.getTime() - Date.parse(n.startedAt) < 20e3) await setNowPlaying(stationId!, n.artist, n.title, 'artworkUrl' in detail ? detail.artworkUrl ?? null : null, time, null, detail)
      return
    }
    case 'insert-start': case 'insert-end': bus.emit(e.kind, { stationId, id: str('id') || null, at: time }); return
    case 'source-held': return addEvent({ ...base, type: 'source-held', detail: { source: (await one('select data from sources where id=$1', [known(e.source)]))?.data.name ?? '' } })
    case 'source-connect': case 'source-disconnect': {
      const sid = known(e.sourceId)
      if (sid && e.kind === 'source-connect') await q('insert into source_connections(source_id,connected_at,ip,user_agent) select id,$2,$3,$4 from sources where id=$1', [sid, time, str('ip'), str('userAgent')])
      if (sid && e.kind === 'source-disconnect') await q('update source_connections set disconnected_at=$2 where id=(select max(id) from source_connections where source_id=$1 and disconnected_at is null)', [sid, time])
      return addEvent({ ...base, type: e.kind, mountName: str('mountName') || null, detail: sid ? { source: (await one('select data from sources where id=$1', [sid]))?.data.name ?? '' } : {} })
    }
    case 'service-restart': case 'config-applied': case 'server-start': case 'server-stop': case 'service-failed':
      return addEvent({ ...base, type: e.kind, detail: Object.fromEntries(Object.entries(e).filter(([k, v]) => !['kind', 'at', 'seq', 'stationId', 'instanceId'].includes(k) && typeof v === 'string')) as Record<string, string> })
  }
}
