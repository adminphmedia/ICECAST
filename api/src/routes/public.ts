import { feedOf, insertionOf } from '../insertion.ts'
import { type App, z } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { invalid, notFound } from '../errors.ts'
import { lookup } from '../geo.ts'
import { createReadStream } from 'node:fs'
import { bus, nowPlaying } from '../live.ts'
import { dlsFile, imagePath, onAir } from '../playout.ts'
import { listenUrl } from '../views.ts'
import { env } from '../env.ts'
import { accessOf, withToken } from '../access.ts'
import { artworkOf } from '../library.ts'
import { dls, metadataOf } from '../metadata.ts'
import { fieldsOf } from '../integrations.ts'
import { publicOf } from './content.ts'
import { scheduleOf } from './pages.ts'
import { zoneOf } from './programme.ts'
import { codecLabel, playerPage } from '../player.ts'

export async function streamsOf(st: Row) {
  const rows = await q("select o.*, p.data profile, i.active->'listenSockets' sockets, n.public_host from outputs o join instances i on i.id=o.instance_id join nodes n on n.id=i.node_id left join encoder_profiles p on p.id=o.profile_id where o.station_id=$1 and o.enabled order by o.position", [st.id])
  const until = new Date(Date.now() + 6 * 3600e3)
  // Advertising for each listener is in a list that the API makes; without it players go on with the broadcast itself.
  const inserted = insertionOf(st).enabled && !accessOf(st).tokenRequired ? feedOf(st.id) : null
  return rows.map(o => ({ ...direct(o), ...(inserted?.outputId === o.id ? { url: `${env.publicUrl}/ssai/${st.slug}/live.m3u8`, fallbackUrl: direct(o).url } : {}) }))
  function direct(o: Row) { return { url: withToken(listenUrl(o.public_host, o.sockets.find((s: Row) => s.type === 'normal').port, o.data.type === 'hls' ? `${o.mount_name}/live.m3u8` : o.mount_name), st, until), type: (o.data.type === 'hls' ? 'hls' : 'icecast') as string, codec: (o.data.type === 'hls' ? 'aac' : o.profile?.codec ?? null) as string | null, bitrateKbps: (o.data.type === 'hls' ? Math.max(...o.data.hls.bitratesKbps) : o.profile?.bitrateKbps ?? null) as number | null, label: o.data.type === 'hls' ? 'HLS' : o.profile ? codecLabel(o.profile.codec, o.profile.bitrateKbps) : o.data.name as string  } }
}
/** A song without a cover gets the picture chosen for the station. */
const withArt = (s: Row) => { const n = nowPlaying.get(s.id); return n ? { ...n, artworkUrl: n.artworkUrl ?? publicOf(s).defaultArtworkUrl } : null }
const bySlug = async (slug: string) => { const s = await one('select * from stations where slug=$1 and active and (expires_at is null or expires_at>now())', [slug]); if (!s) throw notFound(); return s }

