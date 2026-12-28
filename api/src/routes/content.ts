import { createReadStream, existsSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import type { FastifyRequest } from 'fastify'
import { type App, z, Id, Paging, page, Range, range, Step, stepOf } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, isStaff, settings, stationOf } from '../auth.ts'
import { decrypt, encrypt, newToken, sha256 } from '../crypto.ts'
import { env } from '../env.ts'
import { ApiError, forbidden, invalid, notFound } from '../errors.ts'
import { type Access, accessOf, listenToken } from '../access.ts'
import { flow, forecast, group, GROUPS, heatmap, impact, missingOf, newReturning, playLog, programmes, retention, rotation, societyRows, songs, summary } from '../audience.ts'
import { deleteClips, sendClip } from '../clips.ts'
import { touchNode } from '../compile.ts'
import { geoAvailable, geoPath, loadGeo, lookup } from '../geo.ts'
import { DEFAULT_TEXT, type Payload, send, TRIGGERS, fieldsOf } from '../integrations.ts'
import { clean, dls, fill, inputState, type Input, metadataOf, offer, readInput } from '../metadata.ts'
import { episodeView, podcastView, prepare, removeEpisode, type Podcast, uploadEpisode } from '../podcasts.ts'
import { storageUse } from '../library.ts'
import { BLOCKS, build, fileName, periodOf, render, type ReportData, runPath, runReport, stationsOf, TYPES } from '../reports.ts'
import { csv, xlsx } from '../tables.ts'
import { zoneOf } from './programme.ts'
import { timeseries } from './stats.ts'

const S = { config: { perm: 'stats:read' as const } }, SR = { config: { perm: 'stations:read' as const } }, SW = { config: { perm: 'stations:write' as const } }
const web = z.url({ protocol: /^https?$/ }).max(1000), str = (n: number) => z.string().trim().max(n), secret = z.string().min(1).max(500)
export const publicDefaults = { customCss: '', defaultArtworkUrl: null as string | null, installable: true, showSchedule: true, showHistory: true, requests: { enabled: false, moderated: true, perHour: 3, categories: [] as string[] }, onDemand: { enabled: false, rightsConfirmed: false, playlistIds: [] as string[], allowDownload: false }, podcasts: true, chromecast: false, bearers: [] as string[] }
export type PublicPage = typeof publicDefaults
export const publicOf = (st: Row): PublicPage => ({ ...publicDefaults, ...st.public })

// ---- connections -------------------------------------------------------------------------------------------------
const Config = {
  webhook: z.object({ url: web, secret: secret.optional() }), http: z.object({ url: z.string().regex(/^https?:\/\/[^\s]+$/).max(2000), method: z.enum(['GET', 'POST', 'PUT']).default('GET'), headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,60}$/), str(1000)).default({}), bodyType: z.enum(['json', 'form', 'xml', 'text']).default('json'), body: str(10_000).default('') }),
  discord: z.object({ url: web }), telegram: z.object({ botToken: z.string().regex(/^\d+:[\w-]{30,}$/), chatId: str(100).min(1) }), mastodon: z.object({ server: web, accessToken: secret, visibility: z.enum(['public', 'unlisted', 'private']).default('public') }),
  bluesky: z.object({ handle: str(200).min(3), appPassword: secret, service: web.optional() }), email: z.object({ to: z.array(z.email()).min(1).max(20) }), tunein: z.object({ partnerId: str(100).min(1), partnerKey: secret, stationId: str(100).min(1), url: web.optional() }),
  radiode: z.object({ broadcast: str(200).min(1), apiKey: secret, url: web.optional() }), radiohub: z.object({ url: web, token: secret.optional(), stationId: str(200).optional() }), regioplay: z.object({ url: web, token: secret.optional(), stationId: str(200).optional() }),
  matomo: z.object({ url: web, siteId: z.coerce.number().int().positive() }), 'google-analytics': z.object({ measurementId: z.string().regex(/^G-[A-Z0-9]+$/), apiSecret: secret, url: web.optional() }),
} as const
type Kind = keyof typeof Config
const SECRETS = ['secret', 'botToken', 'accessToken', 'appPassword', 'partnerKey', 'apiKey', 'apiSecret', 'token'], HIDDEN = '********'
const Integration = z.object({ name: str(100).min(1), type: z.enum(Object.keys(Config) as [Kind, ...Kind[]]), enabled: z.boolean().default(true), stationId: z.uuid().nullable().default(null), triggers: z.array(z.enum(TRIGGERS)).min(1), template: str(2000).nullable().default(null), minMinutes: z.number().int().min(0).max(1440).default(0), config: z.record(z.string(), z.unknown()) })
const integrationView = (i: Row) => { const c = JSON.parse(decrypt(i.config_enc)); for (const k of SECRETS) if (c[k]) c[k] = HIDDEN; return { id: i.id as string, stationId: i.station_id as string | null, name: i.name as string, type: i.type as Kind, enabled: i.enabled as boolean, triggers: i.triggers as string[], template: i.template as string | null, minMinutes: (i.config_public.minMinutes ?? 0) as number, config: c as Record<string, unknown>, lastDelivery: i.last ?? null } }
const LAST = "(select jsonb_build_object('status',d.status,'at',coalesce(d.sent_at,d.created_at),'error',d.error) from integration_deliveries d where d.integration_id=i.id order by d.id desc limit 1) last"

