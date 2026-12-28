import { randomBytes } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server'
import * as jose from 'jose'
import { type App, z, Id } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, createSession, settings, userActor } from '../auth.ts'
import { decrypt, encrypt, newToken, sha256 } from '../crypto.ts'
import { env } from '../env.ts'
import { ApiError, conflict, forbidden, invalid, notFound } from '../errors.ts'
import { addEvent, nodeOnline } from '../live.ts'
import { smtpSettings } from '../mail.ts'
import type { IcecastConfig } from '../icecast.ts'
import { me } from './account.ts'
import { originAllowed } from './system.ts'

type Challenge = { challenge: string; userId: string | null; until: number }
const challenges = new Map<string, Challenge>()
const keep = <T extends { until: number }>(m: Map<string, T>, v: T): string => { for (const [k, x] of m) if (x.until < Date.now()) m.delete(k); const id = randomBytes(24).toString('base64url'); m.set(id, v); return id }
const take = <T extends { until: number }>(m: Map<string, T>, id: string): T | null => { const v = m.get(id); m.delete(id); return v && v.until > Date.now() ? v : null }

type Oidc = { enabled: boolean; name: string; issuer: string; clientId: string; clientSecretEnc: string | null; scopes: string; createUsers: boolean; defaultRole: 'operator' | 'station'; skipTotp: boolean }
const oidcSettings = async () => (await one("select value from settings where key='oidc'"))?.value as Oidc | undefined
type Flow = { verifier: string; nonce: string; back: string; until: number }
const flows = new Map<string, Flow>(), codes = new Map<string, { userId: string; until: number }>()
type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; userinfo_endpoint?: string }
async function discover(issuer: string): Promise<Discovery> {
  let d: Discovery
  try { const r = await fetch(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) }); if (!r.ok) throw new Error(String(r.status)); d = await r.json() as Discovery } catch { throw new ApiError(502, 'oidc_unavailable', 'The sign-in server does not answer') }
  if (d.issuer !== issuer && d.issuer !== `${issuer}/` && `${d.issuer}/` !== issuer) throw new ApiError(502, 'oidc_invalid', 'The sign-in server has a different name than the settings')
  return d
}

