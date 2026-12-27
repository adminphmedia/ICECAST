import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { z } from 'zod'
import { randomPassword } from './crypto.ts'

// ---- model (section 6 of the API contract) ------------------------------------------------

const str = z.string().max(2000)
const nstr = str.nullable().default(null)
const nint = z.number().int().min(0).nullable().default(null)
const nbool = z.boolean().nullable().default(null)
const list = z.array(z.string().max(200)).default([])
const port = z.number().int().min(1).max(65535)
const seconds = z.number().int().min(2).max(600)
const mountName = z.string().max(200).regex(/^\/[^\s?#"<>\\]+$/, 'must start with / and contain no spaces')
const level = z.enum(['debug', 'information', 'warning', 'error'])

export const HttpHeader = z.object({
  type: z.enum(['static', 'cors']).default('static'), name: z.string().regex(/^[A-Za-z0-9-]+$/).max(100), value: nstr, status: z.number().int().min(100).max(599).nullable().default(null),
})
export const EventBinding = z.object({
  trigger: z.string().regex(/^[a-z-]+$/), type: z.enum(['url', 'exec', 'log', 'terminate']),
  url: str.optional(), username: str.optional(), password: str.nullable().optional(), action: str.optional(), legacy: z.boolean().optional(),
  executable: str.optional(), defaultArguments: z.enum(['default', 'no_defaults', 'uri', 'uri_and_trigger', 'legacy']).optional(), arguments: z.array(str).optional(),
  prefix: str.optional(), level: level.optional(),
})
export const AuthRole = z.object({
  name: nstr, type: z.enum(['anonymous', 'static', 'legacy-password', 'htpasswd', 'url', 'enforce-auth']),
  matchMethods: list, noMatchMethods: list, matchWeb: nbool, noMatchWeb: nbool, matchAdmin: list, noMatchAdmin: list, matchOrigin: list, noMatchOrigin: list,
  allowMethods: list, denyMethods: list, allowAdmin: list, denyAdmin: list, allowWeb: nbool, allowAll: nbool, denyAll: nbool,
  connectionsPerUser: nint, connectionDuration: nint, mayAlter: list, mayNotAlter: list,
  onFailedAction: nstr, onFailedArgument: nstr, onDenyAction: nstr, onDenyArgument: nstr, managementUrl: nstr,
  httpHeaders: z.array(HttpHeader).default([]),
  options: z.object({
    username: str.optional(), password: str.nullable().optional(), userListId: z.uuid().optional(),
    clientAdd: str.optional(), clientRemove: str.optional(), actionAdd: str.optional(), actionRemove: str.optional(), headers: z.array(str).optional(), headerPrefix: str.optional(),
    headerAuth: str.optional(), headerTimelimit: str.optional(), headerMessage: str.optional(), headerAlterAction: str.optional(), headerAlterArgument: str.optional(),
  }).default({}),
})
export const ListenSocket = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), type: z.enum(['normal', 'virtual']).default('normal'), port: port.default(8000), bindAddress: nstr,
  tls: z.enum(['disabled', 'auto', 'auto_no_plain', 'rfc2817', 'rfc2818']).default('disabled'), shoutcastMount: nstr, shoutcastCompat: z.boolean().default(false),
  trustedProxies: list, clientAddress: nstr, onBehalfOf: nstr, soSndbuf: z.number().int().min(1024).max(65536).nullable().default(null), listenBacklog: z.number().int().min(1).max(128).nullable().default(null),
  roles: z.array(AuthRole).default([]), httpHeaders: z.array(HttpHeader).default([]),
})
export const Mount = z.object({
  type: z.enum(['normal', 'default']).default('normal'), managed: z.boolean().default(false), mountName: mountName.nullable().default(null), stationId: z.uuid().nullable().default(null),
  username: nstr, password: nstr, clusterPassword: nstr, maxListeners: nint, maxListenerDuration: nint,
  streamName: nstr, streamDescription: nstr, streamUrl: nstr, genre: nstr, bitrate: nstr, contentType: nstr, subtype: nstr,
  public: z.enum(['source', 'yes', 'no']).default('source'), hidden: z.boolean().default(false), allowDirectAccess: z.boolean().default(true),
  intro: nstr, fallbackMount: nstr, fallbackOverride: z.enum(['none', 'all', 'own']).default('none'), fallbackWhenFull: z.boolean().default(false),
  dumpFile: nstr, dumpFileInterpolation: z.enum(['default', 'none', 'strftime', 'uuid']).default('default'), dumpFileSizeLimit: nint, dumpFileTimeLimit: nint,
  burstSize: nint, queueSize: nint, sourceTimeout: nint, icyMetadataInterval: nint, charset: nstr, maxHistory: nint, onConnect: nstr, onDisconnect: nstr,
  roles: z.array(AuthRole).default([]), httpHeaders: z.array(HttpHeader).default([]), events: z.array(EventBinding).default([]),
})
const Upstream = z.object({
  type: z.enum(['normal', 'default']).default('normal'), uri: nstr, server: nstr, port: port.nullable().default(null), mount: nstr, username: nstr, password: nstr, bindAddress: nstr, relayShoutcastMetadata: z.boolean().default(true),
})
export const Relay = z.object({ localMount: mountName, onDemand: z.boolean().default(false), upstreams: z.array(Upstream).min(1) })

