import type { FastifyInstance, FastifyRequest } from 'fastify'
import { q, one, type Row } from './db.ts'
import { sha256, newToken } from './crypto.ts'
import { innerActor } from './actions.ts'
import { ApiError, forbidden, notFound } from './errors.ts'

const ALL = ['system:read', 'system:write', 'instances:read', 'instances:write', 'instances:control', 'stations:read', 'stations:write', 'routing:read', 'routing:write', 'routing:switch', 'media:read', 'media:write', 'metadata:write',
  'stats:read', 'monitoring:read', 'incidents:read', 'incidents:write', 'archive:read', 'archive:export', 'archive:write', 'users:read', 'users:write', 'customers:read', 'customers:write', 'billing:read', 'billing:write', 'ads:read', 'ads:write', 'audit:read', 'apikeys:write'] as const
export type Permission = typeof ALL[number]
export const PERMISSIONS = ALL
export type Role = 'admin' | 'operator' | 'customer' | 'station'
const OWN: Permission[] = ['stations:read', 'routing:read', 'media:read', 'stats:read', 'monitoring:read', 'incidents:read', 'archive:read']
const byRole: Record<Role, Permission[]> = {
  admin: [...ALL],
  operator: [...ALL.filter(p => p.endsWith(':read') && !['users:read', 'audit:read', 'billing:read'].includes(p)), 'routing:switch', 'incidents:write'],
  customer: [...OWN, 'archive:export', 'billing:read'],
  station: [...OWN, 'archive:export'],
}

export type Actor = {
  kind: 'user' | 'key'; id: string; username: string; role: Role | null; permissions: Set<string>
  /** null = every station */
  stationIds: Set<string> | null
  row: Row; tokenHash: string
}

declare module 'fastify' {
  interface FastifyRequest { actor: Actor }
  interface FastifyContextConfig { perm?: Permission | Permission[] | 'any' | 'public'; allowPasswordChange?: boolean }
}

const SESSION = "interval '12 hours'"

export async function createSession(userId: string, ip: string): Promise<{ token: string; expiresAt: string }> {
  const token = newToken('orca_s_')
  const r = await one(`insert into sessions(token_hash,user_id,expires_at,ip) values ($1,$2,now()+${SESSION},$3) returning expires_at`, [sha256(token), userId, ip])
  return { token, expiresAt: r!.expires_at }
}

/** A partner also sees the customers it looks after, however deep. */
export const customersOf = async (id: string): Promise<string[]> => (await q('with recursive t(id) as (select $1::uuid union select c.id from customers c join t on c.parent_id=t.id) select id from t', [id])).map(r => r.id)
/** null = every customer */
export async function customerScope(a: Actor): Promise<string[] | null> {
  if (a.kind === 'user' && a.role === 'customer') return a.row.customer_id ? customersOf(a.row.customer_id) : []
  return a.stationIds ? (await q('select distinct customer_id id from stations where id=any($1) and customer_id is not null', [[...a.stationIds]])).map(r => r.id) : null
}
export async function userActor(u: Row, tokenHash: string): Promise<Actor> {
  const permissions = new Set<string>([...byRole[u.role as Role], ...u.extra_permissions])
  let stationIds: Set<string> | null = null
  if (u.role === 'station') stationIds = new Set((await q('select station_id id from user_stations where user_id=$1', [u.id])).map(r => r.id))
  if (u.role === 'customer') {
    const all = u.customer_id ? await customersOf(u.customer_id) : []
    stationIds = new Set((await q('select id from stations where customer_id=any($1)', [all])).map(r => r.id))
    if (all.length > 1) permissions.add('customers:read')
  }
  return { kind: 'user', id: u.id, username: u.username, role: u.role, permissions, stationIds, row: u, tokenHash }
}

async function authenticate(token: string): Promise<Actor | null> {
  const hash = sha256(token)
  if (token.startsWith('orca_s_')) {
    const u = await one(`select u.*, s.expires_at session_expires, s.impersonated_by from sessions s join users u on u.id=s.user_id where s.token_hash=$1 and s.expires_at>now() and u.active`, [hash])
    if (!u) return null
    // Sliding expiry, written at most every ten minutes.
    // Acting as somebody else ends after an hour and does not need the other person's password change or second factor.
    if (u.impersonated_by) return userActor({ ...u, must_change_password: false }, hash)
    if (u.session_expires.getTime() - Date.now() < 12 * 3600e3 - 600e3) await q(`update sessions set expires_at=now()+${SESSION} where token_hash=$1`, [hash])
    return userActor(u, hash)
  }
  if (token.startsWith('orca_i_')) return innerActor(token)
  if (token.startsWith('orca_k_')) {
    const k = await one('select * from api_keys where (token_hash=$1 or (old_token_hash=$1 and old_expires_at>now())) and (expires_at is null or expires_at>now())', [hash])
    if (!k) return null
    if (!k.last_used_at || Date.now() - k.last_used_at.getTime() > 60e3) await q('update api_keys set last_used_at=now() where id=$1', [k.id])
    return { kind: 'key', id: k.id, username: `key:${k.name}`, role: null, permissions: new Set(k.permissions), stationIds: k.station_ids.length ? new Set(k.station_ids) : null, row: k, tokenHash: hash }
  }
  return null
}