export default async function (app: App) {
  const SYS = { config: { perm: 'system:write' as const } }, ANY = { config: { perm: 'any' as const } }, PUB = { config: { perm: 'public' as const, rateLimit: { max: 20, timeWindow: '1 minute' } } }
  const person = (req: FastifyRequest) => { if (req.actor.kind !== 'user') throw forbidden(); return req.actor.row }
  const enter = async (req: FastifyRequest, u: Row, how: string) => {
    if (!u.active) throw new ApiError(401, 'invalid_credentials', 'The account is not active')
    await q('update users set last_login_at=now() where id=$1', [u.id])
    const s = await createSession(u.id, req.ip)
    req.actor = await userActor(u, sha256(s.token))
    await audit(req, 'login', u.username, { how })
    return { ...s, user: await me(req.actor) }
  }

  // ---- passkeys --------------------------------------------------------------------------------------------
  /** The passkey belongs to the domain of the interface, from which the request comes. */
  const siteOf = (req: FastifyRequest) => { const o = req.headers.origin; if (!o || !originAllowed(o)) throw new ApiError(400, 'origin', 'Passkeys work only in the interface'); return { origin: o, rpID: new URL(o).hostname } }
  app.get('/auth/passkeys', ANY, async req => (await q('select * from passkeys where user_id=$1 order by created_at', [person(req).id])).map(p => ({ id: p.id, name: p.name, createdAt: p.created_at, lastUsedAt: p.last_used_at })))
  app.post('/auth/passkeys/options', ANY, async req => {
    const u = person(req), { rpID } = siteOf(req), options = await generateRegistrationOptions({ rpName: 'ORCA STREAM', rpID, userName: u.username, userID: new TextEncoder().encode(u.id), attestationType: 'none', excludeCredentials: (await q('select id, transports from passkeys where user_id=$1', [u.id])).map(p => ({ id: p.id, transports: p.transports })), authenticatorSelection: { residentKey: 'required', userVerification: 'required' } })
    return { challengeId: keep(challenges, { challenge: options.challenge, userId: u.id, until: Date.now() + 300e3 }), options }
  })
  app.post('/auth/passkeys', { ...ANY, schema: { body: z.object({ challengeId: z.string(), name: z.string().trim().min(1).max(100), response: z.any() }) } }, async (req, rep) => {
    const u = person(req), { origin, rpID } = siteOf(req), c = take(challenges, req.body.challengeId)
    if (!c || c.userId !== u.id) throw invalid('challengeId', 'expired', 'Try it again')
    const r = await verifyRegistrationResponse({ response: req.body.response, expectedChallenge: c.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }).catch(e => { throw invalid('response', 'invalid', (e as Error).message) })
    if (!r.verified || !r.registrationInfo) throw invalid('response', 'invalid', 'The passkey could not be verified')
    const k = r.registrationInfo.credential
    await q('insert into passkeys(id,user_id,public_key,counter,transports,name) values ($1,$2,$3,$4,$5,$6)', [k.id, u.id, Buffer.from(k.publicKey), k.counter, k.transports ?? [], req.body.name])
    await audit(req, 'passkey-create', u.username, { name: req.body.name })
    rep.code(201)
    return { id: k.id, name: req.body.name }
  })
  app.delete('/auth/passkeys/:id', { ...ANY, schema: { params: z.object({ id: z.string().max(1000) }) } }, async (req, rep) => { if (!await one('delete from passkeys where id=$1 and user_id=$2 returning id', [req.params.id, person(req).id])) throw notFound(); await audit(req, 'passkey-delete', req.actor.username); rep.code(204) })
  app.post('/auth/passkey/options', PUB, async req => { const options = await generateAuthenticationOptions({ rpID: siteOf(req).rpID, userVerification: 'required' }); return { challengeId: keep(challenges, { challenge: options.challenge, userId: null, until: Date.now() + 300e3 }), options } })
  app.post('/auth/passkey/login', { ...PUB, schema: { body: z.object({ challengeId: z.string(), response: z.any() }) } }, async req => {
    const { origin, rpID } = siteOf(req), c = take(challenges, req.body.challengeId), p = await one('select * from passkeys where id=$1', [String(req.body.response?.id ?? '')]), no = () => new ApiError(401, 'invalid_credentials', 'The passkey was not accepted')
    if (!c || !p) throw no()
    const r = await verifyAuthenticationResponse({ response: req.body.response, expectedChallenge: c.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true, credential: { id: p.id, publicKey: new Uint8Array(p.public_key), counter: p.counter, transports: p.transports } }).catch(() => null)
    if (!r?.verified) { await addEvent({ type: 'login-failed', detail: { ip: req.ip } }); throw no() }
    await q('update passkeys set counter=$2, last_used_at=now() where id=$1', [p.id, r.authenticationInfo.newCounter])
    // A passkey is two factors in one: the device and its lock.
    return enter(req, (await one('select * from users where id=$1', [p.user_id]))!, 'passkey')
  })

  // ---- single sign-on (OpenID Connect) ------------------------------------------------------------------------
  const oidcView = (o?: Oidc) => ({ enabled: o?.enabled ?? false, name: o?.name ?? '', issuer: o?.issuer ?? '', clientId: o?.clientId ?? '', clientSecretSet: !!o?.clientSecretEnc, scopes: o?.scopes ?? 'openid email profile', createUsers: o?.createUsers ?? false, defaultRole: o?.defaultRole ?? 'station', redirectUri: `${env.publicUrl}/api/v1/auth/oidc/callback` })
  app.get('/auth/methods', { config: { perm: 'public' } }, async () => { const o = await oidcSettings(); return { password: true, passkey: !!await one('select 1 from passkeys limit 1'), oidc: o?.enabled ? { name: o.name } : null } })
  app.get('/system/oidc', SYS, async () => oidcView(await oidcSettings()))
  app.put('/system/oidc', { ...SYS, schema: { body: z.object({ enabled: z.boolean(), name: z.string().trim().min(1).max(60), issuer: z.url({ protocol: /^https?$/ }).max(500), clientId: z.string().min(1).max(300), clientSecret: z.string().max(500).optional(), scopes: z.string().max(200).default('openid email profile'), createUsers: z.boolean().default(false), defaultRole: z.enum(['operator', 'station']).default('station') }) } }, async req => {
    const { clientSecret, ...b } = req.body, old = await oidcSettings()
    if (!b.issuer.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(b.issuer)) throw invalid('issuer', 'insecure', 'The address must start with https')
    if (b.enabled) await discover(b.issuer)
    const v = { ...b, clientSecretEnc: clientSecret === undefined ? old?.clientSecretEnc ?? null : clientSecret ? encrypt(clientSecret) : null }
    await q("insert into settings values ('oidc',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify(v)])
    await audit(req, 'oidc-update', b.issuer, { enabled: b.enabled })
    return oidcView(v as Oidc)
  })
  app.get('/auth/oidc/start', { ...PUB, schema: { querystring: z.object({ returnTo: z.url().max(500) }) } }, async (req, rep) => {
    const o = await oidcSettings()
    if (!o?.enabled) throw notFound()
    if (!originAllowed(new URL(req.query.returnTo).origin)) throw invalid('returnTo', 'invalid', 'The interface has a different address')
    const d = await discover(o.issuer), verifier = randomBytes(32).toString('base64url'), nonce = randomBytes(16).toString('base64url'), state = keep(flows, { verifier, nonce, back: req.query.returnTo, until: Date.now() + 600e3 })
    // The answer must come back to the browser that asked.
    rep.header('Set-Cookie', `orca_oidc=${state}; Path=/api/v1/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=600${env.publicUrl.startsWith('https') ? '; Secure' : ''}`)
    return rep.redirect(`${d.authorization_endpoint}${d.authorization_endpoint.includes('?') ? '&' : '?'}${new URLSearchParams({ response_type: 'code', client_id: o.clientId, redirect_uri: oidcView(o).redirectUri, scope: o.scopes, state, nonce, code_challenge: Buffer.from(sha256(verifier), 'hex').toString('base64url'), code_challenge_method: 'S256' })}`, 302)
  })
  app.get('/auth/oidc/callback', { ...PUB, schema: { hide: true, querystring: z.object({ code: z.string().max(4000).optional(), state: z.string().max(200).optional(), error: z.string().max(200).optional() }) } }, async (req, rep) => {
    const state = req.query.state ?? '', cookie = /(?:^|;\s*)orca_oidc=([^;]+)/.exec(req.headers.cookie ?? '')?.[1], f = cookie === state ? take(flows, state) : null, o = await oidcSettings()
    if (!f || !o?.enabled) throw new ApiError(400, 'expired', 'The sign-in took too long, start again')
    const back = (k: string, v: string) => rep.redirect(`${f.back}${f.back.includes('#') ? '&' : '#'}${k}=${encodeURIComponent(v)}`, 302)
    if (!req.query.code) return back('error', req.query.error ?? 'denied')
    try {
      const d = await discover(o.issuer), r = await fetch(d.token_endpoint, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: { Accept: 'application/json', ...(o.clientSecretEnc ? { Authorization: `Basic ${Buffer.from(`${encodeURIComponent(o.clientId)}:${encodeURIComponent(decrypt(o.clientSecretEnc))}`).toString('base64')}` } : {}) }, body: new URLSearchParams({ grant_type: 'authorization_code', code: req.query.code, redirect_uri: oidcView(o).redirectUri, code_verifier: f.verifier, ...(o.clientSecretEnc ? {} : { client_id: o.clientId }) }) })
      if (!r.ok) return back('error', 'token')
      const t = await r.json() as { id_token?: string }, { payload } = await jose.jwtVerify(t.id_token ?? '', jose.createRemoteJWKSet(new URL(d.jwks_uri)), { issuer: d.issuer, audience: o.clientId })
      if (payload.nonce !== f.nonce || !payload.sub) return back('error', 'nonce')
      const email = typeof payload.email === 'string' && payload.email_verified !== false ? payload.email.toLowerCase() : null
      let u = await one('select u.* from identities i join users u on u.id=i.user_id where i.provider=$1 and i.subject=$2', [d.issuer, payload.sub])
      // Accounts are joined by e-mail only when the sign-in server says that the address was verified.
      if (!u && email && payload.email_verified === true) u = await one('select * from users where lower(email)=$1', [email])
      if (!u && o.createUsers && email) u = await one("insert into users(username,email,password_hash,role) values ($1,$2,$3,$4) on conflict do nothing returning *", [String(payload.preferred_username ?? email).slice(0, 60), email, `none$${randomBytes(8).toString('hex')}$x`, o.defaultRole])
      if (!u?.active) { await addEvent({ type: 'login-failed', detail: { ip: req.ip } }); return back('error', 'unknown_user') }
      await q('insert into identities(provider,subject,user_id) values ($1,$2,$3) on conflict (provider,subject) do nothing', [d.issuer, payload.sub, u.id])
      return back('code', keep(codes, { userId: u.id, until: Date.now() + 60e3 }))
    } catch (e) { req.log.warn({ err: e }, 'oidc'); return back('error', 'failed') }
  })
  app.post('/auth/oidc/exchange', { ...PUB, schema: { body: z.object({ code: z.string().max(200) }) } }, async req => { const c = take(codes, req.body.code), u = c && await one('select * from users where id=$1', [c.userId]); if (!u) throw new ApiError(401, 'invalid_credentials', 'The sign-in took too long, start again'); return enter(req, u, 'oidc') })

  // ---- signed-in devices and acting as somebody else ------------------------------------------------------------
  const session = (s: Row, mine: string) => ({ id: s.token_hash.slice(0, 16), userId: s.user_id, username: s.username, createdAt: s.created_at, expiresAt: s.expires_at, ip: s.ip, impersonatedBy: s.impersonated_by, current: s.token_hash === mine })
  app.get('/auth/sessions', { ...ANY, schema: { querystring: z.object({ all: z.enum(['0', '1']).default('0') }) } }, async req => { const u = person(req); if (req.query.all === '1' && !req.actor.permissions.has('users:read')) throw forbidden(); return (await q('select s.*, u.username from sessions s join users u on u.id=s.user_id where expires_at>now() and ($2 or user_id=$1) order by created_at desc', [u.id, req.query.all === '1'])).map(s => session(s, req.actor.tokenHash)) })
  app.delete('/auth/sessions/:id', { ...ANY, schema: { params: z.object({ id: z.string().regex(/^[0-9a-f]{16}$/) }) } }, async (req, rep) => { const u = person(req), s = await one("delete from sessions where left(token_hash,16)=$1 and (user_id=$2 or $3) returning user_id", [req.params.id, u.id, req.actor.permissions.has('users:write')]); if (!s) throw notFound(); await audit(req, 'session-end', req.params.id); rep.code(204) })
  app.post('/users/:id/impersonate', { config: { perm: 'users:write' }, schema: { params: Id } }, async req => {
    const by = person(req), u = await one('select * from users where id=$1 and active', [req.params.id])
    if (!u) throw notFound()
    // Nobody may hide behind another administrator, and one mask is enough.
    if (u.role === 'admin' || by.impersonated_by) throw forbidden()
    await audit(req, 'impersonate', u.username)
    const token = newToken('orca_s_'), s = (await one("insert into sessions(token_hash,user_id,expires_at,ip,impersonated_by) values ($1,$2,now()+interval '1 hour',$3,$4) returning expires_at", [sha256(token), u.id, req.ip, by.username]))!
    return { token, expiresAt: s.expires_at, user: await me(await userActor({ ...u, impersonated_by: by.username, must_change_password: false }, sha256(token))) }
  })

  // ---- personal data ----------------------------------------------------------------------------------------------
  const Who = z.object({ ip: z.union([z.ipv4(), z.ipv6()]).optional(), email: z.email().optional(), username: z.string().min(2).max(100).optional() }).refine(w => w.ip || w.email || w.username, 'Fill in at least one')
  const find = async (w: z.infer<typeof Who>) => {
    const user = w.email || w.username ? await one('select * from users where lower(email)=lower($1) or lower(username)=lower($2)', [w.email ?? null, w.username ?? null]) : null
    return {
      user: user && { id: user.id, username: user.username, email: user.email, role: user.role, createdAt: user.created_at, lastLoginAt: user.last_login_at },
      listening: await q('select started_at "startedAt", ended_at "endedAt", duration, ip, user_agent "userAgent", username, country, city, mount_name "mountName" from listener_sessions where ip=$1 or lower(username)=lower($2) order by started_at desc limit 5000', [w.ip ?? null, w.username ?? null]),
      connections: await q('select connected_at "connectedAt", disconnected_at "disconnectedAt", ip, user_agent "userAgent" from source_connections where ip=$1 order by connected_at desc limit 1000', [w.ip ?? null]),
      requests: await q('select id, created_at "createdAt", name, message, status from song_requests where lower(name)=lower($1) limit 500', [w.username ?? null]),
      audit: await q('select time, action, target, ip from audit_log where username=$1 or ip=$2 order by id desc limit 1000', [user?.username ?? null, w.ip ?? null]),
      tickets: user ? await q('select t.number, t.subject, m.text, m.created_at "createdAt" from ticket_messages m join tickets t on t.id=m.ticket_id where m.username=$1 order by m.id desc limit 1000', [user.username]) : [],
    }
  }
  app.post('/privacy/search', { ...SYS, schema: { body: Who } }, async req => { const r = await find(req.body); await audit(req, 'privacy-search', null); return r })
  app.post('/privacy/erase', { ...SYS, schema: { body: z.object({ who: Who, confirm: z.literal(true) }) } }, async req => {
    const w = req.body.who, r = await find(w), n = async (sql: string, p: unknown[]) => (await one(`with x as (${sql} returning 1) select count(*) n from x`, p))!.n as number
    if (r.user) {
      if (r.user.role === 'admin') throw conflict('user', 'The account of an administrator is deleted in Users')
      await q('delete from users where id=$1', [r.user.id])
      await q("update ticket_messages set username='–' where username=$1", [r.user.username]); await q("update tickets set created_by='–' where created_by=$1", [r.user.username])
    }
    // Numbers of listeners stay, the person disappears from them. The log of actions is kept by law, without the address.
    const done = { user: r.user ? 1 : 0, listening: await n("update listener_sessions set ip=null, user_agent=null, username=null, referer=null, listener_hash=null, city=null where ip=$1 or lower(username)=lower($2)", [w.ip ?? null, w.username ?? null]), connections: await n('update source_connections set ip=null, user_agent=null where ip=$1', [w.ip ?? null]), requests: await n('delete from song_requests where lower(name)=lower($1)', [w.username ?? null]), audit: await n('update audit_log set ip=null where ip=$1 or username=$2', [w.ip ?? null, r.user?.username ?? null]) }
    await audit(req, 'privacy-erase', null, done)
    return done
  })
  app.get('/privacy/overview', SYS, async () => { const s = await settings(); return { items: [
    { data: 'listener-addresses', keptDays: s.anonymizeIpAfterDays, then: 'shortened' }, { data: 'listener-sessions', keptDays: s.sessionRetentionDays, then: 'deleted' }, { data: 'statistics', keptDays: s.statsRetentionDays, then: 'deleted', personal: false }, { data: 'source-connections', keptDays: Math.max(30, s.anonymizeIpAfterDays), then: 'shortened' },
    { data: 'audit', keptDays: 1095, then: 'deleted' }, { data: 'song-requests', keptDays: 90, then: 'deleted' }, { data: 'accounts', keptDays: null, then: 'until deleted' }, { data: 'advertising', keptDays: null, then: 'daily pseudonym, no address', personal: false }] } })

  // ---- security check ---------------------------------------------------------------------------------------------
  app.get('/security/check', SYS, async () => {
    type Item = { id: string; severity: 'ok' | 'info' | 'warning' | 'critical'; detail: string | null; link: string }
    const out: Item[] = [], add = (id: string, bad: boolean, severity: Item['severity'], link: string, detail: string | null = null) => out.push({ id, severity: bad ? severity : 'ok', detail: bad ? detail : null, link }), s = await settings()
    const users = await q('select u.*, exists (select 1 from passkeys p where p.user_id=u.id) pk from users u where active'), admins = users.filter(u => u.role === 'admin'), weak = admins.filter(u => !u.totp_enabled && !u.pk)
    add('admin_two_factor', weak.length > 0, 'critical', '/security/users', weak.map(u => u.username).join(', '))
    add('two_factor_required', !s.requireTotpRoles.includes('admin'), 'warning', '/settings')
    add('https', !env.publicUrl.startsWith('https://'), 'critical', '/domains', env.publicUrl)
    add('single_admin', admins.length < 2, 'info', '/security/users')
    add('admin_addresses', !s.adminAllowedIps.length, 'info', '/settings')
    const old = users.filter(u => u.role !== 'admin' && Date.now() - (u.last_login_at ?? u.created_at).getTime() > 180 * 86400e3); add('unused_accounts', old.length > 0, 'info', '/security/users', old.map(u => u.username).join(', '))
    const keys = await q("select * from api_keys"), forever = keys.filter(k => !k.expires_at), sleeping = keys.filter(k => Date.now() - (k.last_used_at ?? k.created_at).getTime() > 90 * 86400e3)
    add('keys_without_end', forever.length > 0, 'info', '/integrations', forever.map(k => k.name).join(', ')); add('keys_unused', sleeping.length > 0, 'warning', '/integrations', sleeping.map(k => k.name).join(', '))
    const inst = await q('select i.*, n.name node from instances i join nodes n on n.id=i.node_id'), cfg = inst.map(i => ({ i, c: i.active as IcecastConfig }))
    const def = cfg.filter(x => ['hackme', 'admin', ''].includes(x.c.authentication.adminPassword ?? '')); add('icecast_password', def.length > 0, 'critical', '/icecast', def.map(x => x.i.name).join(', '))
    const failed = (await one("select count(*) n from events where type='login-failed' and time>now()-interval '1 day'"))!.n; add('failed_logins', failed > 50, 'warning', '/security/sign-in', String(failed))
    const b = await one("select max(created_at) t from backups"); add('backup', !b?.t || Date.now() - b.t.getTime() > 3 * 86400e3, 'critical', '/settings/backups'); add('backup_copy', !(await one("select 1 from settings where key='backup-remote'")), 'warning', '/settings/backups')
    const bt = (await one("select value from settings where key='backup-test'"))?.value; add('backup_tested', !bt?.ok || Date.now() - Date.parse(bt.at) > 40 * 86400e3, 'warning', '/settings/backups', bt?.error ?? null)
    add('mail', !await smtpSettings(), 'warning', '/settings/smtp')
    const certs = (await q('select name, info from certificates')).filter(c => Date.parse(c.info.notAfter) < Date.now() + 14 * 86400e3); add('certificates', certs.length > 0, 'critical', '/domains', certs.map(c => c.name).join(', '))
    const off = (await q('select * from nodes where last_seen_at is not null')).filter(n => !nodeOnline(n.id)); add('servers_online', off.length > 0, 'critical', '/infrastructure', off.map(n => n.name).join(', '))
    const order = { critical: 0, warning: 1, info: 2, ok: 3 }
    return { checkedAt: new Date(), items: out.sort((a, b) => order[a.severity] - order[b.severity]) }
  })
}
