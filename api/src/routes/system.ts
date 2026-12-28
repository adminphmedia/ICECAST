import { X509Certificate, createPrivateKey } from 'node:crypto'
import { createReadStream, readFileSync, statSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { resolve4, resolve6 } from 'node:dns/promises'
import { type App, z, Id } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, isStaff, userActor, type Actor } from '../auth.ts'
import { encrypt, newToken } from '../crypto.ts'
import { env } from '../env.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { bus, watchers } from '../live.ts'
import type { LevelFrame } from '../monitoring.ts'
import { incidentView } from '../incidents.ts'
import { langOf } from './monitoring.ts'
import { touchNode } from '../compile.ts'
import { mediaPath, mediaView, storeMedia } from '../media.ts'
import { addBackup, backupFile, createBackup, deleteBackup, restoreBackup } from '../backup.ts'
import { allNodes } from './nodes.ts'
import { liveMounts, serverStatus } from '../views.ts'
import type { IcecastConfig } from '../icecast.ts'

const SYS = { config: { perm: 'system:write' as const } }
const touchAll = async () => { for (const n of await q('select id from nodes')) await touchNode(n.id) }
const LIVE = ['stations', 'instances', 'nodes', 'routing', 'encoders', 'processing', 'media', 'metadata', 'playout', 'inspector', 'statistics', 'players', 'users', 'customers', 'apikeys', 'domains', 'backups', 'logs', 'audit', 'docs', 'monitoring', 'incidents', 'archive', 'quality', 'encoders-monitoring', 'notifications', 'autodj', 'library', 'schedule', 'djs', 'integrations', 'access', 'podcasts', 'public-pages', 'audience', 'music', 'reports', 'automation', 'billing', 'ads', 'failover', 'economics', 'status-page', 'tickets', 'approvals', 'mcp', 'passkeys', 'sso', 'privacy', 'capacity', 'bulk', 'import', 'experience', 'web-studio', 'studio-agents', 'intelligence', 'signal-dna', 'patterns', 'dab', 'digital-twin', 'observatory', 'codec-test', 'source-quality', 'studio-network', 'master-me', 'content-processing', 'processing-compare', 'voice-tracks', 'auto-schedule', 'ad-insertion', 'settlements', 'sealed-archive', 'autoscaling', 'telephony', 'environments', 'dj-recordings', 'playlist-groups', 'podcast-upload', 'studio-library', 'song-transitions', 'library-check', 'song-artwork']
const LATER: string[] = []

const VERSION = readFileSync(new URL('../../../VERSION', import.meta.url), 'utf8').trim(), builtAt = statSync(new URL('../../../VERSION', import.meta.url)).mtime.toISOString()
const newer = (a: string, b: string) => { const [x, y] = [a, b].map(v => v.split('.').map(n => parseInt(n, 10) || 0)); for (let i = 0; i < 3; i++) if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) > (y![i] ?? 0); return false }

const tickets = new Map<string, { actor: Actor; until: number }>()

