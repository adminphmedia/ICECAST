import { type App, z, Id, Paging, page, range, Range } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit } from '../auth.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { adId, adRevenue, approved, campaignStats, type CampaignData, chooseAd, readVast, report, SPOT_STATES, spotView, touchCampaign, vastXml } from '../ads.ts'
import { storeMedia, mediaPath } from '../media.ts'
import { readTags } from '../library.ts'
import { settings } from '../auth.ts'
import { nodeOnline } from '../live.ts'
import { cents } from '../billing.ts'
import { fileName, render, TYPES } from '../reports.ts'
import { summary } from '../audience.ts'
import { zoneOf, sendRange } from './programme.ts'
import { run } from './nodes.ts'
import { rm } from 'node:fs/promises'

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const Body = z.object({
  name: z.string().trim().min(1).max(200), advertiser: z.string().max(200).default(''), type: z.enum(['preroll', 'broadcast', 'insert']), stationIds: z.array(z.uuid()).max(1000).default([]), from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }),
  weekdays: z.array(z.number().int().min(1).max(7)).max(7).default([]), hours: z.object({ from: time, to: time }).nullable().default(null), spotIds: z.array(z.uuid()).max(100).default([]), vastUrl: z.url({ protocol: /^https?$/ }).max(2000).nullable().default(null),
  targetImpressions: z.number().int().positive().nullable().default(null), maxPerListenerPerDay: z.number().int().min(1).max(100).nullable().default(null), countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(250).default([]), platforms: z.array(z.string().regex(/^[a-z0-9-]{1,30}$/)).max(20).default([]),
  priority: z.number().int().min(1).max(10).default(5), price: z.object({ model: z.enum(['cpm', 'fixed']), amount: z.number().min(0).max(1e9) }).default({ model: 'cpm', amount: 0 }), partners: z.array(z.object({ name: z.string().min(1).max(200), percent: z.number().min(0).max(100) })).max(20).default([]),
  everyMinutes: z.number().int().min(5).max(1440).default(60), clickUrl: z.url({ protocol: /^https?$/ }).max(2000).nullable().default(null),
})
const view = async (c: Row) => { const s = await campaignStats(c); return { id: c.id, name: c.name, advertiser: c.advertiser, status: c.status, createdAt: c.created_at, ...c.data as CampaignData, impressions: s.impressions, completed: s.completed, progress: s.progress, revenue: s.revenue } }
const L = {
  cs: { title: 'Reklamní kampaň', summary: 'Přehled', key: 'Ukazatel', value: 'Hodnota', impressions: 'Zobrazení', plays: 'Odvysílání', completed: 'Dokončená přehrání', station: 'Stanice', day: 'Den', byDay: 'Po dnech', byStation: 'Podle stanic', proof: 'Doklad o odvysílání', time: 'Čas', spot: 'Spot', listeners: 'Posluchači', done: 'Dohráno', yes: 'ano', no: 'ne', kind: 'Druh', broadcast: 'vysílání', preroll: 'před spuštěním', insert: 'v přestávce' },
  en: { title: 'Advertising campaign', summary: 'Overview', key: 'Metric', value: 'Value', impressions: 'Impressions', plays: 'Times on air', completed: 'Completed plays', station: 'Station', day: 'Day', byDay: 'By day', byStation: 'By station', proof: 'Proof of play', time: 'Time', spot: 'Spot', listeners: 'Listeners', done: 'Completed', yes: 'yes', no: 'no', kind: 'Kind', broadcast: 'on air', preroll: 'pre-roll', insert: 'in a break' },
}

