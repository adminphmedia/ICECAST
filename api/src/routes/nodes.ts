import { type App, z, Id, Paging, page } from '../http.ts'
import { q, one, tx, type Row } from '../db.ts'
import { audit } from '../auth.ts'
import { newToken, sha256 } from '../crypto.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { env } from '../env.ts'
import { command, instanceReport, live, nodeOnline, nodeReport, waitCommand, type LiveListenerRaw } from '../live.ts'
import { defaultConfig, importXml, IcecastConfig, mask, sections, unmask, validateConfig, type SectionName } from '../icecast.ts'
import { fullConfig, render, touchNode } from '../compile.ts'
import { bus } from '../live.ts'
import { liveMounts, serverStatus, toListener } from '../views.ts'

export async function nodeStatus(n: Row) {
  const r = nodeReport(n.id), h = r?.host
  return {
    id: n.id, name: n.name, location: n.location, publicHost: n.public_host, online: nodeOnline(n.id), lastSeenAt: n.last_seen_at, agentVersion: n.agent_version, maintenance: n.maintenance, maxBandwidthBps: n.max_bandwidth_bps,
    netOutBps: h?.netOutBps ?? 0, netInBps: h?.netInBps ?? 0, netErrors: h?.netErrors ?? 0, cpuPercent: h?.cpuPercent ?? 0, loadAverage: h?.loadAverage ?? 0, memoryUsedBytes: h?.memoryUsedBytes ?? 0, memoryTotalBytes: h?.memoryTotalBytes ?? 0,
    diskUsedBytes: h?.diskUsedBytes ?? 0, diskTotalBytes: h?.diskTotalBytes ?? 0, openFiles: h?.openFiles ?? 0, connections: h?.connections ?? 0, desiredRevision: n.desired_revision, appliedRevision: n.applied_revision, applyError: n.apply_error,
  }
}
export const allNodes = async () => Promise.all((await q('select * from nodes order by created_at, id')).map(nodeStatus))

export async function instanceOf(id: string): Promise<Row> {
  const i = await one('select * from instances where id=$1', [id])
  if (!i) throw notFound()
  return i
}
/** Runs a command on the node and waits for its answer. */
export async function run(nodeId: string, kind: string, args: object, ms = 12_000): Promise<any> {
  if (!nodeOnline(nodeId)) throw new ApiError(502, 'node_offline', 'The server is not responding')
  const r = await waitCommand(await command(nodeId, kind, args), ms)
  if (r?.status === 'failed') throw new ApiError(502, 'icecast_error', r.error)
  if (r?.status !== 'done') throw new ApiError(502, 'icecast_unavailable', 'The server did not answer in time')
  return r.result
}
/** Waits until the node has applied the revision, so the caller can report the real outcome. */
export async function waitApplied(nodeId: string, revision: number, ms = 45_000): Promise<Row> {
  const until = Date.now() + ms
  for (;;) {
    const n = (await one('select * from nodes where id=$1', [nodeId]))!
    if (n.applied_revision >= revision || Date.now() > until || !nodeOnline(nodeId)) return n
    await new Promise<void>(r => { const t = setTimeout(done, 1000); function done() { clearTimeout(t); bus.off(`applied:${nodeId}`, done); r() } bus.on(`applied:${nodeId}`, done) })
  }
}

const Mnt = Id.extend({ mount: z.string().min(1).max(300) })
const Section = Id.extend({ section: z.enum(Object.keys(sections) as [SectionName, ...SectionName[]]) })
const Confirm = z.object({ confirm: z.literal(true) })

