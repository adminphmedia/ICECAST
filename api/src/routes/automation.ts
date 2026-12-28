import { type App, z, Id, Paging, page } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, type Actor } from '../auth.ts'
import { ApiError, conflict, forbidden, invalid, notFound } from '../errors.ts'
import { type Action, ActionBody, ACTIONS, type ActionType, call, parseAction, perform, propose, stationsOfAction } from '../actions.ts'
import { type Condition, dryRun, EVENTS, FIELDS, type Rule } from '../automation.ts'
import { PROBLEMS } from '../monitoring.ts'

const Uuid = z.uuid()
const RuleBody = z.object({
  name: z.string().trim().min(1).max(200), enabled: z.boolean().default(true), event: z.enum(EVENTS), threshold: z.number().min(0).nullable().default(null), at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().default(null),
  conditions: z.array(z.object({ field: z.enum(Object.keys(FIELDS) as [keyof typeof FIELDS]), op: z.enum(['is', 'not', 'above', 'below', 'between']), value: z.array(z.union([z.string().max(200), z.number()])).min(1).max(200) })).max(10).default([]),
  forSeconds: z.number().int().min(0).max(86_400).default(0), actions: z.array(ActionBody).min(1).max(5), limit: z.object({ count: z.number().int().min(1).max(100), perMinutes: z.number().int().min(1).max(10_080) }).default({ count: 3, perMinutes: 60 }), mode: z.enum(['suggest', 'run']).default('suggest'),
})
const SAMPLE = '00000000-0000-4000-8000-000000000000'
const view = (a: Row) => ({ id: a.id, name: a.name, enabled: a.enabled, ...a.data as Rule, affectsBroadcast: (a.data as Rule).actions.some(x => ACTIONS[x.type].onAir), createdAt: a.created_at, lastRunAt: a.last_run_at })
export const approvalView = (a: Row) => ({ id: a.id, action: a.action as Action, affectsBroadcast: ACTIONS[a.action.type as ActionType].onAir, stationId: a.station_id, reason: a.reason, requestedBy: a.requested_by, status: a.status === 'waiting' && a.expires_at < new Date() ? 'expired' : a.status, createdAt: a.created_at, expiresAt: a.expires_at, needed: a.needed, approvedBy: a.approved_by, decidedBy: a.decided_by, decidedAt: a.decided_at, result: a.result })
export type McpSettings = { enabled: boolean; actions: { type: ActionType; stationIds: string[] | null; confirm: boolean }[] }
export const mcpSettings = async (): Promise<McpSettings> => ({ enabled: true, actions: [], ...(await one("select value from settings where key='mcp'"))?.value })

