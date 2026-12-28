import { createHash, randomInt } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { type App, z, Id, Paging, Range, page, range } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, stationOf } from '../auth.ts'
import { decrypt, newToken, sha256 } from '../crypto.ts'
import { ApiError, notFound } from '../errors.ts'
import { env } from '../env.ts'
import { stationLive } from '../views.ts'
import { applyState, Day, decodeForm, forgetPlayout, fromFields, LogEntry, publish, State, storeImage } from '../playout.ts'
import type { IcecastConfig } from '../icecast.ts'

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const newCode = () => Array.from({ length: 12 }, (_, i) => (i && i % 4 === 0 ? '-' : '') + LETTERS[randomInt(LETTERS.length)]).join('')
const codeHash = (c: string) => sha256('playout:' + c.toUpperCase().replace(/[^A-Z0-9]/g, ''))
const link = (l: Row) => ({
  id: l.id as string, kind: l.kind as string, name: l.name as string, sourceId: l.source_id as string | null, paired: !!l.token_hash, codeExpiresAt: l.code_expires_at, app: l.app as string | null, appVersion: l.app_version as string | null, lastSeenAt: l.last_seen_at,
  online: !!l.last_seen_at && Date.now() - l.last_seen_at.getTime() < (l.kind === 'radioair' ? 90e3 : 1200e3), scheduleAt: l.schedule_at,
})

/** What the program needs to send its sound here. */
export async function encoderOf(l: Row, standby = false) {
  const s = l.source_id && await one("select s.*, n.id node_id, n.public_host from sources s join stations t on t.id=s.station_id join nodes n on n.id=case when $2 then (t.network->>'standbyNodeId')::uuid else t.node_id end where s.id=$1 and s.data->>'kind'='push'", [l.source_id, standby])
  const inst = s && await one('select active from instances where node_id=$1 order by created_at,id limit 1', [s.node_id])
  if (!s || !inst || !s.password_enc) return null
  const sock = (inst.active as IcecastConfig).listenSockets.find(x => x.type === 'normal')!
  return { protocol: 'icecast', host: (s.public_host || (standby ? '' : env.publicHost || 'localhost')) as string, port: sock.port, tls: sock.tls !== 'disabled', mount: s.data.mountName as string, username: (s.data.username || 'source') as string, password: decrypt(s.password_enc) }
}
async function configOf(l: Row) {
  const st = (await one('select * from stations where id=$1', [l.station_id]))!, encoder = await encoderOf(l), second = await encoderOf(l, true), standby = second?.host ? { encoder: second } : null
  const station = { id: st.id as string, name: st.name as string, slug: st.slug as string, genre: st.data.genre as string | null, description: st.data.description as string | null, website: st.data.website as string | null }
  return { revision: createHash('sha256').update(JSON.stringify(standby ? [station, encoder, standby] : [station, encoder])).digest('hex').slice(0, 16), station, encoder, standby, playerUrl: `${env.publicUrl}/player/${st.slug}`, publicUrl: `${env.publicUrl}/api/v1/public/stations/${st.slug}` }
}
async function linkOf(req: FastifyRequest, token?: string): Promise<Row> {
  const t = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? token
  const l = t?.startsWith('orca_p_') ? await one('select l.* from playout_links l join stations s on s.id=l.station_id where l.token_hash=$1 and s.active', [sha256(t)]) : null
  if (!l) throw new ApiError(401, 'unauthenticated', 'The key is not valid. Pair the program again.')
  return l
}