export default async function (app: App) {
  app.get('/system/features', { config: { perm: 'any' } }, async () => ({ features: { ...Object.fromEntries(LATER.map(f => [f, false])), ...Object.fromEntries(LIVE.map(f => [f, true])) } }))
  // The oldest interface that still works with this server, and the version of the contract.
  app.get('/system/version', { config: { perm: 'any' } }, async () => ({ server: VERSION, api: '2.6', minUi: '1.0.0', builtAt }))
  app.get('/system/update', SYS, async () => {
    const s = await readFile(`${env.stateDir}/update.json`, 'utf8').then(JSON.parse, () => null), latest = s?.latest ?? null
    return { current: VERSION, latest, available: latest !== null && newer(latest, VERSION), checkedAt: s?.checkedAt ?? null, notes: s?.notes ?? null, state: s?.state ?? 'idle', startedAt: s?.startedAt ?? null, finishedAt: s?.finishedAt ?? null, error: s?.error ?? null, affectsBroadcast: s?.affectsBroadcast ?? null, command: `cd ${s?.folder ?? 'orca'} && sudo ./update.sh` }
  })
  app.get('/health', { config: { perm: 'public' } }, async () => { await one('select 1'); return { ok: true } })

  // ---- files served by Icecast ---------------------------------------------------------------
  app.get('/files', { ...SYS, schema: { querystring: z.object({ kind: z.enum(['intro', 'fallback', 'recording']).optional() }) } }, async req => (await q('select * from media_files where station_id is null and ($1::text is null or kind=$1) order by name', [req.query.kind ?? null])).map(mediaView))
  app.post('/files', SYS, async (req, rep) => {
    const f = await req.file()
    if (!f) throw invalid('file', 'required', 'Choose a file')
    const k = f.fields.kind as { value?: unknown } | undefined, kind = z.enum(['intro', 'fallback']).catch('fallback').parse(k?.value ?? (req.query as Row).kind)
    const m = await storeMedia(f, kind, null)
    await touchAll()
    await audit(req, 'file-upload', m.name)
    rep.code(201)
    return mediaView(m)
  })
  const fileOf = async (id: string) => { const m = await one('select * from media_files where id=$1 and station_id is null', [id]); if (!m) throw notFound(); return m }
  app.get('/files/:id/download', { ...SYS, schema: { params: Id } }, async (req, rep) => {
    const m = await fileOf(req.params.id)
    rep.type(m.content_type).header('Content-Length', m.size_bytes).header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(m.name)}`)
    return rep.send(createReadStream(mediaPath(m.id)))
  })
  app.delete('/files/:id', { ...SYS, schema: { params: Id } }, async (req, rep) => {
    const m = await fileOf(req.params.id), used = (await q('select name, draft, active from instances')).find(i => JSON.stringify([i.draft, i.active]).includes(`/files/${m.id}`))
    if (used) throw conflict('id', `The file is used in the configuration of ${used.name}`)
    await q('delete from media_files where id=$1', [m.id])
    await rm(mediaPath(m.id), { force: true })
    await touchAll()
    await audit(req, 'file-delete', m.name)
    rep.code(204)
  })

  // ---- certificates --------------------------------------------------------------------------
  const cert = (c: Row) => ({ id: c.id, name: c.name, ...c.info })
  app.get('/certificates', SYS, async () => (await q('select * from certificates order by name')).map(cert))
  app.post('/certificates', { ...SYS, schema: { body: z.object({ name: z.string().min(1).max(100), certificatePem: z.string().max(100_000), privateKeyPem: z.string().max(20_000) }) } }, async (req, rep) => {
    const b = req.body
    let x
    try { x = new X509Certificate(b.certificatePem) } catch { throw invalid('certificatePem', 'invalid', 'This is not a PEM certificate') }
    let key
    try { key = createPrivateKey(b.privateKeyPem) } catch { throw invalid('privateKeyPem', 'invalid', 'This is not an unencrypted PEM key') }
    if (!x.checkPrivateKey(key)) throw invalid('privateKeyPem', 'mismatch', 'The key does not belong to the certificate')
    const info = { subject: x.subject, issuer: x.issuer, notAfter: new Date(x.validTo).toISOString(), domains: (x.subjectAltName ?? '').split(', ').filter(s => s.startsWith('DNS:')).map(s => s.slice(4)) }
    const c = await one('insert into certificates(name,cert_pem,key_enc,info) values ($1,$2,$3,$4) returning *', [b.name, b.certificatePem.trim() + '\n', encrypt(b.privateKeyPem.trim() + '\n'), JSON.stringify(info)])
    await audit(req, 'certificate-upload', b.name)
    rep.code(201)
    return cert(c!)
  })
  app.delete('/certificates/:id', { ...SYS, schema: { params: Id } }, async (req, rep) => {
    if ((await q('select draft, active from instances')).some(i => JSON.stringify(i).includes(req.params.id))) throw conflict('id', 'The certificate is in use')
    const c = await one('delete from certificates where id=$1 returning name', [req.params.id])
    if (!c) throw notFound()
    await audit(req, 'certificate-delete', c.name)
    rep.code(204)
  })

  // ---- listener lists (htpasswd) ---------------------------------------------------------------
  const listOf = async (id: string) => { const l = await one('select * from user_lists where id=$1', [id]); if (!l) throw notFound(); return l }
  app.get('/user-lists', SYS, async () => {
    const inst = await q('select active from instances')
    return (await q('select l.*, (select count(*) from user_list_users u where u.list_id=l.id) n from user_lists l order by name')).map(l => ({ id: l.id, name: l.name, userCount: l.n, usedByMounts: inst.flatMap(i => (i.active as IcecastConfig).mounts.filter(m => m.roles.some(r => r.options.userListId === l.id)).map(m => m.mountName)) }))
  })
  app.post('/user-lists', { ...SYS, schema: { body: z.object({ name: z.string().trim().min(1).max(100) }) } }, async (req, rep) => {
    const l = await one('insert into user_lists(name) values ($1) on conflict do nothing returning *', [req.body.name])
    if (!l) throw conflict('name', 'The name is already used')
    rep.code(201)
    return { id: l.id, name: l.name, userCount: 0, usedByMounts: [] }
  })
  app.delete('/user-lists/:id', { ...SYS, schema: { params: Id } }, async (req, rep) => {
    const l = await listOf(req.params.id)
    if ((await q('select draft, active from instances')).some(i => JSON.stringify(i).includes(l.id))) throw conflict('id', 'The list is in use')
    await q('delete from user_lists where id=$1', [l.id])
    await audit(req, 'user-list-delete', l.name)
    rep.code(204)
  })
  app.get('/user-lists/:id/users', { ...SYS, schema: { params: Id } }, async req => q('select username from user_list_users where list_id=$1 order by username', [(await listOf(req.params.id)).id]))
  app.post('/user-lists/:id/users', { ...SYS, schema: { params: Id, body: z.object({ username: z.string().regex(/^[^\s:]{1,100}$/), password: z.string().min(1).max(200) }) } }, async (req, rep) => {
    const l = await listOf(req.params.id)
    await q('insert into user_list_users values ($1,$2,$3) on conflict (list_id,username) do update set password_enc=excluded.password_enc', [l.id, req.body.username, encrypt(req.body.password)])
    await touchAll()
    await audit(req, 'user-list-user', `${l.name}: ${req.body.username}`)
    rep.code(201)
    return { username: req.body.username }
  })
  app.delete('/user-lists/:id/users/:username', { ...SYS, schema: { params: Id.extend({ username: z.string() }) } }, async (req, rep) => {
    if (!await one('delete from user_list_users where list_id=$1 and username=$2 returning username', [req.params.id, req.params.username])) throw notFound()
    await touchAll()
    rep.code(204)
  })

  // ---- domains ---------------------------------------------------------------------------------
  const domain = (d: Row) => ({ id: d.id, host: d.host, stationId: d.station_id, dnsOk: d.dns_ok, certificateStatus: d.status, notAfter: d.not_after })
  const addresses = async (h: string) => (await Promise.allSettled([resolve4(h), resolve6(h)])).flatMap(r => r.status === 'fulfilled' ? r.value : [])
  const verify = async (d: Row) => {
    const n = await one('select n.public_host from nodes n left join stations s on s.node_id=n.id where ($1::uuid is null or s.id=$1) and n.public_host is not null order by n.created_at limit 1', [d.station_id])
    const a = await addresses(d.host), b: string[] = n ? await addresses(n.public_host) : []
    const ok = a.length > 0 && a.some(x => b.includes(x))
    let status = 'pending', notAfter: string | null = null
    if (ok) try {
      // The first HTTPS request makes the web server obtain the certificate.
      const tls = await import('node:tls')
      notAfter = await new Promise<string>((res, rej) => { const s = tls.connect({ host: d.host, port: 443, servername: d.host, timeout: 15_000 }, () => { const c = s.getPeerCertificate(); s.destroy(); res(new Date(c.valid_to).toISOString()) }); s.on('error', rej); s.on('timeout', () => { s.destroy(); rej(new Error('timeout')) }) })
      status = 'active'
    } catch { status = 'failed' }
    return (await one('update domains set dns_ok=$2,status=$3,not_after=$4 where id=$1 returning *', [d.id, ok, status, notAfter]))!
  }
  app.get('/domains', SYS, async () => (await q('select * from domains order by host')).map(domain))
  app.post('/domains', { ...SYS, schema: { body: z.object({ host: z.string().toLowerCase().regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/), stationId: z.uuid().nullable().default(null) }) } }, async (req, rep) => {
    const d = await one('insert into domains(host,station_id) values ($1,$2) on conflict do nothing returning *', [req.body.host, req.body.stationId])
    if (!d) throw conflict('host', 'The domain is already used')
    await audit(req, 'domain-create', d.host)
    rep.code(201)
    return domain(d)
  })
  app.post('/domains/:id/verify', { ...SYS, schema: { params: Id } }, async req => { const d = await one('select * from domains where id=$1', [req.params.id]); if (!d) throw notFound(); return domain(await verify(d)) })
  app.delete('/domains/:id', { ...SYS, schema: { params: Id } }, async (req, rep) => { const d = await one('delete from domains where id=$1 returning host', [req.params.id]); if (!d) throw notFound(); await audit(req, 'domain-delete', d.host); rep.code(204) })
  // Asked by Caddy before it requests a certificate, so nobody can point a foreign domain here.
  app.get('/domain-allowed', { config: { perm: 'public' }, schema: { hide: true, querystring: z.object({ domain: z.string() }) } }, async (req, rep) => {
    if (!await one('select 1 from domains where host=$1 union select 1 from nodes where public_host=$1', [req.query.domain.toLowerCase()])) throw notFound()
    rep.code(204)
  })

  // ---- backups -----------------------------------------------------------------------------------
  const backup = (b: Row) => ({ id: b.id, createdAt: b.created_at, sizeBytes: b.size_bytes, kind: b.kind, encrypted: true })
  app.get('/backups', SYS, async () => (await q('select * from backups order by created_at desc')).map(backup))
  app.post('/backups', SYS, async (req, rep) => { const b = await createBackup('manual'); await audit(req, 'backup-create', b.id); rep.code(201); return backup(b) })
  app.post('/backups/upload', SYS, async (req, rep) => {
    const f = await req.file()
    if (!f) throw invalid('file', 'required', 'Choose a file')
    const b = await addBackup((await f.toBuffer()).toString('utf8').trim())
    await audit(req, 'backup-upload', b.id)
    rep.code(201)
    return backup(b)
  })
  app.get('/backups/schedule', SYS, async () => (await one("select value from settings where key='backup'"))?.value ?? { enabled: true, time: '03:30', keep: 14 })
  app.put('/backups/schedule', { ...SYS, schema: { body: z.object({ enabled: z.boolean(), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), keep: z.number().int().min(1).max(365) }) } }, async req => { await q("insert into settings values ('backup',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify(req.body)]); return req.body })
  const backupOf = async (id: string) => { const b = await one('select * from backups where id=$1', [id]); if (!b) throw notFound(); return b }
  app.get('/backups/:id/download', { ...SYS, schema: { params: Id } }, async (req, rep) => { const b = await backupOf(req.params.id); await audit(req, 'backup-download', b.id); rep.type('application/octet-stream').header('Content-Disposition', `attachment; filename="orca-${b.created_at.toISOString().slice(0, 10)}.orca"`); return rep.send(createReadStream(backupFile(b.id))) })
  app.post('/backups/:id/restore', { ...SYS, schema: { params: Id, body: z.object({ confirm: z.literal(true) }) } }, async (req, rep) => {
    const b = await backupOf(req.params.id)
    await createBackup('manual')   // the state before the restore can be brought back
    await restoreBackup(await readFile(backupFile(b.id), 'utf8'))
    await audit(req, 'backup-restore', b.id)
    rep.code(202)
    return { jobId: (await one("insert into commands(kind,args,status,finished_at) values ('job','{}','done',now()) returning id"))!.id }
  })
  app.delete('/backups/:id', { ...SYS, schema: { params: Id } }, async (req, rep) => { if (!await deleteBackup(req.params.id)) throw notFound(); await audit(req, 'backup-delete', req.params.id); rep.code(204) })

  // ---- live events ---------------------------------------------------------------------------------
  app.post('/stream/ticket', { config: { perm: 'any' } }, async req => {
    for (const [k, t] of tickets) if (t.until < Date.now()) tickets.delete(k)
    const ticket = newToken('')
    tickets.set(ticket, { actor: req.actor, until: Date.now() + 30_000 })
    return { ticket }
  })
  app.get('/stream', { config: { perm: 'public' }, schema: { querystring: z.object({ ticket: z.string(), levels: z.string().max(8000).optional() }) } }, async (req, rep) => {
    const t = tickets.get(req.query.ticket)
    tickets.delete(req.query.ticket)
    if (!t || t.until < Date.now()) throw new ApiError(401, 'unauthenticated', 'The ticket has expired')
    let a = t.actor
    rep.hijack()
    const origin = req.headers.origin, res = rep.raw
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', ...(origin && corsAllowed(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}) })
    const send = (event: string, data: unknown) => { if (res.writableLength < 1 << 20) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }
    const mine = (id: string | null) => !a.stationIds || (id !== null && a.stationIds.has(id))
    const admin = a.role === 'admin', staff = isStaff(a) && a.permissions.has('system:read')
    const on: [string, (d: any) => void][] = [
      ['track', d => mine(d.stationId) && send('track', d)], ['activity', d => mine(d.stationId) && send('activity', d)], ['source-switch', d => mine(d.stationId) && send('source-switch', d)], ['config', d => admin && send('config', d)],
    ]
    // Level meters: ?levels=* or a list of stations. Two measurements a second and station; the UI fades between them.
    const wanted = req.query.levels ? new Set(req.query.levels.split(',')) : null, sees = a.permissions.has('monitoring:read')
    if (wanted && sees) {
      const show = (id: string) => (wanted.has('*') || wanted.has(id)) && mine(id)
      on.push(['levels', (l: LevelFrame[]) => { const x = l.filter(f => show(f.stationId)); if (x.length) send('levels', x) }])
      const all = (await q('select id from stations where active')).map(s => s.id as string), f = () => (wanted.has('*') ? all : [...wanted]).filter(mine)
      watchers.add(f)
      res.on('close', () => watchers.delete(f))
    }
    if (a.permissions.has('incidents:read')) on.push(['incident-changed', (id: string) => void (async () => {
      const i = await one('select * from incidents where id=$1', [id])
      if (!i || (a.stationIds && (i.station_id ? !a.stationIds.has(i.station_id) : !await one('select 1 from stations where node_id=$1 and id=any($2)', [i.node_id, [...a.stationIds]])))) return
      send('incident', await incidentView(i, langOf({ actor: a, query: {} } as never), a.stationIds))
    })().catch(e => req.log.warn({ err: e }, 'stream'))])
    for (const [e, f] of on) bus.on(e, f)
    const tick = async (n: number) => {
      const inst = await q('select * from instances order by created_at, id')
      if (staff) for (const i of inst) send('server', { instanceId: i.id, ...await serverStatus(i) })
      send('mounts', (await Promise.all(inst.map(i => liveMounts(i, a.stationIds)))).flat())
      if (staff && n % 2 === 0) send('nodes', await allNodes())
    }
    let n = 0, busy = false
    const timer = setInterval(async () => {
      if (busy) return
      busy = true
      try {
        // Sign-out, deactivation and changed station assignment take effect on open connections too.
        if (++n % 6 === 0 && a.kind === 'user') {
          const u = await one('select u.* from users u join sessions s on s.user_id=u.id where s.token_hash=$1 and u.active and s.expires_at>now()', [a.tokenHash])
          if (!u) { res.end(); return }
          a = await userActor(u, a.tokenHash)
        }
        await tick(n)
      } catch (e) { req.log.warn({ err: e }, 'stream') } finally { busy = false }
    }, 5000)
    res.on('close', () => { clearInterval(timer); for (const [e, f] of on) bus.off(e, f) })
    await tick(0)
  })
}
let corsAllowed: (origin: string) => boolean = () => false
export const originAllowed = (origin: string) => corsAllowed(origin)
export const setCors = (f: typeof corsAllowed) => { corsAllowed = f }