export const sections = {
  general: z.object({ hostname: z.string().min(1).max(253), location: str, admin: str, serverId: nstr, fileserve: z.boolean() }),
  limits: z.object({
    clients: z.number().int().min(1).max(1_000_000), sources: z.number().int().min(1).max(10_000), queueSize: z.number().int().min(1024), burstSize: z.number().int().min(0), bodySize: z.number().int().min(0),
    clientTimeout: seconds, headerTimeout: seconds, sourceTimeout: seconds, bodyTimeout: seconds, serverIdleTimeout: z.number().int().min(15).max(3600),
  }),
  authentication: z.object({ sourcePassword: nstr, relayUser: str, relayPassword: nstr, adminUser: z.string().min(1).max(100), adminPassword: nstr, shoutcastUser: str, roles: z.array(AuthRole).default([]) }),
  listenSockets: z.array(ListenSocket).min(1),
  httpHeaders: z.array(HttpHeader),
  mounts: z.array(Mount),
  relays: z.array(Relay),
  master: z.object({ enabled: z.boolean(), server: nstr, port, updateInterval: z.number().int().min(15).max(3600), username: str, password: nstr, relaysOnDemand: z.boolean() }),
  directories: z.array(z.object({ url: z.url(), timeout: seconds.default(15), touchInterval: z.number().int().min(30).max(3600).default(600), listenSocketId: nstr })),
  paths: z.object({
    allowIp: list, denyIp: list, mimeTypes: nstr, geoipEnabled: z.boolean().default(false),
    resources: z.array(z.object({
      source: str, destination: nstr, prefixMatch: z.boolean().default(false), listenSocketId: nstr, port: port.nullable().default(null), bindAddress: nstr, vhost: nstr, omode: z.enum(['default', 'normal', 'legacy', 'strict']).default('default'),
    })).default([]),
  }),
  logging: z.object({
    accessLog: z.boolean(), errorLog: z.boolean(), playlistLog: z.boolean(), logLevel: level, logSize: z.number().int().min(0), logArchive: z.boolean(),
    memoryBacklog: z.object({ error: z.number().int().min(8).max(1024), access: z.number().int().min(8).max(1024), playlist: z.number().int().min(8).max(1024) }),
  }),
  security: z.object({
    tlsCertificateId: z.uuid().nullable().default(null), tlsAllowedCiphers: nstr,
    prngSeeds: z.array(z.object({ type: z.enum(['profile', 'device', 'read-once', 'read-write', 'static']), value: nstr, size: nint })).default([]),
  }),
  events: z.array(EventBinding),
} as const
export const IcecastConfig = z.object(sections)
export type IcecastConfig = z.infer<typeof IcecastConfig>
export type Mount = z.infer<typeof Mount>
export type Relay = z.infer<typeof Relay>
type Role = z.infer<typeof AuthRole>
type Event = z.infer<typeof EventBinding>
type Header = z.infer<typeof HttpHeader>
export type SectionName = keyof typeof sections

export function defaultConfig(hostname = 'localhost', portNumber = 8000): IcecastConfig {
  return IcecastConfig.parse({
    general: { hostname, location: 'Česko', admin: 'admin@example.org', serverId: null, fileserve: true },
    limits: { clients: 2000, sources: 100, queueSize: 524288, burstSize: 65536, bodySize: 4096, clientTimeout: 30, headerTimeout: 15, sourceTimeout: 10, bodyTimeout: 25, serverIdleTimeout: 300 },
    authentication: { sourcePassword: randomPassword(), relayUser: 'relay', relayPassword: randomPassword(), adminUser: 'admin', adminPassword: randomPassword(), shoutcastUser: 'source' },
    listenSockets: [{ id: 'main', port: portNumber }],
    httpHeaders: ['Access-Control-Allow-Origin', 'Access-Control-Allow-Headers', 'Access-Control-Expose-Headers'].map(name => ({ type: 'cors', name })),
    mounts: [], relays: [], events: [], directories: [],
    master: { enabled: false, server: null, port: 8000, updateInterval: 120, username: 'relay', password: null, relaysOnDemand: false },
    paths: { allowIp: [], denyIp: [], mimeTypes: null, geoipEnabled: false, resources: [{ source: '/', destination: '/status.xsl' }] },
    logging: { accessLog: true, errorLog: true, playlistLog: true, logLevel: 'information', logSize: 10000, logArchive: false, memoryBacklog: { error: 64, access: 64, playlist: 64 } },
    security: { tlsCertificateId: null, tlsAllowedCiphers: null, prngSeeds: [{ type: 'profile', value: 'linux', size: null }] },
  })
}

// ---- secrets ------------------------------------------------------------------------------

export const MASK = '********'
const isSecret = (key: string, parent: any) => /password$/i.test(key) || (key === 'value' && parent?.type === 'static' && 'size' in parent)

export function mask<T>(v: T): T {
  if (Array.isArray(v)) return v.map(mask) as T
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isSecret(k, v) && typeof x === 'string' && x ? MASK : mask(x)])) as T
  return v
}

const identity = (x: any) => (x && typeof x === 'object' ? x.id ?? x.mountName ?? x.localMount ?? (x.trigger && `${x.trigger}|${x.type}|${x.url}`) ?? (x.options && `${x.name}|${x.type}|${x.options.username}`) ?? x.uri : undefined)
/** Puts stored secrets back where the client sent the mask. Array items are matched by identity, then by position. */
export function unmask<T>(next: T, prev: any): T {
  if (Array.isArray(next)) {
    return next.map((x, i) => {
      const id = identity(x)
      return unmask(x, Array.isArray(prev) ? (id !== undefined ? prev.find(p => identity(p) === id) : undefined) ?? prev[i] : undefined)
    }) as T
  }
  if (next && typeof next === 'object') {
    return Object.fromEntries(Object.entries(next).map(([k, x]) => [k, x === MASK && isSecret(k, next) ? prev?.[k] ?? null : unmask(x, prev?.[k])])) as T
  }
  return next
}

// ---- validation ---------------------------------------------------------------------------

export type Issue = { path: string; code: string; message: string }