export default async function (app: App) {
  // ---- administration ------------------------------------------------------------------------
  const W = { config: { perm: 'stations:write' as const } }, L = Id.extend({ linkId: z.uuid() })
  const own = async (req: FastifyRequest, p: { id: string; linkId: string }) => { const st = await stationOf(req, p.id), l = await one('select * from playout_links where id=$1 and station_id=$2', [p.linkId, st.id]); if (!l) throw notFound(); return { st, l } }
  /** A code for RadioAir, or a permanent key for other programs. Both are shown only once. */
  const issue = async (l: Row) => {
    if (l.kind === 'generic') {
      const token = newToken('orca_p_')
      await q('update playout_links set token_hash=$2 where id=$1', [l.id, sha256(token)])
      return { token, updateUrl: `${env.publicUrl}/api/v1/playout/update?token=${token}` }
    }
    const code = newCode(), r = await one("update playout_links set code_hash=$2, code_expires_at=now()+interval '24 hours' where id=$1 returning code_expires_at", [l.id, codeHash(code)])
    return { code, connect: `${env.publicUrl}/connect#${code}`, expiresAt: r!.code_expires_at }
  }
  app.get('/stations/:id/playout', { config: { perm: 'routing:read' }, schema: { params: Id } }, async req => {
    const st = await stationOf(req, req.params.id)
    return (await q('select * from playout_links where station_id=$1 order by created_at', [st.id])).map(l => ({ ...link(l), state: l.state }))
  })
  app.post('/stations/:id/playout', { ...W, schema: { params: Id, body: z.object({ kind: z.enum(['radioair', 'generic']).default('radioair'), name: z.string().trim().min(1).max(100).optional(), sourceId: z.uuid().nullish() }) } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), b = req.body
    const src = await one("select id from sources where station_id=$1 and ($2::uuid is null or id=$2) and data->>'kind'='push' order by priority, id limit 1", [st.id, b.sourceId ?? null])
    if (!src && (b.sourceId || b.kind === 'radioair')) throw new ApiError(409, 'no_push_source', 'First add a source of the type "from the studio" to the station')
    const l = (await one('insert into playout_links(station_id,source_id,kind,name) values ($1,$2,$3,$4) returning *', [st.id, src?.id ?? null, b.kind, b.name ?? (b.kind === 'radioair' ? 'ORCA RadioAir' : 'Playout')]))!
    const secret = await issue(l)
    await audit(req, 'playout-create', `${st.name}: ${l.name}`)
    rep.code(201)
    return { ...link((await one('select * from playout_links where id=$1', [l.id]))!), ...secret }
  })
  app.post('/stations/:id/playout/:linkId/code', { ...W, schema: { params: L } }, async req => { const { st, l } = await own(req, req.params), r = await issue(l); await audit(req, 'playout-code', `${st.name}: ${l.name}`); return r })
  app.delete('/stations/:id/playout/:linkId', { ...W, schema: { params: L } }, async (req, rep) => {
    const { st, l } = await own(req, req.params)
    await q('delete from playout_links where id=$1', [l.id])
    forgetPlayout(l.id)
    await audit(req, 'playout-delete', `${st.name}: ${l.name}`)
    rep.code(204)
  })
  /** What was really played, from the program's own log. */
  app.get('/stations/:id/as-run', { config: { perm: 'stats:read' }, schema: { params: Id, querystring: Paging.extend(Range.shape).extend({ kind: z.string().max(40).optional() }) } }, async req => {
    const st = await stationOf(req, req.params.id), { from, to } = range(req.query)
    return page(req.query, 'as_run where station_id=$1 and started_at>=$2 and started_at<$3 and ($4::text is null or kind=$4)', 'started_at desc, id desc', [st.id, from, to, req.query.kind ?? null], r => ({
      startedAt: r.started_at, kind: r.kind, artist: r.artist, title: r.title, album: r.album, isrc: r.isrc, composer: r.composer, lyricist: r.lyricist, publisher: r.publisher, label: r.label, category: r.category, durationMs: r.duration_ms, playedMs: r.played_ms, reason: r.reason }))
  })

  // ---- the program itself ----------------------------------------------------------------------
  const pub = { config: { perm: 'public' as const } }
  app.post('/playout/pair', { config: { perm: 'public', rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { body: z.object({ code: z.string().max(40), app: z.string().max(100).optional(), version: z.string().max(40).optional() }) } }, async req => {
    const token = newToken('orca_p_')
    const l = await one("update playout_links set token_hash=$2, code_hash=null, code_expires_at=null, app=$3, app_version=$4 where code_hash=$1 and code_expires_at>now() and kind='radioair' returning *", [codeHash(req.body.code), sha256(token), req.body.app ?? null, req.body.version ?? null])
    if (!l) throw new ApiError(400, 'invalid_code', 'The code is not valid or has expired. Create a new one.')
    await audit(req, 'playout-pair', l.name)
    return { token, ...await configOf(l) }
  })
  app.get('/playout/config', pub, async req => configOf(await linkOf(req)))
  app.put('/playout/state', { ...pub, schema: { body: State } }, async req => {
    const l = await linkOf(req), r = await applyState(l, req.body), st = (await one('select * from stations where id=$1', [l.station_id]))!
    const live = stationLive(st, await q('select * from sources where station_id=$1 order by priority,id', [st.id]), await q('select * from outputs where station_id=$1 order by position,id', [st.id]))
    return { ...r, intervalSeconds: 30, configRevision: (await configOf(l)).revision, onAir: !!l.source_id && live.activeSourceId === l.source_id, status: live.status, listeners: live.listeners }
  })
  app.post('/playout/log', { ...pub, bodyLimit: 4 << 20, schema: { body: z.object({ entries: z.array(LogEntry).max(1000) }) } }, async req => {
    const l = await linkOf(req), rows = [...new Map(req.body.entries.map(e => [e.uid, e])).values()]
    await q(`insert into as_run(station_id,uid,kind,artist,title,album,isrc,composer,lyricist,publisher,label,category,started_at,duration_ms,played_ms,reason)
      select $1,x.uid,x.kind,x.artist,x.title,x.album,x.isrc,x.composer,x.lyricist,x.publisher,x.label,x.category,x."startedAt",x."durationMs",x."playedMs",x.reason
      from jsonb_to_recordset($2::jsonb) x(uid text,kind text,artist text,title text,album text,isrc text,composer text,lyricist text,publisher text,label text,category text,"startedAt" timestamptz,"durationMs" int,"playedMs" int,reason text)
      on conflict (station_id,uid) do update set played_ms=greatest(as_run.played_ms,excluded.played_ms)`, [l.station_id, JSON.stringify(rows)])
    return { accepted: rows.length }
  })
  app.put('/playout/schedule', { ...pub, bodyLimit: 4 << 20, schema: { body: z.object({ days: z.array(Day).max(31) }) } }, async req => {
    const l = await linkOf(req), want = [...new Set(req.body.days.flatMap(d => d.items.flatMap(i => [i.image, ...i.presenters.map(p => p.image)])).filter((x): x is string => !!x))]
    const have = new Set((await q('update playout_images set last_used_at=now() where sha256=any($1) returning sha256', [want])).map(r => r.sha256))
    const pic = (h: string | null) => h ? `${env.publicUrl}/api/v1/public/images/${h}` : null
    await q('update playout_links set schedule=$2, schedule_at=now() where id=$1', [l.id, JSON.stringify(req.body.days.map(d => ({ date: d.date, items: d.items.map(i => ({ ...i, image: undefined, imageUrl: pic(i.image), presenters: i.presenters.map(p => ({ name: p.name, role: p.role, imageUrl: pic(p.image) })) })) })))])
    return { missingImages: want.filter(h => !have.has(h)) }
  })
  await app.register(async (raw: App) => {
    // Bodies here are taken as they are: pictures, programme files and old-style forms.
    raw.removeAllContentTypeParsers()
    raw.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 5 << 20 }, (_r, b, done) => done(null, b))
    raw.put('/playout/images/:sha', { ...pub, bodyLimit: 5 << 20, schema: { params: z.object({ sha: z.string().regex(/^[0-9a-f]{64}$/) }) } }, async (req, rep) => {
      const l = await linkOf(req)
      await storeImage(req.params.sha, req.body as Buffer)
      await publish(l.station_id)
      rep.code(204)
    })
    raw.put('/playout/files/:name', { ...pub, bodyLimit: 2 << 20, schema: { params: z.object({ name: z.string().regex(/^(SI|\d{8}_PI)\.xml$/) }) } }, async (req, rep) => {
      const l = await linkOf(req), body = (req.body as Buffer).toString('utf8')
      if (!body.trimStart().startsWith('<?xml') || /<!DOCTYPE/i.test(body)) throw new ApiError(400, 'bad_request', 'Send an XML file')
      await q('insert into playout_files(station_id,name,body) values ($1,$2,$3) on conflict (station_id,name) do update set body=excluded.body, updated_at=now()', [l.station_id, req.params.name, body])
      await q("delete from playout_files where station_id=$1 and name ~ '^[0-9]{8}_PI' and left(name,8) < to_char(now()-interval '7 days','YYYYMMDD')", [l.station_id])
      rep.code(204)
    })
    // One address for every other program: GET or POST, parameters, form or JSON.
    raw.route({ method: ['GET', 'POST'], url: '/playout/update', ...pub, schema: { hide: false }, handler: async (req, rep) => {
      const query = decodeForm(req.raw.url!.split('?')[1] ?? ''), b = req.body as Buffer | undefined
      let body: Record<string, unknown> = {}
      if (b?.length) {
        if (/json/i.test(req.headers['content-type'] ?? '') || b[0] === 0x7b) { try { body = JSON.parse(b.toString('utf8')) } catch { throw new ApiError(400, 'bad_request', 'The JSON cannot be read') } } else body = decodeForm(b.toString('latin1'))
      }
      const all = { ...query, ...body }, l = await linkOf(req, String(all.token ?? ''))
      await applyState(l, fromFields(all))
      rep.type('text/plain')
      return 'OK'
    } })
  })
}