export const settingDefaults = { statsRetentionDays: 400, sessionRetentionDays: 90, anonymizeIpAfterDays: 30, sampleIntervalSeconds: 5, timezone: 'Europe/Prague', requireTotpRoles: [] as string[], adminAllowedIps: [] as string[] }
export type Settings = typeof settingDefaults
let cached: { at: number; v: Settings } | null = null
export async function settings(): Promise<Settings> {
  if (cached && Date.now() - cached.at < 10e3) return cached.v
  const r = await one("select value from settings where key='general'")
  cached = { at: Date.now(), v: { ...settingDefaults, ...r?.value } }
  return cached.v
}
export const forgetSettings = () => { cached = null }

export function installAuth(app: FastifyInstance): void {
  app.decorateRequest('actor', null as unknown as Actor)
  app.addHook('onRequest', async req => {
    const perm = req.routeOptions.config?.perm
    // Public pages outside /api/ need not declare anything; those that do are guarded like the rest.
    if (!req.url.startsWith('/api/') && !perm) return
    if (req.is404) throw notFound()
    if (perm === 'public') return
    // A route without a declared permission is a programming error: refuse it.
    if (!perm) throw forbidden()
    const m = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')
    const actor = m ? await authenticate(m[1]!) : null
    if (!actor) throw new ApiError(401, 'unauthenticated', 'Sign in first')
    if (actor.kind === 'user' && !req.routeOptions.config.allowPasswordChange) {
      if (actor.row.must_change_password) throw new ApiError(403, 'password_change_required', 'Change the password first')
      const s = await settings()
      if (s.requireTotpRoles.includes(actor.role!) && !actor.row.totp_enabled && !actor.row.impersonated_by && !await one('select 1 from passkeys where user_id=$1', [actor.id])) throw new ApiError(403, 'totp_setup_required', 'Two-factor authentication is required')
      if (actor.role === 'admin' && s.adminAllowedIps.length && !s.adminAllowedIps.some(x => ipMatches(req.ip, x))) throw forbidden()
    }
    if (perm !== 'any' && ![perm].flat().every(p => actor.permissions.has(p))) throw forbidden()
    req.actor = actor
  })
}

/** Address or CIDR, IPv4 and IPv6. */
export function ipMatches(ip: string, rule: string): boolean {
  const bits = (a: string): string | null => {
    a = a.replace(/^::ffff:(?=\d+\.)/i, '')
    if (/^\d+(\.\d+){3}$/.test(a)) return a.split('.').map(x => Number(x).toString(2).padStart(8, '0')).join('')
    if (!a.includes(':')) return null
    const [h, t] = a.split('::')
    const head = h ? h.split(':') : [], tail = t ? t.split(':') : []
    const full = t === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail]
    return full.length === 8 ? full.map(x => parseInt(x || '0', 16).toString(2).padStart(16, '0')).join('') : null
  }
  const [net, len] = rule.split('/')
  const a = bits(ip), b = bits(net!)
  if (!a || !b || a.length !== b.length) return false
  const n = len === undefined ? a.length : Number(len)
  return a.slice(0, n) === b.slice(0, n)
}

/** Someone else's station looks exactly like one that does not exist. */
export async function stationOf(req: FastifyRequest, id: string): Promise<Row> {
  if (req.actor.stationIds && !req.actor.stationIds.has(id)) throw notFound()
  const s = await one('select * from stations where id=$1', [id])
  if (!s) throw notFound()
  return s
}

export async function audit(req: FastifyRequest, action: string, target: string | null, detail: object = {}): Promise<void> {
  await q('insert into audit_log(username,action,target,detail,ip) values ($1,$2,$3,$4,$5)', [req.actor?.row?.impersonated_by ? `${req.actor.row.impersonated_by} → ${req.actor.username}` : req.actor?.username ?? null, action, target, JSON.stringify(detail), req.ip])
}

export const isStaff = (a: Actor) => a.stationIds === null
export const maskIp = (ip: string | null) => ip && (ip.includes(':') ? ip.split(':').slice(0, 3).join(':') + '::x' : ip.replace(/\.\d+$/, '.x'))
