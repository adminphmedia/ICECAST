import { createReadStream } from 'node:fs'
import { type App, z, page, Paging } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit } from '../auth.ts'
import { decrypt, encrypt, safeEqual, sha256 } from '../crypto.ts'
import { ApiError, invalid, notFound } from '../errors.ts'
import { env } from '../env.ts'
import { relayPass, portOf } from '../compile.ts'
import { mediaPath } from '../media.ts'

/** Listening by phone. The calls are taken by a container of its own, which gets its settings from here. */
const digits = z.string().regex(/^(\*|\d{3,15})$/, 'Only digits, or * for every number'), host = z.string().regex(/^[A-Za-z0-9.-]{1,253}$/)
const Body = z.object({
  enabled: z.boolean(), trunk: z.object({ host, port: z.number().int().min(1).max(65535).default(5060), transport: z.enum(['udp', 'tcp']).default('udp'), register: z.boolean().default(true), username: z.string().max(100).regex(/^[^\s;@]*$/).default(''), password: z.string().max(200).default(''), addresses: z.array(z.string().regex(/^[0-9a-fA-F.:/]{3,50}$/)).max(20).default([]) }).nullable().default(null),
  lines: z.array(z.object({ number: digits, stationId: z.uuid().nullable().default(null), greetingFileId: z.uuid().nullable().default(null), menu: z.array(z.object({ digit: z.string().regex(/^[0-9]$/), stationId: z.uuid() })).max(10).default([]) })).max(50).default([]),
  maxCalls: z.number().int().min(1).max(100).default(10), maxMinutes: z.number().int().min(1).max(720).default(120), listenPort: z.number().int().min(1024).max(65535).default(5060),
})
type Settings = z.infer<typeof Body>
const MASK = '********', load = async (): Promise<Settings | null> => (await one("select value from settings where key='telephony'"))?.value ?? null
type Report = { running: boolean; registered: boolean | null; error: string | null; active: { stationId: string | null; seconds: number }[]; at: number }
let last: Report | null = null
const online = () => !!last && Date.now() - last.at < 30_000
/** Nobody needs the whole number of a caller. */
const masked = (v: string) => { const d = v.replace(/[^\d+]/g, ''); return d.length > 5 ? `${d.slice(0, -3)}***` : d ? '***' : '' }