export function validateConfig(c: IcecastConfig): { errors: Issue[]; warnings: Issue[] } {
  const errors: Issue[] = [], warnings: Issue[] = []
  const err = (path: string, code: string, message: string) => errors.push({ path, code, message })
  const warn = (path: string, code: string, message: string) => warnings.push({ path, code, message })
  const ports = new Map<string, number>(), ids = new Set(c.listenSockets.map(s => s.id))
  if (ids.size !== c.listenSockets.length) err('listenSockets', 'duplicate_id', 'Listen socket ids must be unique')
  if (!c.listenSockets.some(s => s.type === 'normal')) err('listenSockets', 'no_real_socket', 'At least one normal socket is required')
  c.listenSockets.forEach((s, i) => {
    if (s.type === 'normal') for (const p of s.shoutcastMount && !s.shoutcastCompat ? [s.port, s.port + 1] : [s.port]) {
      const k = `${s.bindAddress ?? '*'}:${p}`
      if (ports.has(k)) err(`listenSockets.${i}.port`, 'port_in_use', `Port ${p} is already used by another socket`)
      ports.set(k, i)
      if (p < 1024) err(`listenSockets.${i}.port`, 'privileged_port', 'Ports below 1024 are not available; use HTTPS through the gateway')
    }
    if (s.tls !== 'disabled' && s.tls !== 'auto' && !c.security.tlsCertificateId) err(`listenSockets.${i}.tls`, 'tls_certificate_missing', 'TLS needs a certificate in Security')
    for (const t of s.trustedProxies) if (!ids.has(t)) err(`listenSockets.${i}.trustedProxies`, 'unknown_socket', `No socket with id ${t}`)
    if (s.onBehalfOf && !ids.has(s.onBehalfOf)) err(`listenSockets.${i}.onBehalfOf`, 'unknown_socket', `No socket with id ${s.onBehalfOf}`)
  })
  if (c.limits.burstSize >= c.limits.queueSize) err('limits.burstSize', 'burst_too_large', 'Burst size must be smaller than queue size')
  const names = new Map<string, Mount>()
  let defaults = 0
  c.mounts.forEach((m, i) => {
    const p = `mounts.${i}`
    if (m.type === 'default') {
      if (++defaults > 1) err(p, 'duplicate_default', 'Only one default mount is allowed')
      if (m.mountName) err(`${p}.mountName`, 'default_has_name', 'The default mount has no name')
      return
    }
    if (!m.mountName) return err(`${p}.mountName`, 'required', 'Mount name is required')
    if (/^\/admin(\/|\.cgi|$)/.test(m.mountName)) err(`${p}.mountName`, 'reserved', '/admin is reserved')
    if (names.has(m.mountName)) err(`${p}.mountName`, 'duplicate', `Mount ${m.mountName} is defined twice`)
    names.set(m.mountName, m)
    if ((m.burstSize ?? c.limits.burstSize) >= (m.queueSize ?? c.limits.queueSize)) err(`${p}.burstSize`, 'burst_too_large', 'Burst size must be smaller than queue size')
    if (m.fallbackWhenFull && !m.fallbackMount) warn(`${p}.fallbackWhenFull`, 'no_fallback', 'Has no effect without a fallback mount')
  })
  c.mounts.forEach((m, i) => {
    const seen = new Set<string>()
    for (let cur: Mount | undefined = m; cur?.fallbackMount; cur = names.get(cur.fallbackMount)) {
      if (cur.mountName === null) break
      if (seen.has(cur.mountName)) { err(`mounts.${i}.fallbackMount`, 'fallback_loop', 'Fallback mounts form a loop'); break }
      seen.add(cur.mountName)
    }
  })
  c.relays.forEach((r, i) => {
    r.upstreams.forEach((u, j) => { if (u.type === 'normal' && !u.uri && !u.server) err(`relays.${i}.upstreams.${j}`, 'required', 'Address of the source server is required') })
  })
  if (c.master.enabled && !c.master.server) err('master.server', 'required', 'Master server address is required')
  for (const [k, pw] of [['sourcePassword', c.authentication.sourcePassword], ['adminPassword', c.authentication.adminPassword]] as const) {
    if (!pw) err(`authentication.${k}`, 'required', 'Password is required')
    else if (/^(hackme|password|admin|changeme)$/i.test(pw)) err(`authentication.${k}`, 'default_password', 'Default passwords are not allowed')
    else if (pw.length < 10) warn(`authentication.${k}`, 'weak_password', 'Password is short')
  }
  if (/^(localhost|127\.|0\.0\.0\.0)/.test(c.general.hostname)) warn('general.hostname', 'hostname_localhost', 'Set the public host name, otherwise playlists point to localhost')
  if (c.directories.length && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.general.admin)) err('general.admin', 'yp_admin_email_invalid', 'Directories require a working contact e-mail')
  const checkRoles = (roles: Role[], path: string) => roles.forEach((r, i) => {
    if (r.type === 'static' && (!r.options.username || !r.options.password)) err(`${path}.${i}.options`, 'required', 'Name and password are required')
    if (r.type === 'htpasswd' && !r.options.userListId) err(`${path}.${i}.options.userListId`, 'required', 'Choose a user list')
    if (r.type === 'url' && !r.options.clientAdd && !r.options.clientRemove) err(`${path}.${i}.options.clientAdd`, 'required', 'A URL is required')
  })
  checkRoles(c.authentication.roles, 'authentication.roles')
  c.mounts.forEach((m, i) => checkRoles(m.roles, `mounts.${i}.roles`))
  const checkEvents = (events: Event[], path: string) => events.forEach((e, i) => {
    if (e.type === 'url' && !e.url) err(`${path}.${i}.url`, 'required', 'URL is required')
    if (e.type === 'exec' && !e.executable) err(`${path}.${i}.executable`, 'required', 'Program is required')
  })
  checkEvents(c.events, 'events')
  c.mounts.forEach((m, i) => checkEvents(m.events, `mounts.${i}.events`))
  return { errors, warnings }
}

// ---- XML output ---------------------------------------------------------------------------

const esc = (v: unknown) => String(v).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
class Xml {
  lines: string[] = []
  depth = 0
  private pad() { return '    '.repeat(this.depth) }
  private at(attrs: Record<string, unknown>) {
    return Object.entries(attrs).filter(([, v]) => v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)).map(([k, v]) => ` ${k}="${esc(Array.isArray(v) ? v.join(',') : v)}"`).join('')
  }
  leaf(name: string, v: unknown, attrs: Record<string, unknown> = {}) {
    if (v === null || v === undefined || v === '') return
    this.lines.push(`${this.pad()}<${name}${this.at(attrs)}>${esc(v)}</${name}>`)
  }
  empty(name: string, attrs: Record<string, unknown>) { this.lines.push(`${this.pad()}<${name}${this.at(attrs)}/>`) }
  block(name: string, attrs: Record<string, unknown>, fn: () => void) {
    const start = this.lines.length
    this.lines.push(`${this.pad()}<${name}${this.at(attrs)}>`)
    this.depth++; fn(); this.depth--
    if (this.lines.length === start + 1) this.lines[start] = `${this.pad()}<${name}${this.at(attrs)}/>`
    else this.lines.push(`${this.pad()}</${name}>`)
  }
}

export type RenderContext = {
  dataDir: string           // instance directory on the node
  webRoot: string
  adminRoot: string
  reportDb: string
  geoipPath: string | null
  hasCertificate: boolean
}
const wildcard = (v: boolean | null) => (v === null ? null : v ? '*' : 'false')

