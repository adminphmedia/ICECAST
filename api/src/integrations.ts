import { createHmac } from 'node:crypto'
import { q, one, type Row } from './db.ts'
import { settings } from './auth.ts'
import { decrypt } from './crypto.ts'
import { bus, nowPlaying } from './live.ts'
import { type Fields, fill, playerUrl, programmeNow } from './metadata.ts'
import { http } from './sms.ts'
import { sendMail } from './mail.ts'
import { stationLive } from './views.ts'

/** What can start a message. */
export const TRIGGERS = ['song-changed', 'song-changed-live', 'programme-start', 'live-connect', 'live-disconnect', 'station-online', 'station-offline', 'listener-gained', 'listener-lost', 'listener-session', 'incident-opened', 'incident-resolved', 'request', 'episode-published', 'mention', 'transcript-done', 'summary-ready'] as const
export type Trigger = typeof TRIGGERS[number]
export const DEFAULT_TEXT: Partial<Record<Trigger, string>> = { 'song-changed': '{artist} - {title}', 'song-changed-live': '{artist} - {title}', 'programme-start': '{station}: {programme} {url}', 'live-connect': '{station}: {host} {url}', 'live-disconnect': '{station}', 'station-online': '{station} {url}', 'station-offline': '{station}' }

const last = new Map<string, number>()
/** Puts a message into the queue of every connection that waits for it. */
export async function emit(trigger: Trigger, stationId: string | null, data: Record<string, unknown> = {}): Promise<void> {
  const list = await q('select * from integrations where enabled and $1=any(triggers) and (station_id is null or station_id=$2)', [trigger, stationId])
  if (!list.length) return
  const st = stationId ? await one('select * from stations where id=$1', [stationId]) : null, fields = st ? await fieldsOf(st, data) : {}
  for (const i of list) {
    const gap = ((i.config_public?.minMinutes as number) ?? 0) * 60e3, key = `${i.id}|${stationId}`
    if (gap && Date.now() - (last.get(key) ?? 0) < gap) continue
    last.set(key, Date.now())
    await q('insert into integration_deliveries(integration_id,event,payload) values ($1,$2,$3)', [i.id, trigger, JSON.stringify({ event: trigger, station: st && { id: st.id, slug: st.slug, name: st.name }, fields, data, at: new Date().toISOString() })])
  }
}
export async function fieldsOf(st: Row, data: Record<string, unknown> = {}): Promise<Partial<Fields>> {
  const n = nowPlaying.get(st.id), p = await programmeNow(st), s = (k: string, d: string | null | undefined) => typeof data[k] === 'string' ? data[k] as string : d ?? ''
  const live = stationLive(st, await q('select * from sources where station_id=$1 order by priority,id', [st.id]), await q('select * from outputs where station_id=$1 order by position,id', [st.id]))
  return { artist: s('artist', n?.artist), title: s('title', n?.title), album: s('album', n?.album), artwork: s('artworkUrl', n?.artworkUrl), station: st.name, url: playerUrl(st), listeners: String(live.listeners), programme: s('programme', p?.title), host: s('host', p?.host), time: new Intl.DateTimeFormat('cs-CZ', { timeZone: (st.data.timezone as string) || (await settings()).timezone, timeStyle: 'short' }).format(new Date()) }
}