export default async function (app: App) {
  const R = { config: { perm: 'system:read' as const } }, W = { config: { perm: 'system:write' as const } }
  const checked = (b: z.infer<typeof RuleBody>): { name: string; enabled: boolean; data: Rule } => {
    b.conditions.forEach((c, i) => { if (!(FIELDS[c.field] as readonly string[]).includes(c.op)) throw invalid(`conditions.${i}.op`, 'invalid', `Use one of: ${FIELDS[c.field].join(', ')}`); if (c.op === 'between' && c.value.length !== 2) throw invalid(`conditions.${i}.value`, 'invalid', 'Give the start and the end') })
    if (b.event === 'time' && !b.at) throw invalid('at', 'required', 'Choose the time')
    if ((b.event.startsWith('listeners') || b.event === 'disk-above') && b.threshold === null) throw invalid('threshold', 'required', 'Fill in the limit')
    // "{event}" stands for the station, incident or server of the event.
    const actions = b.actions.map((a, i) => { const marks = Object.entries(a).filter(([k, v]) => v === '{event}' && ['stationId', 'incidentId', 'nodeId', 'targetId'].includes(k)).map(([k]) => k), x = parseAction({ ...a, ...Object.fromEntries(marks.map(k => [k, SAMPLE])), ...(Array.isArray(a.stationIds) ? { stationIds: a.stationIds.map(s => s === '{event}' ? SAMPLE : s) } : {}) }, `actions.${i}`); return { ...x, ...Object.fromEntries(marks.map(k => [k, '{event}'])), ...(Array.isArray(a.stationIds) ? { stationIds: a.stationIds } : {}) } })
    const { name, enabled, ...d } = b
    return { name, enabled, data: { ...d, conditions: d.conditions as Condition[], actions } }
  }
  const of = async (id: string) => { const a = await one('select * from automations where id=$1', [id]); if (!a) throw notFound(); return a }
  app.get('/automations/options', R, async () => ({ events: EVENTS, conditions: Object.entries(FIELDS).map(([field, ops]) => ({ field, ops })), problems: PROBLEMS, severities: ['info', 'warning', 'critical'], actions: Object.entries(ACTIONS).map(([type, a]) => ({ type, permission: a.perm, affectsBroadcast: a.onAir, fields: Object.keys(a.body.shape) })) }))
  app.get('/automations', R, async () => (await q("select a.*, (select row_to_json(r) from (select status, time from automation_runs where automation_id=a.id order by id desc limit 1) r) last from automations a order by name")).map(a => ({ ...view(a), lastResult: a.last?.status ?? null })))
  app.post('/automations', { ...W, schema: { body: RuleBody } }, async (req, rep) => { const b = checked(req.body), a = await one('insert into automations(name,enabled,data) values ($1,$2,$3) returning *', [b.name, b.enabled, JSON.stringify(b.data)]); await audit(req, 'automation-create', b.name); rep.code(201); return view(a!) })
  app.put('/automations/:id', { ...W, schema: { params: Id, body: RuleBody } }, async req => { await of(req.params.id); const b = checked(req.body), a = await one('update automations set name=$2,enabled=$3,data=$4 where id=$1 returning *', [req.params.id, b.name, b.enabled, JSON.stringify(b.data)]); await audit(req, 'automation-update', b.name, { enabled: b.enabled, mode: b.data.mode }); return view(a!) })
  app.delete('/automations/:id', { ...W, schema: { params: Id } }, async (req, rep) => { const a = await of(req.params.id); await q('delete from automations where id=$1', [a.id]); await audit(req, 'automation-delete', a.name); rep.code(204) })
  app.post('/automations/dry-run', { ...R, schema: { body: z.object({ rule: RuleBody, days: z.number().int().min(1).max(90).default(30) }) } }, async req => dryRun(checked(req.body.rule).data, req.body.days))
  app.get('/automations/:id/runs', { ...R, schema: { params: Id, querystring: Paging } }, async req => page(req.query, 'automation_runs where automation_id=$1', 'id desc', [(await of(req.params.id)).id], r => ({ id: String(r.id), time: r.time, event: r.event, stationId: r.station_id, status: r.status, actions: r.detail.actions ?? [] })))

  // ---- waiting for a person -----------------------------------------------------------------------------
  const mine = (a: Actor) => a.stationIds && [...a.stationIds]
  app.get('/approvals', { config: { perm: 'any' }, schema: { querystring: Paging.extend({ status: z.enum(['waiting', 'done', 'failed', 'rejected', 'expired']).optional() }) } }, async req => page(req.query, "approvals where ($1::uuid[] is null or station_id=any($1)) and ($2::text is null or (case when status='waiting' and expires_at<now() then 'expired' else status end)=$2)", 'created_at desc', [mine(req.actor), req.query.status ?? null], approvalView))
  app.post('/approvals/:id/:decision', { config: { perm: 'any' }, schema: { params: Id.extend({ decision: z.enum(['approve', 'reject']) }) } }, async req => {
    // Only a signed-in person decides, never a key.
    if (req.actor.kind !== 'user') throw forbidden()
    const a = await one('select * from approvals where id=$1 and ($2::uuid[] is null or station_id=any($2))', [req.params.id, mine(req.actor)])
    if (!a) throw notFound()
    const act = a.action as Action, need = ACTIONS[act.type].perm
    if (need && !req.actor.permissions.has(need)) throw forbidden()
    if (a.status !== 'waiting' || a.expires_at < new Date()) throw conflict('status', 'This proposal is no longer waiting')
    if (req.params.decision === 'reject') { const x = (await one("update approvals set status='rejected', decided_by=$2, decided_at=now() where id=$1 and status='waiting' returning *", [a.id, req.actor.username])); await audit(req, 'approval-reject', act.type, { requestedBy: a.requested_by }); return approvalView(x ?? a) }
    const y = await one("update approvals set approved_by=array_append(approved_by,$2), status=case when cardinality(approved_by)+1>=needed then 'running' else status end where id=$1 and status='waiting' and not $2=any(approved_by) returning *", [a.id, req.actor.username])
    if (!y) throw conflict('approvedBy', 'Somebody else has to confirm this')
    await audit(req, 'approval-approve', act.type, { requestedBy: a.requested_by, action: act })
    if (y.status !== 'running') return approvalView(y)
    let error: string | null = null
    try { await perform(act, { ...req.actor, username: req.actor.username }) } catch (e) { error = (e as Error).message }
    return approvalView((await one('update approvals set status=$2, decided_by=$3, decided_at=now(), result=$4 where id=$1 returning *', [a.id, error ? 'failed' : 'done', req.actor.username, error]))!)
  })
  /** An announcement on all stations in an emergency: one person asks, another one confirms. */
  app.post('/emergency-announcements', { config: { perm: 'stations:write' }, schema: { body: z.object({ stationIds: z.array(Uuid).min(1).max(1000).optional(), fileId: Uuid, repeat: z.number().int().min(1).max(10).default(1), reason: z.string().trim().min(1).max(500) }) } }, async (req, rep) => {
    if (req.actor.kind !== 'user') throw forbidden()
    const ids = req.body.stationIds ?? (await q('select id from stations where active and ($1::uuid[] is null or id=any($1))', [mine(req.actor)])).map(s => s.id as string)
    if (!await one("select 1 from media_files where id=$1 and station_id is null", [req.body.fileId])) throw invalid('fileId', 'not_shared', 'Upload the announcement to the common files first')
    const a = await propose(parseAction({ type: 'announce', stationIds: ids, fileId: req.body.fileId, repeat: req.body.repeat }), req.actor.username, req.body.reason, { minutes: 30, needed: 2, first: req.actor.username })
    await audit(req, 'emergency-announcement', null, { reason: req.body.reason, stations: ids.length })
    rep.code(202)
    return approvalView(a)
  })

  // ---- AI agents ---------------------------------------------------------------------------------------------
  app.get('/mcp/settings', W, mcpSettings)
  app.put('/mcp/settings', { ...W, schema: { body: z.object({ enabled: z.boolean(), actions: z.array(z.object({ type: z.enum(Object.keys(ACTIONS) as [ActionType, ...ActionType[]]), stationIds: z.array(Uuid).nullable().default(null), confirm: z.boolean().default(true) })).max(50) }) } }, async req => { await q("insert into settings values ('mcp',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify(req.body)]); await audit(req, 'mcp-settings', null, req.body); return req.body })
  app.get('/mcp/history', { ...W, schema: { querystring: Paging } }, async req => page(req.query, "audit_log where action like 'mcp:%'", 'id desc', [], r => ({ id: String(r.id), time: r.time, agent: r.username, tool: r.action.slice(4), detail: r.detail, ip: r.ip })))
  app.get('/mcp/tools', W, async () => ({ url: '/mcp', tools: tools.map(({ name, description }) => ({ name, description })) }))
}

// ---- MCP server ---------------------------------------------------------------------------------------------
type Tool = { name: string; description: string; perm: string; input: z.ZodObject; path: (a: any) => string }
const S = z.object({ stationId: Uuid.describe('Id of the station, from list_stations') }), Span = { from: z.iso.datetime({ offset: true }).optional().describe('ISO time, the last 24 hours when missing'), to: z.iso.datetime({ offset: true }).optional() }
const qs = (a: Row, ...keys: string[]) => { const p = new URLSearchParams(keys.filter(k => a[k] !== undefined).map(k => [k, String(a[k])])).toString(); return p ? `?${p}` : '' }
export const tools: Tool[] = [
  { name: 'list_stations', description: 'All radio stations with their state, listeners and the source on air.', perm: 'stations:read', input: z.object({}), path: () => '/stations' },
  { name: 'get_station', description: 'One station in detail.', perm: 'stations:read', input: S, path: a => `/stations/${a.stationId}` },
  { name: 'list_sources', description: 'Audio sources of a station in their order, with state.', perm: 'routing:read', input: S, path: a => `/stations/${a.stationId}/sources` },
  { name: 'station_monitoring', description: 'Measured sound, stream and checks from outside, right now.', perm: 'monitoring:read', input: S, path: a => `/stations/${a.stationId}/monitoring` },
  { name: 'list_incidents', description: 'Outages and other incidents with cause, duration and affected listeners.', perm: 'incidents:read', input: z.object({ stationId: Uuid.optional(), state: z.enum(['open', 'resolved']).optional(), ...Span, page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(100).optional() }), path: a => `/incidents${qs(a, 'stationId', 'state', 'from', 'to', 'page', 'pageSize')}` },
  { name: 'get_incident', description: 'One incident with its timeline.', perm: 'incidents:read', input: z.object({ incidentId: Uuid }), path: a => `/incidents/${a.incidentId}` },
  { name: 'availability', description: 'Availability of a station in a period.', perm: 'monitoring:read', input: S.extend(Span), path: a => `/stations/${a.stationId}/availability${qs(a, 'from', 'to')}` },
  { name: 'quality_score', description: 'Technical quality score of a station and how it was made.', perm: 'monitoring:read', input: S, path: a => `/stations/${a.stationId}/quality` },
  { name: 'audience_summary', description: 'Listening hours, peak, average and unique listeners in a period.', perm: 'stats:read', input: S.extend(Span), path: a => `/stations/${a.stationId}/audience/summary${qs(a, 'from', 'to')}` },
  { name: 'listeners_over_time', description: 'Listeners in time.', perm: 'stats:read', input: S.extend({ ...Span, step: z.enum(['auto', 'minute', 'hour', 'day']).optional() }), path: a => `/stations/${a.stationId}/timeseries${qs(a, 'from', 'to', 'step')}` },
  { name: 'played_songs', description: 'What was played, newest first.', perm: 'stats:read', input: S.extend({ ...Span, page: z.number().int().min(1).optional() }), path: a => `/stations/${a.stationId}/tracks${qs(a, 'from', 'to', 'page')}` },
  { name: 'schedule', description: 'Programme of a station.', perm: 'stations:read', input: S.extend(Span), path: a => `/stations/${a.stationId}/schedule${qs(a, 'from', 'to')}` },
  { name: 'archive_timeline', description: 'What is recorded in a period and where it has gaps.', perm: 'archive:read', input: S.extend({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) }), path: a => `/stations/${a.stationId}/archive/timeline${qs(a, 'from', 'to')}` },
  { name: 'list_servers', description: 'Servers with load, disk and network.', perm: 'system:read', input: z.object({}), path: () => '/nodes' },
  { name: 'activity', description: 'What has happened recently.', perm: 'stations:read', input: z.object({ stationId: Uuid.optional(), page: z.number().int().min(1).optional() }), path: a => `/activity${qs(a, 'stationId', 'page')}` },
]
export function addTool(t: Tool): void { if (!tools.some(x => x.name === t.name)) tools.push(t) }
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

/** Model Context Protocol over HTTP, without sessions: every request carries its key. */
export async function mcp(app: App) {
  const o = { config: { perm: 'any' as const, rateLimit: { max: 300, timeWindow: '1 minute' } }, schema: { hide: true } }
  app.route({ method: ['GET', 'DELETE'], url: '/mcp', ...o, handler: async (_req, rep) => { rep.code(405).header('Allow', 'POST'); return { error: { code: 'method_not_allowed', message: 'Use POST' } } } })
  app.post('/mcp', { ...o, schema: { hide: true, body: z.any() } }, async (req, rep) => {
    const m = req.body as { jsonrpc?: string; id?: string | number | null; method?: string; params?: any }, set = await mcpSettings()
    if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') { rep.code(400); return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } } }
    if (m.id === undefined) { rep.code(202); return }
    const ok = (result: object) => ({ jsonrpc: '2.0', id: m.id, result }), bad = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } })
    if (!set.enabled) return bad(-32000, 'Access of AI agents is switched off')
    const allowed = set.actions.filter(a => { const p = ACTIONS[a.type].perm; return !p || req.actor.permissions.has(p) })
    const write = { name: 'propose_action', description: `Asks for a change. ${allowed.some(a => !a.confirm) ? 'Some actions run at once, the others wait' : 'Nothing happens until a person approves it'}. Allowed: ${allowed.map(a => `${a.type} (${Object.keys(ACTIONS[a.type].body.shape).join(', ')})`).join('; ')}`, inputSchema: { type: 'object', properties: { action: { type: 'object', properties: { type: { type: 'string', enum: allowed.map(a => a.type) } }, required: ['type'] }, reason: { type: 'string', description: 'Why, for the person who decides' } }, required: ['action', 'reason'] }, annotations: { readOnlyHint: false, destructiveHint: true } }
    switch (m.method) {
      case 'initialize': return ok({ protocolVersion: VERSIONS.includes(m.params?.protocolVersion) ? m.params.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'orca-stream', version: '1' }, instructions: 'Radio streaming platform. Reading is free, changes are only proposed. Times are ISO 8601. Say so when data are missing.' })
      case 'ping': return ok({})
      case 'tools/list': return ok({ tools: [...tools.filter(t => req.actor.permissions.has(t.perm)).map(t => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.input, { io: 'input' }), annotations: { readOnlyHint: true } })), ...(allowed.length ? [write] : [])] })
      case 'tools/call': {
        const name = String(m.params?.name ?? ''), args = m.params?.arguments ?? {}, text = (x: unknown, isError = false) => ok({ content: [{ type: 'text', text: typeof x === 'string' ? x : JSON.stringify(x) }], ...(isError ? { isError: true } : {}) })
        try {
          if (name === 'propose_action') {
            const a = parseAction(args.action ?? {}), rule = allowed.find(x => x.type === a.type), ids = stationsOfAction(a)
            if (!rule || (rule.stationIds && (!ids.length || ids.some(i => !rule.stationIds!.includes(i)))) || (req.actor.stationIds && (!ids.length || ids.some(i => !req.actor.stationIds!.has(i))))) throw forbidden()
            await audit(req, 'mcp:propose_action', a.type, { action: a, reason: args.reason })
            if (rule.confirm) { const p = await propose(a, req.actor.username, String(args.reason ?? '').slice(0, 1000)); return text({ status: 'waiting_for_approval', approvalId: p.id, expiresAt: p.expires_at }) }
            await perform(a, req.actor)
            return text({ status: 'done' })
          }
          const t = tools.find(t => t.name === name)
          if (!t) return bad(-32602, 'Unknown tool')
          const p = t.input.safeParse(args)
          if (!p.success) return text(p.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '), true)
          await audit(req, `mcp:${name}`, null, p.data)
          const r = JSON.stringify(await call(req.actor, 'GET', t.path(p.data)))
          return text(r.length > 200_000 ? `${r.slice(0, 200_000)}… (cut, ask for a shorter period)` : r)
        } catch (e) { if (e instanceof ApiError) return text(`${e.code}: ${e.message}`, true); throw e }
      }
    }
    return bad(-32601, 'Unknown method')
  })
}