function headers(x: Xml, h: Header[]) {
  if (h.length) x.block('http-headers', {}, () => h.forEach(i => x.empty('header', { type: i.type === 'cors' ? 'cors' : null, name: i.name, value: i.value, status: i.status })))
}
function roles(x: Xml, rs: Role[], ctx: RenderContext) {
  for (const r of rs) {
    const o = r.options
    x.block('role', {
      type: r.type, name: r.name, 'management-url': r.managementUrl, 'match-method': r.matchMethods, 'nomatch-method': r.noMatchMethods, 'match-web': wildcard(r.matchWeb), 'nomatch-web': wildcard(r.noMatchWeb),
      'match-admin': r.matchAdmin, 'nomatch-admin': r.noMatchAdmin, 'match-origin': r.matchOrigin, 'nomatch-origin': r.noMatchOrigin, 'may-alter': r.mayAlter, 'may-not-alter': r.mayNotAlter,
      // *-all first: Icecast applies attributes in order, so the specific ones below refine it
      'allow-all': r.allowAll ? '*' : null, 'deny-all': r.denyAll ? '*' : null, 'allow-method': r.allowMethods, 'deny-method': r.denyMethods, 'allow-admin': r.allowAdmin, 'deny-admin': r.denyAdmin,
      'allow-web': r.allowWeb === true ? '*' : null, 'deny-web': r.allowWeb === false ? '*' : null, 'connections-per-user': r.connectionsPerUser, 'connection-duration': r.connectionDuration,
    }, () => {
      const opt = (name: string, value: unknown) => { if (value !== undefined && value !== null && value !== '') x.empty('option', { name, value }) }
      if (r.type === 'htpasswd') opt('filename', `${ctx.dataDir}/auth/${o.userListId}.htpasswd`)
      else {
        opt('username', o.username); opt('password', o.password)
        opt('client_add', o.clientAdd); opt('client_remove', o.clientRemove); opt('action_add', o.actionAdd); opt('action_remove', o.actionRemove)
        if (o.headers?.length) opt('headers', o.headers.join(','))
        opt('header_prefix', o.headerPrefix); opt('header_auth', o.headerAuth); opt('header_timelimit', o.headerTimelimit); opt('header_message', o.headerMessage)
        opt('header_alter_action', o.headerAlterAction); opt('header_alter_argument', o.headerAlterArgument)
      }
      x.leaf('on-failed-action', r.onFailedAction); x.leaf('on-failed-argument', r.onFailedArgument); x.leaf('on-deny-action', r.onDenyAction); x.leaf('on-deny-argument', r.onDenyArgument)
      headers(x, r.httpHeaders)
    })
  }
}
/** A mount with a listener list or URL check must not let everybody else in through the server-wide anonymous role. */
function guarded(rs: Role[]): Role[] {
  const checks = rs.some(r => r.type === 'htpasswd' || r.type === 'url'), decided = rs.some(r => r.type === 'anonymous' || r.type === 'enforce-auth')
  return checks && !decided ? [...rs, AuthRole.parse({ type: 'anonymous', matchMethods: ['get', 'post', 'head', 'options'], denyAll: true })] : rs
}
function eventBindings(x: Xml, es: Event[]) {
  if (es.length) x.block('event-bindings', {}, () => es.forEach(e => x.block('event', { type: e.type, trigger: e.trigger }, () => {
    const opt = (name: string, value: unknown) => { if (value !== undefined && value !== null && value !== '') x.empty('option', { name, value }) }
    if (e.type === 'url') { opt('url', e.url); opt('username', e.username); opt('password', e.password); opt('action', e.action); if (e.legacy !== undefined) opt('legacy', e.legacy) }
    if (e.type === 'exec') { opt('executable', e.executable); opt('default_arguments', e.defaultArguments); e.arguments?.forEach(a => x.empty('option', { type: 'argument', value: a })) }
    if (e.type === 'log') { opt('prefix', e.prefix); opt('level', e.level) }
  })))
}
const flag = (v: boolean) => (v ? 'true' : 'false')

