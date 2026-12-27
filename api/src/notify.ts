import { createHmac } from 'node:crypto'
import { connect } from 'node:net'
import { q, one, type Row } from './db.ts'
import { settings } from './auth.ts'
import { decrypt } from './crypto.ts'
import { monitoringSettings } from './compile.ts'
import { incidentView } from './incidents.ts'
import { sendMail } from './mail.ts'
import { type Severity } from './monitoring.ts'
import { sendPush } from './push.ts'
import { http, sendSms } from './sms.ts'
import { duration, RANK, WORDS, type Lang } from './texts.ts'

export type Step = { afterMinutes: number; channelIds: string[] }
export type NotificationRule = { minSeverity: Severity; steps: Step[]; quietHours: { from: string; to: string } | null; repeatMinutes: number | null; notifyResolved: boolean }

/** Queues what is due. The unique key (incident, channel, event) makes sure that nothing is sent twice. */
export async function schedule(): Promise<void> {
  const rules = (await q('select * from notification_rules where enabled')).map(r => ({ stationId: r.station_id as string | null, ...(r.data as NotificationRule) }))
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: (await settings()).timezone, hour: '2-digit', minute: '2-digit' }).format(new Date())
  const add = (i: Row, channel: string, event: string) => q('insert into notifications(incident_id,channel_id,event,severity) select $1,id,$3,$4 from notification_channels where id=$2 and enabled on conflict do nothing', [i.id, channel, event, i.severity])
  for (const i of await q("select * from incidents where state='open' and not muted")) {
    const age = (Date.now() - i.noticed_at.getTime()) / 60e3, own = rules.filter(r => r.stationId !== null && r.stationId === i.station_id)
    // Over before anybody was told, and long ago: found out only now, after an outage of the API.
    if (i.stable_since && Date.now() - i.started_at.getTime() > 600e3 && !await one('select 1 from notifications where incident_id=$1', [i.id])) continue
    // Rules of a station replace the general ones.
    for (const r of own.length ? own : rules.filter(r => r.stationId === null)) {
      if (RANK[i.severity as Severity] < RANK[r.minSeverity]) continue
      if (r.quietHours && i.severity !== 'critical') { const { from, to } = r.quietHours; if (from <= to ? clock >= from && clock < to : clock >= from || clock < to) continue }
      for (const s of r.steps) if (age >= s.afterMinutes) for (const c of s.channelIds) {
        await add(i, c, 'opened')
        const first = await one("select severity from notifications where incident_id=$1 and channel_id=$2 and event='opened'", [i.id, c])
        if (first && i.severity === 'critical' && first.severity !== 'critical') await add(i, c, 'raised')
        const n = r.repeatMinutes ? Math.floor((age - s.afterMinutes) / r.repeatMinutes) : 0
        if (n > 0 && !i.stable_since) await add(i, c, `repeat-${n}`)
      }
    }
  }
  const quiet = new Set(rules.filter(r => !r.notifyResolved).flatMap(r => r.steps.flatMap(s => s.channelIds)))
  for (const n of await q("select distinct i.id, i.severity, n.channel_id from incidents i join notifications n on n.incident_id=i.id and n.event='opened' where i.state='resolved' and i.ended_at > now()-interval '1 day' and not exists (select 1 from notifications x where x.incident_id=i.id and x.channel_id=n.channel_id and x.event='resolved')")) if (!quiet.has(n.channel_id)) await add(n, n.channel_id, 'resolved')
}

const RETRY = [30, 120, 600]
export async function sendQueued(): Promise<void> {
  const list = await q("select n.*, c.type, c.name, c.config_enc, c.language from notifications n join notification_channels c on c.id=n.channel_id where n.status='queued' and n.next_at<=now() order by n.id limit 20")
  await Promise.all(list.map(async n => {
    try {
      const i = await one('select * from incidents where id=$1', [n.incident_id])
      if (i) await deliver(n, await message(i, n.event, n.language))
      await q("update notifications set status='sent', sent_at=now(), attempts=attempts+1, error=null where id=$1", [n.id])
      if (i) await q("insert into incident_timeline(incident_id,kind,detail) values ($1,'notified',$2)", [i.id, JSON.stringify({ channel: n.name, channelType: n.type, event: n.event })])
    } catch (e) {
      const wait = RETRY[n.attempts], error = (e as Error).message.slice(0, 300)
      await q("update notifications set status=$2, attempts=attempts+1, next_at=now()+make_interval(secs=>$3), error=$4 where id=$1", [n.id, wait ? 'queued' : 'failed', wait ?? 0, error])
      if (!wait) await q("insert into incident_timeline(incident_id,kind,detail) values ($1,'notification-failed',$2)", [n.incident_id, JSON.stringify({ channel: n.name, channelType: n.type, error })])
    }
  }))
}

