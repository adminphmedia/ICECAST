/** Notifications on phones and computers: in the browser (Web Push), or through the applications ntfy and Pushover. */
import * as webpush from 'web-push'
import { q, one, type Row } from './db.ts'
import { decrypt, encrypt } from './crypto.ts'
import { env } from './env.ts'
import type { Message } from './notify.ts'
import { http } from './sms.ts'

/** Push services of the browsers. Anything else would let a user make this server call an address of their choice. */
const HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/]
export const allowedEndpoint = (url: string) => { try { const u = new URL(url); return u.protocol === 'https:' && !u.port && !u.username && HOSTS.some(h => h.test(u.hostname)) } catch { return false } }

/** Identifies this server to the push services. Created once; new keys would cancel every subscription. */
export async function vapid(): Promise<{ publicKey: string; privateKey: string }> {
  const read = async () => (await one("select value from settings where key='push-keys'"))?.value
  let v = await read()
  if (!v) { const k = webpush.generateVAPIDKeys(); await q("insert into settings values ('push-keys',$1) on conflict do nothing", [JSON.stringify({ publicKey: k.publicKey, privateKey: encrypt(k.privateKey) })]); v = await read() }
  return { publicKey: v.publicKey, privateKey: decrypt(v.privateKey) }
}
export async function sendBrowser(subs: Row[], m: Message): Promise<void> {
  if (!subs.length) throw new Error('None of the chosen users has turned notifications on in a browser')
  const keys = await vapid(), errors: string[] = [], text = m.lines.map(([k, v]) => k ? `${k}: ${v}` : v).join('\n'), i = m.data as { id?: string }
  // The same tag replaces the older notification about the same incident.
  const payload = JSON.stringify({ title: m.subject, body: text.slice(0, 1000), severity: m.severity, incidentId: i.id ?? null, tag: i.id ?? 'orca-test', url: i.id ? `/incidents/${i.id}` : '/' })
  await Promise.all(subs.map(async s => {
    try {
      const d = webpush.generateRequestDetails({ endpoint: s.endpoint, keys: s.keys }, payload, { vapidDetails: { subject: env.publicUrl.startsWith('https://') ? env.publicUrl : 'https://example.org', ...keys }, TTL: 3600, urgency: m.severity === 'critical' ? 'high' : 'normal' })
      const { r, text: answer } = await http('the push service', d.endpoint, { method: 'POST', headers: d.headers as Record<string, string>, body: new Uint8Array(d.body as Buffer) })
      if (r.status === 404 || r.status === 410) { await q('delete from push_subscriptions where id=$1', [s.id]); throw new Error('The browser no longer accepts notifications') }
      if (!r.ok) throw new Error(`The push service answered ${r.status}: ${answer.slice(0, 150)}`)
      await q('update push_subscriptions set last_ok_at=now() where id=$1', [s.id])
    } catch (e) { errors.push((e as Error).message) }
  }))
  if (errors.length === subs.length) throw new Error(errors[0])
}
export async function sendPush(c: Row, m: Message): Promise<void> {
  const text = m.lines.map(([k, v]) => k ? `${k}: ${v}` : v).join('\n')
  if (c.provider === 'browser') return sendBrowser(await q('select p.* from push_subscriptions p join users u on u.id=p.user_id where u.active and p.user_id=any($1)', [c.userIds]), m)
  if (c.provider === 'ntfy') {
    const { r, text: t } = await http('ntfy', c.server, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(c.token ? { Authorization: `Bearer ${c.token}` } : {}) }, body: JSON.stringify({ topic: c.topic, title: m.subject, message: text, priority: { critical: 5, warning: 4, info: 3, resolved: 3, test: 3 }[m.severity], tags: [{ critical: 'rotating_light', warning: 'warning', info: 'information_source', resolved: 'white_check_mark', test: 'bell' }[m.severity]] }) })
    if (!r.ok) throw new Error(`ntfy answered ${r.status}: ${t.slice(0, 200)}`)
    return
  }
  const { r, text: t } = await http('Pushover', 'https://api.pushover.net/1/messages.json', { method: 'POST', body: new URLSearchParams({ token: c.token, user: c.user, title: m.subject.slice(0, 250), message: text.slice(0, 1024), ...(m.severity === 'critical' ? c.emergency ? { priority: '2', retry: '60', expire: '3600' } : { priority: '1' } : { priority: '0' }) }) })
  if (!r.ok) throw new Error(`Pushover answered ${r.status}: ${t.slice(0, 200)}`)
}
