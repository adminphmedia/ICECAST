/** Text messages. Every provider needs an account of its own; "http" fits any other gateway. */
import { createHash, randomBytes } from 'node:crypto'
import type { Row } from './db.ts'

/** Without accents a message costs one SMS instead of three. */
export const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/[\u2013\u2014]/g, '-').replace(/[^\n\x20-\x7e]/g, '?')
const fail = (what: string, r: Response, text: string) => new Error(`${what} answered ${r.status}: ${text.replace(/\s+/g, ' ').slice(0, 200)}`)
export async function http(what: string, url: string, init: RequestInit): Promise<{ r: Response; text: string }> {
  let r: Response
  try { r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000), ...init }) } catch (e) {
    // The address can contain a secret, so it must not get into the message.
    const c = (e as { cause?: { code?: string } }).cause?.code
    throw new Error(`Cannot connect to ${what}${c ? ` (${c})` : ''}`)
  }
  return { r, text: await r.text() }
}
const form = (o: Record<string, string>) => new URLSearchParams(o)

async function one(c: Row, to: string, message: string): Promise<void> {
  switch (c.provider) {
    case 'gosms': {
      const t = await http('GoSMS', 'https://app.gosms.cz/oauth/v2/token', { method: 'POST', body: form({ client_id: c.clientId, client_secret: c.clientSecret, grant_type: 'client_credentials' }) })
      if (!t.r.ok) throw fail('GoSMS', t.r, t.text)
      const m = await http('GoSMS', 'https://app.gosms.cz/api/v1/messages', { method: 'POST', headers: { Authorization: `Bearer ${JSON.parse(t.text).access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message, recipients: to, channel: c.channel }) })
      if (!m.r.ok) throw fail('GoSMS', m.r, m.text)
      if (JSON.parse(m.text).recipients?.invalid?.length) throw new Error(`GoSMS refused the number ${to}`)
      return
    }
    case 'smsbrana': {
      const time = new Date().toISOString().replace(/[-:]|\.\d+Z/g, ''), salt = randomBytes(12).toString('hex'), auth = createHash('md5').update(c.password + time + salt).digest('hex')
      const m = await http('SMSbrana', 'https://api.smsbrana.cz/smsconnect/http.php', { method: 'POST', body: form({ login: c.login, time, salt, sul: salt, auth, action: 'send_sms', number: to, message }) }), err = /<err>(\d+)<\/err>/.exec(m.text)?.[1]
      if (!m.r.ok || err === undefined) throw fail('SMSbrana', m.r, m.text)
      if (err !== '0') throw new Error(`SMSbrana refused the message, error ${err}`)
      return
    }
    case 'twilio': {
      const m = await http('Twilio', `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(c.accountSid)}/Messages.json`, { method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${c.accountSid}:${c.authToken}`).toString('base64')}` }, body: form({ To: to, Body: message, ...(/^MG/.test(c.from) ? { MessagingServiceSid: c.from } : { From: c.from }) }) })
      if (!m.r.ok) throw fail('Twilio', m.r, m.text)
      return
    }
    case 'http': {
      // {to} and {text} are filled in, encoded for the place where they stand.
      const fill = (s: string, enc: (x: string) => string) => s.replaceAll('{to}', enc(to)).replaceAll('{text}', enc(message)), json = /json/.test(c.contentType)
      const m = await http('The SMS gateway', fill(c.url, encodeURIComponent), { method: c.method, headers: { ...(c.method === 'POST' ? { 'Content-Type': c.contentType } : {}), ...(c.authorization ? { Authorization: c.authorization } : {}) }, ...(c.method === 'POST' ? { body: fill(c.body ?? '', json ? x => JSON.stringify(x).slice(1, -1) : /form/.test(c.contentType) ? encodeURIComponent : x => x) } : {}) })
      if (!m.r.ok) throw fail('The SMS gateway', m.r, m.text)
      return
    }
  }
  throw new Error('Unknown SMS provider')
}
export async function sendSms(c: Row, text: string): Promise<void> {
  const errors: string[] = [], to = c.to as string[]
  for (const n of to) try { await one(c, n, plain(text).slice(0, 306)) } catch (e) { errors.push((e as Error).message) }
  // Some of the people know: sending again would cost money and wake them twice.
  if (errors.length === to.length) throw new Error(errors[0])
}
