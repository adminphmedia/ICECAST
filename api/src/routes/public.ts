import { type App, z } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { notFound } from '../errors.ts'
import { createReadStream } from 'node:fs'
import { bus, nowPlaying } from '../live.ts'
import { dlsFile, imagePath, onAir } from '../playout.ts'
import { listenUrl } from '../views.ts'
import { codecLabel, playerPage } from '../player.ts'

async function streams(st: Row) {
  const rows = await q("select o.*, p.data profile, i.active->'listenSockets' sockets, n.public_host from outputs o join instances i on i.id=o.instance_id join nodes n on n.id=i.node_id left join encoder_profiles p on p.id=o.profile_id where o.station_id=$1 and o.enabled order by o.position", [st.id])
  return rows.map(o => ({ url: listenUrl(o.public_host, o.sockets.find((s: Row) => s.type === 'normal').port, o.mount_name), codec: (o.profile?.codec ?? null) as string | null, bitrateKbps: (o.profile?.bitrateKbps ?? null) as number | null, label: o.profile ? codecLabel(o.profile.codec, o.profile.bitrateKbps) : o.data.name as string }))
}
const bySlug = async (slug: string) => { const s = await one('select * from stations where slug=$1 and active and (expires_at is null or expires_at>now())', [slug]); if (!s) throw notFound(); return s }

export default async function (app: App) {
  const o = { config: { perm: 'public' as const } }, Slug = z.object({ slug: z.string().max(80) })
  const info = async (s: Row) => ({ name: s.name, description: s.data.description, logoUrl: s.data.logoUrl, color: s.data.color, nowPlaying: nowPlaying.get(s.id) ?? null, streams: await streams(s) })
  app.addHook('onSend', async (req, rep) => {
    if (rep.sent) return
    rep.header('Access-Control-Allow-Origin', '*')
    // The address of a picture contains its fingerprint, so it never changes.
    if (rep.statusCode === 200 && req.url.startsWith('/api/v1/public/images/')) rep.header('Cache-Control', 'public, max-age=31536000, immutable')
  })

  app.get('/api/v1/public/stations/:file', { ...o, schema: { params: z.object({ file: z.string().max(90) }) } }, async (req, rep) => {
    const m = /^(.*?)(?:\.(m3u|pls))?$/.exec(req.params.file)!, s = await bySlug(m[1]!)
    if (!m[2]) return info(s)
    const list = await streams(s)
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
    const f = (t: { stationId: string }) => { if (t.stationId === s.id) send(nowPlaying.get(s.id) ?? null) }
    const g = async (t: { stationId: string }) => { if (t.stationId === s.id) res.write(`event: on-air\ndata: ${JSON.stringify(await onAir(s.id))}\n\n`) }
    bus.on('track', f)
    bus.on('on-air', g)
    void g({ stationId: s.id })
    send(nowPlaying.get(s.id) ?? null)
    const t = setInterval(() => res.write(': ping\n\n'), 25_000)
    res.on('close', () => { clearInterval(t); bus.off('track', f); bus.off('on-air', g) })
  })
  // ---- data from the playout program ---------------------------------------------------------
  app.get('/api/v1/public/stations/:slug/on-air', { ...o, schema: { params: Slug } }, async req => onAir((await bySlug(req.params.slug)).id))
  app.get('/api/v1/public/stations/:slug/history', { ...o, schema: { params: Slug, querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }) } }, async req =>
    (await q('select time, artist, title, artwork_url from tracks where station_id=$1 order by time desc limit $2', [(await bySlug(req.params.slug)).id, req.query.limit])).map(t => ({ startedAt: t.time, artist: t.artist, title: t.title, artworkUrl: t.artwork_url })))
  app.get('/api/v1/public/stations/:slug/schedule', { ...o, schema: { params: Slug } }, async req =>
    (await one('select schedule from playout_links where station_id=$1 and schedule is not null order by schedule_at desc limit 1', [(await bySlug(req.params.slug)).id]))?.schedule ?? [])
  app.get('/api/v1/public/stations/:slug/now.txt', { ...o, schema: { params: Slug } }, async (req, rep) => { const n = nowPlaying.get((await bySlug(req.params.slug)).id); rep.type('text/plain; charset=utf-8'); return n ? `${n.artist ? `${n.artist} - ` : ''}${n.title}\n` : '\n' })
  // For a DAB+ encoder: text in the format of ODR-PadEnc and the current picture.
  app.get('/api/v1/public/stations/:slug/dls.txt', { ...o, schema: { params: Slug } }, async (req, rep) => {
    const s = await bySlug(req.params.slug), d = (await onAir(s.id))?.dls, n = nowPlaying.get(s.id)
    rep.type('text/plain; charset=utf-8')
    return dlsFile(d ?? { text: [...(n ? `${n.artist ? `${n.artist} - ` : ''}${n.title}` : s.name)].slice(0, 128).join(''), tags: [], toggle: false, running: false })
  })
  const picture = async (sha: string | undefined, rep: { type: (t: string) => { header: (k: string, v: unknown) => unknown }; send: (b: unknown) => unknown }) => {
    const m = sha && await one('select * from playout_images where sha256=$1', [sha])
    if (!m) throw notFound()
    rep.type(m.content_type).header('Content-Length', m.size_bytes)
    return rep.send(createReadStream(imagePath(m.sha256)))
  }
  app.get('/api/v1/public/stations/:slug/slide', { ...o, schema: { params: Slug } }, async (req, rep) => picture((await onAir((await bySlug(req.params.slug)).id))?.slide?.imageUrl.split('/').pop(), rep))
  app.get('/api/v1/public/images/:sha', { ...o, schema: { params: z.object({ sha: z.string().regex(/^[0-9a-f]{64}$/) }) } }, async (req, rep) => picture(req.params.sha, rep))
  // Programme data for DAB+ and RadioDNS (SI.xml and a file for every day).
  app.get('/api/v1/public/stations/:slug/spi/:name', { ...o, schema: { params: Slug.extend({ name: z.string().max(60) }) } }, async (req, rep) => {
    const f = await one('select body from playout_files where station_id=$1 and name=$2', [(await bySlug(req.params.slug)).id, req.params.name])
    if (!f) throw notFound()
    rep.type('application/xml; charset=utf-8')
    return f.body
  })
  const page = async (s: Row, lang: unknown, accept: string | undefined) => playerPage({ slug: s.slug, ...await info(s), lang: lang === 'cs' || lang === 'en' ? lang : /^\s*(cs|sk)/i.test(accept ?? '') ? 'cs' : 'en' })
  const html = (rep: { type: (t: string) => { header: (k: string, v: string) => unknown } }) => rep.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache')
  app.get('/player/:slug', { ...o, schema: { hide: true, params: Slug, querystring: z.object({ lang: z.string().optional() }) } }, async (req, rep) => { html(rep); return page(await bySlug(req.params.slug), req.query.lang, req.headers['accept-language']) })
  // A station's own domain shows its player.
  app.get('/player', { ...o, schema: { hide: true } }, async (req, rep) => {
    const s = await one('select s.slug from domains d join stations s on s.id=d.station_id where d.host=$1', [req.hostname.toLowerCase()])
    if (!s) throw notFound()
    html(rep)
    return page(await bySlug(s.slug), undefined, req.headers['accept-language'])
  })
}
