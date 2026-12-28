import { createHmac } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { createRequire } from 'node:module'
import type { FastifyReply, FastifyRequest } from 'fastify'
import QRCode from 'qrcode'
import { type App, z } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { checkSigned, MIME, sendClip, signed } from '../clips.ts'
import { derive } from '../crypto.ts'
import { env } from '../env.ts'
import { notFound } from '../errors.ts'
import { playlistTracks } from '../compile.ts'
import { emit } from '../integrations.ts'
import { artworkOf } from '../library.ts'
import { nodeOnline } from '../live.ts'
import { mediaPath } from '../media.ts'
import { type Frame, frame, historyPage, type Lang, listenPage, piXml, podcastPage, podcastsPage, requestsPage, schedulePage, siXml, type Slot, TXT } from '../pages.ts'
import { episodeView, feed, podcastView } from '../podcasts.ts'
import { publicOf } from './content.ts'
import { run } from './nodes.ts'
import { programmeOf, sendRange, zoneOf } from './programme.ts'

const bySlug = async (slug: string) => { const s = await one('select * from stations where slug=$1 and active and (expires_at is null or expires_at>now())', [slug]); if (!s) throw notFound(); return s }
/** The programme of the station, or the one its playout program sends. */
export async function scheduleOf(st: Row, days = 7): Promise<(Slot & { id?: string })[]> {
  const from = new Date(Date.now() - 3 * 3600e3), own = await programmeOf(st, from, new Date(from.getTime() + days * 86400e3))
  if (own.length) return own.map(o => ({ id: o.programmeId, name: o.title, description: o.description, start: o.from.toISOString(), end: o.to.toISOString(), imageUrl: o.artworkUrl, presenters: o.host ? [{ name: o.host }] : [] }))
  const s = (await one('select schedule from playout_links where station_id=$1 and schedule is not null order by schedule_at desc limit 1', [st.id]))?.schedule ?? []
  return s.flatMap((d: { items: Slot[] }) => d.items).filter((i: Slot) => Date.parse(i.end) > from.getTime())
}
export async function manifestOf(st: Row) {
  const icon = st.data.logoUrl as string | null, type = icon && st.data.logoImage ? (await one('select content_type t from playout_images where sha256=$1', [st.data.logoImage]))?.t : undefined
  return { name: st.name, short_name: st.name.slice(0, 12), start_url: `/player/${st.slug}`, scope: `/player/${st.slug}`, display: 'standalone', background_color: '#0f1115', theme_color: st.data.color ?? '#1f6feb', icons: icon ? [{ src: icon, sizes: '192x192', ...(type ? { type } : {}) }, { src: icon, sizes: '512x512', ...(type ? { type } : {}) }] : [] }
}

