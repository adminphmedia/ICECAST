import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { open, type CountryResponse, type Reader } from 'maxmind'
import type { DesiredState } from '../../../api/src/compile.ts'

/**
 * Icecast asks here before it lets a listener in, for stations with a limited access.
 * The answer comes from this server, so it works without the API.
 */
export const GATE_PORT = 7990
type Rules = Record<string, NonNullable<DesiredState['gates']>[string]>
let rules: Rules = {}, geo: Reader<CountryResponse> | null = null, geoFile = ''
export const setGates = (r: Rules) => { rules = r }
export async function loadGeo(file: string, sha: string): Promise<void> { if (geoFile !== sha) { geo = await open<CountryResponse>(file); geoFile = sha } }

const bits = (a: string): string | null => {
  a = a.replace(/^::ffff:(?=\d+\.)/i, '')
  if (/^\d+(\.\d+){3}$/.test(a)) return a.split('.').map(x => Number(x).toString(2).padStart(8, '0')).join('')
  if (!a.includes(':')) return null
  const [h, t] = a.split('::'), head = h ? h.split(':') : [], tail = t ? t.split(':') : [], full = t === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail]
  return full.length === 8 ? full.map(x => parseInt(x || '0', 16).toString(2).padStart(16, '0')).join('') : null
}
export const inNet = (ip: string, net: string): boolean => { const [n, len] = net.split('/'), a = bits(ip), b = bits(n!); return !!a && !!b && a.length === b.length && a.slice(0, Number(len ?? a.length)) === b.slice(0, Number(len ?? a.length)) }
const LOCAL = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '::1/128', 'fc00::/7']

/** null = welcome, otherwise the reason of the refusal. */
export function check(r: Rules[string], ip: string, query: URLSearchParams, sameIp: number, country: string | null, now = Date.now()): string | null {
  if (inNet(ip, '127.0.0.0/8') || ip === '::1') return null
  // Our other servers take the station over from here.
  if (r.relayPass && query.get('relay') === r.relayPass) return null
  if (r.denyNetworks.some(n => inNet(ip, n))) return 'network'
  const friend = r.allowNetworks.some(n => inNet(ip, n))
  if (!friend && r.countryMode !== 'off' && !LOCAL.some(n => inNet(ip, n))) {
    // An unknown country is let in: a missing entry in the database must not silence a listener at home.
    if (country && r.countries.includes(country) !== (r.countryMode === 'allow')) return 'country'
  }
  if (!friend && r.tokenSecret) {
    const [exp, sig] = (query.get('token') ?? '').split('.'), good = createHmac('sha256', r.tokenSecret).update(exp ?? '').digest('base64url').slice(0, 32)
    if (!exp || !sig || sig.length !== good.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return 'token'
    if (parseInt(exp, 36) * 1000 < now) return 'expired'
  }
  if (!friend && r.maxPerIp && sameIp >= r.maxPerIp) return 'too-many'
  return null
}
const inside = new Map<string, string>()
export const refused = new Map<string, Record<string, number>>()
export function startGate(): void {
  createServer((req, res) => {
    let body = ''
    req.on('data', (d: Buffer) => { body += d; if (body.length > 65536) req.destroy() })
    req.on('end', () => {
      const p = new URLSearchParams(body), station = /^\/gate\/([0-9a-f-]{36})/.exec(req.url ?? '')?.[1] ?? '', r = rules[station], ip = p.get('ip') ?? '', client = `${station}|${p.get('server')}|${p.get('client')}`
      if (/remove|done/.test(p.get('action') ?? '')) { inside.delete(client); return res.writeHead(200, { 'icecast-auth-user': '1' }).end() }
      let country: string | null = null
      try { country = geo?.get(ip)?.country?.iso_code ?? null } catch { /* not an address */ }
      const why = r ? check(r, ip, new URL(p.get('mount') ?? '/', 'http://x').searchParams, [...inside].filter(([k, v]) => v === ip && k.startsWith(station)).length, country) : null
      if (why) { const c = refused.get(station) ?? {}; c[why] = (c[why] ?? 0) + 1; refused.set(station, c); return res.writeHead(200, { 'icecast-auth-message': why }).end() }
      inside.set(client, ip)
      res.writeHead(200, { 'icecast-auth-user': '1' }).end()
    })
  }).on('error', () => setTimeout(startGate, 2000)).listen(GATE_PORT, '127.0.0.1')
}
