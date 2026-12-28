import { type App, z, Id, Paging, page } from '../http.ts'
import { q, one, tx, type Row } from '../db.ts'
import { audit, createSession, customerScope, customersOf, forgetSettings, PERMISSIONS, settings, userActor, type Actor } from '../auth.ts'
import { checkTotp, decrypt, encrypt, hashPassword, newToken, newTotpSecret, randomPassword, safeEqual, sha256, verifyPassword } from '../crypto.ts'
import { ApiError, conflict, forbidden, invalid, notFound } from '../errors.ts'
import { env } from '../env.ts'
import { sendMail } from '../mail.ts'
import { addEvent } from '../live.ts'

const Password = z.string().min(10).max(200)
const Username = z.string().trim().min(2).max(60).regex(/^[\p{L}\p{N}._@-]+$/u)

export async function me(a: Actor) {
  const u = a.row
  const ids = a.stationIds ? [...a.stationIds] : []
  return {
    id: a.id, username: a.username, role: a.role, permissions: [...a.permissions], totpEnabled: !!u.totp_enabled, customerId: u.customer_id ?? null,
    stations: ids.length ? await q('select id,name from stations where id=any($1) order by name', [ids]) : [], language: u.language ?? 'cs', theme: u.theme ?? 'system', mustChangePassword: !!u.must_change_password, impersonatedBy: u.impersonated_by ?? null,
  }
}
// Verified against when the user does not exist, so both cases take equally long.
const dummy = hashPassword('no such user')

const publicUser = (u: Row) => ({
  id: u.id, username: u.username, email: u.email, role: u.role, customerId: u.customer_id, stationIds: u.station_ids ?? [], extraPermissions: u.extra_permissions, active: u.active,
  totpEnabled: u.totp_enabled, mustChangePassword: u.must_change_password, lastLoginAt: u.last_login_at,
})
const USERS = `(select u.*, coalesce((select array_agg(station_id) from user_stations s where s.user_id=u.id),'{}') station_ids from users u) u`

const UserBody = z.object({
  username: Username, email: z.email().nullable().default(null), role: z.enum(['admin', 'operator', 'customer', 'station']), customerId: z.uuid().nullable().default(null), stationIds: z.array(z.uuid()).default([]),
  extraPermissions: z.array(z.enum(PERMISSIONS)).default([]), active: z.boolean().default(true), password: Password.optional(),
})