export default async function (app: App) {
  const R = { config: { perm: 'ads:read' as const } }, W = { config: { perm: 'ads:write' as const } }
  const of = async (id: string) => { const c = await one('select * from campaigns where id=$1', [id]); if (!c) throw notFound(); return c }
  const checked = async (b: z.infer<typeof Body>) => {
    if (Date.parse(b.from) >= Date.parse(b.to)) throw invalid('to', 'range', 'The end must be after the start')
    if (b.type === 'broadcast' && b.vastUrl) throw invalid('vastUrl', 'not_supported', 'A network can only fill places that every listener has for themselves')
    if (b.partners.reduce((n, p) => n + p.percent, 0) > 100) throw invalid('partners', 'range', 'The shares are more than 100 %')
    if (b.spotIds.length !== (await q("select 1 from media_files where id=any($1) and kind='spot'", [b.spotIds])).length) throw invalid('spotIds', 'not_found', 'Unknown spot')
    const { name, advertiser, ...data } = b
    return { name, advertiser, data }
  }
  app.get('/campaigns', R, async () => Promise.all((await q('select * from campaigns order by created_at desc')).map(view)))
  app.get('/campaigns/:id', { ...R, schema: { params: Id } }, async req => view(await of(req.params.id)))
  app.post('/campaigns', { ...W, schema: { body: Body } }, async (req, rep) => { const b = await checked(req.body), c = await one('insert into campaigns(name,advertiser,data) values ($1,$2,$3) returning *', [b.name, b.advertiser, JSON.stringify(b.data)]); await audit(req, 'campaign-create', b.name); rep.code(201); return view(c!) })
  app.put('/campaigns/:id', { ...W, schema: { params: Id, body: Body } }, async req => { const old = await of(req.params.id), b = await checked(req.body), c = (await one('update campaigns set name=$2,advertiser=$3,data=$4 where id=$1 returning *', [old.id, b.name, b.advertiser, JSON.stringify(b.data)]))!; if (c.status === 'running') { await touchCampaign(old); await touchCampaign(c) } await audit(req, 'campaign-update', b.name); return view(c) })
  app.post('/campaigns/:id/:action', { ...W, schema: { params: Id.extend({ action: z.enum(['start', 'pause']) }) } }, async req => {
    const c = await of(req.params.id), d = c.data as CampaignData
    if (req.params.action === 'start') {
      if (Date.parse(d.to) < Date.now()) throw conflict('to', 'The campaign has already ended')
      if (!d.vastUrl && !(await approved(d.spotIds)).length) throw conflict('spotIds', 'The campaign has no approved spot')
    }
    const x = (await one('update campaigns set status=$2 where id=$1 returning *', [c.id, req.params.action === 'start' ? 'running' : 'paused']))!
    await touchCampaign(x); await audit(req, `campaign-${req.params.action}`, c.name)
    return view(x)
  })
  app.delete('/campaigns/:id', { ...W, schema: { params: Id } }, async (req, rep) => {
    const c = await of(req.params.id)
    // The record of what was broadcast is a document for the advertiser.
    if (await one("select 1 from impressions where campaign_id=$1 and kind<>'offer' limit 1", [c.id])) throw conflict('id', 'The campaign has already been on air. Pause it instead.')
    await q('delete from campaigns where id=$1', [c.id]); await touchCampaign(c); await audit(req, 'campaign-delete', c.name); rep.code(204)
  })
  /** What the campaign can reach with the audience of the last four weeks. */
  app.post('/campaigns/estimate', { ...R, schema: { body: Body } }, async req => {
    const b = req.body, ids = b.stationIds.length ? b.stationIds : (await q('select id from stations where active')).map(s => s.id as string), to = new Date(), from = new Date(to.getTime() - 28 * 86400e3), s = await summary(ids, from, to), first = (await one('select min(bucket) t from samples where station_id=any($1) and bucket>=$2', [ids, from]))?.t as Date | null
    const known = first ? Math.max(1 / 24, (to.getTime() - first.getTime()) / 86400e3) : 0, days = (Date.parse(b.to) - Math.max(Date.now(), Date.parse(b.from))) / 86400e3 * (b.weekdays.length || 7) / 7
    let day = 24; if (b.hours) { const h = (t: string) => Number(t.slice(0, 2)) + Number(t.slice(3)) / 60; day = ((h(b.hours.to) - h(b.hours.from)) + 24) % 24 || 24 }
    // Every break of the last four weeks is one chance for everybody who was listening.
    const spots = b.type === 'insert' ? Number((await one('select count(*) n from ad_breaks where station_id=any($1) and from_at>=$2', [ids, from]))!.n) / Math.max(1, known) / ids.length : 0
    const perDay = !known ? 0 : b.type === 'insert' ? s.averageListeners * spots * day / 24 : b.type === 'broadcast' ? s.averageListeners * day * 60 / b.everyMinutes : s.sessions / known * day / 24
    return { impressions: Math.round(Math.max(0, days) * perDay), basedOnDays: Math.floor(known), reliable: known >= 7 }
  })
  app.get('/campaigns/:id/report', { ...R, schema: { params: Id, querystring: Range } }, async req => { const c = await of(req.params.id); return { ...await view(c), ...await campaignStats(c, req.query.from ? new Date(req.query.from) : undefined, req.query.to ? new Date(req.query.to) : undefined) } })
  const PROOF = "impressions i left join stations s on s.id=i.station_id left join media_files m on m.id=i.spot_id where campaign_id=$1 and i.kind<>'offer'", SELECT = 'i.*, s.name station, m.name spot, exists (select 1 from archive_segments a where a.station_id=i.station_id and a.started_at<=i.time and a.ended_at>i.time) recorded'
  app.get('/campaigns/:id/proof', { ...R, schema: { params: Id, querystring: Paging } }, async req => page(req.query, PROOF, 'i.time desc', [(await of(req.params.id)).id], r => ({ id: String(r.id), time: r.time, stationId: r.station_id, station: r.station, spotId: r.spot_id, spot: r.spot, kind: r.kind, listeners: r.listeners, completedAt: r.completed_at, platform: r.platform, country: r.country, recorded: r.recorded }), SELECT))
  app.get('/campaigns/:id/export', { ...R, schema: { params: Id, querystring: z.object({ format: z.enum(['pdf', 'xlsx', 'csv']).default('pdf'), lang: z.enum(['cs', 'en']).default('cs') }) } }, async (req, rep) => {
    const c = await of(req.params.id), s = await campaignStats(c), lang = req.query.lang, t = L[lang], tz = (await settings()).timezone, when = (d: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'medium' }).format(d), rows = await q(`select ${SELECT} from ${PROOF} order by i.time limit 20000`, [c.id]), block = 'summary' as const
    const body = await render(req.query.format, `${t.title}: ${c.name}`, `${c.advertiser || '–'} · ${when(s.from).slice(0, 10)} – ${when(new Date(s.to.getTime() - 1000)).slice(0, 10)}`, [
      { block, title: t.summary, head: [t.key, t.value], rows: [[t.impressions, s.impressions], ...(c.data.type === 'broadcast' ? [[t.plays, s.plays]] : [[t.completed, s.completed]])] }, { block, title: t.byStation, head: [t.station, t.plays, t.impressions], rows: s.byStation.map(r => [r.name, r.plays, r.impressions]) },
      { block, title: t.byDay, head: [t.day, t.impressions], rows: s.byDay.map(r => [r.day, r.impressions]) }, { block, title: t.proof, head: [t.time, t.station, t.spot, t.kind, t.listeners, t.done], rows: rows.map(r => [when(r.time), r.station, r.spot, t[r.kind as 'preroll'] ?? r.kind, r.listeners, r.kind === 'broadcast' ? null : r.completed_at ? t.yes : t.no]) },
    ], lang)
    rep.type(TYPES[req.query.format]).header('Content-Disposition', `attachment; filename="${fileName(c.name)}.${req.query.format}"`)
    return rep.send(body)
  })
  app.post('/campaigns/vast-test', { ...W, schema: { body: z.object({ url: z.url({ protocol: /^https?$/ }).max(2000) }) } }, async req => { try { const v = await readVast(req.body.url); return { ok: !!v, ad: v && { mediaUrl: v.mediaUrl, seconds: v.seconds, clickUrl: v.clickUrl }, error: v ? null : 'The network has no audio advertisement now' } } catch (e) { return { ok: false, ad: null, error: (e as Error).message } } })
  app.get('/ads/revenue', { ...R, schema: { querystring: Range } }, async req => {
    const { from, to } = range(req.query), rows = await adRevenue(from, to), names = new Map((await q('select id, name from stations')).map(s => [s.id, s.name])), camp = new Map((await q('select * from campaigns')).map(c => [c.id, c]))
    const by = (f: (r: typeof rows[number]) => string | null) => { const m = new Map<string | null, { amount: number; impressions: number }>(); for (const r of rows) { const k = f(r), x = m.get(k) ?? { amount: 0, impressions: 0 }; m.set(k, { amount: x.amount + r.amount, impressions: x.impressions + r.impressions }) } return [...m].map(([k, v]) => ({ key: k, amount: cents(v.amount), impressions: v.impressions })).sort((a, b) => b.amount - a.amount) }
    const partners = new Map<string, number>(); for (const r of rows) for (const p of (camp.get(r.campaignId)?.data.partners ?? []) as CampaignData['partners']) partners.set(p.name, (partners.get(p.name) ?? 0) + r.amount * p.percent / 100)
    return { from, to, currency: 'CZK', total: cents(rows.reduce((n, r) => n + r.amount, 0)), byStation: by(r => r.stationId).map(({ key, ...x }) => ({ stationId: key, name: key && names.get(key) || null, ...x })), byPlatform: by(r => r.platform).map(({ key, ...x }) => ({ platform: key, ...x })), byCampaign: by(r => r.campaignId).map(({ key, ...x }) => ({ campaignId: key, name: camp.get(key)?.name, ...x })), partners: [...partners].map(([name, a]) => ({ name, amount: cents(a) })) }
  })

  // ---- spots ----------------------------------------------------------------------------------------------
  const spotOf = async (id: string) => { const m = await one("select * from media_files where id=$1 and kind='spot'", [id]); if (!m) throw notFound(); return m }
  app.get('/spots', R, async () => (await q("select * from media_files where kind='spot' order by created_at desc")).map(spotView))
  app.post('/spots', { ...W, schema: { querystring: z.object({ advertiser: z.string().max(200).default('') }) } }, async (req, rep) => {
    const f = await req.file()
    if (!f) throw invalid('file', 'required', 'Choose a file')
    let m = await readTags(await storeMedia(f, 'spot', null))
    const node = (await q('select id from nodes order by created_at')).find(n => nodeOnline(n.id)), a = node && await run(node.id, 'media.analyse', { fileId: m.id, sha256: m.sha256, ext: `.${m.name.split('.').pop()!.toLowerCase()}` }, 60_000).catch(() => null)
    m = (await one('update media_files set meta=meta||$2::jsonb where id=$1 returning *', [m.id, JSON.stringify({ advertiser: req.query.advertiser, status: 'waiting', ...(a ? { seconds: a.seconds, lufs: a.lufs, measured: true, cueIn: a.cueIn > 0.1 ? a.cueIn : null, cueOut: a.cueOut < a.seconds - 0.2 ? a.cueOut : null, gainDb: a.lufs === null ? 0 : Math.max(-12, Math.min(9, Math.round((-16 - a.lufs) * 10) / 10)) } : {}) })]))!
    await audit(req, 'spot-upload', m.name)
    rep.code(201)
    return spotView(m)
  })
  app.put('/spots/:id', { ...W, schema: { params: Id, body: z.object({ status: z.enum(SPOT_STATES).optional(), advertiser: z.string().max(200).optional(), gainDb: z.number().min(-30).max(12).optional() }) } }, async req => {
    const m = await spotOf(req.params.id), n = (await one('update media_files set meta=meta||$2::jsonb where id=$1 returning *', [m.id, JSON.stringify({ ...req.body, ...(req.body.status ? { decidedBy: req.actor.username } : {}) })]))!
    for (const c of await q("select * from campaigns where status='running' and data->'spotIds' ? $1", [m.id])) await touchCampaign(c)
    await audit(req, 'spot-update', m.name, req.body)
    return spotView(n)
  })
  app.delete('/spots/:id', { ...W, schema: { params: Id } }, async (req, rep) => {
    const m = await spotOf(req.params.id)
    if (await one("select 1 from campaigns where data->'spotIds' ? $1", [m.id])) throw conflict('id', 'The spot is used in a campaign')
    await q('delete from media_files where id=$1', [m.id]); await rm(mediaPath(m.id), { force: true }); await audit(req, 'spot-delete', m.name); rep.code(204)
  })
  app.get('/spots/:id/audio', { ...R, schema: { params: Id } }, async (req, rep) => { const m = await spotOf(req.params.id); return sendRange(req, rep, mediaPath(m.id), m.size_bytes, m.content_type) })
}