export function renderIcecast(c: IcecastConfig, ctx: RenderContext): string {
  const x = new Xml()
  x.block('icecast', {}, () => {
    const g = c.general, l = c.limits, a = c.authentication
    x.leaf('location', g.location); x.leaf('admin', g.admin); x.leaf('hostname', g.hostname); x.leaf('server-id', g.serverId); x.leaf('fileserve', flag(g.fileserve))
    x.block('limits', {}, () => {
      x.leaf('clients', l.clients); x.leaf('sources', l.sources); x.leaf('queue-size', l.queueSize); x.leaf('burst-size', l.burstSize); x.leaf('bodysize', l.bodySize)
      x.leaf('client-timeout', l.clientTimeout); x.leaf('header-timeout', l.headerTimeout); x.leaf('source-timeout', l.sourceTimeout); x.leaf('body-timeout', l.bodyTimeout); x.leaf('server-idle-timeout', l.serverIdleTimeout)
    })
    x.block('authentication', {}, () => {
      x.leaf('source-password', a.sourcePassword); x.leaf('relay-user', a.relayPassword ? a.relayUser : null); x.leaf('relay-password', a.relayPassword)
      x.leaf('admin-user', a.adminUser); x.leaf('admin-password', a.adminPassword); x.leaf('shoutcast-user', a.shoutcastUser); roles(x, a.roles, ctx)
    })
    for (const s of c.listenSockets) x.block('listen-socket', { id: s.id, type: s.type === 'virtual' ? 'virtual' : null, 'on-behalf-of': s.onBehalfOf && `#${s.onBehalfOf}` }, () => {
      if (s.type === 'normal') { x.leaf('port', s.port); x.leaf('bind-address', s.bindAddress); x.leaf('tls', s.tls) }
      x.leaf('client-address', s.clientAddress); s.trustedProxies.forEach(t => x.leaf('trusted-proxy', `#${t}`))
      x.leaf('shoutcast-mount', s.shoutcastMount); if (s.shoutcastCompat) x.leaf('shoutcast-compat', 'true')
      x.leaf('so-sndbuf', s.soSndbuf); x.leaf('listen-backlog', s.listenBacklog)
      if (s.roles.length) x.block('authentication', {}, () => roles(x, s.roles, ctx))
      headers(x, s.httpHeaders)
    })
    headers(x, c.httpHeaders)
    if (c.master.enabled) {
      x.leaf('master-server', c.master.server); x.leaf('master-server-port', c.master.port); x.leaf('master-update-interval', c.master.updateInterval); x.leaf('master-username', c.master.username); x.leaf('master-password', c.master.password)
    }
    // Also the pause before a failed relay is tried again: without a master server it can be short.
    else x.leaf('master-update-interval', 15)
    x.leaf('relays-on-demand', flag(c.master.relaysOnDemand))
    for (const r of c.relays) x.block('relay', {}, () => {
      x.leaf('local-mount', r.localMount); x.leaf('on-demand', flag(r.onDemand))
      for (const u of r.upstreams) x.block('upstream', { type: u.type }, () => {
        x.leaf('uri', u.uri); x.leaf('server', u.server); x.leaf('port', u.port); x.leaf('mount', u.mount); x.leaf('username', u.username); x.leaf('password', u.password); x.leaf('bind', u.bindAddress); x.leaf('relay-shoutcast-metadata', flag(u.relayShoutcastMetadata))
      })
    })
    for (const m of c.mounts) x.block('mount', { type: m.type }, () => {
      x.leaf('mount-name', m.mountName); x.leaf('username', m.username); x.leaf('password', m.password); x.leaf('cluster-password', m.clusterPassword)
      x.leaf('max-listeners', m.maxListeners); x.leaf('max-listener-duration', m.maxListenerDuration)
      x.leaf('stream-name', m.streamName); x.leaf('stream-description', m.streamDescription); x.leaf('stream-url', m.streamUrl); x.leaf('genre', m.genre); x.leaf('bitrate', m.bitrate); x.leaf('type', m.contentType); x.leaf('subtype', m.subtype)
      if (m.public !== 'source') x.leaf('public', flag(m.public === 'yes'))
      if (m.hidden) x.leaf('hidden', 'true')
      if (!m.allowDirectAccess) x.leaf('allow-direct-access', 'false')
      x.leaf('intro', m.intro); x.leaf('fallback-mount', m.fallbackMount); if (m.fallbackMount) { x.leaf('fallback-override', m.fallbackOverride); x.leaf('fallback-when-full', flag(m.fallbackWhenFull)) }
      if (m.dumpFile) { x.leaf('dump-file', `${ctx.dataDir}/recordings/${m.dumpFile.replace(/\.\.|\//g, '_')}`, { interpolation: m.dumpFileInterpolation === 'default' ? null : m.dumpFileInterpolation }); x.leaf('dump-file-size-limit', m.dumpFileSizeLimit); x.leaf('dump-file-time-limit', m.dumpFileTimeLimit) }
      x.leaf('burst-size', m.burstSize); x.leaf('queue-size', m.queueSize); x.leaf('source-timeout', m.sourceTimeout); x.leaf('icy-metadata-interval', m.icyMetadataInterval); x.leaf('charset', m.charset); x.leaf('max-history', m.maxHistory)
      x.leaf('on-connect', m.onConnect); x.leaf('on-disconnect', m.onDisconnect)
      if (m.roles.length) x.block('authentication', {}, () => roles(x, guarded(m.roles), ctx))
      headers(x, m.httpHeaders); eventBindings(x, m.events)
    })
    for (const d of c.directories) x.block('yp-directory', { url: d.url }, () => {
      x.empty('option', { name: 'timeout', value: d.timeout }); x.empty('option', { name: 'touch-interval', value: d.touchInterval }); if (d.listenSocketId) x.empty('option', { name: 'listen-socket', value: `#${d.listenSocketId}` })
    })
    eventBindings(x, c.events)
    x.block('paths', {}, () => {
      x.leaf('logdir', `${ctx.dataDir}/log`); x.leaf('webroot', ctx.webRoot); x.leaf('adminroot', ctx.adminRoot); x.leaf('reportxmldb', ctx.reportDb)
      if (c.paths.allowIp.length) x.leaf('allow-ip', `${ctx.dataDir}/allow-ip`)
      if (c.paths.denyIp.length) x.leaf('deny-ip', `${ctx.dataDir}/deny-ip`)
      x.leaf('mime-types', c.paths.mimeTypes ?? '/etc/mime.types'); if (c.paths.geoipEnabled) x.leaf('geoipdb', ctx.geoipPath)
      for (const r of c.paths.resources) x.empty('resource', { source: r.source, destination: r.destination, prefixmatch: r.prefixMatch ? 'true' : null, 'listen-socket': r.listenSocketId && `#${r.listenSocketId}`, port: r.port, 'bind-address': r.bindAddress, vhost: r.vhost, omode: r.omode === 'default' ? null : r.omode })
    })
    x.block('logging', {}, () => {
      const o = c.logging
      // access.log is always written: listening statistics are computed from it
      x.leaf('accesslog', 'access.log'); x.leaf('errorlog', 'error.log'); if (o.playlistLog) x.leaf('playlistlog', 'playlist.log')
      x.leaf('loglevel', o.logLevel); x.leaf('logsize', o.logSize); x.leaf('logarchive', flag(o.logArchive))
      for (const k of ['error', 'access', 'playlist'] as const) x.leaf('memorybacklog', o.memoryBacklog[k], { logfile: k })
    })
    x.block('security', {}, () => {
      x.leaf('chroot', 'false')
      if (ctx.hasCertificate) x.block('tls-context', {}, () => { x.leaf('tls-certificate', `${ctx.dataDir}/tls.crt`); x.leaf('tls-key', `${ctx.dataDir}/tls.key`); x.leaf('tls-allowed-ciphers', c.security.tlsAllowedCiphers) })
      c.security.prngSeeds.forEach(s => x.leaf('prng-seed', s.value, { type: s.type, size: s.size }))
    })
  })
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!-- Generated by ORCA STREAM. Manual edits are overwritten. -->\n${x.lines.join('\n')}\n`
}

/** Icecast KH has its own dialect: no roles, listen-socket ids or event-bindings, but per-mount rate limits. */
export function renderKh(c: IcecastConfig, ctx: RenderContext, rates: Record<string, number> = {}): string {
  const x = new Xml()
  x.block('icecast', {}, () => {
    const l = c.limits, a = c.authentication
    x.leaf('location', c.general.location); x.leaf('admin', c.general.admin); x.leaf('hostname', c.general.hostname); x.leaf('server-id', c.general.serverId); x.leaf('fileserve', c.general.fileserve ? 1 : 0)
    x.block('limits', {}, () => {
      x.leaf('clients', l.clients); x.leaf('sources', l.sources); x.leaf('queue-size', l.queueSize); x.leaf('burst-size', l.burstSize); x.leaf('client-timeout', l.clientTimeout); x.leaf('header-timeout', l.headerTimeout); x.leaf('source-timeout', l.sourceTimeout)
    })
    x.block('authentication', {}, () => { x.leaf('source-password', a.sourcePassword); x.leaf('relay-user', a.relayUser); x.leaf('relay-password', a.relayPassword); x.leaf('admin-user', a.adminUser); x.leaf('admin-password', a.adminPassword) })
    for (const s of c.listenSockets) if (s.type === 'normal') x.block('listen-socket', {}, () => { x.leaf('port', s.port); x.leaf('bind-address', s.bindAddress); if (s.tls !== 'disabled' && s.tls !== 'auto') x.leaf('ssl', 1); x.leaf('shoutcast-mount', s.shoutcastMount) })
    if (c.master.enabled) { x.leaf('master-server', c.master.server); x.leaf('master-server-port', c.master.port); x.leaf('master-update-interval', c.master.updateInterval); x.leaf('master-username', c.master.username); x.leaf('master-password', c.master.password) }
    for (const r of c.relays) x.block('relay', {}, () => {
      x.leaf('local-mount', r.localMount); x.leaf('on-demand', r.onDemand ? 1 : 0)
      for (const u of r.upstreams.filter(u => u.type === 'normal')) {
        const uri = u.uri ? new URL(u.uri) : null
        x.block('master', {}, () => { x.leaf('ip', uri?.hostname ?? u.server); x.leaf('port', uri ? Number(uri.port || 80) : u.port ?? 8000); x.leaf('mount', uri?.pathname ?? u.mount) })
      }
      const cred = r.upstreams.find(u => u.username); x.leaf('username', cred?.username); x.leaf('password', cred?.password)
    })
    for (const m of c.mounts) if (m.mountName) x.block('mount', {}, () => {
      const src = m.roles.find(r => r.type === 'static' && r.allowMethods.includes('source'))
      const user = m.username ?? src?.options.username
      x.leaf('mount-name', m.mountName); if (user !== 'source') x.leaf('username', user); x.leaf('password', m.password ?? src?.options.password)
      x.leaf('max-listeners', m.maxListeners); x.leaf('max-listener-duration', m.maxListenerDuration); if (rates[m.mountName!]) x.leaf('limit-rate', rates[m.mountName!])
      x.leaf('stream-name', m.streamName); x.leaf('stream-description', m.streamDescription); x.leaf('stream-url', m.streamUrl); x.leaf('genre', m.genre); x.leaf('bitrate', m.bitrate); x.leaf('type', m.contentType)
      if (m.public !== 'source') x.leaf('public', m.public === 'yes' ? 1 : 0)
      if (m.hidden) x.leaf('hidden', 1)
      x.leaf('intro', m.intro); x.leaf('fallback-mount', m.fallbackMount); if (m.fallbackMount) { x.leaf('fallback-override', m.fallbackOverride === 'none' ? 0 : 1); x.leaf('fallback-when-full', m.fallbackWhenFull ? 1 : 0) }
      x.leaf('burst-size', m.burstSize); x.leaf('queue-size', m.queueSize); x.leaf('source-timeout', m.sourceTimeout); x.leaf('charset', m.charset)
      const lists = m.roles.find(r => r.type === 'htpasswd')
      if (lists) x.block('authentication', { type: 'htpasswd' }, () => x.empty('option', { name: 'filename', value: `${ctx.dataDir}/auth/${lists.options.userListId}.htpasswd` }))
    })
    x.block('paths', {}, () => {
      x.leaf('basedir', '/opt/icecast-kh/share/icecast'); x.leaf('logdir', `${ctx.dataDir}/log`); x.leaf('webroot', '/opt/icecast-kh/share/icecast/web'); x.leaf('adminroot', '/opt/icecast-kh/share/icecast/admin')
      if (c.paths.allowIp.length) x.leaf('allow-ip', `${ctx.dataDir}/allow-ip`)
      if (c.paths.denyIp.length) x.leaf('deny-ip', `${ctx.dataDir}/deny-ip`)
      if (ctx.hasCertificate) { x.leaf('ssl-certificate', `${ctx.dataDir}/tls.crt`); x.leaf('ssl-private-key', `${ctx.dataDir}/tls.key`) }
      for (const r of c.paths.resources) if (r.destination) x.empty('alias', { source: r.source, dest: r.destination })
    })
    x.block('logging', {}, () => {
      x.leaf('accesslog', 'access.log'); x.leaf('errorlog', 'error.log'); if (c.logging.playlistLog) x.leaf('playlistlog', 'playlist.log')
      x.leaf('loglevel', { error: 1, warning: 2, information: 3, debug: 4 }[c.logging.logLevel]); x.leaf('logsize', c.logging.logSize); x.leaf('logarchive', c.logging.logArchive ? 1 : 0)
    })
  })
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!-- Generated by ORCA STREAM. Manual edits are overwritten. -->\n${x.lines.join('\n')}\n`
}