// ---- metadata -------------------------------------------------------------------------------------------------------
const InputBody = z.object({ id: z.string().regex(/^[a-z0-9-]{1,40}$/), type: z.enum(['icy', 'push', 'http-json', 'http-xml', 'http-text']), enabled: z.boolean().default(true), url: web.nullable().default(null), headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,60}$/), str(1000)).default({}), map: z.object({ artist: str(200).nullable().default(null), title: str(200).nullable().default(null), album: str(200).nullable().default(null), artworkUrl: str(200).nullable().default(null), isrc: str(200).nullable().default(null) }).prefault({}), intervalSeconds: z.number().int().min(5).max(3600).default(15), staleAfterMinutes: z.number().int().min(0).max(1440).default(10) })
  .superRefine((i, c) => { if (i.type.startsWith('http-') && !i.url) c.addIssue({ code: 'custom', path: ['url'], message: 'Enter the address' }); if (['http-json', 'http-xml'].includes(i.type) && !i.map.title) c.addIssue({ code: 'custom', path: ['map', 'title'], message: 'Say where the title is' }) })
const RuleBody = z.object({ field: z.enum(['artist', 'title', 'both']).default('both'), match: z.string().min(1).max(300), regex: z.boolean().default(false), action: z.enum(['replace', 'hide']).default('replace'), value: str(300).default('') }).refine(r => { if (!r.regex) return true; try { new RegExp(r.match, 'giu'); return !/(\([^)]*[+*][^)]*\)|\[[^\]]*\][+*])[+*{]/.test(r.match) } catch { return false } }, { path: ['match'], message: 'The expression is not valid' })
const MetadataBody = z.object({ inputs: z.array(InputBody).min(1).max(10), rules: z.array(RuleBody).max(100).default([]), normalise: z.object({ swap: z.boolean().default(false), brackets: z.boolean().default(false), caps: z.boolean().default(false) }).prefault({}), delaySeconds: z.number().min(0).max(300).default(0), artworkLookup: z.boolean().default(false), dlsTemplate: str(200).default('{artist} - {title}'), dlsIdle: str(200).default('{station}') })
  .refine(m => new Set(m.inputs.map(i => i.id)).size === m.inputs.length, { path: ['inputs'], message: 'Every input needs its own id' })