/** Without a sign-in: for the player, apps and players of other makers. */
export async function publicAds(app: App) {
  const o = { config: { perm: 'public' as const, rateLimit: { max: 120, timeWindow: '1 minute' } } }, Slug = z.object({ slug: z.string().max(80) }), P = z.object({ platform: z.string().regex(/^[a-z0-9-]{1,30}$/).default('app') })
  app.addHook('onSend', async (_req, rep) => { rep.header('Access-Control-Allow-Origin', '*') })
  const choose = async (req: { ip: string; headers: { 'user-agent'?: string }; params: { slug: string }; query: { platform: string } }) => { const st = await one('select * from stations where slug=$1 and active', [req.params.slug]); if (!st) throw notFound(); return chooseAd(st, await zoneOf(st), { ip: req.ip, agent: req.headers['user-agent'] ?? '', platform: req.query.platform }) }
  app.get('/api/v1/public/stations/:slug/ad', { ...o, schema: { params: Slug, querystring: P } }, async (req, rep) => { const a = await choose(req); if (!a) { rep.code(204); return } return a })
  app.get('/api/v1/public/stations/:slug/vast.xml', { ...o, schema: { params: Slug, querystring: P } }, async (req, rep) => { const a = await choose(req); rep.type('application/xml; charset=utf-8'); return vastXml(a) })
  const T = z.object({ token: z.string().max(60) }), idOf = (t: string) => { const id = adId(t); if (id === null) throw notFound(); return id }
  app.post('/api/v1/public/ads/:token/:step', { ...o, schema: { params: T.extend({ step: z.enum(['start', 'complete']) }) } }, async (req, rep) => { await report(idOf(req.params.token), req.params.step); rep.code(204) })
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  for (const step of ['start', 'complete'] as const) app.get(`/api/v1/public/ads/:token/${step}.gif`, { ...o, schema: { params: T } }, async (req, rep) => { await report(idOf(req.params.token), step); rep.type('image/gif').header('Cache-Control', 'no-store'); return rep.send(gif) })
  app.get('/api/v1/public/ads/:token/audio', { ...o, schema: { params: T } }, async (req, rep) => { const m = await one("select m.* from impressions i join media_files m on m.id=i.spot_id where i.id=$1 and i.time>now()-interval '1 hour'", [idOf(req.params.token)]); if (!m) throw new ApiError(404, 'not_found', 'Not found'); return sendRange(req, rep, mediaPath(m.id), m.size_bytes, m.content_type) })
}