export default async function (app: App) {
  const R = { config: { perm: 'system:read' as const } }, W = { config: { perm: 'system:write' as const } }, pub = { config: { perm: 'public' as const }, schema: { hide: true as const } }
  const view = async () => {
    const s = await load(), missing = [...(!s?.trunk ? ['trunk' as const] : []), ...(!s?.lines.length ? ['lines' as const] : []), ...(!online() ? ['service' as const] : [])], on = online() && last
    return { ...(s ?? Body.parse({ enabled: false })), trunk: s?.trunk ? { ...s.trunk, password: s.trunk.password ? MASK : '' } : null, configured: !missing.length, missing, command: './phone.sh on', status: { running: on ? on.running : false, registered: on ? on.registered : null, error: on ? on.error : null, active: on ? on.active : [] } }
  }
  app.get('/telephony', R, view)
  app.put('/telephony', { ...W, schema: { body: Body } }, async req => {
    const b = req.body, old = await load()
    if (b.enabled && !b.trunk) throw invalid('trunk', 'required', 'Enter the access from the telephone operator')
    if (b.trunk?.register && !b.trunk.username) throw invalid('trunk.username', 'required', 'Registration needs a user name')
    if (new Set(b.lines.map(l => l.number)).size !== b.lines.length) throw invalid('lines', 'duplicate', 'Every number only once')
    for (const [i, l] of b.lines.entries()) {
      if (!l.stationId && !l.menu.length) throw invalid(`lines.${i}.stationId`, 'required', 'Choose a station or a menu')
      if (new Set(l.menu.map(m => m.digit)).size !== l.menu.length) throw invalid(`lines.${i}.menu`, 'duplicate', 'Every digit only once')
      for (const id of [l.stationId, ...l.menu.map(m => m.stationId)]) if (id && !await one("select 1 from outputs where station_id=$1 and enabled and data->>'type'='icecast'", [id])) throw invalid(`lines.${i}.stationId`, 'no_output', 'The station has no Icecast output')
      if (l.greetingFileId && !await one('select 1 from media_files where id=$1', [l.greetingFileId])) throw invalid(`lines.${i}.greetingFileId`, 'not_found', 'Unknown file')
    }
    // Number for everything last, otherwise the ones after it would never ring.
    const lines = [...b.lines].sort((x, y) => Number(x.number === '*') - Number(y.number === '*') || y.number.length - x.number.length)
    const s = { ...b, lines, trunk: b.trunk && { ...b.trunk, password: b.trunk.password === MASK ? old?.trunk?.password ?? '' : b.trunk.password ? encrypt(b.trunk.password) : '' } }
    await q("insert into settings(key,value) values ('telephony',$1) on conflict (key) do update set value=$1", [JSON.stringify(s)]); await audit(req, 'telephony', b.trunk?.host ?? '', { enabled: b.enabled, lines: b.lines.length })
    return view()
  })
  app.get('/telephony/calls', { ...R, schema: { querystring: Paging } }, async req => page(req.query, 'phone_calls c left join stations s on s.id=c.station_id', 'c.started_at desc', [], r => ({ id: r.id as string, number: r.number as string | null, stationId: r.station_id as string | null, station: r.station as string | null, caller: r.caller as string, startedAt: r.started_at as Date, seconds: r.seconds as number }), 'c.*, s.name station'))
  app.get('/telephony/summary', { ...R, schema: { querystring: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }) } }, async req => { const rows = await q("select c.station_id s, x.name, count(*) n, sum(c.seconds)::int t from phone_calls c left join stations x on x.id=c.station_id where c.started_at>now()-make_interval(days=>$1) group by 1,2 order by 4 desc", [req.query.days]); return { calls: rows.reduce((a, r) => a + r.n, 0), minutes: Math.round(rows.reduce((a, r) => a + r.t, 0) / 60), byStation: rows.map(r => ({ stationId: r.s as string | null, name: r.name as string | null, calls: r.n as number, minutes: Math.round(r.t / 60) })) } })

  // ---- for the container of phones -----------------------------------------------------------------------------------
  const allowed = (h: string | undefined) => { if (!env.localNodeToken || !safeEqual(h?.replace(/^Bearer /, '') ?? '', env.localNodeToken)) throw new ApiError(401, 'unauthenticated', 'Wrong token') }
  const stream = async (id: string): Promise<string | null> => {
    const o = await one("select o.mount_name, i.active, n.public_host, n.token_hash, to_jsonb(s) st from outputs o join stations s on s.id=o.station_id join instances i on i.id=o.instance_id join nodes n on n.id=i.node_id where o.station_id=$1 and o.enabled and o.data->>'type'='icecast' order by o.position limit 1", [id]); if (!o) return null
    const h = o.token_hash === sha256(env.localNodeToken) ? '127.0.0.1' : o.public_host; return h && `http://${h}:${portOf(o)}${encodeURI(o.mount_name)}?relay=${relayPass(o.st)}`
  }
  const config = async () => {
    const s = await load(); if (!s?.enabled || !s.trunk) return { enabled: false }
    const streams: Record<string, string> = {}; for (const id of new Set(s.lines.flatMap(l => [l.stationId, ...l.menu.map(m => m.stationId)]))) if (id) { const u = await stream(id); if (u) streams[id] = u }
    const has = (id: string | null) => id && streams[id] ? id : null, host = (await one('select public_host h from nodes where token_hash=$1', [sha256(env.localNodeToken)]))?.h
    return { enabled: true, maxCalls: s.maxCalls, maxMinutes: s.maxMinutes, listenPort: s.listenPort, publicIp: /^[\d.]+$/.test(host ?? '') ? host : null, trunk: { ...s.trunk, password: s.trunk.password ? decrypt(s.trunk.password) : '' }, streams, lines: s.lines.map(l => ({ number: l.number, stationId: has(l.stationId), greeting: l.greetingFileId, menu: l.menu.filter(m => has(m.stationId)) })).filter(l => l.stationId || l.menu.length) }
  }
  const ReportBody = z.object({ running: z.boolean(), registered: z.boolean().nullable(), error: z.string().nullable(), active: z.array(z.object({ stationId: z.uuid().nullable().catch(null), seconds: z.number() })).max(1000), calls: z.array(z.object({ id: z.string().max(100), stationId: z.uuid().nullable().catch(null), line: z.number(), caller: z.string().max(100), startedAt: z.string(), seconds: z.number() })).max(500) })
  app.post('/voip/report', { ...pub, schema: { ...pub.schema, body: ReportBody } }, async req => {
    allowed(req.headers.authorization); const { calls, ...r } = req.body, s = await load(); last = { ...r, at: Date.now() }
    for (const c of calls) if (!Number.isNaN(Date.parse(c.startedAt))) await q('insert into phone_calls(id,number,station_id,caller,started_at,seconds) values ($1,$2,(select id from stations where id=$3),$4,$5,$6) on conflict do nothing', [c.id, s?.lines[c.line]?.number ?? null, c.stationId, masked(c.caller), c.startedAt, c.seconds])
    return { config: await config() }
  })
  app.get('/voip/greetings/:id', { ...pub, schema: { ...pub.schema, params: z.object({ id: z.uuid() }) } }, async (req, rep) => { allowed(req.headers.authorization); const s = await load(); if (!s?.lines.some(l => l.greetingFileId === req.params.id)) throw notFound(); const m: Row | null = await one('select * from media_files where id=$1', [req.params.id]); if (!m) throw notFound(); rep.type('application/octet-stream'); return rep.send(createReadStream(mediaPath(m.id))) })
}
