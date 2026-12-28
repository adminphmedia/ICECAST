import { randomBytes } from 'node:crypto'
import type { App } from './http.ts'
import { z } from './http.ts'
import { q, one, type Row } from './db.ts'
import type { Actor } from './auth.ts'
import { ApiError, invalid } from './errors.ts'
import { bus, nodeReport } from './live.ts'
import { deliver } from './notify.ts'

/** Everything that a rule, an approval or an AI agent can ask for. Nothing outside this list is possible. */
const Station = z.object({ stationId: z.uuid() })
export const ACTIONS = {
  'switch-source': { body: Station.extend({ sourceId: z.uuid(), minutes: z.number().int().min(1).max(10_080).nullable().default(60) }), perm: 'routing:switch', onAir: true },
  automatic: { body: Station, perm: 'routing:switch', onAir: true },
  'release-source': { body: Station.extend({ sourceId: z.uuid() }), perm: 'routing:switch', onAir: true },
  'restart-engine': { body: Station, perm: 'instances:control', onAir: true },
  'restart-icecast': { body: z.object({ instanceId: z.uuid() }), perm: 'instances:control', onAir: true },
  'move-station': { body: Station.extend({ nodeId: z.uuid(), keepMinutes: z.number().int().min(0).max(10_080).default(60) }), perm: 'stations:write', onAir: true },
  announce: { body: z.object({ stationIds: z.array(z.uuid()).min(1).max(1000), fileId: z.uuid(), repeat: z.number().int().min(1).max(10).default(1) }), perm: 'stations:write', onAir: true },
  skip: { body: Station, perm: 'routing:switch', onAir: true },
  'drain-node': { body: z.object({ nodeId: z.uuid(), minutes: z.number().int().min(1).max(720).default(15) }), perm: 'system:write', onAir: true },
  acknowledge: { body: z.object({ incidentId: z.uuid(), text: z.string().max(2000).default('') }), perm: 'incidents:write', onAir: false },
  maintenance: { body: z.object({ scope: z.enum(['node', 'station']), targetId: z.uuid(), minutes: z.number().int().min(1).max(10_080), reason: z.string().min(1).max(500) }), perm: 'incidents:write', onAir: false },
  ticket: { body: z.object({ subject: z.string().min(1).max(200), text: z.string().min(1).max(5000), stationId: z.uuid().nullable().default(null), priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal') }), perm: null, onAir: false },
  notify: { body: z.object({ channelIds: z.array(z.uuid()).min(1).max(20), text: z.string().min(1).max(2000) }), perm: 'system:write', onAir: false },
} as const
export type ActionType = keyof typeof ACTIONS
export type Action = { type: ActionType; [k: string]: unknown }
export const ActionBody = z.looseObject({ type: z.enum(Object.keys(ACTIONS) as [ActionType, ...ActionType[]]) })
export function parseAction(a: Record<string, unknown>, path = 'action'): Action {
  const def = ACTIONS[a.type as ActionType]
  if (!def) throw invalid(`${path}.type`, 'unknown', 'Unknown action')
  const r = def.body.safeParse(a)
  if (!r.success) throw new ApiError(400, 'validation_failed', 'Check the marked fields', r.error.issues.map(i => ({ path: [path, ...i.path].join('.'), code: i.code, message: i.message })))
  return { type: a.type as ActionType, ...r.data }
}
export const stationsOfAction = (a: Action): string[] => a.stationId ? [a.stationId as string] : Array.isArray(a.stationIds) ? a.stationIds as string[] : a.scope === 'station' ? [a.targetId as string] : []

/** Work inside the server runs through the same routes as the work of people, with the same checks and the same log. */
const inner = new Map<string, Actor>()
export const innerActor = (token: string) => inner.get(token) ?? null
let app: App | null = null
export const useApp = (a: App) => { app = a }
export async function call(actor: Actor, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: object): Promise<any> {
  const token = `orca_i_${randomBytes(24).toString('base64url')}`
  inner.set(token, actor)
  try {
    const r = await app!.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${token}` }, ...(body ? { payload: body } : {}) }), json = r.body && String(r.headers['content-type']).includes('json') ? JSON.parse(r.body) : r.body || null
    if (r.statusCode >= 400) throw new ApiError(r.statusCode, json?.error?.code ?? 'failed', json?.error?.message ?? 'Failed')
    return json
  } finally { inner.delete(token) }
}
export const robot = (name: string, permissions: Iterable<string>, stationIds: string[] | null = null): Actor => ({ kind: 'key', id: '00000000-0000-0000-0000-000000000000', username: name, role: null, permissions: new Set(permissions), stationIds: stationIds && new Set(stationIds), row: {}, tokenHash: '' })

export async function perform(a: Action, by: Actor): Promise<unknown> {
  const need = ACTIONS[a.type].perm
  if (need && !by.permissions.has(need)) throw new ApiError(403, 'forbidden', 'Forbidden')
  switch (a.type) {
    case 'switch-source': return call(by, 'POST', `/stations/${a.stationId}/switch`, { outputId: null, sourceId: a.sourceId, untilAt: a.minutes ? new Date(Date.now() + (a.minutes as number) * 60e3).toISOString() : null })
    case 'automatic': return call(by, 'POST', `/stations/${a.stationId}/switch`, { outputId: null, sourceId: null })
    case 'release-source': return call(by, 'POST', `/stations/${a.stationId}/sources/${a.sourceId}/release`)
    case 'restart-engine': {
      const st = await one('select node_id from stations where id=$1', [a.stationId]), s = st && nodeReport(st.node_id)?.services.find(s => s.kind === 'engine' && s.id === a.stationId)
      if (!s) throw new ApiError(502, 'node_offline', 'The engine is not running on any server')
      return call(by, 'POST', `/nodes/${st.node_id}/services/${encodeURIComponent(s.name)}/restart`, { confirm: true })
    }
    case 'restart-icecast': return call(by, 'POST', `/instances/${a.instanceId}/restart`, { confirm: true })
    case 'move-station': return call(by, 'POST', `/stations/${a.stationId}/move`, { nodeId: a.nodeId, keepMinutes: a.keepMinutes, confirm: true })
    case 'announce': return call(by, 'POST', '/announcements', { stationIds: a.stationIds, fileId: a.fileId, repeat: a.repeat })
    case 'skip': return call(by, 'POST', `/stations/${a.stationId}/skip`)
    case 'drain-node': return call(by, 'POST', `/nodes/${a.nodeId}/drain`, { minutes: a.minutes })
    case 'acknowledge': return call(by, 'POST', `/incidents/${a.incidentId}/acknowledge`, a.text ? { text: a.text } : {})
    case 'maintenance': return call(by, 'POST', '/maintenance-windows', { scope: a.scope, targetId: a.targetId, from: new Date().toISOString(), to: new Date(Date.now() + (a.minutes as number) * 60e3).toISOString(), reason: a.reason })
    case 'ticket': return call(by, 'POST', '/tickets', { kind: 'fault', subject: a.subject, text: a.text, stationId: a.stationId, priority: a.priority })
    case 'notify': {
      const errors: string[] = []
      for (const c of await q('select * from notification_channels where id=any($1) and enabled', [a.channelIds])) try { await deliver(c, { event: 'automation', severity: 'info', subject: (a.text as string).split('\n')[0]!.slice(0, 200), lines: [['', a.text as string]], data: {} }) } catch (e) { errors.push(`${c.name}: ${(e as Error).message}`) }
      if (errors.length) throw new Error(errors.join('; '))
      return { ok: true }
    }
  }
}

/** Something that waits for a person. It stops being valid by itself, so nobody approves a day-old idea by mistake. */
export async function propose(a: Action, by: string, reason: string, o: { minutes?: number; needed?: number; first?: string } = {}): Promise<Row> {
  const r = (await one("insert into approvals(action,station_id,reason,requested_by,expires_at,needed,approved_by) values ($1,(select id from stations where id=$2),$3,$4,now()+make_interval(mins=>$5),$6,$7) returning *", [JSON.stringify(a), stationsOfAction(a)[0] ?? null, reason, by, o.minutes ?? 60, o.needed ?? 1, o.first ? [o.first] : []]))!
  bus.emit('approval', { id: r.id })
  return r
}
