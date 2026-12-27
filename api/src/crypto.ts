import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { env } from './env.ts'

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, o: object) => Promise<Buffer>
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const encKey = Buffer.from(hkdfSync('sha256', env.masterKey, '', 'orca-secrets-v1', 32))
const macKey = Buffer.from(hkdfSync('sha256', env.masterKey, '', 'orca-derived-v1', 32))

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await scrypt(password, salt, 32, SCRYPT)
  return `s1$${salt.toString('base64url')}$${key.toString('base64url')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [version, salt, key] = stored.split('$')
  if (version !== 's1' || !salt || !key) return false
  const want = Buffer.from(key, 'base64url')
  return timingSafeEqual(await scrypt(password, Buffer.from(salt, 'base64url'), want.length, SCRYPT), want)
}

/** Reversible: Icecast and encoders need the plain password in their configuration. */
export function encrypt(plain: string): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', encKey, iv)
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return 'e1$' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url')
}

export function decrypt(stored: string): string {
  if (!stored.startsWith('e1$')) throw new Error('unknown secret format')
  const raw = Buffer.from(stored.slice(3), 'base64url')
  const d = createDecipheriv('aes-256-gcm', encKey, raw.subarray(0, 12))
  d.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')
}

/** Internal passwords (engine to Icecast and so on) are derived, never stored. */
export const derive = (purpose: string) => createHmac('sha256', macKey).update(purpose).digest('base64url').slice(0, 32)

export const newToken = (prefix: string) => prefix + randomBytes(32).toString('base64url')
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
export function randomPassword(length = 20): string {
  let out = ''
  while (out.length < length) for (const b of randomBytes(length)) if (b < 224 && out.length < length) out += ALPHABET[b % 56]
  return out
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export function newTotpSecret(): string {
  return [...randomBytes(32)].map(b => B32[b & 31]).join('')
}
function totpAt(secret: string, step: number): string {
  let bits = ''
  for (const ch of secret) bits += B32.indexOf(ch).toString(2).padStart(5, '0')
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map(b => parseInt(b, 2)))
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(step))
  const h = createHmac('sha1', key).update(msg).digest()
  const o = h[19]! & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
/** Returns the matched time step (store it, a code must not be accepted twice) or null. */
export function checkTotp(secret: string, code: string, lastStep = 0, now = Date.now()): number | null {
  const step = Math.floor(now / 30000)
  for (const s of [step, step - 1, step + 1]) if (s > lastStep && safeEqual(totpAt(secret, s), code)) return s
  return null
}