export type Message = { subject: string; lines: [string, string][]; event: string; severity: Severity | 'resolved' | 'test'; data: object }
async function message(i: Row, event: string, lang: Lang): Promise<Message> {
  const v = await incidentView(i, lang), tz = (await settings()).timezone, time = (d: Date) => new Intl.DateTimeFormat(lang === 'cs' ? 'cs-CZ' : 'en-GB', { timeZone: tz, dateStyle: 'short', timeStyle: 'medium' }).format(d)
  const done = event === 'resolved', severity = done ? 'resolved' as const : v.severity, w = (k: keyof typeof WORDS) => WORDS[k][lang]
  const names = (await q('select name from stations where id=any($1) order by name', [v.stationIds])).map(s => s.name as string)
  return {
    event, severity, data: v, subject: `${w(severity)}: ${v.title}`,
    lines: [
      ...(v.cause ? [[w('cause'), v.cause]] : []), ...(names.length > 1 ? [[w('stations'), names.slice(0, 30).join(', ') + (names.length > 30 ? ` +${names.length - 30}` : '')]] : []), ...(v.affectedListeners ? [[w('listeners'), String(v.affectedListeners)]] : []),
      [w('started'), time(v.startedAt)], ...(v.endedAt ? [[w('ended'), time(v.endedAt)], [w('duration'), duration((v.endedAt.getTime() - v.startedAt.getTime()) / 1000)]] : []), [w('incident'), `#${v.number}`],
    ] as [string, string][],
  }
}
export const testMessage = (lang: Lang): Message => ({ event: 'test', severity: 'test', subject: `${WORDS.test[lang]}: ORCA STREAM`, lines: [['', WORDS.testText[lang]]], data: {} })

async function post(url: string, body: string, headers: Record<string, string> = {}): Promise<void> {
  const { r, text } = await http('the service', url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'User-Agent': 'ORCA-STREAM', ...headers } })
  if (!r.ok) throw new Error(`The service answered ${r.status}: ${text.replace(/\s+/g, ' ').slice(0, 200)}`)
}
/** Zabbix sender protocol, for an item of the type "Zabbix trapper". */
function zabbix(c: Row, value: string): Promise<void> {
  const body = Buffer.from(JSON.stringify({ request: 'sender data', data: [{ host: c.hostName, key: c.itemKey, value }] })), head = Buffer.alloc(13)
  head.write('ZBXD\x01', 'latin1'); head.writeUInt32LE(body.length, 5)
  return new Promise((resolve, reject) => {
    const s = connect({ host: c.host, port: c.port }), got: Buffer[] = []
    s.setTimeout(10_000, () => s.destroy(new Error('Zabbix does not answer')))
    s.on('error', reject); s.on('data', (d: Buffer) => got.push(d))
    s.on('connect', () => s.write(Buffer.concat([head, body])))
    s.on('close', () => { const m = /processed: (\d+); failed: (\d+)/.exec(Buffer.concat(got).toString('latin1')); m && m[1] !== '0' ? resolve() : reject(new Error(m ? 'Zabbix does not know the host or the item' : 'Zabbix does not answer')) })
  })
}
const COLOR = { critical: '#d92d20', warning: '#dc8a04', info: '#2e6fdb', resolved: '#1a8f4a', test: '#667085' }

export async function deliver(channel: Row, m: Message): Promise<void> {
  const c = JSON.parse(decrypt(channel.config_enc)) as Row, text = m.lines.map(([k, v]) => k ? `${k}: ${v}` : v).join('\n')
  switch (channel.type) {
    case 'email': return void await sendMail(c.to.join(', '), m.subject, text)
    case 'webhook': {
      const body = JSON.stringify({ event: m.event, severity: m.severity, subject: m.subject, text, incident: m.data, sentAt: new Date().toISOString() })
      return post(c.url, body, c.secret ? { 'X-Orca-Signature': `sha256=${createHmac('sha256', c.secret).update(body).digest('hex')}` } : {})
    }
    case 'telegram': return post(`https://api.telegram.org/bot${c.botToken}/sendMessage`, JSON.stringify({ chat_id: c.chatId, text: `${m.subject}\n\n${text}`, disable_web_page_preview: true }))
    case 'slack': { const e = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); return post(c.url, JSON.stringify({ text: m.subject, attachments: [{ color: COLOR[m.severity], text: `*${e(m.subject)}*\n${e(text)}` }] })) }
    case 'teams': return post(c.url, JSON.stringify({ type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text: m.subject, weight: 'Bolder', size: 'Medium', wrap: true, color: { critical: 'Attention', warning: 'Warning', info: 'Accent', resolved: 'Good', test: 'Default' }[m.severity] }, ...(m.lines[0]?.[0] ? [{ type: 'FactSet', facts: m.lines.map(([title, value]) => ({ title, value })) }] : [{ type: 'TextBlock', text, wrap: true }])] } }] }))
    case 'sms': return sendSms(c, `${m.subject}\n${m.severity === 'resolved' || m.severity === 'test' ? '' : m.lines[0]?.[1] ?? ''}`.trim())
    case 'push': return sendPush(c, m)
    case 'zabbix': return zabbix(c, `${m.subject}\n${text}`)
  }
  throw new Error('This channel is not available')
}

/**
 * A server that is down cannot report itself. It therefore calls an outside service every minute, and the service
 * sends the alarm when the calls stop (Healthchecks, Uptime Kuma, Better Stack and others work this way).
 */
export const heartbeat = { sentAt: null as Date | null, error: null as string | null }
export async function sendHeartbeat(): Promise<void> {
  const url = (await monitoringSettings()).heartbeatUrl
  if (!url) { heartbeat.sentAt = null; heartbeat.error = null; return }
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'ORCA-STREAM' }, signal: AbortSignal.timeout(15_000) })
    if (!r.ok) throw new Error(`The service answered ${r.status}`)
    heartbeat.sentAt = new Date(); heartbeat.error = null
  } catch (e) { heartbeat.error = /answered/.test((e as Error).message) ? (e as Error).message : 'Cannot connect' }
}
