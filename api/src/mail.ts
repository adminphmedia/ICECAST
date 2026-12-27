import nodemailer from 'nodemailer'
import { env } from './env.ts'

const transport = env.smtpUrl ? nodemailer.createTransport(env.smtpUrl) : null
export async function sendMail(to: string, subject: string, text: string): Promise<void> {
  if (!transport) throw new Error('SMTP_URL is not set, the message was not sent')
  await transport.sendMail({ from: env.mailFrom, to, subject, text })
}