export default async function (app: App) {
  const R = { config: { perm: 'instances:read' as const } }, W = { config: { perm: 'instances:write' as const } }, C = { config: { perm: 'instances:control' as const } }

  app.get('/nodes', { config: { perm: 'system:read' } }, allNodes)
  app.post('/nodes', { config: { perm: 'system:write' }, schema: { body: z.object({ name: z.string().min(1).max(100), location: z.string().max(200).default(''), publicHost: z.string().max(253).nullable().default(null) }) } }, async (req, rep) => {
    const code = newToken('orca_e_')
    const n = await one("insert into nodes(name,location,public_host,enroll_hash,enroll_expires_at) values ($1,$2,$3,$4,now()+interval '1 hour') returning *", [req.body.name, req.body.location, req.body.publicHost, sha256(code)])
    await audit(req, 'node-create', req.body.name)
    rep.code(201)
    return { node: await nodeStatus(n!), enrollCommand: `./install-node.sh '${env.publicUrl}' '${code}' '${/^[A-Za-z0-9.-]+$/.test(req.body.publicHost ?? '') ? req.body.publicHost : ''}'` }
  })
  app.put('/nodes/:id', { config: { perm: 'system:write' }, schema: { params: Id, body: z.object({ name: z.string().min(1).max(100), location: z.string().max(200), publicHost: z.string().max(253).nullable(), maxBandwidthBps: z.number().int().positive().nullable(), maintenance: z.boolean() }).partial() } }, async req => {
    const b = req.body, has = (k: string) => k in b
    const n = await one(`update nodes set name=coalesce($2,name), location=coalesce($3,location), public_host=case when $4 then $5 else public_host end, max_bandwidth_bps=case when $6 then $7 else max_bandwidth_bps end, maintenance=coalesce($8,maintenance) where id=$1 returning *`,
      [req.params.id, b.name ?? null, b.location ?? null, has('publicHost'), b.publicHost ?? null, has('maxBandwidthBps'), b.maxBandwidthBps ?? null, b.maintenance ?? null])
    if (!n) throw notFound()
    await audit(req, 'node-update', n.name, b)
    return nodeStatus(n)
  })
  app.delete('/nodes/:id', { config: { perm: 'system:write' }, schema: { params: Id } }, async (req, rep) => {
    const n = await one('delete from nodes where id=$1 returning name', [req.params.id])
    if (!n) throw notFound()
    live.delete(req.params.id)
    await audit(req, 'node-delete', n.name)
    rep.code(204)
  })
  app.get('/nodes/:id/services', { config: { perm: 'system:read' }, schema: { params: Id } }, async req => nodeReport(req.params.id)?.services ?? [])
  app.post('/nodes/:id/services/:name/:action', { config: { perm: 'instances:control' }, schema: { params: Id.extend({ name: z.string().max(200), action: z.enum(['start', 'stop', 'restart']) }), body: Confirm } }, async (req, rep) => {
    const { id, name, action } = req.params
    if (!nodeReport(id)?.services.some(s => s.name === name)) throw notFound()
    await audit(req, `service-${action}`, name)
    rep.code(202)
    return { commandId: await command(id, 'service', { name, action }) }
  })
  app.get('/commands/:id', { config: { perm: 'instances:read' }, schema: { params: Id } }, async req => {
    const c = await one('select * from commands where id=$1', [req.params.id])
    if (!c) throw notFound()
    return { id: c.id, status: c.status, error: c.error, createdAt: c.created_at, finishedAt: c.finished_at }
  })

  // ---- instances ---------------------------------------------------------------------------
  const view = async (i: Row) => ({ id: i.id, nodeId: i.node_id, name: i.name, engine: i.engine, role: i.role, status: await serverStatus(i) })
  app.get('/instances', R, async () => Promise.all((await q('select * from instances order by created_at, id')).map(view)))
  app.get('/instances/:id', { ...R, schema: { params: Id } }, async req => view(await instanceOf(req.params.id)))
  app.get('/instances/:id/status', { ...R, schema: { params: Id } }, async req => serverStatus(await instanceOf(req.params.id)))
  const InstanceBody = z.object({ name: z.string().min(1).max(100), engine: z.enum(['icecast', 'icecast-kh']).default('icecast'), role: z.enum(['origin', 'edge']).default('origin') })
  app.post('/instances', { ...W, schema: { body: InstanceBody.extend({ nodeId: z.uuid(), port: z.number().int().min(1).max(65535).optional() }) } }, async (req, rep) => {
    const b = req.body, n = await one('select * from nodes where id=$1', [b.nodeId])
    if (!n) throw invalid('nodeId', 'not_found', 'Unknown server')
    const used = new Set((await q('select active, draft from instances where node_id=$1', [b.nodeId])).flatMap(i => [...i.active.listenSockets, ...i.draft.listenSockets].map((s: { port: number }) => s.port)))
    let port = b.port ?? 8000
    while (!b.port && used.has(port)) port += 10
    if (used.has(port)) throw conflict('port', 'The port is already used')
    const cfg = JSON.stringify(defaultConfig(n.public_host ?? 'localhost', port))
    const i = await one('insert into instances(node_id,name,engine,role,draft,active) values ($1,$2,$3,$4,$5,$5) returning *', [b.nodeId, b.name, b.engine, b.role, cfg])
    await q('insert into instance_revisions(instance_id,revision,config,note,created_by) values ($1,1,$2,null,$3)', [i!.id, cfg, req.actor.username])
    await touchNode(b.nodeId)
    await audit(req, 'instance-create', b.name)
    rep.code(201)
    return view(i!)
  })
  app.put('/instances/:id', { ...W, schema: { params: Id, body: InstanceBody.partial() } }, async req => {
    const i = await one('update instances set name=coalesce($2,name), engine=coalesce($3,engine), role=coalesce($4,role) where id=$1 returning *', [req.params.id, req.body.name ?? null, req.body.engine ?? null, req.body.role ?? null])
    if (!i) throw notFound()
    await touchNode(i.node_id)
    await audit(req, 'instance-update', i.name, req.body)
    return view(i)
  })
  app.delete('/instances/:id', { ...W, schema: { params: Id } }, async (req, rep) => {
    const i = await one('delete from instances where id=$1 returning *', [req.params.id])
    if (!i) throw notFound()
    await touchNode(i.node_id)
    await audit(req, 'instance-delete', i.name)
    rep.code(204)
  })
  app.post('/instances/:id/reload', { ...C, schema: { params: Id } }, async (req, rep) => {
    const i = await instanceOf(req.params.id)
    await audit(req, 'instance-reload', i.name)
    rep.code(202)
    return { commandId: await command(i.node_id, 'instance.reload', { instanceId: i.id }) }
  })
  app.post('/instances/:id/restart', { ...C, schema: { params: Id, body: Confirm } }, async (req, rep) => {
    const i = await instanceOf(req.params.id)
    await audit(req, 'instance-restart', i.name)
    rep.code(202)
    return { commandId: await command(i.node_id, 'service', { name: `icecast:${i.name}`, action: 'restart', id: i.id }) }
  })

  // ---- live control of mounts --------------------------------------------------------------
  app.get('/instances/:id/mounts', { ...R, schema: { params: Id } }, async req => liveMounts(await instanceOf(req.params.id)))
  app.get('/instances/:id/mounts/:mount', { ...R, schema: { params: Mnt } }, async req => {
    const m = (await liveMounts(await instanceOf(req.params.id))).find(m => m.mountName === req.params.mount)
    if (!m) throw notFound()
    return m
  })
  const mountCmd = async (id: string, mount: string, kind: string, args: object = {}) => {
    const i = await instanceOf(id)
    if (!instanceReport(id)?.mounts.some(m => m.mountName === mount && m.online)) throw new ApiError(409, 'source_offline', 'The mount is not on air')
    return run(i.node_id, `mount.${kind}`, { instanceId: id, mount, ...args })
  }
  app.get('/instances/:id/mounts/:mount/listeners', { ...R, schema: { params: Mnt } }, async req => {
    if (!instanceReport(req.params.id)?.mounts.some(m => m.mountName === req.params.mount && m.online)) return []
    return ((await mountCmd(req.params.id, req.params.mount, 'listeners')) as LiveListenerRaw[]).map(l => toListener(l, req.actor.role !== 'admin'))
  })
  const act = (path: string, method: 'post' | 'delete', kind: string, body: z.ZodType | undefined, params: z.ZodObject = Mnt) =>
    app.route({ method: method.toUpperCase() as 'POST', url: `/instances/:id/mounts/:mount/${path}`, ...C, schema: { params, ...(body ? { body } : {}) }, handler: async (req, rep) => {
      const p = req.params as Record<string, string>
      await mountCmd(p.id!, p.mount!, kind, { ...(req.body as object ?? {}), ...(p.listenerId ? { listenerId: p.listenerId } : {}) })
      await audit(req, `mount-${kind}`, p.mount!, (req.body as object) ?? {})
      rep.code(204)
    } })
  const Dest = z.string().startsWith('/').max(300)
  act('listeners/:listenerId', 'delete', 'kill-listener', undefined, Mnt.extend({ listenerId: z.string().regex(/^\d+$/) }))
  act('move-listeners', 'post', 'move', z.object({ destination: Dest, listenerId: z.string().regex(/^\d+$/).optional() }))
  act('metadata', 'post', 'metadata', z.object({ title: z.string().max(500), artist: z.string().max(300).optional(), url: z.string().max(500).optional() }))
  act('fallback', 'post', 'fallback', z.object({ fallbackMount: Dest }))
  act('source', 'delete', 'kill-source', undefined)
  act('dump', 'delete', 'dump-stop', undefined)

  // ---- configuration -----------------------------------------------------------------------
  const cfgInfo = (i: Row) => ({ draftRevision: i.draft_revision, activeRevision: i.active_revision, hasPendingChanges: JSON.stringify(i.draft) !== JSON.stringify(i.active) })
  const announce = (i: Row) => bus.emit('config', { instanceId: i.id, ...cfgInfo(i) })
  const saveDraft = async (id: string, change: (c: IcecastConfig) => IcecastConfig): Promise<Row> => {
    const i = await tx(async c => {
      const cur = (await c.query('select * from instances where id=$1 for update', [id])).rows[0]
      if (!cur) throw notFound()
      const next = change(cur.draft)
      // Station mounts are generated, never stored in the hand-written part.
      next.mounts = next.mounts.filter(m => !m.managed)
      return (await c.query('update instances set draft=$2, draft_revision=draft_revision+1 where id=$1 returning *', [id, JSON.stringify(next)])).rows[0]
    })
    announce(i)
    return i
  }
  const shown = async (i: Row, which: 'draft' | 'active') => (await fullConfig(i, i[which])).config
  /** What the administrator sees: station mounts included, internal sockets left out. */
  const visible = async (i: Row): Promise<IcecastConfig> => {
    const c = await shown(i, 'draft')
    return mask({ ...i.draft, mounts: c.mounts })
  }
  app.get('/instances/:id/config', { ...W, schema: { params: Id } }, async req => { const i = await instanceOf(req.params.id); return { draft: await visible(i), ...cfgInfo(i) } })
  app.get('/instances/:id/config/system', { ...R, schema: { params: Id } }, async req => {
    const i = await instanceOf(req.params.id), d = `/data/instances/${i.id}`
    return { baseDir: d, logDir: `${d}/log`, webRoot: '/data/web', adminRoot: '/usr/share/icecast2/admin', pidFile: null, chroot: false, user: 'orca', group: 'orca' }
  })
  app.get('/instances/:id/config/:section', { ...W, schema: { params: Section } }, async req => (await visible(await instanceOf(req.params.id)))[req.params.section])
  app.put('/instances/:id/config/:section', { ...W, schema: { params: Section, body: z.any() } }, async (req, rep) => {
    const { id, section } = req.params
    const parsed = (sections[section] as z.ZodType).safeParse(req.body)
    if (!parsed.success) throw new ApiError(400, 'validation_failed', 'Check the marked fields', parsed.error.issues.map(e => ({ path: [section, ...e.path].join('.'), code: e.code, message: e.message })))
    const i = await saveDraft(id, c => ({ ...c, [section]: unmask(parsed.data, c[section]) }))
    await audit(req, 'config-edit', `${i.name}: ${section}`)
    rep.header('X-Draft-Revision', i.draft_revision)
    return (await visible(i))[section]
  })
  app.post('/instances/:id/config/validate', { ...W, schema: { params: Id } }, async req => {
    const r = await check(await instanceOf(req.params.id))
    return { valid: !r.errors.length, ...r }
  })
  const check = async (i: Row) => {
    const r = validateConfig(await shown(i, 'draft'))
    const others = await q('select name, active from instances where node_id=$1 and id<>$2', [i.node_id, i.id])
    ;(i.draft as IcecastConfig).listenSockets.forEach((s, n) => {
      const o = others.find(o => (o.active as IcecastConfig).listenSockets.some(x => x.port === s.port && x.type === 'normal'))
      if (o && s.type === 'normal') r.errors.push({ path: `listenSockets.${n}.port`, code: 'port_in_use', message: `Port ${s.port} is used by ${o.name}` })
    })
    return r
  }
  app.get('/instances/:id/config/diff', { ...W, schema: { params: Id } }, async req => {
    const i = await instanceOf(req.params.id)
    const [a, b] = [await shown(i, 'active'), await shown(i, 'draft')], hide = async (c: IcecastConfig) => hideXml(await render(i, c), false)
    const xmlActive = await hide(i.active), xmlDraft = await hide(i.draft)
    return { xmlActive, xmlDraft, unified: unified(xmlActive, xmlDraft), changes: changes(a, b), requiresRestart: false, restartReasons: [] }
  })
  app.post('/instances/:id/config/apply', { ...W, schema: { params: Id, body: z.object({ draftRevision: z.number().int(), note: z.string().max(500).nullish(), allowRestart: z.boolean().optional() }) } }, async req => {
    const i = await instanceOf(req.params.id), b = req.body
    if (i.draft_revision !== b.draftRevision) throw new ApiError(409, 'draft_changed', 'Someone has changed the draft in the meantime')
    const r = await check(i)
    if (r.errors.length) throw new ApiError(400, 'validation_failed', 'The configuration has errors', r.errors)
    await tx(async c => {
      const u = await c.query('update instances set active=draft, active_revision=draft_revision where id=$1 and draft_revision=$2 returning *', [i.id, b.draftRevision])
      if (!u.rowCount) throw new ApiError(409, 'draft_changed', 'Someone has changed the draft in the meantime')
      await c.query('insert into instance_revisions(instance_id,revision,config,note,created_by) values ($1,$2,$3,$4,$5) on conflict (instance_id,revision) do update set note=excluded.note', [i.id, b.draftRevision, JSON.stringify(i.draft), b.note ?? null, req.actor.username])
    })
    const n = await waitApplied(i.node_id, await touchNode(i.node_id))
    if (n.apply_error) {
      // The agent kept the old configuration running. Go back here as well, the draft stays for fixing.
      await q('update instances set active=$2, active_revision=$3 where id=$1', [i.id, JSON.stringify(i.active), i.active_revision])
      await q('delete from instance_revisions where instance_id=$1 and revision=$2 and revision<>$3', [i.id, b.draftRevision, i.active_revision])
      await touchNode(i.node_id)
      await audit(req, 'config-apply-failed', i.name, { error: n.apply_error })
      throw new ApiError(502, 'icecast_error', n.apply_error)
    }
    announce((await one('select * from instances where id=$1', [i.id]))!)
    await audit(req, 'config-apply', i.name, { revision: b.draftRevision, note: b.note })
    return { revision: b.draftRevision, reloaded: nodeOnline(i.node_id) && n.applied_revision >= n.desired_revision, restarted: false }
  })
  app.post('/instances/:id/config/discard', { ...W, schema: { params: Id } }, async (req, rep) => {
    const i = await one('update instances set draft=active, draft_revision=draft_revision+1 where id=$1 returning *', [req.params.id])
    if (!i) throw notFound()
    announce(i)
    await audit(req, 'config-discard', i.name)
    rep.code(204)
  })
  app.get('/instances/:id/config/xml', { ...W, schema: { params: Id, querystring: z.object({ which: z.enum(['draft', 'active']).default('draft'), secrets: z.enum(['0', '1']).default('0') }) } }, async (req, rep) => {
    const i = await instanceOf(req.params.id)
    if (req.query.secrets === '1') await audit(req, 'config-export-secrets', i.name)
    rep.type('text/xml; charset=utf-8')
    return hideXml(await render(i, i[req.query.which]), req.query.secrets === '1')
  })
  app.put('/instances/:id/config/xml', { ...W, bodyLimit: 2 << 20, schema: { params: Id } }, async (req, rep) => {
    if (typeof req.body !== 'string') throw new ApiError(400, 'bad_request', 'Send the file as text/xml')
    let ignored: string[] = []
    const i = await saveDraft(req.params.id, c => {
      let r
      try { r = importXml(req.body as string, c) } catch (e) {
        if (e instanceof z.ZodError) throw new ApiError(400, 'validation_failed', 'The file has invalid values', e.issues.map(x => ({ path: x.path.join('.'), code: x.code, message: x.message })))
        throw invalid('xml', 'invalid_xml', (e as Error).message)
      }
      ignored = r.ignored
      r.config.listenSockets = r.config.listenSockets.filter(s => s.id !== 'orca-proxy').map(s => ({ ...s, trustedProxies: s.trustedProxies.filter(p => p !== 'orca-proxy') }))
      return unmask(r.config, c)
    })
    const names = new Set((await q("select mount_name from outputs where instance_id=$1 union select data->>'mountName' from sources", [i.id])).map(r => r.mount_name))
    const j = await saveDraft(i.id, c => ({ ...c, mounts: c.mounts.filter(m => !names.has(m.mountName)), relays: c.relays.filter(r => !names.has(r.localMount)) }))
    await audit(req, 'config-import', i.name)
    rep.header('X-Draft-Revision', j.draft_revision)
    return { draft: await visible(j), ...cfgInfo(j), ignored }
  })
  app.get('/instances/:id/config/revisions', { ...W, schema: { params: Id, querystring: Paging } }, async req => {
    const i = await instanceOf(req.params.id)
    return page(req.query, 'instance_revisions where instance_id=$1', 'revision desc', [i.id], r => ({ revision: r.revision, createdAt: r.created_at, createdBy: r.created_by, note: r.note, active: r.revision === i.active_revision }))
  })
  const Rev = Id.extend({ n: z.coerce.number().int() })
  const revision = async (id: string, n: number) => { const r = await one('select * from instance_revisions where instance_id=$1 and revision=$2', [id, n]); if (!r) throw notFound(); return r }
  app.get('/instances/:id/config/revisions/:n/xml', { ...W, schema: { params: Rev } }, async (req, rep) => {
    const i = await instanceOf(req.params.id), r = await revision(i.id, req.params.n)
    rep.type('text/xml; charset=utf-8')
    return hideXml(await render(i, r.config), false)
  })
  app.post('/instances/:id/config/revisions/:n/restore', { ...W, schema: { params: Rev } }, async req => {
    const r = await revision(req.params.id, req.params.n)
    const i = await saveDraft(req.params.id, () => IcecastConfig.parse(r.config))
    await audit(req, 'config-restore', i.name, { revision: r.revision })
    return { draft: await visible(i), ...cfgInfo(i) }
  })

  // ---- logs --------------------------------------------------------------------------------
  const Log = Id.extend({ type: z.enum(['error', 'access', 'playlist']) })
  app.get('/instances/:id/logs/:type', { ...W, schema: { params: Log, querystring: z.object({ lines: z.coerce.number().int().min(1).max(2000).default(200), search: z.string().max(200).optional(), level: z.string().max(20).optional() }) } }, async req => {
    const i = await instanceOf(req.params.id)
    return { lines: await run(i.node_id, 'logs.read', { instanceId: i.id, type: req.params.type, ...req.query }) }
  })
  app.get('/instances/:id/logs/:type/download', { ...W, schema: { params: Log } }, async (req, rep) => {
    const i = await instanceOf(req.params.id)
    const lines: { text: string }[] = await run(i.node_id, 'logs.read', { instanceId: i.id, type: req.params.type, lines: 50000 }, 30_000)
    rep.type('text/plain; charset=utf-8').header('Content-Disposition', `attachment; filename="${req.params.type}.log"`)
    return lines.map(l => l.text).join('\n') + '\n'
  })
  app.post('/instances/:id/logs/mark', { ...C, schema: { params: Id } }, async (req, rep) => { const i = await instanceOf(req.params.id); await run(i.node_id, 'logs.mark', { instanceId: i.id }); rep.code(204) })
}

