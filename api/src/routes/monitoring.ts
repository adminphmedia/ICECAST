import type { FastifyRequest } from 'fastify'
import { createHmac } from 'node:crypto'
import { Readable } from 'node:stream'
import { type App, z, Id, Paging, page, Range, range } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, settings, stationOf } from '../auth.ts'
import { decrypt, derive, encrypt, safeEqual, sha256 } from '../crypto.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { ENGINE_USER, engineSecret, isActive, monitoringSettings, stationRules, touchNode } from '../compile.ts'
import { env } from '../env.ts'
import { MASK, type IcecastConfig } from '../icecast.ts'
import { availability, incidentView, note } from '../incidents.ts'
import { bus, monitorReport, probeReports, stationReport } from '../live.ts'
import { defaultRules, LIMITS, mergeRules, PROBLEMS, RULE_UNITS, RulesBody, SERVER_PROBLEMS, type MonitorRules, type ProblemType } from '../monitoring.ts'
import { deliver, heartbeat, testMessage, type NotificationRule } from '../notify.ts'
import { type Lang } from '../texts.ts'
import { sendMail, smtpSettings } from '../mail.ts'
import { allowedEndpoint, sendBrowser, vapid } from '../push.ts'
import { listenUrl, sourceState, stationLive } from '../views.ts'
import { signed } from '../clips.ts'
import { completeness } from './archive.ts'

const M = { config: { perm: 'monitoring:read' as const } }, I = { config: { perm: 'incidents:read' as const } }, IW = { config: { perm: 'incidents:write' as const } }, SYS = { config: { perm: 'system:write' as const } }
const LangQ = z.object({ lang: z.enum(['cs', 'en']).optional() })
export const langOf = (req: FastifyRequest): Lang => (req.query as { lang?: Lang }).lang ?? (req.actor.row.language === 'en' ? 'en' : 'cs')
const mine = (req: FastifyRequest) => req.actor.stationIds && [...req.actor.stationIds]

/** What the wall of stations shows, from the worst. */
const STATE: Partial<Record<ProblemType, string>> = { 'node-offline': 'offline', offline: 'offline', 'stream-down': 'offline', unreachable: 'offline', silence: 'silence', backup: 'backup', 'low-level': 'low-level', 'high-level': 'high-level', clipping: 'clipping', 'channel-missing': 'channel-missing' }
const RED = ['offline', 'silence']

const rulesView = (rules: MonitorRules, own: Partial<MonitorRules> | null, station: boolean) => PROBLEMS.filter(p => !station || !SERVER_PROBLEMS.includes(p)).map(type => ({ type, ...rules[type], unit: RULE_UNITS[type], min: LIMITS[type]?.[0] ?? null, max: LIMITS[type]?.[1] ?? null, inherited: own ? !own[type] : false, default: defaultRules[type] }))
const RuleList = z.array(z.object({ type: z.enum(PROBLEMS), enabled: z.boolean(), threshold: z.number().nullable(), seconds: z.number(), severity: z.enum(['info', 'warning', 'critical']) })).max(PROBLEMS.length)
function parseRules(list: z.infer<typeof RuleList>): Partial<MonitorRules> {
  const r = RulesBody.safeParse(Object.fromEntries(list.map(({ type, ...x }) => [type, x])))
  if (!r.success) throw new ApiError(400, 'validation_failed', 'Check the marked fields', r.error.issues.map(i => ({ path: `rules.${list.findIndex(x => x.type === i.path[0])}.${i.path.slice(1).join('.')}`, code: i.code ?? 'invalid', message: i.message })))
  return r.data as Partial<MonitorRules>
}
const same = (a: object, b: object) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort())

