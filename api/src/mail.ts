import nodemailer from 'nodemailer'
import { one } from './db.ts'
import { decrypt } from './crypto.ts'
import { mayReach } from './environment.ts'
import { env } from './env.ts'

export type Smtp = { host: string; port: number; security: 'tls' | 'starttls' | 'none'; username: string | null; password: string | null; from: string }
/** Set in the administration; SMTP_URL from the installation is used when nothing is set there. */
export async function smtpSettings(): Promise<Smtp | null> {
  const v = (await one("select value from settings where key='smtp'"))?.value
  return v?.host ? { ...v, password: v.password ? decrypt(v.password) : null } : null
}
export async function sendMail(to: string, subject: string, text: string, test?: Smtp, attachments?: { filename: string; content: Buffer; contentType: string }[]): Promise<void> {
  const s = test ?? await smtpSettings()
  if (!s && !env.smtpUrl) throw new Error('Outgoing mail is not set up')
  if (!mayReach(s?.host ?? new URL(env.smtpUrl).hostname, `e-mail ${subject}`)) throw new Error('This is the test environment: nothing is sent out')
  const limits = { connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000 }
  const t = s ? nodemailer.createTransport({ host: s.host, port: s.port, secure: s.security === 'tls', requireTLS: s.security === 'starttls', ignoreTLS: s.security === 'none', ...(s.username ? { auth: { user: s.username, pass: s.password ?? '' } } : {}), ...limits }) : nodemailer.createTransport({ url: env.smtpUrl, ...limits })
  try { await t.sendMail({ from: s?.from ?? env.mailFrom, to, subject, text, ...(attachments ? { attachments } : {}) }) } finally { t.close() }
}