const hideXml = (xml: string, secrets: boolean) => secrets ? xml : xml
  .replace(/(<(?:[a-z]+-)?password>)[^<]+/g, '$1********')
  .replace(/(<option name="password" value=")[^"]+/g, '$1********')

function changes(a: any, b: any, path = ''): { path: string; before: unknown; after: unknown }[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return []
  const key = (x: any) => x?.mountName ?? x?.localMount ?? x?.id
  if (Array.isArray(a) && Array.isArray(b) && [...a, ...b].every(x => key(x) !== undefined && key(x) !== null)) {
    const [A, B] = [a, b].map(l => new Map(l.map(x => [key(x), x]))) as [Map<string, unknown>, Map<string, unknown>]
    return [...new Set([...A.keys(), ...B.keys()])].flatMap(k => A.has(k) && B.has(k) ? changes(A.get(k), B.get(k), `${path}[${k}]`) : [{ path: `${path}[${k}]`, before: mask(A.get(k)) ?? null, after: mask(B.get(k)) ?? null }])
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => changes(a[k], b[k], path ? `${path}.${k}` : k))
  const secret = /password$/i.test(path)
  return [{ path, before: secret ? '********' : mask(a) ?? null, after: secret ? '********' : mask(b) ?? null }]
}

/** Unified diff with three lines of context (longest common subsequence; configuration files are short). */
function unified(a: string, b: string): string {
  const A = a.split('\n'), B = b.split('\n')
  let s = 0; while (s < A.length && s < B.length && A[s] === B[s]) s++
  let e = 0; while (e < A.length - s && e < B.length - s && A.at(-1 - e) === B.at(-1 - e)) e++
  const x = A.slice(s, A.length - e), y = B.slice(s, B.length - e)
  if (!x.length && !y.length) return ''
  const out: string[] = []
  if (x.length * y.length > 4e6) out.push(...x.map(l => '-' + l), ...y.map(l => '+' + l))
  else {
    const t = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1))
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i]![j] = x[i] === y[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!)
    let i = 0, j = 0
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { out.push(' ' + x[i]); i++; j++ }
      else if (i < x.length && (j >= y.length || t[i + 1]![j]! >= t[i]![j + 1]!)) out.push('-' + x[i++])
      else out.push('+' + y[j++])
    }
  }
  const pre = A.slice(Math.max(0, s - 3), s).map(l => ' ' + l), post = A.slice(A.length - e, A.length - e + 3).map(l => ' ' + l)
  return `--- active\n+++ draft\n@@ -${s - pre.length + 1},${x.length + pre.length + post.length} +${s - pre.length + 1},${y.length + pre.length + post.length} @@\n` + [...pre, ...out, ...post].join('\n') + '\n'
}