export default async function (app: App) {
  const slow = { rateLimit: { max: 10, timeWindow: '1 minute' } }

  app.get('/setup', { config: { perm: 'public' } }, async () => ({ needed: !(await one('select 1 from users limit 1')) }))
  app.post('/setup', { config: { perm: 'public', ...slow }, schema: { body: z.object({ token: z.string(), username: Username, password: Password, hostname: z.string().min(1).max(253).optional() }) } }, async req => {
    if (!env.setupToken || !safeEqual(req.body.token, env.setupToken)) throw forbidden()
    const hash = await hashPassword(req.body.password)
    const u = await tx(async c => {
      await c.query('lock table users in exclusive mode')
      if ((await c.query('select 1 from users limit 1')).rowCount) throw conflict('username', 'Setup is already finished')
      return (await c.query("insert into users(username,password_hash,role) values ($1,$2,'admin') returning *", [req.body.username, hash])).rows[0]
    })
    if (req.body.hostname) {
      await q("update nodes set public_host=$1 where public_host is null", [req.body.hostname])
      for (const k of ['draft', 'active']) await q(`update instances set ${k}=jsonb_set(${k},'{general,hostname}',to_jsonb($1::text)) where ${k}->'general'->>'hostname'='localhost'`, [req.body.hostname])
    }
    const s = await createSession(u.id, req.ip)
    req.actor = await userActor(u, sha256(s.token))
    await audit(req, 'setup', u.username)
    return { ...s, user: await me(req.actor) }
  })

  app.post('/auth/login', { config: { perm: 'public', ...slow }, schema: { body: z.object({ username: z.string().max(200), password: z.string().max(200), totp: z.string().max(40).optional() }) } }, async req => {
    const u = await one('select * from users where lower(username)=lower($1) or lower(email)=lower($1)', [req.body.username])
    const ok = await verifyPassword(req.body.password, u?.password_hash ?? await dummy)
    if (!u || !ok || !u.active) {
      await addEvent({ type: 'login-failed', detail: { ip: req.ip } })
      throw new ApiError(401, 'invalid_credentials', 'Wrong name or password')
    }
    if (u.totp_enabled) {
      const code = req.body.totp?.replaceAll(/[\s]/g, '')
      if (!code) throw new ApiError(401, 'totp_required', 'Enter the code from your authenticator app')
      const step = /^\d{6}$/.test(code) ? checkTotp(decrypt(u.totp_secret), code, u.totp_last_step) : null
      const used = step
        ? await one('update users set totp_last_step=$2 where id=$1 and totp_last_step<$2 returning id', [u.id, step])
        : await one('update users set recovery_hashes=array_remove(recovery_hashes,$2) where id=$1 and $2=any(recovery_hashes) returning id', [u.id, sha256(code.toUpperCase())])
      if (!used) { await addEvent({ type: 'login-failed', detail: { ip: req.ip } }); throw new ApiError(401, 'invalid_credentials', 'Wrong code') }
    }
    await q('update users set last_login_at=now() where id=$1', [u.id])
    const s = await createSession(u.id, req.ip)
    req.actor = await userActor(u, sha256(s.token))
    await audit(req, 'login', u.username)
    return { ...s, user: await me(req.actor) }
  })
  app.post('/auth/logout', { config: { perm: 'any', allowPasswordChange: true } }, async (req, rep) => { await q('delete from sessions where token_hash=$1', [req.actor.tokenHash]); rep.code(204) })
  app.get('/auth/me', { config: { perm: 'any', allowPasswordChange: true } }, req => me(req.actor))
  app.put('/auth/me', { config: { perm: 'any', allowPasswordChange: true }, schema: { body: z.object({ language: z.enum(['cs', 'en']).optional(), theme: z.enum(['light', 'dark', 'system']).optional() }) } }, async req => {
    if (req.actor.kind !== 'user') throw forbidden()
    req.actor.row = (await one('update users set language=coalesce($2,language), theme=coalesce($3,theme) where id=$1 returning *', [req.actor.id, req.body.language ?? null, req.body.theme ?? null]))!
    return me(req.actor)
  })
  const own = async (req: { actor: Actor }, password: string) => {
    if (req.actor.kind !== 'user' || req.actor.row.impersonated_by) throw forbidden()
    if (!await verifyPassword(password, req.actor.row.password_hash)) throw invalid('currentPassword', 'invalid', 'Wrong password')
  }
  app.post('/auth/change-password', { config: { perm: 'any', allowPasswordChange: true, ...slow }, schema: { body: z.object({ currentPassword: z.string().max(200), newPassword: Password }) } }, async (req, rep) => {
    await own(req, req.body.currentPassword)
    await q('update users set password_hash=$2, must_change_password=false where id=$1', [req.actor.id, await hashPassword(req.body.newPassword)])
    await q('delete from sessions where user_id=$1 and token_hash<>$2', [req.actor.id, req.actor.tokenHash])
    await audit(req, 'password-change', req.actor.username)
    rep.code(204)
  })
  app.post('/auth/totp/setup', { config: { perm: 'any', allowPasswordChange: true } }, async req => {
    if (req.actor.kind !== 'user' || req.actor.row.impersonated_by) throw forbidden()
    if (req.actor.row.totp_enabled) throw conflict('totp', 'Two-factor authentication is already on')
    const secret = newTotpSecret()
    await q('update users set totp_secret=$2 where id=$1', [req.actor.id, encrypt(secret)])
    return { secret, otpauthUrl: `otpauth://totp/ORCA%20STREAM:${encodeURIComponent(req.actor.username)}?secret=${secret}&issuer=ORCA%20STREAM` }
  })
  app.post('/auth/totp/enable', { config: { perm: 'any', allowPasswordChange: true, ...slow }, schema: { body: z.object({ code: z.string() }) } }, async req => {
    const u = req.actor.row
    const step = u.totp_secret && !u.totp_enabled ? checkTotp(decrypt(u.totp_secret), req.body.code.trim()) : null
    if (!step) throw invalid('code', 'invalid', 'Wrong code')
    const recoveryCodes = Array.from({ length: 10 }, () => randomPassword(10).toUpperCase())
    await q('update users set totp_enabled=true, totp_last_step=$2, recovery_hashes=$3 where id=$1', [u.id, step, recoveryCodes.map(sha256)])
    await audit(req, 'totp-enable', u.username)
    return { recoveryCodes }
  })
  app.post('/auth/totp/disable', { config: { perm: 'any', ...slow }, schema: { body: z.object({ password: z.string().max(200) }) } }, async (req, rep) => {
    await own(req, req.body.password)
    await q("update users set totp_enabled=false, totp_secret=null, recovery_hashes='{}' where id=$1", [req.actor.id])
    await audit(req, 'totp-disable', req.actor.username)
    rep.code(204)
  })
  app.post('/auth/forgot-password', { config: { perm: 'public', ...slow }, schema: { body: z.object({ email: z.string().max(200) }) } }, async (req, rep) => {
    rep.code(204)
    const u = await one('select * from users where lower(email)=lower($1) and active', [req.body.email])
    if (!u) return
    const token = newToken('')
    await q("insert into password_resets values ($1,$2,now()+interval '1 hour')", [sha256(token), u.id])
    const link = `${(env.corsOrigins[0] ?? env.publicUrl)}/reset-password?token=${token}`
    // Not awaited: the response time must not reveal whether the address exists.
    sendMail(u.email, u.language === 'en' ? 'ORCA STREAM: password reset' : 'ORCA STREAM: obnova hesla', u.language === 'en' ? `Set a new password within one hour:\n${link}\n\nIf you did not ask for this, ignore the message.` : `Nové heslo si do hodiny nastavte zde:\n${link}\n\nPokud jste o změnu nežádali, zprávu ignorujte.`).catch(e => req.log.error({ err: e }, 'mail'))
  })
  app.post('/auth/reset-password', { config: { perm: 'public', ...slow }, schema: { body: z.object({ token: z.string(), newPassword: Password }) } }, async (req, rep) => {
    const r = await one('delete from password_resets where token_hash=$1 returning *', [sha256(req.body.token)])
    if (!r || r.expires_at < new Date()) throw invalid('token', 'invalid', 'The link has expired')
    await q('update users set password_hash=$2, must_change_password=false where id=$1', [r.user_id, await hashPassword(req.body.newPassword)])
    await q('delete from sessions where user_id=$1', [r.user_id])
    rep.code(204)
  })

  // ---- administration of users -------------------------------------------------------------
  const saveStations = async (c: any, id: string, ids: string[]) => {
    await c.query('delete from user_stations where user_id=$1', [id])
    await c.query('insert into user_stations select $1, id from stations where id=any($2)', [id, ids])
  }
  const lastAdmin = async (id: string) => { if (!(await one("select 1 from users where role='admin' and active and id<>$1 limit 1", [id]))) throw conflict('role', 'The last administrator cannot be removed') }

  app.get('/users', { config: { perm: 'users:read' } }, async () => (await q(`select * from ${USERS} order by lower(username)`)).map(publicUser))
  app.post('/users', { config: { perm: 'users:write' }, schema: { body: UserBody } }, async (req, rep) => {
    const b = req.body, password = b.password ?? randomPassword(14), hash = await hashPassword(password)
    const u = await tx(async c => {
      const r = (await c.query('insert into users(username,email,password_hash,role,customer_id,extra_permissions,active,must_change_password) values ($1,$2,$3,$4,$5,$6,$7,true) returning *', [b.username, b.email, hash, b.role, b.customerId, b.extraPermissions, b.active])).rows[0]
      await saveStations(c, r.id, b.stationIds)
      return r
    })
    await audit(req, 'user-create', u.username, { role: b.role })
    rep.code(201)
    return { ...publicUser((await one(`select * from ${USERS} where id=$1`, [u.id]))!), ...(b.password ? {} : { temporaryPassword: password }) }
  })
  app.put('/users/:id', { config: { perm: 'users:write' }, schema: { params: Id, body: UserBody.omit({ password: true }) } }, async req => {
    const b = req.body, id = req.params.id
    if (b.role !== 'admin' || !b.active) await lastAdmin(id)
    await tx(async c => {
      if (!(await c.query('update users set username=$2,email=$3,role=$4,customer_id=$5,extra_permissions=$6,active=$7 where id=$1', [id, b.username, b.email, b.role, b.customerId, b.extraPermissions, b.active])).rowCount) throw notFound()
      await saveStations(c, id, b.stationIds)
    })
    await audit(req, 'user-update', b.username, { role: b.role, active: b.active })
    return publicUser((await one(`select * from ${USERS} where id=$1`, [id]))!)
  })
  app.delete('/users/:id', { config: { perm: 'users:write' }, schema: { params: Id } }, async (req, rep) => {
    await lastAdmin(req.params.id)
    const u = await one('delete from users where id=$1 returning username', [req.params.id])
    if (!u) throw notFound()
    await audit(req, 'user-delete', u.username)
    rep.code(204)
  })
  app.post('/users/:id/reset-password', { config: { perm: 'users:write' }, schema: { params: Id } }, async req => {
    const temporaryPassword = randomPassword(14)
    const u = await one("update users set password_hash=$2, must_change_password=true, totp_enabled=false, totp_secret=null, recovery_hashes='{}' where id=$1 returning username", [req.params.id, await hashPassword(temporaryPassword)])
    if (!u) throw notFound()
    await q('delete from sessions where user_id=$1', [req.params.id])
    await audit(req, 'user-password-reset', u.username)
    return { temporaryPassword }
  })

  // ---- customers ---------------------------------------------------------------------------
  const text = z.string().max(500).nullable().default(null)
  const CustomerBody = z.object({ name: z.string().min(1).max(200), companyId: text, vatId: text, email: text, phone: text, address: text, note: text, active: z.boolean().default(true), parentId: z.uuid().nullable().optional() })
  const CUSTOMERS = '(select c.*, (select count(*) from stations s where s.customer_id=c.id) station_count from customers c) c'
  const customer = (r: Row) => ({ id: r.id, name: r.name, ...r.data, brand: undefined, active: r.active, stationCount: r.station_count, parentId: r.parent_id })
  // Notes are for the staff.
  const shown = (a: Actor, r: Row) => { const c = customer(r); if (a.stationIds) delete c.note; return c }
  const parentOk = async (id: string | null, parent: string | null | undefined) => { if (parent && id && (parent === id || (await customersOf(id)).includes(parent))) throw invalid('parentId', 'loop', 'A customer cannot be its own partner') }
  const oneCustomer = async (id: string) => { const r = await one(`select * from ${CUSTOMERS} where id=$1`, [id]); if (!r) throw notFound(); return customer(r) }
  app.get('/customers', { config: { perm: 'customers:read' } }, async req => (await q(`select * from ${CUSTOMERS} where ($1::uuid[] is null or id=any($1)) order by lower(name)`, [await customerScope(req.actor)])).map(r => shown(req.actor, r)))
  app.get('/customers/:id', { config: { perm: 'any' }, schema: { params: Id } }, async req => { if (!req.actor.permissions.has('customers:read') && !req.actor.permissions.has('billing:read')) throw forbidden(); const s = await customerScope(req.actor); if (s && !s.includes(req.params.id)) throw notFound(); const r = await one(`select * from ${CUSTOMERS} where id=$1`, [req.params.id]); if (!r) throw notFound(); return shown(req.actor, r) })
  app.post('/customers', { config: { perm: 'customers:write' }, schema: { body: CustomerBody } }, async (req, rep) => {
    const { name, active, parentId, ...data } = req.body
    const r = await one('insert into customers(name,active,data,parent_id) values ($1,$2,$3,$4) returning id', [name, active, JSON.stringify(data), parentId ?? null])
    await audit(req, 'customer-create', name)
    rep.code(201)
    return oneCustomer(r!.id)
  })
  app.put('/customers/:id', { config: { perm: 'customers:write' }, schema: { params: Id, body: CustomerBody } }, async req => {
    const { name, active, parentId, ...data } = req.body
    await parentOk(req.params.id, parentId)
    await q('update customers set name=$2,active=$3,data=data||$4::jsonb,parent_id=case when $5 then $6 else parent_id end where id=$1', [req.params.id, name, active, JSON.stringify(data), parentId !== undefined, parentId ?? null])
    await audit(req, 'customer-update', name)
    return oneCustomer(req.params.id)
  })
  app.delete('/customers/:id', { config: { perm: 'customers:write' }, schema: { params: Id } }, async (req, rep) => {
    const r = await one('delete from customers where id=$1 returning name', [req.params.id])
    if (!r) throw notFound()
    await audit(req, 'customer-delete', r.name)
    rep.code(204)
  })

  // ---- API keys ----------------------------------------------------------------------------
  const key = (k: Row) => ({ id: k.id, name: k.name, prefix: k.prefix, permissions: k.permissions, stationIds: k.station_ids, expiresAt: k.expires_at, lastUsedAt: k.last_used_at })
  // Managing accounts and keys stays with people.
  const KEY_PERMS = PERMISSIONS.filter(p => !p.startsWith('users:') && p !== 'apikeys:write')
  app.get('/api-keys', { config: { perm: 'apikeys:write' } }, async () => (await q('select * from api_keys order by created_at desc')).map(key))
  app.post('/api-keys', { config: { perm: 'apikeys:write' }, schema: { body: z.object({ name: z.string().min(1).max(100), permissions: z.array(z.enum(KEY_PERMS)).min(1), stationIds: z.array(z.uuid()).default([]), expiresAt: z.iso.datetime({ offset: true }).nullable().default(null) }) } }, async (req, rep) => {
    const b = req.body, token = newToken('orca_k_')
    const k = await one('insert into api_keys(name,prefix,token_hash,permissions,station_ids,expires_at,created_by) values ($1,$2,$3,$4,$5,$6,$7) returning *', [b.name, token.slice(0, 13), sha256(token), b.permissions, b.stationIds, b.expiresAt, req.actor.id])
    await audit(req, 'apikey-create', b.name, { permissions: b.permissions })
    rep.code(201)
    return { ...key(k!), key: token }
  })
  app.post('/api-keys/:id/rotate', { config: { perm: 'apikeys:write' }, schema: { params: Id } }, async req => {
    const token = newToken('orca_k_')
    const k = await one("update api_keys set old_token_hash=token_hash, old_expires_at=now()+interval '24 hours', token_hash=$2, prefix=$3 where id=$1 returning *", [req.params.id, sha256(token), token.slice(0, 13)])
    if (!k) throw notFound()
    await audit(req, 'apikey-rotate', k.name)
    return { key: token }
  })
  app.delete('/api-keys/:id', { config: { perm: 'apikeys:write' }, schema: { params: Id } }, async (req, rep) => {
    const k = await one('delete from api_keys where id=$1 returning name', [req.params.id])
    if (!k) throw notFound()
    await audit(req, 'apikey-delete', k.name)
    rep.code(204)
  })

  // ---- settings, audit ---------------------------------------------------------------------
  app.get('/settings', { config: { perm: 'system:read' } }, () => settings())
  app.put('/settings', { config: { perm: 'system:write' }, schema: { body: z.object({
    statsRetentionDays: z.number().int().min(7).max(3650), sessionRetentionDays: z.number().int().min(1).max(3650), anonymizeIpAfterDays: z.number().int().min(0).max(3650), sampleIntervalSeconds: z.number().int().min(2).max(60),
    timezone: z.string().refine(t => { try { new Intl.DateTimeFormat('en', { timeZone: t }); return true } catch { return false } }, 'Unknown time zone'),
    requireTotpRoles: z.array(z.enum(['admin', 'operator', 'customer', 'station'])), adminAllowedIps: z.array(z.string().regex(/^[0-9a-f.:]+(\/\d{1,3})?$/i)),
  }) } }, async req => {
    if (req.body.requireTotpRoles.includes('admin') && !req.actor.row.totp_enabled) throw invalid('requireTotpRoles', 'self_lockout', 'Turn on two-factor authentication for yourself first')
    const { ipMatches } = await import('../auth.ts')
    if (req.body.adminAllowedIps.length && !req.body.adminAllowedIps.some(r => ipMatches(req.ip, r))) throw invalid('adminAllowedIps', 'self_lockout', `Your own address ${req.ip} is not in the list`)
    await q("insert into settings values ('general',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify(req.body)])
    forgetSettings()
    await audit(req, 'settings-update', null)
    return settings()
  })
  app.get('/audit', { config: { perm: 'audit:read' }, schema: { querystring: Paging.extend({ user: z.string().optional(), action: z.string().optional() }) } }, req =>
    page(req.query, "audit_log where ($1::text is null or username=$1) and ($2::text is null or action like $2||'%')", 'id desc', [req.query.user || null, req.query.action || null],
      r => ({ id: String(r.id), time: r.time, username: r.username, action: r.action, target: r.target, detail: r.detail, ip: r.ip })))
}
