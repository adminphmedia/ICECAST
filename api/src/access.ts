import { createHmac } from 'node:crypto'
import type { Row } from './db.ts'
import { derive } from './crypto.ts'

/** Who may listen. Checked by the server that broadcasts, see gate.ts of the agent. */
export type Access = { countryMode: 'off' | 'allow' | 'deny'; countries: string[]; allowNetworks: string[]; denyNetworks: string[]; tokenRequired: boolean; maxPerIp: number | null }
export const accessDefaults: Access = { countryMode: 'off', countries: [], allowNetworks: [], denyNetworks: [], tokenRequired: false, maxPerIp: null }
export const accessOf = (st: Row): Access => ({ ...accessDefaults, ...st.access })
export const isLimited = (a: Access) => a.countryMode !== 'off' || a.denyNetworks.length > 0 || a.tokenRequired || a.maxPerIp !== null
export const tokenSecret = (st: Row) => derive(`listen:${st.id}:${st.access?.tokenVersion ?? 0}`)
export function listenToken(st: Row, until: Date): string {
  const exp = Math.floor(until.getTime() / 1000).toString(36)
  return `${exp}.${createHmac('sha256', tokenSecret(st)).update(exp).digest('base64url').slice(0, 32)}`
}
export const withToken = (url: string, st: Row, until: Date) => accessOf(st).tokenRequired ? `${url}${url.includes('?') ? '&' : '?'}token=${listenToken(st, until)}` : url