export default async function (app: App) {
  const ask = (req: FastifyRequest) => stationOf(req, (req.params as { id: string }).id)
  const metaView = (st: Row) => { const m = metadataOf(st); return { ...m, inputs: m.inputs.map(i => { const s = inputState(st.id, i.id); return { ...i, headers: Object.fromEntries(Object.keys(i.headers).map(k => [k, HIDDEN])), state: { lastTitleAt: s.at && new Date(s.at).toISOString(), checkedAt: s.checkedAt && new Date(s.checkedAt).toISOString(), error: s.error, value: s.value } } }), pushConfigured: !!st.metadata.pushHash } }
  app.get('/stations/:id/metadata/settings', { ...SR, schema: { params: Id } }, async req => metaView(await ask(req)))
  app.put('/stations/:id/metadata/settings', { ...SW, schema: { params: Id, body: MetadataBody } }, async req => {
    const st = await ask(req), old = metadataOf(st)
    for (const i of req.body.inputs) for (const [k, v] of Object.entries(i.headers)) if (v === HIDDEN) i.headers[k] = old.inputs.find(x => x.id === i.id)?.headers[k] ?? ''
    await q('update stations set metadata=$2 where id=$1', [st.id, JSON.stringify({ ...req.body, pushHash: st.metadata.pushHash })])
    await audit(req, 'metadata-settings', st.name)
    return metaView((await one('select * from stations where id=$1', [st.id]))!)
  })
  /** Reads the address now and shows the raw answer, what was found in it and what the rules make of it. */
  app.post('/stations/:id/metadata/test', { ...SW, schema: { params: Id, body: z.object({ input: InputBody.optional(), sample: z.object({ artist: str(300).nullable().default(null), title: str(500) }).optional(), rules: z.array(RuleBody).max(100).default([]), normalise: MetadataBody.shape.normalise }) } }, async req => {
    const st = await ask(req), b = req.body, i = b.input
    if (i) for (const [k, v] of Object.entries(i.headers)) if (v === HIDDEN) i.headers[k] = metadataOf(st).inputs.find(x => x.id === i.id)?.headers[k] ?? ''
    try { const r = i?.url ? await readInput(i as Input) : { values: b.sample ?? { artist: null, title: null }, raw: null }; return { ok: !!r.values.title, error: r.values.title ? null : 'No title was found in the answer', raw: r.raw, values: r.values, result: clean(b, r.values) } } catch (e) { return { ok: false, error: (e as Error).message, raw: null, values: null, result: null } }
  })
  app.post('/stations/:id/metadata/push-key', { ...SW, schema: { params: Id } }, async req => { const st = await ask(req), token = newToken('orca_m_'); await q("update stations set metadata=metadata||jsonb_build_object('pushHash',$2::text) where id=$1", [st.id, sha256(token)]); await audit(req, 'metadata-key', st.name); return { token, url: `${env.publicUrl}/api/v1/metadata/push?token=${token}` } })
  app.post('/metadata/push', { config: { perm: 'public', rateLimit: { max: 120, timeWindow: '1 minute' } }, schema: { querystring: z.object({ token: z.string().max(200) }), body: z.object({ artist: str(300).nullish(), title: str(500).min(1), album: str(300).nullish(), artworkUrl: web.nullish(), isrc: str(20).nullish() }) } }, async (req, rep) => {
    const st = await one("select * from stations where metadata->>'pushHash'=$1 and active", [sha256(req.query.token)]), i = st && metadataOf(st).inputs.find(x => x.type === 'push' && x.enabled)
    if (!st || !i) throw new ApiError(401, 'unauthenticated', 'The key is not valid, or the station has no input of the type "push"')
    await offer(st, i.id, { ...req.body, artist: req.body.artist ?? null, artworkUrl: req.body.artworkUrl ?? null })
    rep.code(204)
  })
  app.get('/stations/:id/metadata/dls', { ...SR, schema: { params: Id } }, async req => { const st = await ask(req), m = metadataOf(st), f = await fieldsOf(st); return { ...dls(f.title ? m.dlsTemplate : m.dlsIdle, f), url: `${env.publicUrl}/api/v1/public/stations/${st.slug}/dls.txt`, slideUrl: `${env.publicUrl}/api/v1/public/stations/${st.slug}/slide` } })

  // ---- integrations ---------------------------------------------------------------------------------------------------
  const own = async (req: FastifyRequest, id: string) => { const i = await one(`select i.*, ${LAST} from integrations i where id=$1`, [id]); if (!i || (req.actor.stationIds && !req.actor.stationIds.has(i.station_id))) throw notFound(); return i }
  const parse = (type: Kind, config: unknown, old?: Row) => {
    const c = { ...(config as Record<string, unknown>) }
    for (const k of SECRETS) if (c[k] === HIDDEN) { if (old?.[k]) c[k] = old[k]; else delete c[k] }
    const r = Config[type].safeParse(c)
    if (!r.success) throw invalid(`config.${r.error.issues[0]!.path.join('.')}`, 'invalid', r.error.issues[0]!.message)
    return encrypt(JSON.stringify(r.data))
  }
  app.get('/integrations/types', SR, async () => ({ triggers: TRIGGERS, defaultTemplates: DEFAULT_TEXT, placeholders: ['artist', 'title', 'album', 'station', 'url', 'listeners', 'programme', 'host', 'time', 'artwork'], types: Object.entries(Config).map(([type, s]) => ({ type, fields: Object.entries(s.shape).map(([name, f]) => ({ name, required: !(f as z.ZodType).safeParse(undefined).success, secret: SECRETS.includes(name) })), usesTemplate: ['discord', 'telegram', 'mastodon', 'bluesky', 'email', 'webhook', 'http'].includes(type), assumed: ['radiohub', 'regioplay'].includes(type) })) }))
  app.get('/integrations', { ...SW, schema: { querystring: z.object({ stationId: z.uuid().optional() }) } }, async req => (await q(`select i.*, ${LAST} from integrations i where ($1::uuid is null or station_id=$1) and ($2::uuid[] is null or station_id=any($2)) order by created_at`, [req.query.stationId ?? null, req.actor.stationIds && [...req.actor.stationIds]])).map(integrationView))
  const target = async (req: FastifyRequest, id: string | null) => { if (id) await stationOf(req, id); else if (!isStaff(req.actor)) throw forbidden() }
  app.post('/integrations', { ...SW, schema: { body: Integration } }, async (req, rep) => { const b = req.body; await target(req, b.stationId); const i = (await one('insert into integrations(station_id,name,type,enabled,triggers,template,config_enc,config_public) values ($1,$2,$3,$4,$5,$6,$7,$8) returning *', [b.stationId, b.name, b.type, b.enabled, b.triggers, b.template, parse(b.type, b.config), JSON.stringify({ minMinutes: b.minMinutes })]))!; await audit(req, 'integration-create', b.name); rep.code(201); return integrationView(i) })
  app.put('/integrations/:id', { ...SW, schema: { params: Id, body: Integration } }, async req => { const b = req.body, old = await own(req, req.params.id); await target(req, b.stationId); const i = (await one('update integrations set station_id=$2,name=$3,type=$4,enabled=$5,triggers=$6,template=$7,config_enc=$8,config_public=$9 where id=$1 returning *', [old.id, b.stationId, b.name, b.type, b.enabled, b.triggers, b.template, parse(b.type, b.config, old.type === b.type ? JSON.parse(decrypt(old.config_enc)) : undefined), JSON.stringify({ minMinutes: b.minMinutes })]))!; await audit(req, 'integration-update', b.name); return integrationView(i) })
  app.delete('/integrations/:id', { ...SW, schema: { params: Id } }, async (req, rep) => { const i = await own(req, req.params.id); await q('delete from integrations where id=$1', [i.id]); await audit(req, 'integration-delete', i.name); rep.code(204) })
  app.post('/integrations/:id/test', { ...SW, schema: { params: Id, body: z.object({ stationId: z.uuid().optional() }).default({}) } }, async req => {
    const i = await own(req, req.params.id), sid = i.station_id ?? req.body.stationId ?? (await one('select id from stations order by created_at limit 1'))?.id
    if (!sid) throw invalid('stationId', 'required', 'Choose a station')
    const st = await stationOf(req, sid), f = await fieldsOf(st), p: Payload = { event: i.triggers[0], station: { id: st.id, slug: st.slug, name: st.name }, fields: { ...f, artist: f.artist || 'ORCA', title: f.title || 'Test' }, data: { test: true }, at: new Date().toISOString() }
    let error: string | null = null, status: number | null = null
    try { status = await send(i, p) } catch (e) { error = (e as Error).message.slice(0, 300) }
    await q('insert into integration_deliveries(integration_id,event,payload,status,attempts,http_status,error,sent_at) values ($1,$2,$3,$4,1,$5,$6,now())', [i.id, 'test', JSON.stringify(p), error ? 'failed' : 'sent', status, error])
    return { ok: !error, error, httpStatus: status, text: fill(i.template || DEFAULT_TEXT[p.event as keyof typeof DEFAULT_TEXT] || '{station}', p.fields) }
  })
  app.get('/integrations/:id/deliveries', { ...SW, schema: { params: Id, querystring: Paging } }, async req => { const i = await own(req, req.params.id); return page(req.query, 'integration_deliveries where integration_id=$1', 'id desc', [i.id], d => ({ id: String(d.id), event: d.event, status: d.status, attempts: d.attempts, httpStatus: d.http_status, error: d.error, createdAt: d.created_at, sentAt: d.sent_at, payload: d.payload })) })
  app.post('/integrations/:id/deliveries/:deliveryId/retry', { ...SW, schema: { params: Id.extend({ deliveryId: z.coerce.number().int() }) } }, async (req, rep) => { const i = await own(req, req.params.id); if (!await one("update integration_deliveries set status='queued', next_at=now(), attempts=0 where id=$1 and integration_id=$2 returning id", [req.params.deliveryId, i.id])) throw notFound(); rep.code(204) })

  // ---- access --------------------------------------------------------------------------------------------------------------
  const Net = z.string().regex(/^[0-9a-fA-F:.]+(\/\d{1,3})?$/)
  const AccessBody = z.object({ countryMode: z.enum(['off', 'allow', 'deny']), countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(250), allowNetworks: z.array(Net).max(500), denyNetworks: z.array(Net).max(500), tokenRequired: z.boolean(), maxPerIp: z.number().int().min(1).max(10_000).nullable() })
  const accessView = async (st: Row) => { const hls = (await q("select 1 from outputs where station_id=$1 and enabled and data->>'type'='hls'", [st.id])).length > 0; return { ...accessOf(st), countryDatabase: geoAvailable(), notCovered: hls ? ['hls'] : [] } }
  app.get('/stations/:id/access', { ...SR, schema: { params: Id } }, async req => accessView(await ask(req)))
  app.put('/stations/:id/access', { ...SW, schema: { params: Id, body: AccessBody } }, async req => {
    const st = await ask(req), b: Access = req.body
    if (b.countryMode !== 'off' && !geoAvailable()) throw invalid('countryMode', 'no_database', 'Upload the database of countries first')
    if (b.countryMode !== 'off' && !b.countries.length) throw invalid('countries', 'required', 'Choose at least one country')
    await q('update stations set access=access||$2::jsonb where id=$1', [st.id, JSON.stringify(b)]); await touchNode(st.node_id); await audit(req, 'access-update', st.name, b)
    return accessView((await one('select * from stations where id=$1', [st.id]))!)
  })
  app.post('/stations/:id/access/links', { ...SW, schema: { params: Id, body: z.object({ validHours: z.number().min(0.1).max(24 * 366) }) } }, async req => { const st = await ask(req), until = new Date(Date.now() + req.body.validHours * 3600e3), token = listenToken(st, until); await audit(req, 'access-link', st.name, { until: until.toISOString() }); return { token, expiresAt: until.toISOString(), query: `?token=${token}` } })
  /** All tokens given out so far stop working. */
  app.post('/stations/:id/access/revoke', { ...SW, schema: { params: Id } }, async (req, rep) => { const st = await ask(req); await q("update stations set access=access||jsonb_build_object('tokenVersion',coalesce((access->>'tokenVersion')::int,0)+1) where id=$1", [st.id]); await touchNode(st.node_id); await audit(req, 'access-revoke', st.name); rep.code(204) })
  app.get('/system/geo', { config: { perm: 'system:read' } }, async () => ({ available: geoAvailable(), sample: lookup('8.8.8.8').country, cities: lookup('8.8.8.8').latitude !== null }))
  app.post('/system/geo', { config: { perm: 'system:write' } }, async req => {
    const f = await req.file(), tmp = `${geoPath}.new`
    if (!f) throw invalid('file', 'required', 'Choose a file')
    const b = await f.toBuffer()
    if (!b.subarray(-200_000).includes(Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1'))) throw invalid('file', 'unsupported_type', 'Choose a file .mmdb, for example GeoLite2-City')
    await writeFile(tmp, b); await rename(tmp, geoPath); await loadGeo(); await audit(req, 'geo-upload', f.filename)
    for (const n of await q('select id from nodes')) await touchNode(n.id)
    return { available: geoAvailable() || existsSync(geoPath) }
  })

  // ---- audience ---------------------------------------------------------------------------------------------------------------
  const span = async (req: FastifyRequest) => { const st = await ask(req); return { st, ids: [st.id as string], ...range(req.query as z.infer<typeof Range>), tz: await zoneOf(st) } }
  const A = Range
  app.get('/stations/:id/audience/summary', { ...S, schema: { params: Id, querystring: A } }, async req => { const { ids, from, to } = await span(req); const [now, before] = await Promise.all([summary(ids, from, to), summary(ids, new Date(2 * from.getTime() - to.getTime()), from)]); return { ...now, before } })
  for (const g of Object.keys(GROUPS) as (keyof typeof GROUPS)[]) app.get(`/stations/:id/audience/${g}`, { ...S, schema: { params: Id, querystring: A } }, async req => { const { ids, from, to } = await span(req); return group(ids, g, from, to) })
  app.get('/stations/:id/audience/retention', { ...S, schema: { params: Id, querystring: A } }, async req => { const { ids, from, to } = await span(req); return retention(ids, from, to) })
  app.get('/stations/:id/audience/new-vs-returning', { ...S, schema: { params: Id, querystring: A } }, async req => { const { ids, from, to } = await span(req); return newReturning(ids, from, to) })
  app.get('/stations/:id/audience/heatmap', { ...S, schema: { params: Id, querystring: A } }, async req => { const { ids, from, to, tz } = await span(req); return { items: await heatmap(ids, from, to, tz) } })
  app.get('/stations/:id/audience/flow', { ...S, schema: { params: Id, querystring: A.extend({ step: Step }) } }, async req => { const { ids, from, to, tz } = await span(req); return { points: await flow(ids, from, to, stepOf((req.query as { step: string }).step, from, to), tz) } })
  app.get('/stations/:id/audience/programmes', { ...S, schema: { params: Id, querystring: A } }, async req => { const { ids, from, to } = await span(req); return { items: await programmes(ids, from, to) } })
  app.get('/stations/:id/audience/forecast', { ...S, schema: { params: Id, querystring: z.object({ days: z.coerce.number().int().min(1).max(14).default(7) }) } }, async req => { const st = await ask(req); return forecast([st.id], req.query.days, await zoneOf(st)) })
  const Ids = z.string().transform(s => s.split(',').filter(Boolean)).pipe(z.array(z.uuid()).min(1).max(50))
  app.get('/audience/compare', { ...S, schema: { querystring: A.extend({ stationIds: Ids, compareFrom: z.iso.datetime({ offset: true }).optional(), compareTo: z.iso.datetime({ offset: true }).optional(), step: Step }) } }, async req => {
    const f = req.query, { from, to } = range(f), tz = (await settings()).timezone, series: { key: string; label: string; period: 'main' | 'compare'; points: { time: Date; value: number; max: number }[]; summary: Awaited<ReturnType<typeof summary>> }[] = []
    for (const id of f.stationIds) {
      const st = await stationOf(req, id), add = async (a: Date, b: Date, period: 'main' | 'compare') => series.push({ key: `${st.id}${period === 'main' ? '' : ':compare'}`, label: st.name, period, points: (await timeseries(st.id, a, b, stepOf(f.step, a, b), null, tz)).map(p => ({ time: p.time, value: p.avgListeners, max: p.maxListeners })), summary: await summary([st.id], a, b) })
      await add(from, to, 'main')
      if (f.compareFrom && f.compareTo) await add(new Date(f.compareFrom), new Date(f.compareTo), 'compare')
    }
    return { series }
  })
  /** One table for all stations somebody may see. */
  app.get('/audience', { ...S, schema: { querystring: A } }, async req => { const { from, to } = range(req.query); return { items: await Promise.all((await q('select * from stations where ($1::uuid[] is null or id=any($1)) order by name', [req.actor.stationIds && [...req.actor.stationIds]])).map(async st => ({ stationId: st.id, name: st.name, ...await summary([st.id], from, to) }))) } })
  app.get('/stations/:id/audience/export', { ...S, schema: { params: Id, querystring: A.extend({ format: z.enum(['pdf', 'xlsx', 'csv']).default('xlsx'), lang: z.enum(['cs', 'en']).default('cs') }) } }, async (req, rep) => {
    const { st, from, to } = await span(req), { format, lang } = req.query as { format: 'pdf' | 'xlsx' | 'csv'; lang: 'cs' | 'en' }, title = `${st.name} · ${lang === 'cs' ? 'Poslechovost' : 'Audience'}`
    rep.type(TYPES[format]).header('Content-Disposition', `attachment; filename="${st.slug}-audience.${format}"`)
    return render(format, title, `${from.toISOString().slice(0, 10)} – ${to.toISOString().slice(0, 10)}`, await build([st], { blocks: ['summary', 'trend', 'heatmap', 'devices', 'apps', 'countries', 'programmes'], language: lang, compare: true }, from, to), lang)
  })

  // ---- music ------------------------------------------------------------------------------------------------------------------------
  app.get('/stations/:id/music/tracks', { ...S, schema: { params: Id, querystring: A } }, async req => { const { ids, from, to } = await span(req); return { items: await songs(ids, from, to, 'tracks') } })
  app.get('/stations/:id/music/artists', { ...S, schema: { params: Id, querystring: A } }, async req => { const { ids, from, to } = await span(req); return { items: await songs(ids, from, to, 'artists') } })
  app.get('/stations/:id/music/rotation', { ...S, schema: { params: Id, querystring: A } }, async req => { const { ids, from, to } = await span(req); return rotation(ids, from, to) })
  app.get('/stations/:id/music/impact', { ...S, schema: { params: Id, querystring: A } }, async req => { const { ids, from, to } = await span(req); return { items: await impact(ids, from, to) } })
  const Society = A.extend({ type: z.enum(['osa', 'intergram']) })
  app.get('/stations/:id/music/report/check', { ...S, schema: { params: Id, querystring: Society } }, async req => {
    const { ids, from, to } = await span(req), rows = societyRows(await playLog(ids, from, to)), type = (req.query as { type: 'osa' | 'intergram' }).type, bad = rows.map(r => ({ artist: r.artist, title: r.title, plays: r.plays, missing: missingOf(r, type) })).filter(r => r.missing.length)
    return { songs: rows.length, plays: rows.reduce((n, r) => n + r.plays, 0), complete: rows.length - bad.length, incomplete: bad.slice(0, 1000) }
  })
  app.get('/stations/:id/music/report', { ...S, schema: { params: Id, querystring: Society.extend({ format: z.enum(['xlsx', 'csv', 'pdf']).default('xlsx'), detail: z.enum(['songs', 'plays']).default('songs'), lang: z.enum(['cs', 'en']).default('cs') }) } }, async (req, rep) => {
    const { st, ids, from, to, tz } = await span(req), { type, format, detail, lang } = req.query as { type: 'osa' | 'intergram'; format: 'xlsx' | 'csv' | 'pdf'; detail: 'songs' | 'plays'; lang: 'cs' | 'en' }, name = `${st.slug}-${type}-${from.toISOString().slice(0, 10)}`
    rep.type(TYPES[format]).header('Content-Disposition', `attachment; filename="${name}.${format}"`)
    await audit(req, 'music-report', st.name, { type, from: from.toISOString(), to: to.toISOString() })
    if (detail === 'songs') return render(format, `${st.name} · ${type.toUpperCase()}`, `${from.toISOString().slice(0, 10)} – ${to.toISOString().slice(0, 10)}`, await build([st], { blocks: [type], language: lang, compare: false }, from, to), lang)
    const cs = lang === 'cs', rows = [cs ? ['Čas', 'Interpret', 'Skladba', 'Autor', 'Vydavatel', 'ISRC', 'Délka (s)'] : ['Time', 'Artist', 'Song', 'Composer', 'Publisher', 'ISRC', 'Length (s)'], ...(await playLog(ids, from, to)).map(p => [new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'medium' }).format(p.time), p.artist, p.title, p.composer, p.publisher, p.isrc, p.seconds])]
    return format === 'csv' ? csv(rows, cs) : Buffer.from(xlsx([{ name: type.toUpperCase(), rows }]))
  })

  // ---- reports -------------------------------------------------------------------------------------------------------------------------
  const ReportBody = z.object({ name: str(200).min(1), stationIds: z.array(z.uuid()).max(500).default([]), enabled: z.boolean().default(true), blocks: z.array(z.enum(BLOCKS)).min(1), format: z.enum(['pdf', 'xlsx', 'csv']).default('pdf'), period: z.enum(['yesterday', 'last7days', 'lastWeek', 'lastMonth', 'thisMonth']).default('lastWeek'), schedule: z.enum(['daily', 'weekly', 'monthly']).nullable().default(null), at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('07:00'), recipients: z.array(z.email()).max(50).default([]), language: z.enum(['cs', 'en']).default('cs'), compare: z.boolean().default(true) })
  const reportView = (r: Row) => ({ id: r.id as string, name: r.name as string, stationIds: r.station_ids as string[], enabled: r.enabled as boolean, ...(r.data as ReportData), lastRunAt: r.last_run_at })
  const runView = (r: Row) => ({ id: r.id as string, from: r.from_at, to: r.to_at, status: r.status as string, format: r.format as string, sizeBytes: r.size_bytes, error: r.error as string | null, sentTo: r.sent_to as string[], createdAt: r.created_at })
  const mine = async (req: FastifyRequest, id: string) => { const r = await one('select * from reports where id=$1', [id]); if (!r || (req.actor.role !== 'admin' && r.owner_id !== req.actor.id)) throw notFound(); return r }
  const allowed = async (req: FastifyRequest, b: z.infer<typeof ReportBody>) => {
    for (const s of b.stationIds) await stationOf(req, s)
    // Station users may send reports to themselves only.
    if (!isStaff(req.actor) && b.recipients.some(r => r.toLowerCase() !== (req.actor.row.email ?? '').toLowerCase())) throw invalid('recipients', 'not_allowed', 'Reports can be sent only to your own address')
    if (req.actor.kind === 'key' && !b.stationIds.length) throw invalid('stationIds', 'required', 'Choose the stations')
  }
  app.get('/reports', S, async req => (await q('select * from reports where $1 or owner_id=$2 order by name', [req.actor.role === 'admin', req.actor.kind === 'user' ? req.actor.id : null])).map(reportView))
  app.post('/reports', { ...S, schema: { body: ReportBody } }, async (req, rep) => { const { name, stationIds, enabled, ...d } = req.body; await allowed(req, req.body); const r = (await one('insert into reports(name,owner_id,station_ids,enabled,data) values ($1,$2,$3,$4,$5) returning *', [name, req.actor.kind === 'user' ? req.actor.id : null, stationIds, enabled, JSON.stringify(d)]))!; await audit(req, 'report-create', name); rep.code(201); return reportView(r) })
  app.put('/reports/:id', { ...S, schema: { params: Id, body: ReportBody } }, async req => { const old = await mine(req, req.params.id), { name, stationIds, enabled, ...d } = req.body; await allowed(req, req.body); return reportView((await one('update reports set name=$2,station_ids=$3,enabled=$4,data=$5 where id=$1 returning *', [old.id, name, stationIds, enabled, JSON.stringify(d)]))!) })
  app.delete('/reports/:id', { ...S, schema: { params: Id } }, async (req, rep) => { const r = await mine(req, req.params.id), runs = await q('select id from report_runs where report_id=$1', [r.id]); await q('delete from reports where id=$1', [r.id]); for (const x of runs) await rm(runPath(x.id), { force: true }); await audit(req, 'report-delete', r.name); rep.code(204) })
  app.post('/reports/:id/run', { ...S, schema: { params: Id, body: z.object({ send: z.enum(['none', 'me', 'all']).default('none'), from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() }).default({ send: 'none' }) } }, async req => {
    const r = await mine(req, req.params.id), b = req.body, me = req.actor.row.email as string | undefined
    if (b.send === 'me' && !me) throw invalid('send', 'no_email', 'Your account has no e-mail address')
    return runView(await runReport(r, b.send === 'me' ? [me!] : b.send === 'all' ? r.data.recipients : null, await stationsOf(r), b.from && b.to ? { from: new Date(b.from), to: new Date(b.to) } : undefined))
  })
  app.get('/reports/:id/preview', { ...S, schema: { params: Id } }, async req => { const r = await mine(req, req.params.id), d = r.data as ReportData, p = await periodOf(d.period, (await settings()).timezone); return { from: p.from, to: p.to, tables: (await build(await q('select * from stations where id=any($1) order by name', [await stationsOf(r)]), d, p.from, p.to)).map(t => ({ ...t, rows: t.rows.slice(0, 50) })) } })
  app.get('/reports/:id/runs', { ...S, schema: { params: Id, querystring: Paging } }, async req => page(req.query, 'report_runs where report_id=$1', 'created_at desc', [(await mine(req, req.params.id)).id], runView))
  app.get('/reports/:id/runs/:runId/download', { ...S, schema: { params: Id.extend({ runId: z.uuid() }) } }, async (req, rep) => { const r = await mine(req, req.params.id), x = await one("select * from report_runs where id=$1 and report_id=$2 and status='done'", [req.params.runId, r.id]); if (!x || !existsSync(runPath(x.id))) throw notFound(); rep.type(TYPES[x.format as 'pdf']).header('Content-Disposition', `attachment; filename="${fileName(r.name)}.${x.format}"`).header('Content-Length', x.size_bytes); return rep.send(createReadStream(runPath(x.id))) })

  // ---- podcasts ----------------------------------------------------------------------------------------------------------------------------
  const PodcastBody = z.object({ slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?$/, 'Small letters, digits and dashes'), title: str(200).min(1), description: str(4000).default(''), author: str(200).min(1), email: z.email().nullable().default(null), language: z.enum(['cs', 'en']).default('cs'), category: str(100).default('Society & Culture'), explicit: z.boolean().default(false), artworkUrl: web.nullable().default(null), website: web.nullable().default(null), autoPublish: z.boolean().default(false), keepEpisodes: z.number().int().min(1).max(5000).nullable().default(null), public: z.boolean().default(true), rightsConfirmed: z.boolean().default(false) })
  const Pod = Id.extend({ podcastId: z.uuid() }), Ep = Pod.extend({ episodeId: z.uuid() })
  const podOf = async (st: Row, id: string) => { const p = await one('select * from podcasts where id=$1 and station_id=$2', [id, st.id]); if (!p) throw notFound(); return p }
  const epOf = async (req: FastifyRequest, p: { podcastId: string; episodeId: string }) => { const st = await ask(req), pod = await podOf(st, p.podcastId), e = await one("select * from episodes where id=$1 and podcast_id=$2 and status<>'deleted'", [p.episodeId, pod.id]); if (!e) throw notFound(); return { st, pod, e } }
  app.get('/stations/:id/podcasts', { ...SR, schema: { params: Id } }, async req => (await q("select p.*, (select count(*) from episodes e where e.podcast_id=p.id and status='published') n from podcasts p where station_id=$1 order by p.data->>'title'", [(await ask(req)).id])).map(p => ({ ...podcastView(p), episodes: p.n })))
  app.post('/stations/:id/podcasts', { ...SW, schema: { params: Id, body: PodcastBody } }, async (req, rep) => { const st = await ask(req), { slug, ...d } = req.body, p = (await one('insert into podcasts(station_id,slug,data) values ($1,$2,$3) returning *', [st.id, slug, JSON.stringify(d satisfies Podcast)]))!; await audit(req, 'podcast-create', d.title); rep.code(201); return { ...podcastView(p), episodes: 0 } })
  app.put('/stations/:id/podcasts/:podcastId', { ...SW, schema: { params: Pod, body: PodcastBody } }, async req => { const p = await podOf(await ask(req), req.params.podcastId), { slug, ...d } = req.body; await audit(req, 'podcast-update', d.title); return podcastView((await one('update podcasts set slug=$2,data=$3 where id=$1 returning *', [p.id, slug, JSON.stringify(d)]))!) })
  app.delete('/stations/:id/podcasts/:podcastId', { ...SW, schema: { params: Pod } }, async (req, rep) => { const p = await podOf(await ask(req), req.params.podcastId), clips = await q('select clip_id from episodes where podcast_id=$1 and clip_id is not null', [p.id]); await q('delete from podcasts where id=$1', [p.id]); await deleteClips('id=any($1)', [clips.map(c => c.clip_id)]); await audit(req, 'podcast-delete', p.data.title); rep.code(204) })
  app.get('/stations/:id/podcasts/:podcastId/episodes', { ...SR, schema: { params: Pod, querystring: Paging } }, async req => page(req.query, "episodes where podcast_id=$1 and status<>'deleted'", 'coalesce(published_at,created_at) desc', [(await podOf(await ask(req), req.params.podcastId)).id], episodeView))
  /** An episode from the archive. */
  app.post('/stations/:id/podcasts/:podcastId/episodes', { ...SW, schema: { params: Pod, body: z.object({ title: str(300).min(1), description: str(10_000).default(''), from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }), point: z.enum(['input', 'output']).default('output') }) } }, async (req, rep) => {
    const st = await ask(req), p = await podOf(st, req.params.podcastId), b = req.body, from = new Date(b.from), to = new Date(b.to)
    if (to <= from || to.getTime() - from.getTime() > 12 * 3600e3) throw invalid('to', 'range', 'At most 12 hours')
    const e = (await one("insert into episodes(podcast_id,status,title,data) values ($1,'preparing',$2,$3) returning *", [p.id, b.title, JSON.stringify({ description: b.description, recordedAt: b.from, seconds: (to.getTime() - from.getTime()) / 1000 })]))!
    try { await prepare(st, p, e, b.point, from, to) } catch (err) { await q('delete from episodes where id=$1', [e.id]); throw err }
    rep.code(201)
    return episodeView((await one('select * from episodes where id=$1', [e.id]))!)
  })
  /** An episode finished elsewhere. It starts as a draft; the text, the numbers and the time of publishing follow with PUT. */
  app.post('/stations/:id/podcasts/:podcastId/episodes/upload', { ...SW, schema: { params: Pod, querystring: z.object({ title: str(300).min(1) }) } }, async (req, rep) => {
    const st = await ask(req), p = await podOf(st, req.params.podcastId), use = await storageUse(st.id), quota = st.data.storageQuotaBytes as number | null
    if (quota && use.usedBytes >= quota) throw new ApiError(409, 'quota_exceeded', 'The storage of the station is full')
    const f = await req.file({ limits: { fileSize: 2 * 2 ** 30 } }); if (!f) throw invalid('file', 'required', 'Choose a file')
    const e = await uploadEpisode(st, p, req.query.title, f)
    await audit(req, 'episode-upload', req.query.title); rep.code(201)
    return episodeView(e)
  })
  app.put('/stations/:id/podcasts/:podcastId/episodes/:episodeId', { ...SW, schema: { params: Ep, body: z.object({ title: str(300).min(1), description: str(10_000).default(''), chapters: z.array(z.object({ start: z.number().min(0), title: str(300).min(1) })).max(500).default([]), artworkUrl: web.nullable().default(null), status: z.enum(['draft', 'published', 'scheduled']), /** Needed for scheduled. */ publishAt: z.iso.datetime({ offset: true }).nullable().optional(), season: z.number().int().min(1).max(9999).nullable().optional(), episode: z.number().int().min(1).max(99999).nullable().optional(), episodeType: z.enum(['full', 'trailer', 'bonus']).optional() }) } }, async req => {
    const { pod, e } = await epOf(req, req.params), b = req.body
    if (!['draft', 'published', 'scheduled'].includes(e.status)) throw new ApiError(409, 'not_ready', 'The recording is not ready')
    // Music in a podcast needs other rights than music on air. Somebody has to confirm it.
    if (b.status !== 'draft' && !pod.data.rightsConfirmed) throw new ApiError(409, 'rights_not_confirmed', 'Confirm in the podcast that you hold the rights to publish it')
    if (b.status === 'scheduled' && !(b.publishAt && Date.parse(b.publishAt) > Date.now())) throw invalid('publishAt', 'range', 'Enter a time in the future')
    // What an older interface does not send stays as it was.
    const more = Object.fromEntries(Object.entries({ season: b.season, episode: b.episode, episodeType: b.episodeType, publishAt: b.status === 'scheduled' ? new Date(b.publishAt!).toISOString() : null }).filter(([, v]) => v !== undefined))
    const n = (await one("update episodes set title=$2, status=$3, published_at=case when $3='published' then coalesce(published_at,now()) end, data=data||$4::jsonb where id=$1 returning *", [e.id, b.title, b.status, JSON.stringify({ description: b.description, chapters: b.chapters.sort((x, y) => x.start - y.start), artworkUrl: b.artworkUrl, ...more })]))!
    await audit(req, 'episode-update', b.title, { status: b.status })
    if (b.status === 'published' && e.status !== 'published') { const { emit } = await import('../integrations.ts'); await emit('episode-published', pod.station_id, { title: b.title, programme: pod.data.title }) }
    return episodeView(n)
  })
  app.delete('/stations/:id/podcasts/:podcastId/episodes/:episodeId', { ...SW, schema: { params: Ep } }, async (req, rep) => { const { e } = await epOf(req, req.params); await removeEpisode(e); await audit(req, 'episode-delete', e.title); rep.code(204) })
  app.get('/stations/:id/podcasts/:podcastId/episodes/:episodeId/audio', { ...SR, schema: { params: Ep } }, async (req, rep) => { const { e } = await epOf(req, req.params), c = e.clip_id && await one("select * from clips where id=$1 and status='ready'", [e.clip_id]); if (!c) throw notFound(); return sendClip(req, rep, c, false) })

  // ---- public page ------------------------------------------------------------------------------------------------------------------------------
  const PageBody = z.object({ customCss: z.string().max(20_000), defaultArtworkUrl: web.nullable(), installable: z.boolean(), showSchedule: z.boolean(), showHistory: z.boolean(), podcasts: z.boolean(), chromecast: z.boolean(), bearers: z.array(z.string().regex(/^(dab|fm|http|https):\S{3,300}$/)).max(50), requests: z.object({ enabled: z.boolean(), moderated: z.boolean(), perHour: z.number().int().min(1).max(100), categories: z.array(str(100)).max(100) }), onDemand: z.object({ enabled: z.boolean(), rightsConfirmed: z.boolean(), playlistIds: z.array(z.uuid()).max(100), allowDownload: z.boolean() }) }).partial()
  const pageView = (st: Row) => { const base = `${env.publicUrl}/player/${st.slug}`; return { ...publicOf(st), urls: { player: base, schedule: `${base}/schedule`, history: `${base}/history`, requests: `${base}/requests`, onDemand: `${base}/on-demand`, podcasts: `${base}/podcasts`, qr: `${base}/qr.svg` }, embed: `<iframe src="${base}?embed=1" width="100%" height="190" style="border:0" allow="autoplay" title="${st.name.replace(/[&<>"]/g, '')}"></iframe>` } }
  app.get('/stations/:id/public-page', { ...SR, schema: { params: Id } }, async req => pageView(await ask(req)))
  app.put('/stations/:id/public-page', { ...SW, schema: { params: Id, body: PageBody } }, async req => {
    const st = await ask(req), b = req.body
    if (b.onDemand?.enabled && !b.onDemand.rightsConfirmed) throw invalid('onDemand.rightsConfirmed', 'required', 'Confirm that you hold the rights for listening on demand')
    if (b.customCss && /<|@import|expression\(|javascript:/i.test(b.customCss)) throw invalid('customCss', 'invalid', 'Only plain styles without @import are allowed')
    const n = (await one('update stations set public=public||$2::jsonb where id=$1 returning *', [st.id, JSON.stringify(b)]))!
    await audit(req, 'public-page', st.name)
    return pageView(n)
  })
  app.post('/stations/:id/public-page/logo', { ...SW, schema: { params: Id } }, async req => {
    const st = await ask(req), f = await req.file()
    if (!f || !/^image\/(png|jpeg|webp)$/.test(f.mimetype)) throw invalid('file', 'unsupported_type', 'Send JPEG, PNG or WebP')
    const { storeImage, imageUrl } = await import('../playout.ts'), { createHash } = await import('node:crypto'), b = await f.toBuffer(), sha = createHash('sha256').update(b).digest('hex')
    await storeImage(sha, b)
    await q("update stations set data=data||jsonb_build_object('logoUrl',$2::text,'logoImage',$3::text) where id=$1", [st.id, imageUrl(sha), sha])
    return { logoUrl: imageUrl(sha) }
  })
}
