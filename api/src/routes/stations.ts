import { capacity } from '../operations.ts'
import { type App, z, Id } from '../http.ts'
import { q, one, tx, type Row } from '../db.ts'
import { audit, isStaff, maskIp, stationOf } from '../auth.ts'
import { encrypt, randomPassword } from '../crypto.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { command, instanceReport, nodeOnline, nowPlaying, setNowPlaying, stationReport } from '../live.ts'
import { MASK } from '../icecast.ts'
import { CONTROLS } from '../masterme.ts'
import { routesFor, touchNode, mimeOf } from '../compile.ts'
import { listenUrl, sourceState, stationLive } from '../views.ts'
import { mediaPath, mediaView, storeMedia } from '../media.ts'
import { rm } from 'node:fs/promises'
import type { IcecastConfig } from '../icecast.ts'

const text = (n: number) => z.string().max(n).nullable().default(null)
const url = z.url({ protocol: /^https?$/ }).max(1000)
/** Studios can also be reached over the protocols of contribution links. */
const sourceAddress = z.string().max(1000).regex(/^(livewire:\/\/([1-9]\d{0,3}|[12]\d{4}|3[01]\d{3}|32[0-6]\d\d|327[0-5]\d|3276[0-7])|(https?|srt|rtmps?|rtsp|rtp|udp):\/\/[^\s"'\\]+)$/, 'Use an address starting with http, https, srt, rtmp, rtsp, rtp or udp, or livewire:// and the number of a channel')
/** Description of a stream in a studio network, as AES67 devices give it. */
const Sdp = z.string().max(4000).regex(/^v=0\r?\n[\s\S]*^m=audio /m, 'Paste the whole SDP text, it starts with v=0')
const Link = z.object({ url: sourceAddress.nullable().default(null), sdp: Sdp.nullable().default(null) }).refine(l => !!l.url !== !!l.sdp, { path: ['url'], message: 'Enter an address or an SDP text' })
const Clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use the form 14:30')
const MountName = z.string().regex(/^\/[^\s?#<>"\\]{1,200}$/).refine(m => !/^\/(admin|api|player|share|files|auth)(\/|$)|\.\./.test(m), 'Reserved path')
const StationBody = z.object({
  name: z.string().trim().min(1).max(200), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/), customerId: z.uuid().nullable().default(null), nodeId: z.uuid().optional(), timezone: z.string().max(60).default('Europe/Prague'),
  contactEmail: z.email().nullable().default(null), website: url.nullable().default(null), genre: text(200), description: text(1000), logoUrl: url.nullable().default(null), color: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().default(null),
  active: z.boolean().default(true), maxListeners: z.number().int().min(0).nullable().default(null), maxBandwidthBps: z.number().int().positive().nullable().default(null), expiresAt: z.iso.datetime({ offset: true }).nullable().default(null),
  externalIds: z.object({ dab: z.string().max(100).optional(), radiohub: z.string().max(100).optional(), regioplay: z.string().max(100).optional() }).default({}), fallbackTitle: text(200),
})
const SourceBody = z.object({
  name: z.string().trim().min(1).max(100), kind: z.enum(['push', 'pull', 'playlist', 'station', 'autodj']), priority: z.number().int().min(1).max(100).optional(), enabled: z.boolean().default(true), url: sourceAddress.nullable().default(null),
  mountName: MountName.nullable().default(null), username: z.string().regex(/^[^\s:]{1,60}$/).nullable().default(null), password: z.string().min(8).max(200).nullable().optional(), allowLegacyShoutcast: z.boolean().default(false),
  playlist: z.object({ mode: z.enum(['random', 'sequential']), fileIds: z.array(z.uuid()).max(2000) }).nullable().default(null), stationSourceId: z.uuid().nullable().default(null),
  connectTimeout: z.number().min(2).max(60).default(10), silenceThresholdDb: z.number().min(-90).max(-10).nullable().default(-50), silenceSeconds: z.number().min(0).max(3600).nullable().default(15), recoverySeconds: z.number().min(0).max(3600).default(30),
  /** The sound is taken out of a video stream. */
  demux: z.boolean().default(false), matchLufs: z.number().min(-30).max(-8).nullable().default(null),
  autodj: z.object({ crossfadeSeconds: z.number().min(0).max(15).default(3), artistMinutes: z.number().int().min(0).max(1440).default(30), titleMinutes: z.number().int().min(0).max(10080).default(120), /** smart = the next song begins when the one before it gets quiet. */ transition: z.enum(['normal', 'smart']).optional() }).nullable().default(null),
  dj: z.object({ displayName: z.string().trim().min(1).max(100), windows: z.array(z.object({ days: z.array(z.number().int().min(1).max(7)).min(1).max(7), from: Clock, to: Clock })).max(50).default([]), onlySchedule: z.boolean().default(false), record: z.boolean().default(false), keepDays: z.number().int().min(1).max(3650).nullable().optional(), library: z.boolean().optional() }).nullable().default(null),
  /** A source that sounds bad gives way to another one. */
  quality: z.object({ enabled: z.boolean(), minScore: z.number().int().min(1).max(100).default(60), holdSeconds: z.number().int().min(5).max(300).default(10), returnSeconds: z.number().int().min(5).max(3600).default(60), allowMusic: z.boolean().default(false) }).nullable().default(null),
  sdp: Sdp.nullable().default(null), links: z.array(Link).max(3).default([]), linkLatencyMs: z.number().int().min(500).max(8000).default(2000),
}).superRefine((s, c) => {
  if (s.kind === 'pull' && s.url && s.sdp) c.addIssue({ code: 'custom', path: ['sdp'], message: 'Enter an address or an SDP text, not both' })
  if (s.kind !== 'pull' && (s.links.length || s.sdp)) c.addIssue({ code: 'custom', path: ['links'], message: 'More links are possible only for a source that the server connects to' })
  if (s.kind === 'pull' && !s.url && !s.sdp) c.addIssue({ code: 'custom', path: ['url'], message: 'Enter the stream address' })
  if (s.kind === 'station' && !s.stationSourceId) c.addIssue({ code: 'custom', path: ['stationSourceId'], message: 'Choose a station' })
})
const OutputBody = z.object({
  name: z.string().trim().min(1).max(100), type: z.enum(['icecast', 'remote', 'hls', 'dab', 'archive']), instanceId: z.uuid().nullable().default(null), mountName: MountName.nullable().default(null), profileId: z.uuid().nullable().default(null),
  remote: z.object({ host: z.string().regex(/^[A-Za-z0-9.:-]{1,253}$/), port: z.number().int().min(1).max(65535), tls: z.boolean().default(false), protocol: z.enum(['icecast', 'shoutcast']).default('icecast'), mountName: z.string().max(200).nullable().default(null), username: z.string().max(100).nullable().default(null), password: z.string().max(200).nullable().default(null), publicUrl: url.nullable().default(null) }).nullable().default(null),
  enabled: z.boolean().default(true), public: z.boolean().default(false), maxListeners: z.number().int().min(0).nullable().default(null), delaySeconds: z.number().min(0).max(300).default(0), gainDb: z.number().min(-30).max(30).default(0),
  hls: z.object({ segmentSeconds: z.number().min(1).max(10).default(4), windowMinutes: z.number().min(0.5).max(240).default(1), bitratesKbps: z.array(z.number().int().min(32).max(320)).min(1).max(6).default([64, 128]) }).nullable().default(null),
}).superRefine((o, c) => {
  if (o.type !== 'hls' && o.mountName?.startsWith('/hls/')) c.addIssue({ code: 'custom', path: ['mountName'], message: 'Addresses starting with /hls/ are for HLS' })
  if (o.type === 'remote' && !o.remote) c.addIssue({ code: 'custom', path: ['remote'], message: 'Enter the target server' })
  if (o.type === 'remote' && !o.profileId) c.addIssue({ code: 'custom', path: ['profileId'], message: 'Choose an encoder profile' })
  if (o.type === 'icecast' && !o.mountName) c.addIssue({ code: 'custom', path: ['mountName'], message: 'Enter the mount name' })
})
const Db = z.number().min(-60).max(30)
const MasterMe = z.object({ enabled: z.boolean(), preset: z.enum(['streaming', 'podcast', 'ebu-r128', 'speech', 'music']).default('streaming'), targetLufs: z.number().int().min(-50).max(-2).nullable().default(null), values: z.record(z.string(), z.union([z.number(), z.boolean()])).default({}) }).superRefine((m, c) => {
  for (const [k, v] of Object.entries(m.values)) { const x = CONTROLS[k]; if (!x) c.addIssue({ code: 'custom', path: ['values', k], message: 'Unknown control' }); else if (Number(v) < x[1] || Number(v) > x[2]) c.addIssue({ code: 'custom', path: ['values', k], message: `Use ${x[1]} to ${x[2]}` }) }
})
const BaseProcessing = z.object({
  enabled: z.boolean().default(false), inputGainDb: Db.default(0), outputGainDb: Db.default(0), normalize: z.object({ enabled: z.boolean(), targetLufs: z.number().min(-40).max(-5) }).default({ enabled: false, targetLufs: -16 }),
  limiter: z.object({ enabled: z.boolean(), thresholdDb: z.number().min(-20).max(0) }).default({ enabled: true, thresholdDb: -1 }),
  compressor: z.object({ enabled: z.boolean(), thresholdDb: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), attackMs: z.number().min(0.1).max(500), releaseMs: z.number().min(1).max(5000) }).default({ enabled: false, thresholdDb: -18, ratio: 2, attackMs: 20, releaseMs: 300 }),
  highpassHz: z.number().min(10).max(1000).nullable().default(null), lowpassHz: z.number().min(1000).max(22000).nullable().default(null),
  equalizer: z.array(z.object({ frequency: z.number().min(20).max(20000), gainDb: z.number().min(-24).max(24), q: z.number().min(0.1).max(20) })).max(10).default([]), stereoWidth: z.number().min(0).max(2).default(1),
  removeDc: z.boolean().default(false), balanceDb: z.number().min(-12).max(12).default(0),
  agc: z.object({ enabled: z.boolean(), targetLufs: z.number().min(-40).max(-5), maxGainDb: z.number().min(1).max(20), speed: z.enum(['slow', 'medium', 'fast']) }).default({ enabled: false, targetLufs: -18, maxGainDb: 10, speed: 'medium' }),
  multiband: z.object({ enabled: z.boolean(), bands: z.array(z.object({ frequency: z.number().min(30).max(22000), thresholdDb: z.number().min(-60).max(0), ratio: z.number().min(1).max(20), attackMs: z.number().min(0.1).max(500), releaseMs: z.number().min(1).max(5000), gainDb: z.number().min(-15).max(15) })).max(6) }).default({ enabled: false, bands: [] }),
  stereoTool: z.object({ enabled: z.boolean(), preset: z.string().regex(/^[\w.-]{1,100}$/) }).nullable().default(null), preset: z.string().max(60).nullable().default(null), masterMe: MasterMe.nullable().default(null),
})
const P = BaseProcessing.shape, own = <T extends z.ZodType>(t: z.ZodDefault<T>) => (t.unwrap() as T).optional()
export const Processing = BaseProcessing.extend({
  /** Speech gets its own values in place of the ones above; what is left out stays the same. */
  byContent: z.object({ enabled: z.boolean(), holdSeconds: z.number().int().min(2).max(60).default(4), speech: z.object({
    inputGainDb: own(P.inputGainDb), outputGainDb: own(P.outputGainDb), normalize: own(P.normalize), compressor: own(P.compressor), highpassHz: own(P.highpassHz), lowpassHz: own(P.lowpassHz), equalizer: own(P.equalizer), stereoWidth: own(P.stereoWidth), agc: own(P.agc), multiband: own(P.multiband), masterMe: own(P.masterMe),
  }).default({}) }).nullable().default(null),
})
const ProfileBody = z.object({ name: z.string().trim().min(1).max(100), codec: z.enum(['mp3', 'aac', 'he-aac', 'he-aac-v2', 'opus', 'vorbis', 'flac']), bitrateKbps: z.number().int().min(16).max(512).nullable(), vbr: z.boolean().default(false), sampleRate: z.number().int(), channels: z.union([z.literal(1), z.literal(2)]).default(2) }).superRefine((p, c) => {
  const bad = (path: string, message: string) => c.addIssue({ code: 'custom', path: [path], message })
  const rates = { mp3: [22050, 24000, 32000, 44100, 48000], opus: [48000] }[p.codec as string] ?? [22050, 24000, 32000, 44100, 48000]
  if (!rates.includes(p.sampleRate)) bad('sampleRate', `Use one of: ${rates.join(', ')}`)
  if (p.codec !== 'flac' && !p.bitrateKbps) bad('bitrateKbps', 'Enter the bitrate')
  if (p.codec === 'mp3' && p.bitrateKbps && ![32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320].includes(p.bitrateKbps)) bad('bitrateKbps', 'MP3 does not have this bitrate')
  if (p.codec === 'he-aac' && p.bitrateKbps && (p.bitrateKbps < 24 || p.bitrateKbps > 128)) bad('bitrateKbps', 'HE-AAC works between 24 and 128 kb/s')
  if (p.codec === 'he-aac-v2') { if (p.channels !== 2) bad('channels', 'HE-AAC v2 needs stereo'); if (p.bitrateKbps && p.bitrateKbps > 56) bad('bitrateKbps', 'HE-AAC v2 works up to 56 kb/s') }
  if (p.codec.startsWith('he-aac') && p.sampleRate < 32000) bad('sampleRate', 'HE-AAC needs at least 32 kHz')
})

const defaultsRouting = { routes: [], overrides: [], crossfadeSeconds: 0.5, maxSwitchesPer10Min: 5 }
type Related = { sources: Row[]; outputs: Row[]; domains: Row[]; nodes: Map<string, Row> }
async function related(ids: string[]): Promise<Related> {
  const [sources, outputs, domains, nodes] = await Promise.all([
    q('select * from sources where station_id=any($1) order by priority,id', [ids]), q('select o.*, i.active->\'listenSockets\' sockets from outputs o left join instances i on i.id=o.instance_id where station_id=any($1) order by position,o.id', [ids]),
    q('select * from domains where station_id=any($1)', [ids]), q('select * from nodes'),
  ])
  return { sources, outputs, domains, nodes: new Map(nodes.map(n => [n.id, n])) }
}
function stationView(s: Row, r: Related) {
  const src = r.sources.filter(x => x.station_id === s.id), out = r.outputs.filter(x => x.station_id === s.id), { fallbackTitle: _f, ...d } = s.data
  return {
    id: s.id, name: s.name, slug: s.slug, customerId: s.customer_id, nodeId: s.node_id, instanceIds: [...new Set(out.map(o => o.instance_id).filter(Boolean))] as string[], ...d, fallbackTitle: s.data.fallbackTitle ?? null, active: s.active, expiresAt: s.expires_at,
    domains: r.domains.filter(x => x.station_id === s.id).map(x => x.host as string), live: stationLive(s, src, out),
  }
}
export async function stationViews(rows: Row[]) { const r = await related(rows.map(s => s.id)); return rows.map(s => stationView(s, r)) }
const outputUrl = (o: Row, nodes: Map<string, Row>, nodeId: string) => o.data.type === 'remote' ? o.data.remote?.publicUrl ?? null : o.mount_name ? listenUrl(nodes.get(nodeId)?.public_host ?? null, o.sockets?.find((s: Row) => s.type === 'normal')?.port ?? 8000, o.data.type === 'hls' ? `${o.mount_name}/live.m3u8` : o.mount_name) : null
const sourceView = (st: Row, s: Row) => ({ id: s.id, priority: s.priority, enabled: s.enabled, ...s.data, password: s.password_enc ? MASK : null, status: sourceState(st, s) })
function outputView(st: Row, o: Row, nodes: Map<string, Row>) {
  const rep = stationReport(st.node_id, st.id), r = rep?.outputs[o.id], m = o.instance_id ? instanceReport(o.instance_id)?.mounts.find(m => m.mountName === o.mount_name) : null
  const { remote, ...d } = o.data
  return {
    id: o.id, ...d, remote: remote ? { ...remote, password: o.password_enc ? MASK : null } : null, instanceId: o.instance_id, mountName: o.mount_name, profileId: o.profile_id, enabled: o.enabled, listenUrl: outputUrl(o, nodes, st.node_id),
    status: { state: !o.enabled || !st.active ? 'stopped' : (o.data.type === 'remote' ? r?.up : m?.online) ? 'running' : 'failed', activeSourceId: r?.source || null, cpuPercent: null, restarts: 0 },
  }
}
const changed = (st: Row) => touchNode(st.node_id)
const unique = async <T>(path: string, message: string, f: () => Promise<T>): Promise<T> => { try { return await f() } catch (e) { if ((e as { code?: string }).code === '23505') throw conflict(path, message); throw e } }

export async function stationExport(ids: string[] | null) {
  const st = await q('select * from stations where $1::uuid[] is null or id=any($1) order by name', [ids])
  const r = await related(st.map(s => s.id)), profiles = new Map((await q('select * from encoder_profiles')).map(p => [p.id, p.name]))
  const name = new Map(r.sources.map(s => [s.id, s.data.name])), out = new Map(r.outputs.map(o => [o.id, o.data.name]))
  return { format: 'orca-stations', version: 1, stations: st.map(s => ({
    name: s.name, slug: s.slug, active: s.active, expiresAt: s.expires_at, ...s.data, processing: s.processing,
    routing: { crossfadeSeconds: s.routing.crossfadeSeconds, maxSwitchesPer10Min: s.routing.maxSwitchesPer10Min, routes: (s.routing.routes ?? []).map((x: Row) => ({ source: name.get(x.sourceId), output: out.get(x.outputId), priority: x.priority })) },
    sources: r.sources.filter(x => x.station_id === s.id).map(x => ({ priority: x.priority, enabled: x.enabled, ...x.data, playlist: x.data.playlist && { ...x.data.playlist, fileIds: [] }, stationSourceId: undefined, stationSource: st.find(t => t.id === x.data.stationSourceId)?.slug })),
    outputs: r.outputs.filter(x => x.station_id === s.id).map(x => ({ enabled: x.enabled, mountName: x.mount_name, profile: profiles.get(x.profile_id) ?? null, ...x.data })),
  })) }
}

export default async function (app: App) {
  const R = { config: { perm: 'stations:read' as const } }, W = { config: { perm: 'stations:write' as const } }
  const detail = async (id: string) => {
    const s = (await one('select s.*, n.desired_revision, n.applied_revision, n.apply_error, n.last_seen_at from stations s join nodes n on n.id=s.node_id where s.id=$1', [id]))!
    const pending = s.applied_revision < s.desired_revision
    return { ...(await stationViews([s]))[0]!, deployment: { status: s.apply_error ? 'failed' : pending ? 'pending' : 'deployed', at: s.last_seen_at, error: s.apply_error ?? null } }
  }
  const nodeFor = async (want?: string) => { const id = want ?? (await capacity()).recommendedNodeId, n = await one('select * from nodes where $1::uuid is null or id=$1 order by created_at limit 1', [id ?? null]); if (!n) throw invalid('nodeId', 'not_found', 'Unknown server'); return n }

  app.get('/stations', { ...R, schema: { querystring: z.object({ customerId: z.uuid().optional(), search: z.string().max(100).optional() }) } }, async req =>
    stationViews(await q("select * from stations where ($1::uuid[] is null or id=any($1)) and ($2::uuid is null or customer_id=$2) and ($3::text is null or name ilike '%'||$3||'%') order by lower(name)", [req.actor.stationIds && [...req.actor.stationIds], req.query.customerId ?? null, req.query.search || null])))
  app.post('/stations', { ...W, schema: { body: StationBody } }, async (req, rep) => {
    const { name, slug, customerId, nodeId, active, expiresAt, ...data } = req.body, n = await nodeFor(nodeId)
    const s = await unique('slug', 'The short name is already used', () => one('insert into stations(name,slug,customer_id,node_id,active,expires_at,data,routing,processing) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *',
      [name, slug, customerId, n.id, active, expiresAt, JSON.stringify(data), JSON.stringify(defaultsRouting), JSON.stringify(Processing.parse({}))]))
    await changed(s!)
    await audit(req, 'station-create', name)
    rep.code(201)
    return detail(s!.id)
  })
  app.get('/stations/export', { ...W, schema: { querystring: z.object({ ids: z.string().optional() }) } }, async req => stationExport(req.query.ids ? z.array(z.uuid()).parse(req.query.ids.split(',')) : null))
  app.post('/stations/import', { ...W, bodyLimit: 10 << 20, schema: { querystring: z.object({ dryRun: z.enum(['0', '1']).default('0') }), body: z.object({ stations: z.array(z.record(z.string(), z.any())).max(2000) }) } }, async req => {
    const create: string[] = [], update: string[] = [], errors: { station: string; path: string; message: string }[] = []
    const profiles = new Map((await q('select * from encoder_profiles')).map(p => [p.name, p.id])), node = await nodeFor()
    const inst = await one('select * from instances where node_id=$1 order by created_at limit 1', [node.id])
    const plan: { body: z.infer<typeof StationBody>; processing: object; routing: Row; sources: Row[]; outputs: Row[] }[] = []
    for (const [n, raw] of req.body.stations.entries()) {
      const label = String(raw.slug ?? raw.name ?? n + 1), b = StationBody.safeParse(raw), pr = Processing.safeParse(raw.processing ?? {})
      const src = z.array(SourceBody).safeParse((raw.sources ?? []).map((s: Row) => s.kind === 'station' ? { ...s, stationSourceId: '00000000-0000-4000-8000-000000000000' } : s)), out = z.array(OutputBody).safeParse((raw.outputs ?? []).map((o: Row) => ({ ...o, profileId: o.profile ? profiles.get(o.profile) ?? 'unknown profile' : null })))
      for (const [p, r] of Object.entries({ '': b, processing: pr, sources: src, outputs: out })) if (!r.success) errors.push(...r.error.issues.map(i => ({ station: label, path: [p, ...i.path].filter(x => x !== '').join('.'), message: i.message })))
      if (!b.success || !pr.success || !src.success || !out.success) continue
      ;(await one('select 1 from stations where slug=$1', [b.data.slug]) ? update : create).push(b.data.slug)
      plan.push({ body: b.data, processing: pr.data, routing: raw.routing ?? {}, sources: src.data.map((s, i) => ({ ...s, stationSource: raw.sources[i].stationSource })), outputs: out.data })
    }
    if (req.query.dryRun === '1' || errors.length) return { create, update, errors }
    await tx(async c => {
      const links: [string, string][] = []
      for (const p of plan) {
        const { name, slug, customerId: _c, nodeId: _n, active, expiresAt, ...data } = p.body
        const s = (await c.query(`insert into stations(name,slug,node_id,active,expires_at,data,routing,processing) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (slug) do update set name=excluded.name, active=excluded.active, expires_at=excluded.expires_at, data=excluded.data, processing=excluded.processing returning *`,
          [name, slug, node.id, active, expiresAt, JSON.stringify(data), JSON.stringify(defaultsRouting), JSON.stringify(p.processing)])).rows[0]
        const have = { s: (await c.query('select * from sources where station_id=$1', [s.id])).rows, o: (await c.query('select * from outputs where station_id=$1', [s.id])).rows }
        const sid = new Map<string, string>(), oid = new Map<string, string>()
        for (const x of p.sources) {
          const { priority, enabled, password: _p, stationSource, ...d } = x, old = have.s.find((h: Row) => h.data.name === x.name)
          if (d.kind === 'playlist' && old?.data.playlist) d.playlist = old.data.playlist
          const r = old ? await c.query('update sources set priority=$2,enabled=$3,data=$4 where id=$1 returning id', [old.id, priority ?? old.priority, enabled, JSON.stringify(d)])
            : await c.query('insert into sources(station_id,priority,enabled,data,password_enc) values ($1,$2,$3,$4,$5) returning id', [s.id, priority ?? 1, enabled, JSON.stringify(d), d.kind === 'push' ? encrypt(randomPassword()) : null])
          sid.set(x.name, r.rows[0].id)
          if (stationSource) links.push([r.rows[0].id, stationSource])
        }
        for (const [i, x] of p.outputs.entries()) {
          const { enabled, mountName, profileId, instanceId: _i, ...d } = x, old = have.o.find((h: Row) => h.data.name === x.name)
          const r = old ? await c.query('update outputs set enabled=$2,mount_name=$3,profile_id=$4,data=$5,position=$6 where id=$1 returning id', [old.id, enabled, mountName, profileId, JSON.stringify(d), i])
            : await c.query('insert into outputs(station_id,instance_id,mount_name,profile_id,position,enabled,data) values ($1,$2,$3,$4,$5,$6,$7) returning id', [s.id, d.type === 'icecast' ? inst?.id ?? null : null, mountName, profileId, i, enabled, JSON.stringify(d)])
          oid.set(x.name, r.rows[0].id)
        }
        const routes = (p.routing.routes ?? []).map((r: Row) => ({ sourceId: sid.get(r.source), outputId: oid.get(r.output), priority: Number(r.priority) || 1 })).filter((r: Row) => r.sourceId && r.outputId)
        await c.query('update stations set routing=$2 where id=$1', [s.id, JSON.stringify({ ...defaultsRouting, ...s.routing, routes, crossfadeSeconds: Number(p.routing.crossfadeSeconds ?? 0.5), maxSwitchesPer10Min: Number(p.routing.maxSwitchesPer10Min ?? 5) })])
      }
      for (const [id, slug] of links) await c.query("update sources set data=jsonb_set(data,'{stationSourceId}',to_jsonb(t.id::text)) from stations t where sources.id=$1 and t.slug=$2", [id, slug])
    })
    for (const n of await q('select id from nodes')) await touchNode(n.id)
    await audit(req, 'station-import', null, { create, update })
    return { create, update, errors }
  })
  app.get('/stations/:id', { ...R, schema: { params: Id } }, async req => detail((await stationOf(req, req.params.id)).id))
  app.put('/stations/:id', { ...W, schema: { params: Id, body: StationBody } }, async req => {
    const s = await stationOf(req, req.params.id), { name, slug, customerId, nodeId, active, expiresAt, ...data } = req.body
    if (nodeId && nodeId !== s.node_id && await one('select 1 from outputs where station_id=$1 and instance_id is not null limit 1', [s.id])) throw conflict('nodeId', 'Remove the outputs of the station first')
    await unique('slug', 'The short name is already used', () => q('update stations set name=$2,slug=$3,customer_id=$4,node_id=coalesce($5,node_id),active=$6,expires_at=$7,data=$8 where id=$1', [s.id, name, slug, customerId, nodeId ?? null, active, expiresAt, JSON.stringify(data)]))
    await changed(s)
    if (nodeId && nodeId !== s.node_id) await touchNode(nodeId)
    await audit(req, 'station-update', name)
    return detail(s.id)
  })
  app.delete('/stations/:id', { ...W, schema: { params: Id } }, async (req, rep) => {
    const s = await stationOf(req, req.params.id), files = await q('select id from media_files where station_id=$1', [s.id])
    await q('delete from stations where id=$1', [s.id])
    await Promise.all(files.map(f => rm(mediaPath(f.id), { force: true })))
    await changed(s)
    await audit(req, 'station-delete', s.name)
    rep.code(204)
  })
  app.post('/stations/:id/clone', { ...W, schema: { params: Id, body: z.object({ name: z.string().trim().min(1).max(200), slug: StationBody.shape.slug }) } }, async (req, rep) => {
    const s = await stationOf(req, req.params.id), b = req.body
    const id = await unique('slug', 'The short name is already used', () => tx(async c => {
      const n = (await c.query('insert into stations(name,slug,customer_id,node_id,active,data,routing,processing) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id', [b.name, b.slug, s.customer_id, s.node_id, s.active, JSON.stringify(s.data), '{}', JSON.stringify(s.processing)])).rows[0].id
      const map = new Map<string, string>(), swap = (m: string | null) => m && (m.includes(s.slug) ? m.replace(s.slug, b.slug) : `/${b.slug}-${m.slice(1)}`)
      for (const x of (await c.query('select * from sources where station_id=$1', [s.id])).rows) {
        const d = { ...x.data, mountName: swap(x.data.mountName), ...(x.data.playlist ? { playlist: { ...x.data.playlist, fileIds: [] } } : {}) }
        map.set(x.id, (await c.query('insert into sources(station_id,priority,enabled,data,password_enc) values ($1,$2,$3,$4,$5) returning id', [n, x.priority, x.enabled, JSON.stringify(d), x.password_enc && encrypt(randomPassword())])).rows[0].id)
      }
      for (const x of (await c.query('select * from outputs where station_id=$1', [s.id])).rows) {
        // A copy must never push to somebody else's server on its own.
        map.set(x.id, (await c.query('insert into outputs(station_id,instance_id,mount_name,profile_id,position,enabled,data) values ($1,$2,$3,$4,$5,$6,$7) returning id', [n, x.instance_id, swap(x.mount_name), x.profile_id, x.position, x.enabled && x.data.type !== 'remote', JSON.stringify(x.data)])).rows[0].id)
      }
      await c.query('update stations set routing=$2 where id=$1', [n, JSON.stringify({ ...defaultsRouting, ...s.routing, overrides: [], routes: (s.routing.routes ?? []).map((r: Row) => ({ ...r, sourceId: map.get(r.sourceId), outputId: map.get(r.outputId) })) })])
      return n as string
    }))
    await changed(s)
    await audit(req, 'station-clone', b.name, { from: s.name })
    rep.code(201)
    return detail(id)
  })
  app.post('/stations/:id/redeploy', { ...W, schema: { params: Id } }, async (req, rep) => {
    const s = await stationOf(req, req.params.id)
    await audit(req, 'station-redeploy', s.name)
    rep.code(202)
    return { commandId: await command(s.node_id, 'service', { name: `engine:${s.id}`, action: 'restart' }) }
  })

  // ---- sources -----------------------------------------------------------------------------
  const Src = Id.extend({ sourceId: z.uuid() }), Out = Id.extend({ outputId: z.uuid() })
  const sourceOf = async (st: Row, id: string) => { const s = await one('select * from sources where id=$1 and station_id=$2', [id, st.id]); if (!s) throw notFound(); return s }
  const checkSource = async (st: Row, b: z.infer<typeof SourceBody>, own?: string) => {
    if (b.kind === 'push') {
      b.mountName ??= `/in-${st.slug}-${b.name.normalize('NFD').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase().replace(/^-|-$/g, '') || 'studio'}`
      b.username ??= 'source'
      if (await one("select 1 from sources s join stations t on t.id=s.station_id where t.node_id=$1 and s.data->>'mountName'=$2 and s.id is distinct from $3 union all select 1 from outputs o join instances i on i.id=o.instance_id where i.node_id=$1 and o.mount_name=$2 limit 1", [st.node_id, b.mountName, own ?? null])) throw conflict('mountName', 'The mount is already used')
    } else { b.mountName = null; b.username = null }
    if (b.kind === 'autodj') { b.autodj ??= { crossfadeSeconds: 3, artistMinutes: 30, titleMinutes: 120 }; if (await one("select 1 from sources where station_id=$1 and data->>'kind'='autodj' and id is distinct from $2", [st.id, own ?? null])) throw conflict('kind', 'The station already has an AutoDJ') } else b.autodj = null
    if (b.kind !== 'push') b.dj = null
    if (b.kind !== 'pull') { b.links = []; b.sdp = null }
    if (['playlist', 'autodj'].includes(b.kind)) b.quality = null
    if (b.kind === 'station' && (b.stationSourceId === st.id || !await one('select 1 from stations where id=$1', [b.stationSourceId]))) throw invalid('stationSourceId', 'invalid', 'Choose another station')
    if (b.playlist?.fileIds.length) {
      const n = (await one("select count(*) n from media_files where station_id=$1 and kind='music' and id=any($2)", [st.id, b.playlist.fileIds]))!.n
      if (n !== new Set(b.playlist.fileIds).size) throw invalid('playlist.fileIds', 'not_found', 'Some of the files do not exist')
    }
  }
  const redactUrl = (u: string | null) => u && u.replace(/\/\/[^@/]*@/, '//********@')
  const seenSource = (st: Row, s: Row, staff: boolean) => { const v = sourceView(st, s); if (!staff) { v.url = redactUrl(v.url); if (v.links) v.links = v.links.map((l: Row) => ({ ...l, url: redactUrl(l.url) })); v.status.ip = maskIp(v.status.ip) } return v }
  app.get('/stations/:id/sources', { config: { perm: 'routing:read' }, schema: { params: Id } }, async req => { const st = await stationOf(req, req.params.id); return (await q('select * from sources where station_id=$1 order by priority,id', [st.id])).map(s => seenSource(st, s, isStaff(req.actor))) })
  app.post('/stations/:id/sources', { ...W, schema: { params: Id, body: SourceBody } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), b = { ...req.body }
    await checkSource(st, b)
    const { priority, enabled, password, ...data } = b, pw = b.kind === 'push' ? (password && password !== MASK ? password : randomPassword()) : null
    const s = await one('insert into sources(station_id,priority,enabled,data,password_enc) values ($1,coalesce($2,(select coalesce(max(priority),0)+1 from sources where station_id=$1)),$3,$4,$5) returning *', [st.id, priority ?? null, enabled, JSON.stringify(data), pw && encrypt(pw)])
    await changed(st)
    await audit(req, 'source-create', `${st.name}: ${b.name}`)
    rep.code(201)
    return { ...sourceView(st, s!), ...(pw ? { password: pw } : {}) }
  })
  app.put('/stations/:id/sources/:sourceId', { ...W, schema: { params: Src, body: SourceBody } }, async req => {
    const st = await stationOf(req, req.params.id), s = await sourceOf(st, req.params.sourceId), b = { ...req.body }
    await checkSource(st, b, s.id)
    // An interface that does not know the newer fields must not lose them.
    if (b.autodj && !b.autodj.transition && s.data.autodj?.transition) b.autodj = { ...b.autodj, transition: s.data.autodj.transition }
    if (b.dj && s.data.dj) b.dj = { ...b.dj, keepDays: b.dj.keepDays === undefined ? s.data.dj.keepDays : b.dj.keepDays, library: b.dj.library ?? s.data.dj.library }
    const { priority, enabled, password, ...data } = b
    const enc = b.kind !== 'push' ? null : password && password !== MASK ? encrypt(password) : s.password_enc ?? encrypt(randomPassword())
    const n = await one('update sources set priority=coalesce($2,priority),enabled=$3,data=$4,password_enc=$5 where id=$1 returning *', [s.id, priority ?? null, enabled, JSON.stringify(data), enc])
    await changed(st)
    await audit(req, 'source-update', `${st.name}: ${b.name}`)
    return sourceView(st, n!)
  })
  const dropRoutes = (st: Row, key: string, id: string) => q('update stations set routing=$2 where id=$1', [st.id, JSON.stringify({ ...st.routing, routes: (st.routing.routes ?? []).filter((r: Row) => r[key] !== id), overrides: (st.routing.overrides ?? []).filter((r: Row) => r[key] !== id) })])
  app.delete('/stations/:id/sources/:sourceId', { ...W, schema: { params: Src } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), s = await sourceOf(st, req.params.sourceId)
    await q('delete from sources where id=$1', [s.id])
    await dropRoutes(st, 'sourceId', s.id)
    await changed(st)
    await audit(req, 'source-delete', `${st.name}: ${s.data.name}`)
    rep.code(204)
  })
  app.get('/stations/:id/sources/:sourceId/history', { config: { perm: 'routing:read' }, schema: { params: Src } }, async req => {
    const st = await stationOf(req, req.params.id), s = await sourceOf(st, req.params.sourceId)
    return (await q('select * from source_connections where source_id=$1 order by id desc limit 200', [s.id])).map(r => ({ connectedAt: r.connected_at, disconnectedAt: r.disconnected_at, ip: isStaff(req.actor) ? r.ip : maskIp(r.ip), userAgent: r.user_agent, reason: r.reason }))
  })
  app.post('/stations/:id/sources/:sourceId/regenerate-password', { ...W, schema: { params: Src } }, async req => {
    const st = await stationOf(req, req.params.id), s = await sourceOf(st, req.params.sourceId), password = randomPassword()
    if (s.data.kind !== 'push') throw invalid('kind', 'invalid', 'This source has no password')
    await q('update sources set password_enc=$2 where id=$1', [s.id, encrypt(password)])
    await changed(st)
    await audit(req, 'source-password', `${st.name}: ${s.data.name}`)
    return { password }
  })
  app.post('/stations/:id/sources/:sourceId/release', { config: { perm: 'routing:switch' }, schema: { params: Src } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), s = await sourceOf(st, req.params.sourceId)
    await command(st.node_id, 'engine.release', { stationId: st.id, sourceId: s.id })
    await audit(req, 'source-release', `${st.name}: ${s.data.name}`)
    rep.code(204)
  })

  // ---- outputs -----------------------------------------------------------------------------
  const outputOf = async (st: Row, id: string) => { const o = await one("select o.*, i.active->'listenSockets' sockets from outputs o left join instances i on i.id=o.instance_id where o.id=$1 and o.station_id=$2", [id, st.id]); if (!o) throw notFound(); return o }
  const nodeMap = async () => new Map((await q('select * from nodes')).map(n => [n.id as string, n]))
  const checkOutput = async (st: Row, b: z.infer<typeof OutputBody>) => {
    if (b.type === 'hls') {
      const i = await one('select id from instances where node_id=$1 order by created_at, id limit 1', [st.node_id])
      b.hls ??= { segmentSeconds: 4, windowMinutes: 1, bitratesKbps: [64, 128] }; b.mountName = `/hls/${st.slug}`; b.profileId = null; b.remote = null; b.instanceId = i?.id ?? null
      return
    }
    if (b.type !== 'icecast' && b.type !== 'remote') throw new ApiError(501, 'not_available', 'This output type comes in a later version')
    if (b.profileId && !await one('select 1 from encoder_profiles where id=$1', [b.profileId])) throw invalid('profileId', 'not_found', 'Unknown encoder profile')
    if (b.type === 'remote') { b.instanceId = null; b.mountName = null; return }
    b.remote = null
    const i = await one('select * from instances where node_id=$1 and ($2::uuid is null or id=$2) order by created_at limit 1', [st.node_id, b.instanceId])
    if (!i) throw invalid('instanceId', 'not_found', 'The station and the Icecast must be on the same server')
    b.instanceId = i.id
    if ((i.active as IcecastConfig).mounts.some(m => m.mountName === b.mountName)) throw conflict('mountName', 'The mount is already in the Icecast configuration')
    if (await one("select 1 from sources s join stations t on t.id=s.station_id where t.node_id=$1 and s.data->>'mountName'=$2", [st.node_id, b.mountName])) throw conflict('mountName', 'A source already uses this mount')
  }
  const splitOutput = (b: z.infer<typeof OutputBody>, old?: string | null) => {
    const { instanceId, mountName, profileId, enabled, remote, ...d } = b, pw = remote?.password
    return { row: [instanceId, mountName, profileId, enabled, JSON.stringify({ ...d, remote: remote && { ...remote, password: undefined } })], enc: pw === MASK ? old ?? null : pw ? encrypt(pw) : null }
  }
  const MOUNT_USED = 'The mount is already used on this Icecast'
  app.get('/stations/:id/outputs', { config: { perm: 'routing:read' }, schema: { params: Id } }, async req => {
    const st = await stationOf(req, req.params.id), r = await related([st.id])
    return r.outputs.map(o => outputView(st, o, r.nodes))
  })
  app.post('/stations/:id/outputs', { ...W, schema: { params: Id, body: OutputBody } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), b = { ...req.body }
    await checkOutput(st, b)
    const { row, enc } = splitOutput(b)
    const o = await unique('mountName', MOUNT_USED, () => one('insert into outputs(station_id,instance_id,mount_name,profile_id,enabled,data,password_enc,position) values ($1,$2,$3,$4,$5,$6,$7,(select coalesce(max(position),0)+1 from outputs where station_id=$1)) returning id', [st.id, ...row, enc]))
    await changed(st)
    await audit(req, 'output-create', `${st.name}: ${b.name}`)
    rep.code(201)
    return outputView(st, await outputOf(st, o!.id), await nodeMap())
  })
  app.put('/stations/:id/outputs/:outputId', { ...W, schema: { params: Out, body: OutputBody } }, async req => {
    const st = await stationOf(req, req.params.id), old = await outputOf(st, req.params.outputId), b = { ...req.body }
    await checkOutput(st, b)
    const { row, enc } = splitOutput(b, old.password_enc)
    await unique('mountName', MOUNT_USED, () => q('update outputs set instance_id=$2,mount_name=$3,profile_id=$4,enabled=$5,data=$6,password_enc=$7 where id=$1', [old.id, ...row, enc]))
    await changed(st)
    await audit(req, 'output-update', `${st.name}: ${b.name}`)
    return outputView(st, await outputOf(st, old.id), await nodeMap())
  })
  app.delete('/stations/:id/outputs/:outputId', { ...W, schema: { params: Out } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), o = await outputOf(st, req.params.outputId)
    await q('delete from outputs where id=$1', [o.id])
    await dropRoutes(st, 'outputId', o.id)
    await changed(st)
    await audit(req, 'output-delete', `${st.name}: ${o.data.name}`)
    rep.code(204)
  })

  // ---- routing -----------------------------------------------------------------------------
  const matrix = async (st: Row) => {
    const r = await related([st.id]), t = (await one('select routing from stations where id=$1', [st.id]))!.routing
    return {
      sources: r.sources.map(s => ({ id: s.id, name: s.data.name })), outputs: r.outputs.map(o => ({ id: o.id, name: o.data.name, type: o.data.type })),
      // The effective order is always complete: outputs without their own routes follow the source priorities.
      routes: r.outputs.flatMap(o => routesFor({ routing: t }, o.id, r.sources).map((s, n) => ({ sourceId: s.id, outputId: o.id, priority: n + 1 }))),
      overrides: (t.overrides ?? []).filter((x: Row) => !x.untilAt || Date.parse(x.untilAt) > Date.now()), crossfadeSeconds: t.crossfadeSeconds ?? 0.5, maxSwitchesPer10Min: t.maxSwitchesPer10Min ?? 5,
    }
  }
  app.get('/stations/:id/routing', { config: { perm: 'routing:read' }, schema: { params: Id } }, async req => matrix(await stationOf(req, req.params.id)))
  app.put('/stations/:id/routing', { config: { perm: 'routing:write' }, schema: { params: Id, body: z.object({ routes: z.array(z.object({ sourceId: z.uuid(), outputId: z.uuid(), priority: z.number().int().min(1) })), crossfadeSeconds: z.number().min(0).max(10).default(0.5), maxSwitchesPer10Min: z.number().int().min(0).max(100).default(5) }) } }, async req => {
    const st = await stationOf(req, req.params.id), r = await related([st.id])
    req.body.routes.forEach((x, n) => { if (!r.sources.some(s => s.id === x.sourceId) || !r.outputs.some(o => o.id === x.outputId)) throw invalid(`routes.${n}`, 'not_found', 'Unknown source or output') })
    await q('update stations set routing=routing||$2 where id=$1', [st.id, JSON.stringify(req.body)])
    await changed(st)
    await audit(req, 'routing-update', st.name)
    return matrix(st)
  })
  app.post('/stations/:id/switch', { config: { perm: 'routing:switch' }, schema: { params: Id, body: z.object({ outputId: z.uuid().nullable(), sourceId: z.uuid().nullable(), untilAt: z.iso.datetime({ offset: true }).nullish() }) } }, async req => {
    const st = await stationOf(req, req.params.id), b = req.body, r = await related([st.id])
    if (b.outputId && !r.outputs.some(o => o.id === b.outputId)) throw invalid('outputId', 'not_found', 'Unknown output')
    if (b.sourceId) {
      const order = (b.outputId ? [b.outputId] : r.outputs.filter(o => o.profile_id).map(o => o.id)).map(o => routesFor(st, o, r.sources).map(s => s.id))
      if (!order.length || !order.every(o => o.includes(b.sourceId!))) throw invalid('sourceId', 'not_routed', 'The source is not connected to this output')
    }
    const overrides = (st.routing.overrides ?? []).filter((x: Row) => b.outputId !== null && x.outputId !== b.outputId)
    if (b.sourceId) overrides.push({ outputId: b.outputId, sourceId: b.sourceId, untilAt: b.untilAt ?? null, byUsername: req.actor.username })
    else if (b.outputId) for (const x of [...overrides]) if (x.outputId === null) {
      // One output goes back to automatic while the rest stays on the selected source.
      overrides.splice(overrides.indexOf(x), 1, ...r.outputs.filter(o => o.id !== b.outputId && !overrides.some((y: Row) => y.outputId === o.id)).map(o => ({ ...x, outputId: o.id })))
    }
    await q("update stations set routing=jsonb_set(routing,'{overrides}',$2) where id=$1", [st.id, JSON.stringify(overrides)])
    await changed(st)
    await audit(req, 'source-switch', st.name, { output: b.outputId && r.outputs.find(o => o.id === b.outputId)!.data.name, source: b.sourceId && r.sources.find(s => s.id === b.sourceId)?.data.name, untilAt: b.untilAt })
    return matrix(st)
  })
  app.get('/stations/:id/processing', { config: { perm: 'routing:read' }, schema: { params: Id } }, async req => Processing.parse((await stationOf(req, req.params.id)).processing))
  app.put('/stations/:id/processing', { ...W, schema: { params: Id, body: Processing } }, async req => {
    const st = await stationOf(req, req.params.id)
    await q('update stations set processing=$2 where id=$1', [st.id, JSON.stringify(req.body)])
    await changed(st)
    await audit(req, 'processing-update', st.name)
    return req.body
  })

  // ---- encoder profiles ----------------------------------------------------------------------
  const PROFILES = '(select p.*, (select count(*) from outputs o where o.profile_id=p.id) used from encoder_profiles p) p'
  const profile = (p: Row) => ({ id: p.id, name: p.name, ...p.data, builtIn: p.built_in, usedBy: p.used ?? 0 })
  app.get('/encoder-profiles', { config: { perm: 'routing:read' } }, async () => (await q(`select * from ${PROFILES} order by built_in desc, name`)).map(profile))
  app.post('/encoder-profiles', { ...W, schema: { body: ProfileBody } }, async (req, rep) => {
    const { name, ...d } = req.body
    const p = await unique('name', 'The name is already used', () => one('insert into encoder_profiles(name,data) values ($1,$2) returning *', [name, JSON.stringify(d)]))
    await audit(req, 'profile-create', name)
    rep.code(201)
    return profile(p!)
  })
  app.put('/encoder-profiles/:id', { ...W, schema: { params: Id, body: ProfileBody } }, async req => {
    const { name, ...d } = req.body
    if (!await unique('name', 'The name is already used', () => one('update encoder_profiles set name=$2,data=$3 where id=$1 returning id', [req.params.id, name, JSON.stringify(d)]))) throw notFound()
    for (const n of await q('select distinct s.node_id from outputs o join stations s on s.id=o.station_id where o.profile_id=$1', [req.params.id])) await touchNode(n.node_id)
    await audit(req, 'profile-update', name)
    return profile((await one(`select * from ${PROFILES} where id=$1`, [req.params.id]))!)
  })
  app.delete('/encoder-profiles/:id', { ...W, schema: { params: Id } }, async (req, rep) => {
    const p = await one('delete from encoder_profiles where id=$1 returning name', [req.params.id])
    if (!p) throw notFound()
    await audit(req, 'profile-delete', p.name)
    rep.code(204)
  })

  // ---- media ---------------------------------------------------------------------------------
  app.get('/stations/:id/media', { config: { perm: 'media:read' }, schema: { params: Id } }, async req => (await q('select * from media_files where station_id=$1 order by name', [(await stationOf(req, req.params.id)).id])).map(mediaView))
  app.post('/stations/:id/media', { config: { perm: 'media:write' }, schema: { params: Id } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), f = await req.file()
    if (!f) throw invalid('file', 'required', 'Choose a file')
    const m = await storeMedia(f, 'music', st.id)
    await changed(st)
    await audit(req, 'media-upload', `${st.name}: ${m.name}`)
    rep.code(201)
    return mediaView(m)
  })
  app.delete('/stations/:id/media/:fileId', { config: { perm: 'media:write' }, schema: { params: Id.extend({ fileId: z.uuid() }) } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), m = await one('delete from media_files where id=$1 and station_id=$2 returning *', [req.params.fileId, st.id])
    if (!m) throw notFound()
    for (const s of await q("select * from sources where station_id=$1 and data->>'kind'='playlist'", [st.id]))
      if (s.data.playlist?.fileIds.includes(m.id)) await q('update sources set data=$2 where id=$1', [s.id, JSON.stringify({ ...s.data, playlist: { ...s.data.playlist, fileIds: s.data.playlist.fileIds.filter((x: string) => x !== m.id) } })])
    await rm(mediaPath(m.id), { force: true })
    await changed(st)
    await audit(req, 'media-delete', `${st.name}: ${m.name}`)
    rep.code(204)
  })

  // ---- metadata --------------------------------------------------------------------------------
  app.get('/stations/:id/now-playing', { ...R, schema: { params: Id } }, async req => nowPlaying.get((await stationOf(req, req.params.id)).id) ?? null)
  app.post('/stations/:id/metadata', { config: { perm: 'metadata:write' }, schema: { params: Id, body: z.object({ title: z.string().trim().min(1).max(500), artist: z.string().trim().max(300).nullish(), artworkUrl: url.nullish() }) } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), b = req.body
    await setNowPlaying(st.id, b.artist ?? null, b.title, b.artworkUrl ?? null)
    if (nodeOnline(st.node_id)) await command(st.node_id, 'engine.meta', { stationId: st.id, artist: b.artist ?? '', title: b.title })
    rep.code(204)
  })

  // ---- connection details for encoders ---------------------------------------------------------
  app.get('/stations/:id/connection', { config: { perm: 'stats:read' }, schema: { params: Id } }, async req => {
    const st = await stationOf(req, req.params.id), r = await related([st.id]), n = r.nodes.get(st.node_id)
    const inst = await one('select * from instances where node_id=$1 order by created_at,id limit 1', [st.node_id])
    if (!inst) return []
    const sock = (inst.active as IcecastConfig).listenSockets.find(s => s.type === 'normal')!, first = r.outputs.find(o => o.enabled && o.data.type === 'icecast')
    return r.sources.filter(s => s.data.kind === 'push').map(s => ({ mountName: s.data.mountName, host: n?.public_host ?? 'localhost', port: sock.port, tls: sock.tls !== 'disabled', username: s.data.username, contentType: mimeOf.mp3!, listenUrl: first ? outputUrl(first, r.nodes, st.node_id) : null, protocol: 'icecast2' }))
  })

  // ---- stream inspector ------------------------------------------------------------------------
  const inspect = async (target: string, nodeId?: string) => {
    const n = nodeId ?? (await q('select id from nodes order by created_at')).find(n => nodeOnline(n.id))?.id
    if (!n || !nodeOnline(n)) throw new ApiError(502, 'node_offline', 'The server is not responding')
    return { jobId: await command(n, 'inspect', { url: target }) }
  }
  app.post('/inspector', { config: { perm: 'monitoring:read', rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { body: z.object({ url }) } }, async (req, rep) => { rep.code(202); return inspect(req.body.url) })
  app.post('/sources/test', { ...W, schema: { body: z.union([z.object({ url }), z.object({ sourceId: z.uuid() })]) } }, async (req, rep) => {
    rep.code(202)
    if ('url' in req.body) return inspect(req.body.url)
    const s = await one('select s.*, t.node_id from sources s join stations t on t.id=s.station_id where s.id=$1', [req.body.sourceId])
    if (!s) throw notFound()
    if (s.data.kind !== 'pull') throw invalid('sourceId', 'invalid', 'Only sources with an address can be tested')
    return inspect(s.data.url, s.node_id)
  })
  app.get('/jobs/:id', { config: { perm: 'monitoring:read' }, schema: { params: Id } }, async req => {
    const c = await one("select * from commands where id=$1 and kind in ('inspect','job')", [req.params.id])
    if (!c) throw notFound()
    return { id: c.id, status: c.status, result: c.result, error: c.error }
  })
}