const ChannelConfig = {
  email: z.object({ to: z.array(z.email()).min(1).max(50) }), webhook: z.object({ url: z.url({ protocol: /^https?$/ }).max(1000), secret: z.string().max(200).nullable().default(null) }),
  telegram: z.object({ botToken: z.string().regex(/^\d+:[\w-]{20,}$/, 'Copy the token from BotFather'), chatId: z.string().regex(/^(-?\d+|@\w+)$/, 'A number or @channel') }),
  slack: z.object({ url: z.url({ protocol: /^https$/ }).max(1000) }), teams: z.object({ url: z.url({ protocol: /^https$/ }).max(2000) }),
  zabbix: z.object({ host: z.string().regex(/^[A-Za-z0-9.:-]{1,253}$/), port: z.number().int().min(1).max(65535).default(10051), hostName: z.string().min(1).max(200), itemKey: z.string().min(1).max(255) }),
  sms: z.object({ to: z.array(z.string().regex(/^\+[1-9]\d{6,14}$/, 'International format, for example +420601234567')).min(1).max(30) }).and(z.discriminatedUnion('provider', [
    z.object({ provider: z.literal('gosms'), clientId: z.string().min(1).max(200), clientSecret: z.string().min(1).max(200), channel: z.number().int() }), z.object({ provider: z.literal('smsbrana'), login: z.string().min(1).max(100), password: z.string().min(1).max(200) }),
    z.object({ provider: z.literal('twilio'), accountSid: z.string().regex(/^AC[0-9a-f]{32}$/i, 'Starts with AC'), authToken: z.string().min(1).max(200), from: z.string().min(1).max(40) }),
    z.object({ provider: z.literal('http'), url: z.url({ protocol: /^https?$/ }).max(1000), method: z.enum(['GET', 'POST']).default('POST'), contentType: z.enum(['application/json', 'application/x-www-form-urlencoded', 'text/plain']).default('application/json'), body: z.string().max(4000).nullable().default(null), authorization: z.string().max(1000).nullable().default(null) }).refine(c => `${c.url}${c.body}`.includes('{text}') && `${c.url}${c.body}`.includes('{to}'), { path: ['body'], message: 'Use {to} and {text} in the address or in the body' }),
  ])),
  push: z.discriminatedUnion('provider', [
    z.object({ provider: z.literal('browser'), userIds: z.array(z.uuid()).min(1).max(100) }), z.object({ provider: z.literal('ntfy'), server: z.url({ protocol: /^https?$/ }).max(300).default('https://ntfy.sh'), topic: z.string().regex(/^[\w-]{1,64}$/), token: z.string().max(200).nullable().default(null) }),
    z.object({ provider: z.literal('pushover'), token: z.string().regex(/^\w{30}$/), user: z.string().regex(/^\w{30}$/), emergency: z.boolean().default(false) }),
  ]),
}
/** Values that let anybody send messages in our name. */
const SECRET: Record<string, string[]> = { webhook: ['secret'], telegram: ['botToken'], slack: ['url'], teams: ['url'], sms: ['clientSecret', 'password', 'authToken', 'authorization', 'url'], push: ['token'] }
const ChannelBody = z.object({ name: z.string().trim().min(1).max(100), type: z.enum(['email', 'webhook', 'telegram', 'slack', 'teams', 'zabbix', 'sms', 'push']), language: z.enum(['cs', 'en']).default('cs'), enabled: z.boolean().default(true), config: z.record(z.string(), z.any()) })
function channelConfig(b: z.infer<typeof ChannelBody>, old: Row | null): Row {
  const c = { ...b.config }
  for (const k of SECRET[b.type] ?? []) if (c[k] === MASK) c[k] = old?.type === b.type ? JSON.parse(decrypt(old!.config_enc))[k] : null
  const r = ChannelConfig[b.type].safeParse(c)
  if (!r.success) throw new ApiError(400, 'validation_failed', 'Check the marked fields', r.error.issues.map(i => ({ path: ['config', ...i.path].join('.'), code: i.code ?? 'invalid', message: i.message })))
  return r.data
}
/** The address of an SMS gateway often carries the password, so it is hidden too. */
const channelView = (c: Row) => { const v = JSON.parse(decrypt(c.config_enc)); for (const k of SECRET[c.type] ?? []) if (v[k]) v[k] = MASK; return { id: c.id, name: c.name, type: c.type, language: c.language, enabled: c.enabled, config: v, lastSentAt: c.sent ?? null, lastError: c.error ?? null } }
const Clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const RuleBody = z.object({
  name: z.string().trim().min(1).max(100), stationId: z.uuid().nullable().default(null), enabled: z.boolean().default(true), minSeverity: z.enum(['info', 'warning', 'critical']).default('warning'),
  steps: z.array(z.object({ afterMinutes: z.number().int().min(0).max(1440), channelIds: z.array(z.uuid()).min(1).max(20) })).min(1).max(10), quietHours: z.object({ from: Clock, to: Clock }).nullable().default(null), repeatMinutes: z.number().int().min(5).max(1440).nullable().default(null), notifyResolved: z.boolean().default(true),
})
const ruleView = (r: Row) => ({ id: r.id, name: r.name, stationId: r.station_id, enabled: r.enabled, ...(r.data as NotificationRule) })
const WindowBody = z.object({ scope: z.enum(['all', 'node', 'station']), targetId: z.uuid().nullable().default(null), from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }), reason: z.string().trim().min(1).max(500) }).superRefine((w, c) => {
  if (Date.parse(w.to) <= Date.parse(w.from)) c.addIssue({ code: 'custom', path: ['to'], message: 'The end must be after the start' })
  if (w.scope !== 'all' && !w.targetId) c.addIssue({ code: 'custom', path: ['targetId'], message: 'Choose what the maintenance concerns' })
})
const windowView = (w: Row) => ({ id: w.id, scope: w.scope, targetId: w.target_id, from: w.starts_at, to: w.ends_at, reason: w.reason, createdBy: w.created_by, active: w.starts_at <= new Date() && w.ends_at > new Date() })
const EncoderBody = z.object({ stationId: z.uuid(), sourceId: z.uuid().nullable().default(null), name: z.string().trim().min(1).max(100), location: z.string().max(200).default(''), model: z.string().max(200).default(''), software: z.string().max(200).default(''), version: z.string().max(100).default(''), note: z.string().max(1000).default('') })

/** Levels of every second for the last hours, of every minute or hour for longer periods. */
export async function levels(stationId: string, from: Date, to: Date): Promise<{ step: 'second' | 'minute' | 'hour'; points: { time: Date; lufs: number | null; peakDb: number | null }[] }> {
  const h = (to.getTime() - from.getTime()) / 3600e3, round = (n: number | null) => n === null || n <= -100 ? null : Math.round(n * 10) / 10
  if (h <= 2) {
    const rows = await q('select bucket, lufs, peak, lufs_avg, peak_max from levels where station_id=$1 and bucket>=$2 and bucket<$3 order by bucket', [stationId, new Date(Math.floor(from.getTime() / 60e3) * 60e3), to])
    if (rows.every(r => r.lufs)) return { step: 'second', points: rows.flatMap(r => (r.lufs as number[]).map((v, i) => ({ time: new Date(r.bucket.getTime() + i * 1000), lufs: round(v), peakDb: round(r.peak[i]) }))).filter(p => p.time >= from && p.time < to) }
  }
  const step = h <= 48 ? 'minute' as const : 'hour' as const
  const rows = await q(`select date_trunc('${step}', bucket) t, 10*log(avg(power(10::float8, lufs_avg/10))) l, max(peak_max) p from levels where station_id=$1 and bucket>=$2 and bucket<$3 group by 1 order by 1`, [stationId, from, to])
  return { step, points: rows.map(r => ({ time: r.t, lufs: round(r.l), peakDb: round(r.p) })) }
}