// ---- XML import (own exports, Icecast 2.4 and 2.5 files) ------------------------------------

const MANY = new Set(['listen-socket', 'mount', 'relay', 'upstream', 'role', 'option', 'header', 'event', 'yp-directory', 'directory', 'resource', 'alias', 'trusted-proxy', 'prng-seed', 'memorybacklog'])

export function importXml(xml: string, base: IcecastConfig): { config: IcecastConfig; ignored: string[] } {
  if (/<!(DOCTYPE|ENTITY)/i.test(xml)) throw new Error('DOCTYPE is not allowed')
  const ok = XMLValidator.validate(xml)
  if (ok !== true) throw new Error(`Line ${ok.err.line}: ${ok.err.msg}`)
  const doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', parseTagValue: false, parseAttributeValue: false, htmlEntities: true, isArray: n => MANY.has(n) }).parse(xml)
  const r = doc.icecast
  if (!r || typeof r !== 'object') throw new Error('Root element <icecast> not found')
  const ignored: string[] = []
  const text = (v: any): string | null => { const t = v && typeof v === 'object' ? v['#text'] : v; return t === undefined || t === null || t === '' ? null : String(t) }
  const num = (v: any) => { const t = text(v); return t === null || !/^-?\d+$/.test(t) ? null : Math.max(0, Number(t)) }
  const yes = (v: any, d = false) => { const t = text(v); return t === null ? d : /^(1|true|yes|on|\*|all)$/i.test(t) }
  const csv = (v: any) => (v ? String(v).split(',').map(s => s.trim()).filter(Boolean) : [])
  const ref = (v: any) => { const t = text(v); return t ? t.replace(/^#/, '') : null }
  const hdrs = (n: any) => (n?.header ?? []).map((h: any) => ({ type: h['@type'] === 'cors' ? 'cors' : 'static', name: h['@name'], value: h['@value'] ?? null, status: h['@status'] ? Number(h['@status']) : null }))
  const opts = (n: any): Record<string, string> => Object.fromEntries((n?.option ?? []).filter((o: any) => o['@name']).map((o: any) => [o['@name'], o['@value'] ?? '']))
  const tri = (v: any) => (v === undefined ? null : yes(v))
  const role = (n: any, type?: string) => {
    const o = opts(n)
    if ((type ?? n['@type']) === 'htpasswd') ignored.push(`htpasswd file ${o.filename ?? ''}: create a user list and select it`)
    return {
      name: n['@name'] ?? null, type: type ?? n['@type'], managementUrl: n['@management-url'] ?? null,
      matchMethods: csv(n['@match-method'] ?? n['@method']), noMatchMethods: csv(n['@nomatch-method']), matchWeb: tri(n['@match-web']), noMatchWeb: tri(n['@nomatch-web']), matchAdmin: csv(n['@match-admin']), noMatchAdmin: csv(n['@nomatch-admin']), matchOrigin: csv(n['@match-origin']), noMatchOrigin: csv(n['@nomatch-origin']),
      allowMethods: csv(n['@allow-method']), denyMethods: csv(n['@deny-method']), allowAdmin: csv(n['@allow-admin']), denyAdmin: csv(n['@deny-admin']),
      allowWeb: n['@allow-web'] !== undefined ? yes(n['@allow-web']) : n['@deny-web'] !== undefined ? !yes(n['@deny-web']) : null, allowAll: tri(n['@allow-all']), denyAll: tri(n['@deny-all']),
      connectionsPerUser: num(n['@connections-per-user']), connectionDuration: num(n['@connection-duration']), mayAlter: csv(n['@may-alter']), mayNotAlter: csv(n['@may-not-alter']),
      onFailedAction: text(n['on-failed-action']), onFailedArgument: text(n['on-failed-argument']), onDenyAction: text(n['on-deny-action']), onDenyArgument: text(n['on-deny-argument']), httpHeaders: hdrs(n['http-headers']),
      options: {
        username: o.username, password: o.password, clientAdd: o.client_add ?? o.listener_add ?? o.stream_auth, clientRemove: o.client_remove ?? o.listener_remove, actionAdd: o.action_add, actionRemove: o.action_remove,
        headers: o.headers ? csv(o.headers) : undefined, headerPrefix: o.header_prefix, headerAuth: o.header_auth, headerTimelimit: o.header_timelimit, headerMessage: o.header_message, headerAlterAction: o.header_alter_action, headerAlterArgument: o.header_alter_argument,
      },
    }
  }
  const authRoles = (n: any) => !n ? [] : n.role ? n.role.map((x: any) => role(x)) : n['@type'] ? [role(n, n['@type'])] : []
  const evs = (n: any) => (n?.event ?? []).map((e: any) => { const o = opts(e); return { trigger: e['@trigger'], type: e['@type'], url: o.url, username: o.username, password: o.password, action: o.action, legacy: o.legacy === undefined ? undefined : yes(o.legacy), executable: o.executable, defaultArguments: o.default_arguments, arguments: (e.option ?? []).filter((x: any) => x['@type'] === 'argument').map((x: any) => x['@value']), prefix: o.prefix, level: o.level } })
  const upstream = (n: any) => ({ type: n['@type'] ?? 'normal', uri: text(n.uri), server: text(n.server), port: num(n.port), mount: text(n.mount), username: text(n.username), password: text(n.password), bindAddress: text(n.bind), relayShoutcastMetadata: yes(n['relay-shoutcast-metadata'], true) })
  const relay = (n: any, local?: string | null) => ({ localMount: local ?? text(n['local-mount']) ?? text(n.mount), onDemand: yes(n['on-demand']), upstreams: n.upstream ? n.upstream.map(upstream) : [upstream(n)] })
  const d = <T>(v: T | null | undefined, def: T): T => (v === null || v === undefined ? def : v)
  const L = r.limits ?? {}, A = r.authentication ?? {}, P = r.paths ?? {}, G = r.logging ?? {}, b = structuredClone(base)
  const mounts = (r.mount ?? []) as any[]
  const known = new Set(['location', 'admin', 'hostname', 'server-id', 'fileserve', 'limits', 'authentication', 'listen-socket', 'http-headers', 'master-server', 'master-server-port', 'master-update-interval', 'master-username', 'master-password', 'relays-on-demand', 'relay', 'mount', 'yp-directory', 'directory', 'event-bindings', 'paths', 'logging', 'security', '#text'])
  for (const k of Object.keys(r)) if (!known.has(k)) ignored.push(`<${k}>`)
  if (r.security?.['tls-context'] || P['ssl-certificate'] || P['tls-certificate']) ignored.push('TLS certificate: upload it in Certificates')
  const lvl: Record<string, string> = { 1: 'error', 2: 'warning', 3: 'information', 4: 'debug', info: 'information', warn: 'warning' }
  const config = IcecastConfig.parse({
    general: { hostname: d(text(r.hostname), 'localhost'), location: d(text(r.location), ''), admin: d(text(r.admin), ''), serverId: text(r['server-id']), fileserve: yes(r.fileserve, true) },
    limits: {
      clients: d(num(L.clients), 256), sources: d(num(L.sources), 16), queueSize: d(num(L['queue-size']), 512000), burstSize: d(num(L['burst-size']), 65536), bodySize: d(num(L.bodysize), 4096), clientTimeout: d(num(L['client-timeout']), 30),
      headerTimeout: d(num(L['header-timeout']), 15), sourceTimeout: d(num(L['source-timeout']), 10), bodyTimeout: d(num(L['body-timeout']), 25), serverIdleTimeout: d(num(L['server-idle-timeout']), 300),
    },
    authentication: { sourcePassword: text(A['source-password']), relayUser: d(text(A['relay-user']), 'relay'), relayPassword: text(A['relay-password']), adminUser: d(text(A['admin-user']), 'admin'), adminPassword: text(A['admin-password']), shoutcastUser: d(text(A['shoutcast-user']), 'source'), roles: authRoles(A) },
    listenSockets: (r['listen-socket'] ?? []).map((s: any, i: number) => {
      const t = text(s.tls) ?? text(s.ssl)
      return { id: s['@id'] ?? (i ? `socket${i + 1}` : 'main'), type: s['@type'] ?? 'normal', port: d(num(s.port), 8000), bindAddress: text(s['bind-address']), tls: t === null ? 'disabled' : /^(1|true|yes|on)$/i.test(t) ? 'rfc2818' : t === '0' || /^(false|no|off)$/i.test(t) ? 'disabled' : t, shoutcastMount: text(s['shoutcast-mount']), shoutcastCompat: yes(s['shoutcast-compat']), trustedProxies: (s['trusted-proxy'] ?? []).map(ref), clientAddress: text(s['client-address']), onBehalfOf: ref(s['@on-behalf-of']), soSndbuf: num(s['so-sndbuf']), listenBacklog: num(s['listen-backlog']), roles: authRoles(s.authentication), httpHeaders: hdrs(s['http-headers']) }
    }),
    httpHeaders: hdrs(r['http-headers']),
    mounts: mounts.map(m => ({
      type: m['@type'] ?? 'normal', mountName: text(m['mount-name']), username: text(m.username), password: text(m.password), clusterPassword: text(m['cluster-password']), maxListeners: num(m['max-listeners']), maxListenerDuration: num(m['max-listener-duration']),
      streamName: text(m['stream-name']), streamDescription: text(m['stream-description']), streamUrl: text(m['stream-url']), genre: text(m.genre), bitrate: text(m.bitrate), contentType: text(m.type), subtype: text(m.subtype),
      public: m['no-yp'] !== undefined && yes(m['no-yp']) ? 'no' : text(m.public) === null || text(m.public) === '-1' ? 'source' : yes(m.public) ? 'yes' : 'no', hidden: yes(m.hidden), allowDirectAccess: m['no-mount'] !== undefined ? !yes(m['no-mount']) : yes(m['allow-direct-access'], true),
      intro: text(m.intro), fallbackMount: text(m['fallback-mount']), fallbackOverride: /^own$/i.test(text(m['fallback-override']) ?? '') ? 'own' : yes(m['fallback-override']) ? 'all' : 'none', fallbackWhenFull: yes(m['fallback-when-full']),
      dumpFile: text(m['dump-file'])?.split('/').pop() ?? null, dumpFileInterpolation: m['dump-file']?.['@interpolation'] ?? 'default', dumpFileSizeLimit: num(m['dump-file-size-limit']), dumpFileTimeLimit: num(m['dump-file-time-limit']), burstSize: num(m['burst-size']), queueSize: num(m['queue-size']), sourceTimeout: num(m['source-timeout']),
      icyMetadataInterval: num(m['icy-metadata-interval'] ?? m['mp3-metadata-interval']), charset: text(m.charset), maxHistory: num(m['max-history']), onConnect: text(m['on-connect']), onDisconnect: text(m['on-disconnect']), roles: authRoles(m.authentication), httpHeaders: hdrs(m['http-headers']), events: evs(m['event-bindings']),
    })),
    relays: [...(r.relay ?? []).map((n: any) => relay(n)), ...mounts.flatMap(m => (m.relay ?? []).map((n: any) => relay(n, text(m['mount-name']))))],
    master: { enabled: !!text(r['master-server']), server: text(r['master-server']), port: d(num(r['master-server-port']), 8000), updateInterval: text(r['master-server']) ? d(num(r['master-update-interval']), 120) : 120, username: d(text(r['master-username']), 'relay'), password: text(r['master-password']), relaysOnDemand: yes(r['relays-on-demand']) },
    directories: [...(r['yp-directory'] ?? []).map((y: any) => { const o = opts(y); return { url: y['@url'], timeout: d(num(o.timeout), 15), touchInterval: d(num(o['touch-interval']), 600), listenSocketId: ref(o['listen-socket']) } }), ...(r.directory ?? []).filter((y: any) => text(y['yp-url'])).map((y: any) => ({ url: text(y['yp-url']), timeout: d(num(y['yp-url-timeout']), 15) }))],
    paths: { ...b.paths, resources: [...(P.resource ?? []), ...(P.alias ?? [])].map((a: any) => ({ source: a['@source'] ?? a['@destination'] ?? a['@dest'], destination: a['@source'] ? a['@destination'] ?? a['@dest'] ?? null : null, prefixMatch: yes(a['@prefixmatch']), listenSocketId: ref(a['@listen-socket']), port: num(a['@port']), bindAddress: a['@bind-address'] ?? null, vhost: a['@vhost'] ?? null, omode: a['@omode'] ?? 'default' })) },
    logging: { accessLog: true, errorLog: true, playlistLog: !!text(G.playlistlog), logLevel: lvl[text(G.loglevel) ?? ''] ?? text(G.loglevel) ?? 'information', logSize: d(num(G.logsize), 10000), logArchive: yes(G.logarchive), memoryBacklog: { ...b.logging.memoryBacklog, ...Object.fromEntries((G.memorybacklog ?? []).filter((m: any) => m['@logfile']).map((m: any) => [m['@logfile'], Number(m['#text'])])) } },
    security: { ...b.security, prngSeeds: (r.security?.['prng-seed'] ?? []).map((s: any) => ({ type: s['@type'] ?? 'read-once', value: text(s), size: num(s['@size']) })) },
    events: evs(r['event-bindings']),
  })
  return { config, ignored }
}
