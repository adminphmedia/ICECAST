import { type App, z, Id, page, Paging } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, stationOf } from '../auth.ts'
import { invalid, notFound } from '../errors.ts'
import { adId, report } from '../ads.ts'
import { env } from '../env.ts'
import { touchNode } from '../compile.ts'
import { activeBreak, breakView, endBreak, Feed, feedOf, hlsOf, Insertion, insertionOf, marked, newSession, playlist, sessionOf, sessionsOf, spotsReady, startBreak } from '../insertion.ts'

/** Breaks and settings of advertising inserted for each listener. */
export default async function (app: App) {
  const R = { config: { perm: 'ads:read' as const } }, W = { config: { perm: 'ads:write' as const } }, SWITCH = { config: { perm: 'routing:switch' as const } }
  const view = async (st: Row) => {
    const s = insertionOf(st), hls = await hlsOf(st.id), b = activeBreak(st.id), row = b && await one('select * from ad_breaks where id=$1', [b.id])
    return { ...s, confirmedBy: (st.insertion?.confirmedBy ?? null) as string | null, confirmedAt: (st.insertion?.confirmedAt ?? null) as string | null, configured: !!hls, missing: [...(hls ? [] : ['hls_output']), ...(s.rightsConfirmed ? [] : ['rights'])] as ('hls_output' | 'rights')[], running: s.enabled && !!feedOf(st.id), url: hls && s.enabled ? `${env.publicUrl}/ssai/${st.slug}/live.m3u8` : null, markedUrl: hls && s.enabled && s.scteOut ? `${env.publicUrl}/ssai/${st.slug}/marked.m3u8` : null, listeners: sessionsOf(st.id), activeBreak: row ? breakView(row) : null, spots: await spotsReady(st) }
  }
  app.get('/stations/:id/ad-insertion', { ...R, schema: { params: Id } }, async req => view(await stationOf(req, req.params.id)))
  app.put('/stations/:id/ad-insertion', { ...W, schema: { params: Id, body: Insertion } }, async req => {
    const st = await stationOf(req, req.params.id), b = req.body, was = st.insertion ?? {}
    if (b.enabled && !b.rightsConfirmed) throw invalid('rightsConfirmed', 'required', 'Confirm that the station may replace the advertising in its broadcast')
    if (b.enabled && !await hlsOf(st.id)) throw invalid('enabled', 'no_hls', 'Add an HLS output to the station first')
    const n = (await one('update stations set insertion=$2 where id=$1 returning *', [st.id, JSON.stringify({ ...b, ...(b.rightsConfirmed ? was.rightsConfirmed ? { confirmedBy: was.confirmedBy, confirmedAt: was.confirmedAt } : { confirmedBy: req.actor.username, confirmedAt: new Date().toISOString() } : {}) })]))!
    await touchNode(st.node_id); await audit(req, 'ad-insertion', st.name, { enabled: b.enabled, rightsConfirmed: b.rightsConfirmed })
    return view(n)
  })
  app.get('/stations/:id/ad-breaks', { ...R, schema: { params: Id, querystring: Paging } }, async req => page(req.query, 'ad_breaks where station_id=$1', 'from_at desc', [(await stationOf(req, req.params.id)).id], breakView))
  app.post('/stations/:id/ad-breaks', { ...SWITCH, schema: { params: Id, body: z.object({ seconds: z.number().min(5).max(900).nullable().default(null), inSeconds: z.number().min(0).max(3600).default(0), note: z.string().max(200).default('') }) } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), b = req.body, r = await startBreak(st, { at: new Date(Date.now() + b.inSeconds * 1000), seconds: b.seconds, source: req.actor.kind === 'user' ? 'button' : 'api', note: b.note, by: req.actor.username })
    await audit(req, 'ad-break-start', st.name, { seconds: b.seconds }); rep.code(201)
    return breakView(r)
  })
  app.post('/stations/:id/ad-breaks/end', { ...SWITCH, schema: { params: Id } }, async req => { const st = await stationOf(req, req.params.id), r = await endBreak(st.id); if (!r) throw notFound(); await audit(req, 'ad-break-end', st.name); return breakView(r) })
}