export const incidentsVisible = "($1::uuid[] is null or station_id=any($1) or (station_id is null and node_id in (select node_id from stations where id=any($1))))"
export const qualityDefaults = { availability: 40, audio: 25, source: 15, metadata: 10, archive: 10 }
export const qualityWeights = async (): Promise<typeof qualityDefaults> => ({ ...qualityDefaults, ...(await one("select value from settings where key='quality-weights'"))?.value })
export async function quality(st: Row, from: Date, to: Date, sla: number) {
  const [av, lv, bk, dr, tr] = await Promise.all([
    availability(st, from, to), one('select sum(seconds)::float8 s, sum(bad_seconds)::float8 b from levels where station_id=$1 and bucket>=$2 and bucket<$3', [st.id, from, to]),
    one("select coalesce(sum(extract(epoch from least(coalesce(ended_at,now()),$3)-greatest(started_at,$2))),0)::float8 s from problems where station_id=$1 and type='backup' and started_at<$3 and coalesce(ended_at,now())>$2", [st.id, from, to]),
    one('select count(*) n from source_connections c join sources s on s.id=c.source_id where s.station_id=$1 and c.disconnected_at>=$2 and c.disconnected_at<$3', [st.id, from, to]), one("select count(distinct date_trunc('hour',time)) h, min(time) f from tracks where station_id=$1 and time>=$2 and time<$3", [st.id, from, to]),
  ])
  const total = Math.max(1, (Math.min(to.getTime(), Date.now()) - Math.max(from.getTime(), st.created_at.getTime())) / 1000), clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n))), complete = st.recording?.enabled ? await completeness(st, 'output', from, to) : null
  const w = await qualityWeights(), parts = {
    // 95 % and less is zero: over a month that is a day and a half of silence.
    availability: { weight: w.availability, score: av.percent === null ? null : clamp((av.percent - 95) * 20), measurements: { percent: av.percent, slaTargetPercent: sla, outages: av.outages } },
    audio: { weight: w.audio, score: lv?.s ? clamp(100 * (1 - lv.b / lv.s)) : null, measurements: { measuredSeconds: lv?.s ?? 0, badSeconds: lv?.b ?? 0 } },
    source: { weight: w.source, score: clamp(100 * (1 - bk!.s / total) - Math.min(30, dr!.n * 2)), measurements: { backupSeconds: Math.round(bk!.s), disconnections: dr!.n } },
    metadata: { weight: w.metadata, score: tr?.f ? clamp(100 * tr.h / Math.max(1, Math.ceil((Math.min(to.getTime(), Date.now()) - tr.f.getTime()) / 3600e3))) : null, measurements: { hoursWithTitles: tr?.h ?? 0 } },
    archive: { weight: w.archive, score: complete?.percent === null || !complete ? null : clamp(complete.percent), measurements: { completenessPercent: complete?.percent ?? null } },
  }
  // What a station does not use does not lower its score.
  const used = Object.values(parts).filter(p => p.score !== null)
  return { score: used.some(p => p.weight) ? Math.round(used.reduce((n, p) => n + p.score! * p.weight, 0) / used.reduce((n, p) => n + p.weight, 0)) : null, parts }
}

// ---- listening in the administration ----------------------------------------------------------------

const linkKey = derive('listen-links')
const linkSig = (s: string) => createHmac('sha256', linkKey).update(s).digest('base64url').slice(0, 32)

