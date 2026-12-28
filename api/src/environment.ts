import { isIP } from 'node:net'
import { env } from './env.ts'

/** What a test installation wanted to send out and did not. */
export const blocked: { at: Date; host: string; what: string }[] = []
const inside = (h: string) => { const v = h.replace(/^\[|\]$/g, ''); return v === 'localhost' || !v.includes('.') && !v.includes(':') || (isIP(v) === 4 && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(v)) || v === '::1' || v === 'host.docker.internal' }
export let production: string | null = null
export const setProduction = (host: string | null) => { production = host }
/** A test installation must not write to customers, publish to networks or order servers. Only its own network, its production and the hosts named at the installation are allowed. */
export function mayReach(host: string, what: string): boolean {
  if (env.environment !== 'test' || inside(host) || host === production || env.testAllow.some(a => host === a || (a.startsWith('.') && host.endsWith(a)))) return true
  blocked.unshift({ at: new Date(), host, what }); blocked.length = Math.min(blocked.length, 200)
  return false
}
export function guardOutgoing(): void {
  if (env.environment !== 'test') return
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = new URL(input instanceof Request ? input.url : String(input)), method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    // Reading a public address changes nothing anywhere, so streams, feeds and song information work as in production.
    if (method !== 'GET' && method !== 'HEAD' && !mayReach(u.hostname, `${method} ${u.protocol}//${u.host}`)) throw new Error('This is the test environment: nothing is sent out')
    return real(input, init)
  }
}