/** Lists for players. */
export async function insertionPages(app: App) {
  const o = { config: { perm: 'public' as const } }, Slug = z.object({ slug: z.string().max(80) }), H = { schema: { hide: true as const } }, type = 'application/vnd.apple.mpegurl'
  const cache = new Map<string, { at: number; st: Row }>()
  const bySlug = async (slug: string) => { const c = cache.get(slug); if (c && Date.now() - c.at < 5000) return c.st; const st = await one('select * from stations where slug=$1 and active and (expires_at is null or expires_at>now())', [slug]); if (!st || !insertionOf(st).enabled) throw notFound(); if (cache.size > 2000) cache.clear(); cache.set(slug, { at: Date.now(), st }); return st }
  app.addHook('onSend', async (_req, rep) => { rep.header('Access-Control-Allow-Origin', '*') })
  const master = (st: Row, sub: string) => { const f = feedOf(st.id); if (!f) throw notFound(); return `#EXTM3U\n#EXT-X-VERSION:3\n${f.streams.map(s => `#EXT-X-STREAM-INF:BANDWIDTH=${s.bandwidth}${s.codecs ? `,CODECS="${s.codecs}"` : ''}\n${sub}/${s.name}.m3u8\n`).join('')}` }
  app.get('/ssai/:slug/live.m3u8', { ...o, schema: { ...H.schema, params: Slug, querystring: z.object({ platform: z.string().regex(/^[a-z0-9-]{1,30}$/).default('hls') }) } }, async (req, rep) => { const st = await bySlug(req.params.slug); rep.type(type).header('Cache-Control', 'no-store'); return master(st, `s/${newSession()}.${req.query.platform}`) })
  app.get('/ssai/:slug/s/:session/:file', { ...o, schema: { ...H.schema, params: Slug.extend({ session: z.string().regex(/^[\w-]{12}\.[a-z0-9-]{1,30}$/), file: z.string().regex(/^a\d+\.m3u8$/) }) } }, async (req, rep) => {
    const st = await bySlug(req.params.slug), t = await playlist(await sessionOf(req.params.session, st, { ip: req.ip, agent: req.headers['user-agent'] ?? '', platform: req.params.session.slice(13) }), st, req.params.file.slice(0, -5))
    if (!t) throw notFound(); rep.type(type).header('Cache-Control', 'no-store'); return t
  })
  app.get('/ssai/:slug/marked.m3u8', { ...o, schema: { ...H.schema, params: Slug } }, async (req, rep) => { const st = await bySlug(req.params.slug); if (!insertionOf(st).scteOut) throw notFound(); rep.type(type).header('Cache-Control', 'no-store'); return master(st, 'marked') })
  app.get('/ssai/:slug/marked/:file', { ...o, schema: { ...H.schema, params: Slug.extend({ file: z.string().regex(/^a\d+\.m3u8$/) }) } }, async (req, rep) => { const st = await bySlug(req.params.slug), t = insertionOf(st).scteOut ? marked(st, req.params.file.slice(0, -5)) : null; if (!t) throw notFound(); rep.type(type).header('Cache-Control', 'no-store'); return t })
  /** A piece of a spot. The way through here tells that it was really played; the sound comes from the server of the station. */
  app.get('/ssai/:slug/p/:token/:key/:n/:stream/:file', { ...o, schema: { ...H.schema, params: Slug.extend({ token: z.string().max(60), key: z.string().regex(/^[0-9a-f]{20}$/), n: z.coerce.number().int().min(1).max(999), stream: z.string().regex(/^a\d+$/), file: z.string().regex(/^\d{1,3}\.ts$/) }) } }, async (req, rep) => {
    const p = req.params, id = adId(p.token), st = await bySlug(p.slug), i = parseInt(p.file), hls = feedOf(st.id)?.hls ?? await hlsOf(st.id)
    if (id === null || !hls) throw notFound()
    if (i === 0) await report(id, 'start', 'insert'); if (i === p.n - 1) await report(id, 'complete', 'insert')
    return rep.header('Cache-Control', 'no-store').redirect(`${hls.base}/hls/_ads/${p.key}/${p.n}/${p.stream}_${i}.ts?s=${st.slug}`, 302)
  })
}
export { Feed }