export type Payload = { event: string; station: { id: string; slug: string; name: string } | null; fields: Partial<Fields>; data: Record<string, unknown>; at: string }
async function call(what: string, url: string, init: RequestInit = {}): Promise<{ status: number; text: string }> {
  const { r, text } = await http(what, url, { ...init, headers: { 'User-Agent': 'ORCA-STREAM', ...(init.body && typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...init.headers } })
  if (!r.ok) throw Object.assign(new Error(`${what} answered ${r.status}: ${text.replace(/\s+/g, ' ').slice(0, 200)}`), { status: r.status })
  return { status: r.status, text }
}
const cut = (s: string, n: number) => { const a = [...s]; return a.length > n ? `${a.slice(0, n - 1).join('')}…` : s }

/** Sends one message. Returns the answer code where there is one. */
export async function send(i: Row, p: Payload): Promise<number | null> {
  const c = JSON.parse(decrypt(i.config_enc)) as Row, f = p.fields, text = fill(i.template || DEFAULT_TEXT[p.event as Trigger] || '{station}', f), q1 = (o: Record<string, string>) => new URLSearchParams(Object.entries(o).filter(([, v]) => v)).toString()
  switch (i.type) {
    case 'webhook': { const body = JSON.stringify({ ...p, text }); return (await call('The webhook', c.url, { method: 'POST', body, headers: { 'X-Orca-Event': p.event, ...(c.secret ? { 'X-Orca-Signature': `sha256=${createHmac('sha256', c.secret).update(body).digest('hex')}` } : {}) } })).status }
    // Any other system: the address and the body are templates.
    case 'http': return (await call('The service', fill(c.url, f, encodeURIComponent), { method: c.method, headers: c.headers, ...(c.method === 'GET' ? {} : { body: fill(c.body ?? '', f, c.bodyType === 'json' ? s => JSON.stringify(s).slice(1, -1) : c.bodyType === 'form' ? encodeURIComponent : c.bodyType === 'xml' ? s => s.replace(/[&<>"']/g, x => `&#${x.charCodeAt(0)};`) : s => s), headers: { 'Content-Type': { json: 'application/json', form: 'application/x-www-form-urlencoded', xml: 'application/xml; charset=utf-8', text: 'text/plain; charset=utf-8' }[c.bodyType as string] ?? 'text/plain', ...c.headers } }) })).status
    case 'discord': return (await call('Discord', c.url, { method: 'POST', body: JSON.stringify({ content: cut(text, 2000), allowed_mentions: { parse: [] }, ...(f.artwork ? { embeds: [{ thumbnail: { url: f.artwork }, title: cut(f.title || f.station || '', 250), description: cut(f.artist || '', 250) }] } : {}) }) })).status
    case 'telegram': return (await call('Telegram', `https://api.telegram.org/bot${c.botToken}/sendMessage`, { method: 'POST', body: JSON.stringify({ chat_id: c.chatId, text: cut(text, 4000) }) })).status
    case 'mastodon': return (await call('Mastodon', `${c.server.replace(/\/$/, '')}/api/v1/statuses`, { method: 'POST', body: JSON.stringify({ status: cut(text, 480), visibility: c.visibility }), headers: { Authorization: `Bearer ${c.accessToken}` } })).status
    case 'bluesky': {
      const base = (c.service || 'https://bsky.social').replace(/\/$/, ''), s = JSON.parse((await call('Bluesky', `${base}/xrpc/com.atproto.server.createSession`, { method: 'POST', body: JSON.stringify({ identifier: c.handle, password: c.appPassword }) })).text) as { accessJwt: string; did: string }
      const t = cut(text, 300), links = [...t.matchAll(/https?:\/\/\S+/g)].map(m => ({ index: { byteStart: Buffer.byteLength(t.slice(0, m.index)), byteEnd: Buffer.byteLength(t.slice(0, m.index) + m[0]) }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: m[0] }] }))
      return (await call('Bluesky', `${base}/xrpc/com.atproto.repo.createRecord`, { method: 'POST', headers: { Authorization: `Bearer ${s.accessJwt}` }, body: JSON.stringify({ repo: s.did, collection: 'app.bsky.feed.post', record: { $type: 'app.bsky.feed.post', text: t, facets: links, createdAt: p.at } }) })).status
    }
    case 'email': await sendMail(c.to.join(', '), cut(text, 150), text); return null
    // Directories that show what is on air.
    case 'tunein': return (await call('TuneIn', `${c.url || 'https://air.radiotime.com/Playing.ashx'}?${q1({ partnerId: c.partnerId, partnerKey: c.partnerKey, id: c.stationId, artist: f.artist ?? '', title: f.title ?? '', album: f.album ?? '' })}`)).status
    case 'radiode': return (await call('radio.de', `${c.url || 'https://api.radio.de/info/v2/pushmetadata/playingsong'}?${q1({ broadcast: c.broadcast, apikey: c.apiKey, artist: f.artist ?? '', title: f.title ?? '', album: f.album ?? '' })}`)).status
    // Own formats of these systems are not known yet: a general JSON is sent, see the documentation.
    case 'radiohub': case 'regioplay': return (await call(i.type === 'radiohub' ? 'RadioHub' : 'RegioPLAY', c.url, { method: 'POST', body: JSON.stringify({ event: p.event, stationId: c.stationId || p.station?.slug, station: p.station?.name, at: p.at, now: { artist: f.artist || null, title: f.title || null, album: f.album || null, artworkUrl: f.artwork || null }, programme: f.programme ? { title: f.programme, host: f.host || null } : null, listeners: Number(f.listeners ?? 0) }), headers: c.token ? { Authorization: `Bearer ${c.token}` } : {} })).status
    // Web analytics: every finished listening is sent as one visit, without the address of the listener.
    case 'matomo': { const d = p.data; return (await call('Matomo', `${c.url.replace(/\/$/, '')}/matomo.php`, { method: 'POST', body: JSON.stringify({ requests: [`?${q1({ idsite: String(c.siteId), rec: '1', apiv: '1', send_image: '0', action_name: `${f.station}`, url: f.url ?? '', _id: String(d.visitor ?? '').slice(0, 16), e_c: 'radio', e_a: p.event, e_n: f.station ?? '', e_v: String(d.seconds ?? '') })}`] }) })).status }
    case 'google-analytics': { const d = p.data; return (await call('Google Analytics', `${c.url || 'https://www.google-analytics.com/mp/collect'}?${q1({ measurement_id: c.measurementId, api_secret: c.apiSecret })}`, { method: 'POST', body: JSON.stringify({ client_id: String(d.visitor ?? 'orca'), events: [{ name: p.event.replaceAll('-', '_'), params: { station: f.station, engagement_time_msec: Number(d.seconds ?? 0) * 1000, country: d.country, player: d.player } }] }) })).status }
  }
  throw new Error('This connection is not available')
}

const RETRY = [15, 120, 900, 3600]
export async function sendDeliveries(): Promise<void> {
  const list = await q("select d.*, i.type, i.template, i.config_enc from integration_deliveries d join integrations i on i.id=d.integration_id where d.status='queued' and d.next_at<=now() order by d.id limit 30")
  await Promise.all(list.map(async d => {
    try {
      const code = await send(d, d.payload)
      await q("update integration_deliveries set status='sent', attempts=attempts+1, http_status=$2, error=null, sent_at=now() where id=$1", [d.id, code])
    } catch (e) {
      // An old song title is of no use to anybody.
      const wait = d.event.startsWith('song-') && d.attempts >= 1 ? undefined : RETRY[d.attempts]
      await q("update integration_deliveries set status=$2, attempts=attempts+1, next_at=now()+make_interval(secs=>$3), http_status=$4, error=$5 where id=$1", [d.id, wait ? 'queued' : 'failed', wait ?? 0, (e as { status?: number }).status ?? null, (e as Error).message.slice(0, 300)])
    }
  }))
}

const spoken = new Map<string, string>(), onAirNow = new Map<string, string | null>(), state = new Map<string, boolean>(), count = new Map<string, number>()
/** Things that are noticed by looking, every ten seconds. */
export async function watchStations(): Promise<void> {
  if (!await one('select 1 from integrations where enabled limit 1')) return
  for (const st of await q('select * from stations where active')) {
    const live = stationLive(st, await q('select * from sources where station_id=$1 order by priority,id', [st.id]), await q('select * from outputs where station_id=$1 order by position,id', [st.id])), on = ['online', 'backup', 'silent'].includes(live.status), p = await programmeNow(st), key = p ? `${p.title}|${p.from.toISOString()}` : null
    if (state.has(st.id) && state.get(st.id) !== on) await emit(on ? 'station-online' : 'station-offline', st.id)
    if (onAirNow.has(st.id) && key && onAirNow.get(st.id) !== key) await emit('programme-start', st.id)
    const was = count.get(st.id)
    if (was !== undefined && live.listeners !== was) await emit(live.listeners > was ? 'listener-gained' : 'listener-lost', st.id, { before: was, listeners: live.listeners })
    state.set(st.id, on); onAirNow.set(st.id, key); count.set(st.id, live.listeners)
  }
}
export function startIntegrations(): void {
  const guard = (f: () => Promise<void>) => void f().catch(() => {})
  // The picture often arrives a moment after the title.
  bus.on('track', (t: { stationId: string; artist: string | null; title: string; startedAt: string }) => {
    const key = `${t.artist}|${t.title}|${t.startedAt}`
    if (spoken.get(t.stationId) === key) return
    spoken.set(t.stationId, key)
    guard(async () => { const p = await programmeNow((await one('select * from stations where id=$1', [t.stationId]))!); if (p) await q('update tracks set programme=$2 where id=(select id from tracks where station_id=$1 order by time desc limit 1)', [t.stationId, p.title]) })
    setTimeout(() => guard(async () => {
      const n = nowPlaying.get(t.stationId)
      if (!n || `${n.artist}|${n.title}|${n.startedAt}` !== key) return
      await emit('song-changed', t.stationId)
      const st = await one('select * from stations where id=$1', [t.stationId]), act = st && stationLive(st, await q('select * from sources where station_id=$1 order by priority,id', [st.id]), await q('select * from outputs where station_id=$1 order by position,id', [st.id])).activeSourceId
      if (act && await one("select 1 from sources where id=$1 and jsonb_typeof(data->'dj')='object'", [act])) await emit('song-changed-live', t.stationId)
    }), 4000).unref()
  })
  const dj = async (id: string | null) => id ? (await one("select data->'dj'->>'displayName' n from sources where id=$1 and jsonb_typeof(data->'dj')='object'", [id]))?.n as string | undefined : undefined
  bus.on('source-switch', (e: { stationId: string; outputId: string; fromSourceId: string | null; toSourceId: string | null }) => guard(async () => {
    const first = await one('select id from outputs where station_id=$1 and enabled order by position limit 1', [e.stationId])
    if (first?.id !== e.outputId) return
    const from = await dj(e.fromSourceId), to = await dj(e.toSourceId)
    if (from) await emit('live-disconnect', e.stationId, { host: from })
    if (to) await emit('live-connect', e.stationId, { host: to })
  }))
  bus.on('listener-session', (s: { stationId: string; visitor: string; seconds: number; country: string | null; player: string | null }) => { const { stationId, ...d } = s; guard(() => emit('listener-session', stationId, d)) })
}