export default async function (app: App) {
  const general = monitoringSettings
  app.get('/monitoring/overview', M, async req => {
    const st = (await q('select * from stations where $1::uuid[] is null or id=any($1) order by lower(name)', [mine(req)])).filter(isActive), ids = st.map(s => s.id)
    const [open, sources, outputs, node] = await Promise.all([q('select p.*, i.muted from problems p left join incidents i on i.id=p.incident_id where p.ended_at is null'), q('select * from sources where station_id=any($1) order by priority,id', [ids]), q('select * from outputs where station_id=any($1) order by position,id', [ids]), q('select id, name from nodes')])
    const stations = st.map(s => {
      const p = open.filter(x => x.station_id === s.id || (!x.station_id && x.node_id === s.node_id && x.type === 'node-offline')).sort((a, b) => PROBLEMS.indexOf(a.type) - PROBLEMS.indexOf(b.type)), worst = p.find(x => STATE[x.type as ProblemType]), m = monitorReport(s.node_id, s.id)
      const live = stationLive(s, sources.filter(x => x.station_id === s.id), outputs.filter(x => x.station_id === s.id))
      return { stationId: s.id as string, name: s.name as string, nodeId: s.node_id as string, nodeName: node.find(n => n.id === s.node_id)?.name as string, state: worst ? STATE[worst.type as ProblemType]! : p.length ? 'warning' : 'ok', since: (worst ?? p[0])?.started_at ?? null, problems: p.map(x => ({ type: x.type as string, severity: x.severity as string, since: x.started_at as Date, incidentId: x.incident_id as string | null })), muted: p.some(x => x.muted), lufs: m?.lufsS ?? null, listeners: live.listeners, activeSourceId: live.activeSourceId, codec: m?.codec ?? null, bitrateKbps: m?.bitrateKbps ?? null }
    })
    const down = stations.filter(s => RED.includes(s.state)).length, ok = stations.filter(s => s.state === 'ok').length
    return { online: ok, warning: stations.length - ok - down, down, stations }
  })
  app.get('/monitoring/streams', M, async req => {
    const rows = await q("select o.*, s.name station, p.data profile, n.name node, n.public_host, i.active from outputs o join stations s on s.id=o.station_id join instances i on i.id=o.instance_id join nodes n on n.id=i.node_id left join encoder_profiles p on p.id=o.profile_id where o.enabled and s.active and ($1::uuid[] is null or s.id=any($1)) order by lower(s.name), o.position", [mine(req)])
    const nodes = new Map((await q('select id, name, location from nodes')).map(n => [n.id, n]))
    return rows.map(o => ({
      outputId: o.id, stationId: o.station_id, stationName: o.station, name: o.data.name, url: listenUrl(o.public_host, (o.active as IcecastConfig).listenSockets.find(s => s.type === 'normal')?.port ?? 8000, o.mount_name), codec: o.profile?.codec ?? null, bitrateKbps: o.profile?.bitrateKbps ?? null,
      probes: probeReports(o.station_id).filter(p => p.id === o.id).map(({ id: _i, stationId: _s, url: _u, nodeId, ...p }) => ({ ...p, nodeId, location: nodes.get(nodeId)?.location || nodes.get(nodeId)?.name || '' })),
    }))
  })
  app.get('/stations/:id/monitoring', { ...M, schema: { params: Id } }, async req => {
    const st = await stationOf(req, req.params.id), m = monitorReport(st.node_id, st.id), rules = stationRules(await general(), st), names = new Map((await q('select id, name, location from nodes')).map(n => [n.id, (n.location || n.name) as string]))
    const open = await q('select type, severity, value, detail, started_at from problems where station_id=$1 and ended_at is null order by started_at', [st.id]), bad = new Set(open.map(p => p.type))
    const value: Partial<Record<ProblemType, number | null>> = m ? { silence: Math.max(m.rmsL ?? -120, m.rmsR ?? -120), 'low-level': m.lufsS, 'high-level': m.lufsS, clipping: m.clipped, antiphase: m.correlation, mono: m.correlation, hum: m.hum, bitrate: m.bitrateKbps, reconnects: m.reconnects, 'channel-missing': m.rmsL !== null && m.rmsR !== null ? Math.abs(m.rmsL - m.rmsR) : null } : {}
    return {
      measured: !!m?.receiving, checks: PROBLEMS.filter(p => !SERVER_PROBLEMS.includes(p) && rules[p].enabled).map(type => ({ type, ok: !bad.has(type), value: value[type] ?? null, unit: type === 'bitrate' ? 'kb/s' : RULE_UNITS[type], threshold: rules[type].threshold, since: open.find(p => p.type === type)?.started_at ?? null })),
      audio: m ? { lufsM: m.lufsM, lufsS: m.lufsS, lufsI: m.lufsI, lra: m.lra, truePeakDb: m.truePeak, rmsL: m.rmsL, rmsR: m.rmsR, peakL: m.peakL, peakR: m.peakR, correlation: m.correlation, clippedPercent: m.clipped, humDb: m.hum } : null,
      stream: m ? { mountName: m.mountName, codec: m.codec, sampleRate: m.sampleRate, channels: m.channels, bitrateKbps: m.bitrateKbps, httpStatus: m.httpStatus, connectMs: m.connectMs, firstByteMs: m.firstByteMs, firstAudioMs: m.firstAudioMs, reconnects: m.reconnects, decodeErrors: m.decodeErrors, since: m.since, error: m.error } : null,
      probes: probeReports(st.id).map(({ id, stationId: _s, nodeId, ...p }) => ({ outputId: id, nodeId, location: names.get(nodeId) ?? '', ...p })), recorders: stationReport(st.node_id, st.id)?.recorders ?? [],
    }
  })
  app.get('/stations/:id/levels', { ...M, schema: { params: Id, querystring: Range } }, async req => { const st = await stationOf(req, req.params.id), r = range(req.query); return levels(st.id, r.from, r.to) })
  app.get('/stations/:id/spectrum', { ...M, schema: { params: Id } }, async req => {
    const st = await stationOf(req, req.params.id), l = monitorReport(st.node_id, st.id)?.spectrum ?? []
    return { frequencies: l.map((_, i) => Math.round(25 * 800 ** (i / 47))), levelsDb: l }
  })
  app.get('/stations/:id/quality', { ...M, schema: { params: Id, querystring: Range } }, async req => { const st = await stationOf(req, req.params.id), r = range(req.query), g = await general(); return quality(st, r.from, r.to, st.monitoring.slaTargetPercent ?? g.slaTargetPercent) })
  app.get('/stations/:id/availability', { ...M, schema: { params: Id, querystring: Range.extend({ countMaintenance: z.enum(['0', '1']).default('0') }) } }, async req => {
    const st = await stationOf(req, req.params.id), r = range(req.query), g = await general(), tz = st.data.timezone || (await settings()).timezone
    return { slaTargetPercent: (st.monitoring.slaTargetPercent ?? g.slaTargetPercent) as number, ...await availability(st, r.from, r.to, req.query.countMaintenance === '1', tz) }
  })

  // ---- rules -----------------------------------------------------------------------------------------
  const Sla = z.number().min(50).max(100)
  const generalView = async () => { const g = await general(); return { rules: rulesView(mergeRules(g.rules), null, false), slaTargetPercent: g.slaTargetPercent, probeSeconds: g.probeSeconds, heartbeatUrl: g.heartbeatUrl ? MASK : null, heartbeat: { sentAt: heartbeat.sentAt, error: heartbeat.error } } }
  app.get('/monitoring/rules', SYS, generalView)
  app.put('/monitoring/rules', { ...SYS, schema: { body: z.object({ rules: RuleList, slaTargetPercent: Sla, probeSeconds: z.number().int().min(20).max(3600), heartbeatUrl: z.union([z.literal(MASK), z.url({ protocol: /^https?$/ }).max(1000)]).nullable().optional() }) } }, async req => {
    const { rules, ...x } = req.body
    if (x.heartbeatUrl === MASK || x.heartbeatUrl === undefined) x.heartbeatUrl = (await general()).heartbeatUrl
    await q("insert into settings values ('monitoring',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify({ rules: parseRules(rules), ...x })])
    for (const n of await q('select id from nodes')) await touchNode(n.id)
    await audit(req, 'monitoring-rules', null)
    return generalView()
  })
  const own = async (st: Row) => { const g = await general(); return { rules: rulesView(stationRules(g, st), st.monitoring.rules ?? {}, true), slaTargetPercent: (st.monitoring.slaTargetPercent ?? null) as number | null, generalSlaTargetPercent: g.slaTargetPercent } }
  app.get('/stations/:id/monitoring-rules', { ...M, schema: { params: Id } }, async req => own(await stationOf(req, req.params.id)))
  // Rules equal to the general ones are not stored, so later changes of the general rules reach them.
  app.put('/stations/:id/monitoring-rules', { config: { perm: 'stations:write' }, schema: { params: Id, body: z.object({ rules: RuleList, slaTargetPercent: Sla.nullable().default(null) }) } }, async req => {
    const st = await stationOf(req, req.params.id), g = mergeRules((await general()).rules), mineRules = Object.fromEntries(Object.entries(parseRules(req.body.rules)).filter(([k, v]) => !SERVER_PROBLEMS.includes(k as ProblemType) && !same(v!, g[k as ProblemType])))
    const s = (await one('update stations set monitoring=$2 where id=$1 returning *', [st.id, JSON.stringify({ rules: mineRules, slaTargetPercent: req.body.slaTargetPercent })]))!
    await touchNode(st.node_id)
    await audit(req, 'monitoring-rules', st.name)
    return own(s)
  })
  // How often a rule would have raised an alarm. Computed from the stored loudness, so only for rules about loudness.
  app.post('/stations/:id/monitoring-rules/test', { ...M, schema: { params: Id, body: z.object({ type: z.enum(['silence', 'low-level', 'high-level']), threshold: z.number(), seconds: z.number().min(0).max(3600), hours: z.number().int().min(1).max(168).default(24) }) } }, async req => {
    const st = await stationOf(req, req.params.id), b = req.body, hits: { from: Date; to: Date }[] = [], rows = await q('select bucket, lufs from levels where station_id=$1 and lufs is not null and bucket>=$2 order by bucket', [st.id, new Date(Date.now() - b.hours * 3600e3)])
    let from = 0, last = 0
    const close = () => { if (from && last - from >= b.seconds * 1000) hits.push({ from: new Date(from), to: new Date(last) }); from = 0 }
    for (const r of rows) for (const [i, v] of (r.lufs as number[]).entries()) {
      const t = r.bucket.getTime() + i * 1000, bad = b.type === 'high-level' ? v > b.threshold : b.type === 'silence' ? v < b.threshold : v < b.threshold && v > -50
      if (t - last > 5000) close()
      if (bad) from ||= t; else close()
      last = t
    }
    close()
    return { count: hits.length, hits: hits.slice(-100), measuredHours: Math.round(rows.length / 6) / 10 }
  })

  // ---- incidents -----------------------------------------------------------------------------------------
  const visible = incidentsVisible
  const incidentOf = async (req: FastifyRequest, id: string) => { const i = await one(`select * from incidents where ${visible} and id=$2`, [mine(req), id]); if (!i) throw notFound(); return i }
  app.get('/incidents', { ...I, schema: { querystring: Paging.extend(LangQ.shape).extend({ state: z.enum(['open', 'acknowledged', 'resolved', 'active']).optional(), severity: z.enum(['info', 'warning', 'critical']).optional(), stationId: z.uuid().optional(), from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() }) } }, async req => {
    const f = req.query, lang = langOf(req)
    const r = await page(f, `incidents where ${visible} and ($2::text is null or state=$2 or ($2='active' and state<>'resolved')) and ($3::text is null or severity=$3) and ($4::uuid is null or station_id=$4 or (station_id is null and node_id=(select node_id from stations where id=$4))) and ($5::timestamptz is null or coalesce(ended_at,now())>=$5) and ($6::timestamptz is null or started_at<$6)`, "state='resolved', started_at desc", [mine(req), f.state ?? null, f.severity ?? null, f.stationId ?? null, f.from ?? null, f.to ?? null], x => x)
    return { ...r, items: await Promise.all(r.items.map(i => incidentView(i, lang, req.actor.stationIds))) }
  })
  const full = async (req: FastifyRequest, i: Row) => {
    const [t, clips, similar] = await Promise.all([q('select * from incident_timeline where incident_id=$1 order by time, id', [i.id]), q("select id, name, size_bytes, created_at from clips where incident_id=$1 and status='ready' order by created_at", [i.id]), q('select count(*) n, max(started_at) last from incidents where type=$1 and station_id is not distinct from $2 and node_id=$3 and id<>$4 and started_at>now()-interval \'30 days\'', [i.type, i.station_id, i.node_id, i.id])])
    return { ...await incidentView(i, langOf(req), req.actor.stationIds), timeline: t.map(e => ({ time: e.time, kind: e.kind, detail: e.detail, text: e.text, username: e.username })), recordings: clips.map(c => ({ id: c.id, sizeBytes: c.size_bytes, createdAt: c.created_at, ...signed(`/clips/${c.id}`, 3600) })), similar: { last30Days: similar[0]!.n, lastAt: similar[0]!.last } }
  }
  app.get('/incidents/:id', { ...I, schema: { params: Id, querystring: LangQ } }, async req => full(req, await incidentOf(req, req.params.id)))
  const Text = z.object({ text: z.string().trim().max(5000).optional() }).nullish()
  const act = async (req: FastifyRequest, kind: string, set: string | null, params: unknown[] = []) => {
    const i = await incidentOf(req, (req.params as { id: string }).id), text = (req.body as { text?: string } | null)?.text
    if (set && i.state === 'resolved') throw conflict('id', 'The incident is already closed')
    if (kind === 'note' && !text) throw invalid('text', 'required', 'Write a note')
    if (set) await q(`update incidents set ${set} where id=$1`, [i.id, ...params])
    await note(i.id, kind, {}, { text, username: req.actor.username })
    bus.emit('incident-changed', i.id)
    await audit(req, `incident-${kind}`, `#${i.number}`)
    return full(req, (await one('select * from incidents where id=$1', [i.id]))!)
  }
  app.post('/incidents/:id/acknowledge', { ...IW, schema: { params: Id, body: Text, querystring: LangQ } }, async req => act(req, 'acknowledged', "state='acknowledged', acknowledged_by=$2", [req.actor.username]))
  app.post('/incidents/:id/resolve', { ...IW, schema: { params: Id, body: Text, querystring: LangQ } }, async req => act(req, 'resolved', "state='resolved', ended_at=now()"))
  app.post('/incidents/:id/note', { ...IW, schema: { params: Id, body: Text, querystring: LangQ } }, async req => act(req, 'note', null))

  // ---- notifications ----------------------------------------------------------------------------------------
  const channels = (id: string | null = null) => q("select c.*, (select max(sent_at) from notifications n where n.channel_id=c.id) sent, (select error from notifications n where n.channel_id=c.id and n.status<>'queued' order by id desc limit 1) error from notification_channels c where $1::uuid is null or id=$1 order by lower(name)", [id])
  const channelOf = async (id: string) => { const c = (await channels(id))[0]; if (!c) throw notFound(); return c }
  app.get('/notification-channels', SYS, async () => (await channels()).map(channelView))
  app.post('/notification-channels', { ...SYS, schema: { body: ChannelBody } }, async (req, rep) => {
    const b = req.body, c = (await one('insert into notification_channels(name,type,config_enc,language,enabled) values ($1,$2,$3,$4,$5) returning *', [b.name, b.type, encrypt(JSON.stringify(channelConfig(b, null))), b.language, b.enabled]))!
    await audit(req, 'notification-channel-create', b.name)
    rep.code(201)
    return channelView(c)
  })
  app.put('/notification-channels/:id', { ...SYS, schema: { params: Id, body: ChannelBody } }, async req => {
    const old = await channelOf(req.params.id), b = req.body
    await q('update notification_channels set name=$2,type=$3,config_enc=$4,language=$5,enabled=$6 where id=$1', [old.id, b.name, b.type, encrypt(JSON.stringify(channelConfig(b, old))), b.language, b.enabled])
    await audit(req, 'notification-channel-update', b.name)
    return channelView(await channelOf(old.id))
  })
  app.delete('/notification-channels/:id', { ...SYS, schema: { params: Id } }, async (req, rep) => {
    const c = await channelOf(req.params.id), used = (await q('select name, data from notification_rules')).find(r => (r.data as NotificationRule).steps.some(s => s.channelIds.includes(c.id)))
    if (used) throw conflict('id', `The channel is used by the rule ${used.name}`)
    await q('delete from notification_channels where id=$1', [c.id])
    await audit(req, 'notification-channel-delete', c.name)
    rep.code(204)
  })
  app.post('/notification-channels/:id/test', { ...SYS, schema: { params: Id } }, async req => {
    const c = await channelOf(req.params.id)
    try { await deliver(c, testMessage(c.language)) } catch (e) { return { ok: false, error: (e as Error).message } }
    return { ok: true, error: null }
  })
  // ---- notifications in the browser: every user turns them on for their own device ------------------------------------
  const ANY = { config: { perm: 'any' as const } }
  app.get('/push/key', ANY, async () => ({ publicKey: (await vapid()).publicKey }))
  app.get('/push/subscriptions', ANY, async req => (await q('select * from push_subscriptions where user_id=$1 order by created_at', [req.actor.id])).map(s => ({ id: s.id, device: s.device, createdAt: s.created_at, lastSentAt: s.last_ok_at, endpoint: s.endpoint })))
  app.post('/push/subscriptions', { ...ANY, schema: { body: z.object({ endpoint: z.string().max(1000).refine(allowedEndpoint, 'Unknown push service'), keys: z.object({ p256dh: z.string().regex(/^[\w-]{80,100}=*$/), auth: z.string().regex(/^[\w-]{16,32}=*$/) }), device: z.string().max(200).nullable().default(null) }) } }, async (req, rep) => {
    if (req.actor.kind !== 'user') throw new ApiError(403, 'forbidden', 'Only for users')
    const b = req.body, s = await one('insert into push_subscriptions(user_id,endpoint,keys,device) values ($1,$2,$3,$4) on conflict (endpoint) do update set user_id=excluded.user_id, keys=excluded.keys, device=excluded.device returning id', [req.actor.id, b.endpoint, JSON.stringify(b.keys), b.device])
    rep.code(201)
    return { id: s!.id }
  })
  app.delete('/push/subscriptions/:id', { ...ANY, schema: { params: Id } }, async (req, rep) => { if (!await one('delete from push_subscriptions where id=$1 and user_id=$2 returning id', [req.params.id, req.actor.id])) throw notFound(); rep.code(204) })
  app.post('/push/subscriptions/test', ANY, async req => { try { await sendBrowser(await q('select * from push_subscriptions where user_id=$1', [req.actor.id]), testMessage(langOf(req))) } catch (e) { return { ok: false, error: (e as Error).message } } return { ok: true, error: null } })

  // ---- outgoing mail ----------------------------------------------------------------------------------------------
  const SmtpBody = z.object({ host: z.string().regex(/^[A-Za-z0-9.:-]{1,253}$/), port: z.number().int().min(1).max(65535), security: z.enum(['tls', 'starttls', 'none']), username: z.string().max(200).nullable().default(null), password: z.string().max(500).nullable().default(null), from: z.string().min(3).max(200).regex(/^[^\r\n]*@[^\r\n]*$/, 'Enter an address') })
  const smtpView = async () => { const s = await smtpSettings(); return { configured: !!s || !!env.smtpUrl, source: s ? 'settings' : env.smtpUrl ? 'installation' : null, settings: s ? { ...s, password: s.password ? MASK : null } : null } }
  const readSmtp = async (b: z.infer<typeof SmtpBody>) => ({ ...b, password: b.password === MASK ? (await smtpSettings())?.password ?? null : b.password })
  app.get('/system/smtp', SYS, smtpView)
  app.put('/system/smtp', { ...SYS, schema: { body: SmtpBody } }, async req => { const s = await readSmtp(req.body); await q("insert into settings values ('smtp',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify({ ...s, password: s.password ? encrypt(s.password) : null })]); await audit(req, 'smtp', s.host); return smtpView() })
  app.delete('/system/smtp', SYS, async (req, rep) => { await q("delete from settings where key='smtp'"); await audit(req, 'smtp-delete', null); rep.code(204) })
  app.post('/system/smtp/test', { ...SYS, schema: { body: z.object({ to: z.email(), settings: SmtpBody.optional() }) } }, async req => { const m = testMessage(langOf(req)); try { await sendMail(req.body.to, m.subject, m.lines[0]![1], req.body.settings && await readSmtp(req.body.settings)) } catch (e) { return { ok: false, error: (e as Error).message.slice(0, 300) } } return { ok: true, error: null } })

  const checkRule = async (b: z.infer<typeof RuleBody>) => {
    const known = new Set((await q('select id from notification_channels')).map(c => c.id))
    b.steps.forEach((s, i) => { if (s.channelIds.some(c => !known.has(c))) throw invalid(`steps.${i}.channelIds`, 'not_found', 'Unknown channel') })
    const { name, stationId, enabled, ...data } = b
    return [name, stationId, enabled, JSON.stringify(data)]
  }
  app.get('/notification-rules', SYS, async () => (await q('select * from notification_rules order by station_id nulls first, lower(name)')).map(ruleView))
  app.post('/notification-rules', { ...SYS, schema: { body: RuleBody } }, async (req, rep) => { const r = await one('insert into notification_rules(name,station_id,enabled,data) values ($1,$2,$3,$4) returning *', await checkRule(req.body)); await audit(req, 'notification-rule-create', req.body.name); rep.code(201); return ruleView(r!) })
  app.put('/notification-rules/:id', { ...SYS, schema: { params: Id, body: RuleBody } }, async req => { const r = await one('update notification_rules set name=$2,station_id=$3,enabled=$4,data=$5 where id=$1 returning *', [req.params.id, ...await checkRule(req.body)]); if (!r) throw notFound(); await audit(req, 'notification-rule-update', r.name); return ruleView(r) })
  app.delete('/notification-rules/:id', { ...SYS, schema: { params: Id } }, async (req, rep) => { const r = await one('delete from notification_rules where id=$1 returning name', [req.params.id]); if (!r) throw notFound(); await audit(req, 'notification-rule-delete', r.name); rep.code(204) })
  app.get('/notifications', { ...SYS, schema: { querystring: Paging } }, async req => page(req.query, 'notifications n join notification_channels c on c.id=n.channel_id left join incidents i on i.id=n.incident_id', 'n.id desc', [], n => ({ id: String(n.id), incidentId: n.incident_id, incidentNumber: n.number, channelId: n.channel_id, channel: n.name, channelType: n.type, event: n.event, status: n.status, attempts: n.attempts, error: n.error, createdAt: n.created_at, sentAt: n.sent_at }), 'n.*, c.name, c.type, i.number'))

  // ---- maintenance -------------------------------------------------------------------------------------------
  app.get('/maintenance-windows', I, async req => (await q("select * from maintenance_windows where ends_at>now()-interval '1 year' and ($1::uuid[] is null or scope='all' or (scope='station' and target_id=any($1)) or (scope='node' and target_id in (select node_id from stations where id=any($1)))) order by starts_at desc", [mine(req)])).map(windowView))
  const target = async (b: z.infer<typeof WindowBody>) => { if (b.scope !== 'all' && !await one(`select 1 from ${b.scope === 'node' ? 'nodes' : 'stations'} where id=$1`, [b.targetId])) throw invalid('targetId', 'not_found', 'Not found'); return b.scope === 'all' ? null : b.targetId }
  // An open incident of the same place goes quiet at once.
  const mute = (w: Row) => w.starts_at <= new Date() && q("update incidents i set muted=true where state<>'resolved' and ($1='all' or ($1='station' and station_id=$2) or ($1='node' and node_id=$2))", [w.scope, w.target_id])
  app.post('/maintenance-windows', { ...IW, schema: { body: WindowBody } }, async (req, rep) => { const b = req.body, w = (await one('insert into maintenance_windows(scope,target_id,starts_at,ends_at,reason,created_by) values ($1,$2,$3,$4,$5,$6) returning *', [b.scope, await target(b), b.from, b.to, b.reason, req.actor.username]))!; await mute(w); await audit(req, 'maintenance-create', b.reason); rep.code(201); return windowView(w) })
  app.put('/maintenance-windows/:id', { ...IW, schema: { params: Id, body: WindowBody } }, async req => { const b = req.body, w = await one('update maintenance_windows set scope=$2,target_id=$3,starts_at=$4,ends_at=$5,reason=$6 where id=$1 returning *', [req.params.id, b.scope, await target(b), b.from, b.to, b.reason]); if (!w) throw notFound(); await mute(w); await audit(req, 'maintenance-update', b.reason); return windowView(w) })
  app.delete('/maintenance-windows/:id', { ...IW, schema: { params: Id } }, async (req, rep) => { const w = await one('delete from maintenance_windows where id=$1 returning reason', [req.params.id]); if (!w) throw notFound(); await audit(req, 'maintenance-delete', w.reason); rep.code(204) })

  // ---- studio encoders -------------------------------------------------------------------------------------------
  const encoders = async (ids: string[] | null, id: string | null = null) => {
    const rows = await q('select e.*, s.name station, s.node_id from encoders e join stations s on s.id=e.station_id where ($1::uuid[] is null or e.station_id=any($1)) and ($2::uuid is null or e.id=$2) order by lower(s.name), e.created_at', [ids, id]), src = new Map((await q("select * from sources where station_id=any($1) and data->>'kind'='push' order by priority", [rows.map(r => r.station_id)])).map(s => [s.id, s]))
    return Promise.all(rows.map(async e => {
      const s = src.get(e.source_id), st = s ? sourceState({ id: e.station_id, node_id: e.node_id }, s) : null, h = s ? await one('select * from source_connections where source_id=$1 order by id desc limit 1', [s.id]) : null, online = !!st && (st.state === 'connected' || st.state === 'silent')
      return { id: e.id, stationId: e.station_id, stationName: e.station, sourceId: e.source_id, sourceName: s?.data.name ?? null, ...e.data, online, state: st?.state ?? null, ip: st?.ip ?? h?.ip ?? null, detectedSoftware: st?.userAgent ?? h?.user_agent ?? null, lastSeenAt: online ? new Date() : h?.disconnected_at ?? h?.connected_at ?? null, agent: s ? await one("select 1 from studio_agents where source_id=$1 and token_hash is not null limit 1", [s.id]) !== null : false }
    }))
  }
  const encoderBody = async (b: z.infer<typeof EncoderBody>) => { const { stationId, sourceId, ...d } = b; if (sourceId && !await one('select 1 from sources where id=$1 and station_id=$2', [sourceId, stationId])) throw invalid('sourceId', 'not_found', 'The source belongs to another station'); return [stationId, sourceId, JSON.stringify(d)] }
  const SW = { config: { perm: 'stations:write' as const } }
  app.get('/encoders', M, async req => encoders(mine(req)))
  app.post('/encoders', { ...SW, schema: { body: EncoderBody } }, async (req, rep) => { const e = (await one('insert into encoders(station_id,source_id,data) values ($1,$2,$3) returning id', await encoderBody(req.body)))!; await audit(req, 'encoder-create', req.body.name); rep.code(201); return (await encoders(null, e.id))[0] })
  app.put('/encoders/:id', { ...SW, schema: { params: Id, body: EncoderBody } }, async req => { const e = await one('update encoders set station_id=$2,source_id=$3,data=$4 where id=$1 returning id', [req.params.id, ...await encoderBody(req.body)]); if (!e) throw notFound(); await audit(req, 'encoder-update', req.body.name); return (await encoders(null, e.id))[0] })
  app.delete('/encoders/:id', { ...SW, schema: { params: Id } }, async (req, rep) => { const e = await one('delete from encoders where id=$1 returning data', [req.params.id]); if (!e) throw notFound(); await audit(req, 'encoder-delete', e.data.name); rep.code(204) })

  // ---- control listening ------------------------------------------------------------------------------------------
  // Goes through the API, so it is not counted as a listener and also reaches the sound that comes from the studio.
  app.post('/stations/:id/listen', { ...M, schema: { params: Id, body: z.object({ outputId: z.uuid().optional(), sourceId: z.uuid().optional() }).default({}) } }, async req => {
    const st = await stationOf(req, req.params.id), b = req.body
    if (b.sourceId) { const s = await one("select data from sources where id=$1 and station_id=$2", [b.sourceId, st.id]); if (!s) throw notFound(); if (s.data.kind !== 'push') throw new ApiError(409, 'not_listenable', 'Only sources that connect to the server can be listened to') }
    const o = b.sourceId ? null : await one("select id from outputs where station_id=$1 and enabled and instance_id is not null and ($2::uuid is null or id=$2) order by position limit 1", [st.id, b.outputId ?? null])
    if (!b.sourceId && !o) throw notFound()
    const body = Buffer.from(JSON.stringify([b.sourceId ? 's' : 'o', b.sourceId ?? o!.id, Date.now() + 12 * 3600e3])).toString('base64url')
    return { url: `/api/v1/listen/${body}.${linkSig(body)}`, expiresAt: new Date(Date.now() + 12 * 3600e3) }
  })
  app.get('/listen/:token', { config: { perm: 'public' }, schema: { hide: true, params: z.object({ token: z.string().max(400) }) } }, async (req, rep) => {
    const [body, sig] = req.params.token.split('.')
    if (!body || !sig || !safeEqual(sig, linkSig(body))) throw notFound()
    const [kind, id, until] = JSON.parse(Buffer.from(body, 'base64url').toString()) as [string, string, number]
    if (until < Date.now()) throw new ApiError(403, 'link_expired', 'The link has expired')
    const r = kind === 'o' ? await one('select o.mount_name mount, i.id, i.active, i.node_id, n.public_host, n.token_hash from outputs o join instances i on i.id=o.instance_id join nodes n on n.id=i.node_id where o.id=$1', [id])
      : await one("select s.data->>'mountName' mount, i.id, i.active, i.node_id, n.public_host, n.token_hash from sources s join stations t on t.id=s.station_id join nodes n on n.id=t.node_id join lateral (select * from instances where node_id=n.id order by created_at, id limit 1) i on true where s.id=$1", [id])
    if (!r) throw notFound()
    const port = (r.active as IcecastConfig).listenSockets.find(s => s.type === 'normal' && !s.shoutcastCompat)!.port, near = env.localNodeToken && r.token_hash === sha256(env.localNodeToken), ac = new AbortController()
    rep.raw.on('close', () => ac.abort())
    const up = await fetch(near ? `http://${env.localNodeHost}:${port}${encodeURI(r.mount)}` : listenUrl(r.public_host, port, r.mount), { signal: ac.signal, headers: { 'User-Agent': 'ORCA-Listen/1.0', ...(kind === 's' ? { Authorization: `Basic ${Buffer.from(`${ENGINE_USER}:${engineSecret(r.id)}`).toString('base64')}` } : {}) } }).catch(() => null)
    if (!up?.ok || !up.body) { ac.abort(); throw new ApiError(502, 'stream_unavailable', 'Nothing is playing there now') }
    rep.type(up.headers.get('content-type') ?? 'audio/mpeg').header('Accept-Ranges', 'none')
    const s = Readable.fromWeb(up.body as never)
    s.on('error', () => {})
    return rep.send(s)
  })
}