export default async function (app: App) {
  const o = { config: { perm: 'public' as const } }, Slug = z.object({ slug: z.string().max(80) })
  const info = async (s: Row) => ({ name: s.name, description: s.data.description, logoUrl: s.data.logoUrl, color: s.data.color, nowPlaying: withArt(s), streams: await streamsOf(s) })
  app.addHook('onSend', async (req, rep) => {
    if (rep.sent) return
    rep.header('Access-Control-Allow-Origin', '*')
    // The address of a picture contains its fingerprint, so it never changes.
    if (rep.statusCode === 200 && req.url.startsWith('/api/v1/public/images/')) rep.header('Cache-Control', 'public, max-age=31536000, immutable')
  })

  app.get('/api/v1/public/stations/:file', { ...o, schema: { params: z.object({ file: z.string().max(90) }) } }, async (req, rep) => {
    const m = /^(.*?)(?:\.(m3u|pls))?$/.exec(req.params.file)!, s = await bySlug(m[1]!)
    if (!m[2]) return info(s)
    const list = await streamsOf(s)
    rep.header('Content-Disposition', `attachment; filename="${s.slug}.${m[2]}"`)
    if (m[2] === 'm3u') { rep.type('audio/x-mpegurl; charset=utf-8'); return '#EXTM3U\n' + list.map(x => `#EXTINF:-1,${s.name} (${x.label})\n${x.url}\n`).join('') }
    rep.type('audio/x-scpls; charset=utf-8')
    return `[playlist]\nNumberOfEntries=${list.length}\n` + list.map((x, i) => `File${i + 1}=${x.url}\nTitle${i + 1}=${s.name} (${x.label})\nLength${i + 1}=-1\n`).join('') + 'Version=2\n'
  })
  app.get('/api/v1/public/stations/:slug/events', { ...o, schema: { params: Slug } }, async (req, rep) => {
    const s = await bySlug(req.params.slug), res = rep.raw
    rep.hijack()
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*', 'X-Accel-Buffering': 'no' })
    const send = (d: unknown) => res.write(`event: now-playing\ndata: ${JSON.stringify(d)}\n\n`)
    const f = (t: { stationId: string }) => { if (t.stationId === s.id) send(withArt(s)) }
    const g = async (t: { stationId: string }) => { if (t.stationId === s.id) res.write(`event: on-air\ndata: ${JSON.stringify(await onAir(s.id))}\n\n`) }
    bus.on('track', f)
    bus.on('on-air', g)
    void g({ stationId: s.id })
    send(withArt(s))
    const t = setInterval(() => res.write(': ping\n\n'), 25_000)
    res.on('close', () => { clearInterval(t); bus.off('track', f); bus.off('on-air', g) })
  })
  // ---- data from the playout program ---------------------------------------------------------
  app.post('/api/v1/public/stations/:slug/experience', { config: { perm: 'public', rateLimit: { max: 30, timeWindow: '1 minute' } }, bodyLimit: 2000, schema: { params: Slug } }, async (req, rep) => {
    let x: unknown; try { x = typeof req.body === 'string' ? JSON.parse(req.body) : req.body } catch { x = null }
    const n = (max: number) => z.number().int().min(0).max(max), r = z.object({ startMs: n(600_000).nullable(), stalls: n(10_000), stalledMs: n(864e5), seconds: n(30 * 86400), failed: z.boolean(), codec: z.string().max(20).nullable() }).safeParse(x)
    if (!r.success) throw invalid('body', 'invalid', 'Unknown shape')
    const b = r.data, st = await bySlug(req.params.slug)
    await q('insert into experience(station_id,start_ms,stalls,stalled_ms,seconds,failed,codec,country) values ($1,$2,$3,$4,$5,$6,$7,$8)', [st.id, b.startMs, b.stalls, Math.min(b.stalledMs, b.seconds * 1000), b.seconds, b.failed, b.codec, lookup(req.ip).country])
    rep.code(204)
  })
  app.get('/api/v1/public/stations/:slug/on-air', { ...o, schema: { params: Slug } }, async req => onAir((await bySlug(req.params.slug)).id))
  app.get('/api/v1/public/stations/:slug/history', { ...o, schema: { params: Slug, querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }) } }, async req =>
    (await q('select time, artist, title, artwork_url from tracks where station_id=$1 order by time desc limit $2', [(await bySlug(req.params.slug)).id, req.query.limit])).map(t => ({ startedAt: t.time, artist: t.artist, title: t.title, artworkUrl: t.artwork_url })))
  app.get('/api/v1/public/stations/:slug/schedule', { ...o, schema: { params: Slug } }, async req => {
    const st = await bySlug(req.params.slug), day = new Intl.DateTimeFormat('sv-SE', { timeZone: await zoneOf(st) })
    return [...Map.groupBy(await scheduleOf(st), i => day.format(new Date(i.start)))].map(([date, items]) => ({ date, items }))
  })
  app.get('/api/v1/public/stations/:slug/now.txt', { ...o, schema: { params: Slug } }, async (req, rep) => { const n = nowPlaying.get((await bySlug(req.params.slug)).id); rep.type('text/plain; charset=utf-8'); return n ? `${n.artist ? `${n.artist} - ` : ''}${n.title}\n` : '\n' })
  // For a DAB+ encoder: text in the format of ODR-PadEnc and the current picture.
  app.get('/api/v1/public/stations/:slug/dls.txt', { ...o, schema: { params: Slug } }, async (req, rep) => {
    const s = await bySlug(req.params.slug), d = (await onAir(s.id))?.dls, n = nowPlaying.get(s.id)
    rep.type('text/plain; charset=utf-8')
    if (d) return dlsFile(d)
    const m = metadataOf(s)
    return dlsFile(dls(n ? m.dlsTemplate : m.dlsIdle, await fieldsOf(s)))
  })
  const picture = async (sha: string | undefined, rep: { type: (t: string) => { header: (k: string, v: unknown) => unknown }; send: (b: unknown) => unknown }) => {
    const m = sha && await one('select * from playout_images where sha256=$1', [sha])
    if (!m) throw notFound()
    rep.type(m.content_type).header('Content-Length', m.size_bytes)
    return rep.send(createReadStream(imagePath(m.sha256)))
  }
  app.get('/api/v1/public/stations/:slug/slide', { ...o, schema: { params: Slug } }, async (req, rep) => {
    const st = await bySlug(req.params.slug), sent = (await onAir(st.id))?.slide?.imageUrl.split('/').pop()
    if (sent) return picture(sent, rep)
    // Without a playout program: the cover of the song, or the logo.
    const t = await one("select m.* from tracks t join media_files m on m.id=t.file_id where t.station_id=$1 and t.time>now()-interval '10 minutes' order by t.time desc limit 1", [st.id]), a = t && nowPlaying.get(st.id)?.fileId === t.id ? await artworkOf(t) : null
    if (a) { rep.type(a.type); return rep.send(Buffer.from(a.data)) }
    return picture(st.data.logoImage, rep)
  })
  app.get('/api/v1/public/images/:sha', { ...o, schema: { params: z.object({ sha: z.string().regex(/^[0-9a-f]{64}$/) }) } }, async (req, rep) => picture(req.params.sha, rep))
  const page = async (s: Row, lang: unknown, accept: string | undefined, embed = false) => playerPage({ slug: s.slug, ...await info(s), css: publicOf(s).customCss, installable: publicOf(s).installable, chromecast: publicOf(s).chromecast, embed, ads: !!await one("select 1 from campaigns where status='running' and data->>'type'='preroll' and (data->'stationIds'='[]' or data->'stationIds' ? $1) limit 1", [s.id]), more: publicOf(s).showSchedule || publicOf(s).showHistory, lang: lang === 'cs' || lang === 'en' ? lang : /^\s*(cs|sk)/i.test(accept ?? '') ? 'cs' : 'en' })
  const html = (rep: { type: (t: string) => { header: (k: string, v: string) => unknown } }) => rep.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache')
  app.get('/player/:slug', { ...o, schema: { hide: true, params: Slug, querystring: z.object({ lang: z.string().optional(), embed: z.string().optional() }) } }, async (req, rep) => { html(rep); return page(await bySlug(req.params.slug), req.query.lang, req.headers['accept-language'], req.query.embed === '1') })
  // A station's own domain shows its player.
  app.get('/player', { ...o, schema: { hide: true } }, async (req, rep) => {
    const s = await one('select s.slug from domains d join stations s on s.id=d.station_id where d.host=$1', [req.hostname.toLowerCase()])
    if (!s) throw notFound()
    html(rep)
    return page(await bySlug(s.slug), undefined, req.headers['accept-language'])
  })
}