export default async function (app: App) {
  const o = { config: { perm: 'public' as const }, }, Slug = z.object({ slug: z.string().max(80) }), Q = z.object({ lang: z.string().optional(), embed: z.string().optional() })
  const langOf = (req: FastifyRequest): Lang => { const l = (req.query as { lang?: string }).lang; return l === 'cs' || l === 'en' ? l : /^\s*(cs|sk)/i.test(req.headers['accept-language'] ?? '') ? 'cs' : 'en' }
  const tabs = async (st: Row, lang: Lang): Promise<Frame['tabs']> => { const p = publicOf(st), t = TXT[lang]; return [{ id: '', label: t.listen }, ...(p.showSchedule ? [{ id: 'schedule', label: t.schedule }] : []), ...(p.showHistory ? [{ id: 'history', label: t.history }] : []), ...(p.requests.enabled ? [{ id: 'requests', label: t.requests }] : []), ...(p.onDemand.enabled ? [{ id: 'on-demand', label: t.ondemand }] : []), ...(p.podcasts && await one("select 1 from podcasts where station_id=$1 and (data->>'public')::boolean", [st.id]) ? [{ id: 'podcasts', label: t.podcasts }] : [])] }
  const show = async (req: FastifyRequest, rep: FastifyReply, st: Row, active: string, title: string, body: string) => {
    const lang = langOf(req)
    rep.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache').header('Content-Security-Policy', "default-src 'none'; img-src * data:; media-src *; style-src 'unsafe-inline'; form-action 'self'")
    return frame({ slug: st.slug, name: st.name, logoUrl: st.data.logoUrl ?? null, color: st.data.color ?? null, lang, css: publicOf(st).customCss, tabs: await tabs(st, lang), active, title, embed: (req.query as { embed?: string }).embed === '1' }, body)
  }
  const view = (path: string, on: (st: Row) => boolean, title: 'schedule' | 'history' | 'ondemand' | 'podcasts', body: (st: Row, lang: Lang) => Promise<string>) =>
    app.get(`/player/:slug/${path}`, { ...o, schema: { hide: true, params: Slug, querystring: Q } }, async (req, rep) => { const st = await bySlug(req.params.slug); if (!on(st)) throw notFound(); return show(req, rep, st, path, TXT[langOf(req)][title], await body(st, langOf(req))) })
  view('schedule', st => publicOf(st).showSchedule, 'schedule', async (st, lang) => schedulePage(await scheduleOf(st), await zoneOf(st), lang))
  view('history', st => publicOf(st).showHistory, 'history', async (st, lang) => historyPage((await q('select time, artist, title, artwork_url from tracks where station_id=$1 order by time desc limit 60', [st.id])).map(t => ({ time: t.time, artist: t.artist, title: t.title, artworkUrl: t.artwork_url })), await zoneOf(st), lang))
  view('podcasts', st => publicOf(st).podcasts, 'podcasts', async (st, lang) => podcastsPage((await q("select * from podcasts where station_id=$1 and (data->>'public')::boolean order by data->>'title'", [st.id])).map(podcastView), lang))

  // ---- listening on demand -------------------------------------------------------------------------------
  const demand = async (st: Row) => {
    const p = publicOf(st).onDemand
    if (!p.enabled || !p.rightsConfirmed) return []
    const m = await q("select * from media_files where station_id=$1 and kind='music'", [st.id]), lists = await q('select * from playlists where station_id=$1', [st.id]), ids = new Set((await q('select * from playlists where station_id=$1 and id=any($2)', [st.id, p.playlistIds])).flatMap(l => playlistTracks(l, m, lists).map(t => t.id)))
    return m.filter(x => x.meta.onDemand || ids.has(x.id)).map(x => ({ id: x.id as string, artist: x.meta.artist as string | null ?? null, title: (x.meta.title ?? x.name.replace(/\.[^.]+$/, '')) as string, seconds: x.meta.seconds ?? null, url: signed(`/library/${x.id}`, 6 * 3600).url }))
  }
  view('on-demand', st => publicOf(st).onDemand.enabled, 'ondemand', async (st, lang) => listenPage(await demand(st), publicOf(st).onDemand.allowDownload, lang))
  app.get('/api/v1/public/stations/:slug/on-demand', { ...o, schema: { params: Slug } }, async req => demand(await bySlug(req.params.slug)))

  // ---- requests of listeners -------------------------------------------------------------------------------
  const wanted = async (st: Row, search: string) => { const r = publicOf(st).requests; return (await q("select * from media_files where station_id=$1 and kind='music' and ($2='' or concat_ws(' ',meta->>'artist',meta->>'title',name) ilike '%'||$2||'%') and (cardinality($3::text[])=0 or meta->>'category'=any($3)) order by lower(meta->>'artist'), lower(meta->>'title') limit 100", [st.id, search, r.categories])).map(m => ({ id: m.id as string, artist: (m.meta.artist ?? null) as string | null, title: (m.meta.title ?? m.name.replace(/\.[^.]+$/, '')) as string })) }
  const Ask = z.object({ fileId: z.uuid(), name: z.string().trim().max(80).nullish(), message: z.string().trim().max(300).nullish() })
  const place = async (st: Row, b: z.infer<typeof Ask>, ip: string): Promise<'sent' | 'limit'> => {
    const r = publicOf(st).requests
    if (!r.enabled) throw notFound()
    if (!await one("select 1 from media_files where id=$1 and station_id=$2 and kind='music' and (cardinality($3::text[])=0 or meta->>'category'=any($3))", [b.fileId, st.id, r.categories])) throw notFound()
    // Only a fingerprint of the address is stored, enough to count.
    const sender = createHmac('sha256', derive('request-sender')).update(ip + new Date().toISOString().slice(0, 10)).digest('base64url').slice(0, 22)
    if ((await one("select count(*) n from song_requests where station_id=$1 and sender=$2 and created_at>now()-interval '1 hour'", [st.id, sender]))!.n >= r.perHour || await one("select 1 from song_requests where station_id=$1 and file_id=$2 and created_at>now()-interval '1 hour'", [st.id, b.fileId])) return 'limit'
    const x = (await one('insert into song_requests(station_id,file_id,name,message,sender,status) values ($1,$2,$3,$4,$5,$6) returning id', [st.id, b.fileId, b.name || null, b.message || null, sender, r.moderated ? 'waiting' : 'accepted']))!
    if (!r.moderated && nodeOnline(st.node_id)) await run(st.node_id, 'autodj.enqueue', { stationId: st.id, trackId: b.fileId, position: 1, by: `request:${x.id}` }).catch(() => q("update song_requests set status='waiting' where id=$1", [x.id]))
    await emit('request', st.id, { name: b.name ?? '', message: b.message ?? '' })
    return 'sent'
  }
  const slow = { config: { perm: 'public' as const, rateLimit: { max: 20, timeWindow: '10 minutes' } } }
  app.get('/api/v1/public/stations/:slug/requests', { ...o, schema: { params: Slug, querystring: z.object({ search: z.string().max(100).default('') }) } }, async req => { const st = await bySlug(req.params.slug); if (!publicOf(st).requests.enabled) throw notFound(); return wanted(st, req.query.search) })
  app.post('/api/v1/public/stations/:slug/requests', { ...slow, schema: { params: Slug, body: Ask } }, async (req, rep) => { const r = await place(await bySlug(req.params.slug), req.body, req.ip); rep.code(r === 'sent' ? 201 : 429); return r === 'sent' ? { status: 'sent' } : { error: { code: 'rate_limited', message: 'Too many requests' } } })
  app.get('/player/:slug/requests', { ...o, schema: { hide: true, params: Slug, querystring: Q.extend({ q: z.string().max(100).default(''), done: z.enum(['sent', 'limit']).optional() }) } }, async (req, rep) => { const st = await bySlug(req.params.slug), l = langOf(req); if (!publicOf(st).requests.enabled) throw notFound(); return show(req, rep, st, 'requests', TXT[l].requests, requestsPage(st.slug, await wanted(st, req.query.q), req.query.q, req.query.done ?? null, l)) })
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 8192 }, (_r, b, done) => done(null, Object.fromEntries(new URLSearchParams(b as string))))
  app.post('/player/:slug/requests', { ...slow, schema: { hide: true, params: Slug, body: Ask } }, async (req, rep) => { const st = await bySlug(req.params.slug); return rep.redirect(`/player/${st.slug}/requests?done=${await place(st, req.body, req.ip)}`, 303) })

  // ---- application on the phone, code to scan, player library --------------------------------------------------
  app.get('/player/:slug/manifest.webmanifest', { ...o, schema: { hide: true, params: Slug } }, async (req, rep) => { const st = await bySlug(req.params.slug); if (!publicOf(st).installable) throw notFound(); rep.type('application/manifest+json'); return JSON.stringify(await manifestOf(st)) })
  app.get('/player/:slug/sw.js', { ...o, schema: { hide: true, params: Slug } }, async (req, rep) => { await bySlug(req.params.slug); rep.type('text/javascript').header('Cache-Control', 'no-cache').header('Service-Worker-Allowed', `/player/${req.params.slug}`); return "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('fetch',e=>{if(e.request.mode==='navigate')e.respondWith(fetch(e.request).then(r=>{const c=r.clone();if(r.ok)caches.open('page').then(x=>x.put(e.request,c));return r}).catch(()=>caches.match(e.request)))})" })
  app.get('/player/:slug/qr.svg', { ...o, schema: { hide: true, params: Slug } }, async (req, rep) => { const st = await bySlug(req.params.slug); rep.type('image/svg+xml'); return QRCode.toString(`${env.publicUrl}/player/${st.slug}`, { type: 'svg', margin: 2 }) })
  const hls = createRequire(import.meta.url).resolve('hls.js/dist/hls.light.min.js')
  app.get('/player/hls.js', { ...o, schema: { hide: true } }, async (_req, rep) => { rep.type('text/javascript').header('Cache-Control', 'public, max-age=86400'); return rep.send(createReadStream(hls)) })
  app.get('/api/v1/public/stations/:slug/artwork/:fileId', { ...o, schema: { params: Slug.extend({ fileId: z.uuid() }) } }, async (req, rep) => { const st = await bySlug(req.params.slug), m = await one('select * from media_files where id=$1 and station_id=$2', [req.params.fileId, st.id]), a = m && await artworkOf(m); if (!a) throw notFound(); rep.type(a.type).header('Cache-Control', 'public, max-age=604800'); return rep.send(Buffer.from(a.data)) })

  // ---- podcasts -----------------------------------------------------------------------------------------------------
  const podcast = async (slug: string) => { const p = await one("select p.*, s.active from podcasts p join stations s on s.id=p.station_id where p.slug=$1 and (p.data->>'public')::boolean and s.active", [slug]); if (!p) throw notFound(); return { p, st: (await one('select * from stations where id=$1', [p.station_id]))! } }
  const episodes = (id: string) => q("select e.*, c.ext, c.size_bytes from episodes e join clips c on c.id=e.clip_id and c.status='ready' where e.podcast_id=$1 and e.status='published' order by e.published_at desc limit 500", [id])
  app.get('/podcasts/:slug', { ...o, schema: { hide: true, params: Slug, querystring: Q } }, async (req, rep) => { const { p, st } = await podcast(req.params.slug), l = langOf(req); return show(req, rep, st, 'podcasts', p.data.title, podcastPage({ slug: p.slug, title: p.data.title, description: p.data.description }, (await episodes(p.id)).map(e => ({ ...episodeView(e), ext: e.ext })), await zoneOf(st), l)) })
  app.get('/podcasts/:slug/feed.xml', { ...o, schema: { hide: true, params: Slug } }, async (req, rep) => { const { p } = await podcast(req.params.slug); rep.type('application/rss+xml; charset=utf-8').header('Cache-Control', 'public, max-age=300'); return feed(p, await episodes(p.id)) })
  const seen = new Map<string, number>()
  app.get('/podcasts/:slug/:file', { ...o, schema: { hide: true, params: Slug.extend({ file: z.string().regex(/^[0-9a-f-]{36}\.[a-z0-9]{2,4}$/) }) } }, async (req, rep) => {
    const { p } = await podcast(req.params.slug), e = (await one("select e.id eid, c.* from episodes e join clips c on c.id=e.clip_id and c.status='ready' where e.id=$1 and e.podcast_id=$2 and e.status='published'", [req.params.file.slice(0, 36), p.id]))
    if (!e || !(e.ext in MIME)) throw notFound()
    // Players ask for many pieces of one file: one listener counts once a day.
    const k = `${e.eid}|${req.ip}|${req.headers['user-agent'] ?? ''}`
    if (req.method === 'GET' && Date.now() - (seen.get(k) ?? 0) > 86400e3) { if (seen.size > 50_000) seen.clear(); seen.set(k, Date.now()); await q('update episodes set downloads=downloads+1 where id=$1', [e.eid]) }
    return sendClip(req, rep, e, false)
  })
  app.get('/podcasts/:slug/:episodeId/chapters.json', { ...o, schema: { hide: true, params: Slug.extend({ episodeId: z.uuid() }) } }, async (req, rep) => { const { p } = await podcast(req.params.slug), e = await one("select * from episodes where id=$1 and podcast_id=$2 and status='published'", [req.params.episodeId, p.id]); if (!e) throw notFound(); rep.type('application/json+chapters'); return JSON.stringify({ version: '1.2.0', chapters: episodeView(e).chapters.map(c => ({ startTime: c.start, title: c.title })) }) })

  // ---- hybrid radio ---------------------------------------------------------------------------------------------------
  const si = async (st: Row) => { const { streamsOf } = await import('./public.ts'); return siXml({ name: st.name, short: st.name, description: st.data.description ?? null, website: st.data.website ?? null, logoUrl: st.data.logoUrl ?? null, genre: st.data.genre ?? null, fqdn: new URL(env.publicUrl).hostname, sid: st.slug, bearers: [...((st.public.bearers as string[] | undefined) ?? []).map(id => ({ id })), ...(await streamsOf(st)).map(s => ({ id: s.url, mime: s.codec === 'mp3' ? 'audio/mpeg' : s.codec?.includes('aac') ? 'audio/aacp' : undefined, bitrate: s.bitrateKbps }))] }) }
  const pi = async (st: Row, d: string) => { const tz = await zoneOf(st), r = (await one('select ($1::date)::timestamp at time zone $2 a, ($1::date+1)::timestamp at time zone $2 b', [d, tz]))!; return piXml((await programmeOf(st, r.a, r.b)).map(x => ({ name: x.title, description: x.description, start: x.from.toISOString(), end: x.to.toISOString(), imageUrl: null, presenters: [] })), r.a, r.b) }
  /** Files sent by the playout program win; otherwise they are made from the programme of the station. */
  app.get('/api/v1/public/stations/:slug/spi/:name', { ...o, schema: { params: Slug.extend({ name: z.string().regex(/^(SI|\d{8}_PI)\.xml$/) }) } }, async (req, rep) => {
    const st = await bySlug(req.params.slug), n = req.params.name, f = await one('select body from playout_files where station_id=$1 and name=$2', [st.id, n])
    rep.type('application/xml; charset=utf-8')
    return f ? f.body : n === 'SI.xml' ? si(st) : pi(st, `${n.slice(0, 4)}-${n.slice(4, 6)}-${n.slice(6, 8)}`)
  })
  app.get('/radiodns/spi/3.1/SI.xml', { ...o, schema: { hide: true } }, async (req, rep) => { const d = await one('select station_id from domains where host=$1 and station_id is not null', [req.hostname.toLowerCase()]), st = d ? await one('select * from stations where id=$1', [d.station_id]) : await one("select * from stations where active and public->'bearers' is not null order by created_at limit 1"); if (!st) throw notFound(); rep.type('application/xml; charset=utf-8'); return si(st) })

  // ---- files from the library with a limited address (used by the player and the administration) -------------------------
  app.get('/api/v1/library/:id', { ...o, schema: { hide: true, params: z.object({ id: z.uuid() }), querystring: z.object({ exp: z.coerce.number(), sig: z.string().max(100) }) } }, async (req, rep) => { checkSigned(`/library/${req.params.id}`, req.query); const m = await one('select * from media_files where id=$1', [req.params.id]); if (!m) throw notFound(); return sendRange(req, rep, mediaPath(m.id), m.size_bytes, m.content_type) })
}
