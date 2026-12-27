// Monitoring, incidents, notifications and archive on a real broadcast: node test/monitoring.ts (takes about four minutes).
import { createServer } from 'node:http'
import { createServer as tcp } from 'node:net'
import { API, api, check, finish, ICE, setToken, sleep, stopStudio, studio, token, until } from './lib.ts'

setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
await until('node is online', 20_000, async () => (await api('GET', '/nodes'))[0].online)
// Receivers of notifications.
const hooks: any[] = [], zbx: any[] = []
let refuse = 1
const web = createServer((q, r) => { let b = ''; q.on('data', d => { b += d }); q.on('end', () => { if (refuse-- > 0) { r.writeHead(500); return r.end('busy') } hooks.push({ headers: q.headers, body: JSON.parse(b) }); r.end('ok') }) }).listen(18099, '127.0.0.1')
const zs = tcp(s => { s.once('data', d => { zbx.push(JSON.parse(d.subarray(13).toString())); const j = Buffer.from('{"response":"success","info":"processed: 1; failed: 0; total: 1"}'), h = Buffer.alloc(13); h.write('ZBXD\x01', 'latin1'); h.writeUInt32LE(j.length, 5); s.end(Buffer.concat([h, j])) }) }).listen(18051, '127.0.0.1')

const slug = 'mon-' + Date.now().toString(36), profiles = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id]))
const st = await api('POST', '/stations', { name: 'Monitor', slug }), S = `/stations/${st.id}`
const src = (name: string, priority: number) => api('POST', `${S}/sources`, { name, kind: 'push', priority, recoverySeconds: 2, silenceSeconds: 60 })
const a = await src('Studio', 1), b = await src('Záloha', 2), out = await api('POST', `${S}/outputs`, { name: 'MP3', type: 'icecast', mountName: `/${slug}.mp3`, profileId: profiles['MP3 128 stereo'] })
const hook = await api('POST', '/notification-channels', { name: 'Webhook', type: 'webhook', config: { url: 'http://127.0.0.1:18099/x', secret: 'tajne' } }), zab = await api('POST', '/notification-channels', { name: 'Zabbix', type: 'zabbix', language: 'en', config: { host: '127.0.0.1', port: 18051, hostName: 'orca', itemKey: 'orca.incident' } })
check('secrets are hidden', hook.config.secret === '********')
check('test message', (await api('POST', `/notification-channels/${zab.id}/test`)).ok && zbx.length === 1, zbx[0]?.data)
check('failed test is explained', (await api('POST', `/notification-channels/${hook.id}/test`)).error?.includes('500'))
const rule = await api('POST', '/notification-rules', { name: 'Vše', stationId: st.id, minSeverity: 'critical', steps: [{ afterMinutes: 0, channelIds: [hook.id] }, { afterMinutes: 1, channelIds: [zab.id] }] })
await api('PUT', `${S}/recording`, { enabled: true, points: ['output', 'input'], segmentMinutes: 1, retentionDays: 30, storage: 'local' })
const mine = await api('GET', `${S}/monitoring-rules`), set = (type: string, x: object) => { Object.assign(mine.rules.find((r: any) => r.type === type), x) }
set('silence', { seconds: 5 }); set('offline', { seconds: 3 }); set('backup', { seconds: 3 }); set('stream-down', { seconds: 5 })
const saved = await api('PUT', `${S}/monitoring-rules`, { rules: mine.rules, slaTargetPercent: 99.5 })
check('only changed rules are own', saved.rules.filter((r: any) => !r.inherited).map((r: any) => r.type).sort().join() === 'backup,offline,silence,stream-down')
await api('PUT', `${S}/monitoring-rules`, { rules: [{ type: 'silence', enabled: true, threshold: 5, seconds: 5, severity: 'critical' }] }, { status: 400 })
const url = (s: any) => `icecast://${s.username}:${s.password}@127.0.0.1:8000${s.mountName}`
await until('settings are deployed', 60_000, async () => (await api('GET', S)).deployment.status === 'deployed')
studio('st-a', 1000, url(a)); studio('st-b', 600, url(b))
await until('on air', 40_000, async () => (await api('GET', S)).live.status === 'online')
const m = await until('the stream is measured', 40_000, async () => { const x = await api('GET', `${S}/monitoring`); return x.measured && x.audio?.lufsS > -30 && x.stream.bitrateKbps && x })
check('measured values', Math.abs(m?.audio.truePeakDb - m?.audio.peakL) < 1 && m?.stream.codec === 'mp3' && Math.abs(m?.stream.bitrateKbps - 128) < 6 && m?.audio.correlation > 0.99, { ...m?.audio, ...m?.stream })
await until('the public address is checked', 60_000, async () => (await api('GET', `${S}/monitoring`)).probes.some((p: any) => p.ok && p.firstAudioMs !== null))
await sleep(3000)
check('our own connections are not listeners', (await api('GET', S)).live.listeners === 0 && (await api('GET', `${S}/listeners`)).length === 0)
const sp = await api('GET', `${S}/spectrum`), peak = sp.levelsDb.indexOf(Math.max(...sp.levelsDb)); check('spectrum shows the tone', sp.levelsDb.length === 48 && Math.abs(sp.frequencies[peak] - 1000) < 120, sp.frequencies[peak])

// Live meters and incidents over the event stream.
const { ticket } = await api('POST', '/stream/ticket', {}), sse: Record<string, any[]> = {}, ac = new AbortController()
void (async () => { const r = await fetch(`${API}/api/v1/stream?ticket=${ticket}&levels=${st.id}`, { signal: ac.signal }); let t = ''; for await (const c of r.body!) { t += Buffer.from(c).toString(); for (let i; (i = t.indexOf('\n\n')) >= 0; t = t.slice(i + 2)) { const e = /event: (.+)\ndata: (.*)/.exec(t.slice(0, i)); if (e) (sse[e[1]!] ??= []).push(JSON.parse(e[2]!)) } } })().catch(() => {})
await until('level meters arrive', 8000, () => (sse.levels?.length ?? 0) > 5)
const listen = await api('POST', `${S}/listen`, { sourceId: a.id }), hear = await fetch(API + listen.url), got = await hear.body!.getReader().read(); check('control listening of the studio', hear.ok && got.value!.length > 500, hear.headers.get('content-type')); await hear.body?.cancel().catch(() => {})

// The studio drops out, then the backup too.
stopStudio('st-a')
const inc = await until('incident about the backup', 30_000, async () => (await api('GET', `/incidents?stationId=${st.id}&state=open`)).items.find((i: any) => i.type === 'backup'))
check('the cause is recognised', inc?.causeCode === 'studio_disconnected' && inc.severity === 'warning' && inc.title === 'Monitor: vysílá záložní zdroj', inc)
check('warnings are not sent by a critical rule', hooks.length === 0)
stopStudio('st-b')
const crit = await until('it grows into an outage', 30_000, async () => { const i = await api('GET', `/incidents/${inc.id}`); return i.type === 'offline' && i.severity === 'critical' && i })
check('one incident, more alarms', crit?.mergedAlarms >= 2 && (await api('GET', `/incidents?stationId=${st.id}`)).total === 1, crit?.problems.map((p: any) => p.type))
await until('overview shows the outage', 10_000, async () => (await api('GET', '/monitoring/overview')).stations.find((s: any) => s.stationId === st.id).state === 'offline')
await until('webhook is sent after a failed attempt', 50_000, () => hooks.length === 1)
check('webhook content and signature', hooks[0]?.body.event === 'opened' && hooks[0]?.body.incident.id === inc.id && /^sha256=/.test(hooks[0]?.headers['x-orca-signature']), hooks[0]?.body.subject)
await until('escalation after a minute', 75_000, () => zbx.length === 2); check('escalation in English', /^CRITICAL: Monitor: off air/.test(zbx[1]?.data[0].value), zbx[1]?.data[0].value)
await api('POST', `/incidents/${inc.id}/acknowledge`, { text: 'Jedu tam' }); await api('POST', `/incidents/${inc.id}/note`, {}, { status: 400 })
studio('st-a', 1000, url(a))
await until('back on air', 30_000, async () => (await api('GET', S)).live.status === 'online')
const done = await until('closes itself after a minute of calm', 100_000, async () => { const i = await api('GET', `/incidents/${inc.id}`); return i.state === 'resolved' && i })
check('timeline', ['problem', 'notified', 'notification-failed', 'acknowledged', 'recovered', 'resolved'].filter(k => k !== 'notification-failed').every(k => done.timeline.some((t: any) => t.kind === k)), done.timeline.map((t: any) => t.kind).join())
await until('resolved is announced', 15_000, () => hooks.some(h => h.body.event === 'resolved')); check('nothing is sent twice', hooks.length === 2, hooks.map(h => h.body.event))
check('incident events arrive live', sse.incident?.some(i => i.id === inc.id && i.state === 'resolved'))
const rec = await until('sound of the incident is saved', 60_000, async () => { const i = await api('GET', `/incidents/${inc.id}`); return i.recordings[0] })
if (rec) { const r = await fetch(API + rec.url, { headers: { Range: 'bytes=0-99' } }); check('it can be played with ranges', r.status === 206 && (await r.arrayBuffer()).byteLength === 100, rec.sizeBytes); check('a changed link is refused', (await fetch(API + rec.url.replace(/sig=./, 'sig=_'))).status === 403) }
const av = await api('GET', `${S}/availability`); check('availability counts the outage', av.percent < 100 && av.outages >= 1 && av.mttrSeconds > 20 && av.slaTargetPercent === 99.5, { ...av })
const ql = await api('GET', `${S}/quality`); check('quality score', ql.score >= 0 && ql.score <= 100, Object.entries(ql.parts).map(([k, v]: any) => `${k}:${v.score}`).join())
const lv = await api('GET', `${S}/levels?from=${new Date(Date.now() - 300e3).toISOString()}`); check('level history by seconds', lv.step === 'second' && lv.points.some((p: any) => p.lufs > -30), lv.points.length)

// Archive.
await until('recordings of both points exist', 70_000, async () => { const r = await api('GET', `${S}/recording`); return r.usage.bytes > 100_000 && r.recorders.length === 2 && r.recorders.every((x: any) => x.running) })
const tl = await api('GET', `${S}/archive/timeline`), last = Date.parse(tl.recordedUntil), from = new Date(last - 25_000).toISOString(), to = new Date(last - 5000).toISOString()
check('timeline', tl.segments.length > 0 && tl.incidents.length === 1, { segments: tl.segments, incidents: tl.incidents })
const play = await api('GET', `${S}/archive/play?from=${from}&to=${to}`), file = Buffer.from(await (await fetch(API + play.url)).arrayBuffer()); check('playing 20 seconds without conversion', Math.abs(file.length - 20 * 16000) < 20_000, file.length)
for (const [format, magic] of [['wav', 'RIFF'], ['flac', 'fLaC'], ['mp3', 'ID3'], ['aac', 'ftyp']] as const) {
  const e = await api('POST', `${S}/archive/exports`, { from, to, format }), r = await until(`export ${format}`, 20_000, async () => { const x = await api('GET', `${S}/archive/exports/${e.id}`); return x.status === 'ready' && x })
  if (r) check(`${format} is ${format}`, Buffer.from(await (await fetch(API + r.url)).arrayBuffer()).subarray(0, 12).toString('latin1').includes(magic), r.sizeBytes)
}
const png = await fetch(`${API}/api/v1${S}/spectrogram?from=${from}&to=${to}`, { headers: { Authorization: `Bearer ${token}` } }); check('spectrogram', png.headers.get('content-type') === 'image/png' && (await png.arrayBuffer()).byteLength > 5000)
const sh = await api('POST', `${S}/archive/shares`, { from, to, expiresAt: new Date(Date.now() + 3600e3).toISOString(), password: 'otevri' }), page = API + new URL(sh.url).pathname
await until('share is ready', 20_000, async () => (await api('GET', `${S}/archive/shares`))[0].status === 'ready')
const form = (password: string) => fetch(page, { method: 'POST', body: new URLSearchParams({ password }) }); check('share asks for the password', !(await (await fetch(page)).text()).includes('<audio') && (await form('spatne')).status === 403 && (await (await form('otevri')).text()).includes('<audio'))
await api('DELETE', `${S}/archive/shares/${sh.id}`); check('a cancelled share is gone', (await fetch(page)).status === 404)
const comp = await api('GET', `${S}/archive/completeness`); check('completeness', comp.percent !== null && comp.gaps.length <= 2, comp)
check('dry run of a shorter retention', (await api('PUT', `${S}/recording?dryRun=1`, { enabled: true, points: ['output'], retentionDays: 1, storage: 'local' })).wouldDelete.files === 0)
await api('PUT', `${S}/recording`, { enabled: true, points: ['output'], retentionDays: 1, storage: 'remote' }, { status: 400 })
check('access log', (await api('GET', `${S}/archive/access`)).items.some((x: any) => x.action === 'export'))
const enc = await api('POST', '/encoders', { stationId: st.id, sourceId: a.id, name: 'Barix' }); check('studio encoder', enc.online && enc.detectedSoftware?.includes('Lavf'), enc)

// A station account sees only its own data; maintenance keeps quiet.
const pw = (await api('POST', '/users', { username: `u-${slug}`, role: 'station', stationIds: [st.id] })).temporaryPassword
const other = await api('POST', '/stations', { name: 'Cizí', slug: `x-${slug}` }), u = (await api('POST', '/auth/login', { username: `u-${slug}`, password: pw }, { token: '' })).token
await api('POST', '/auth/change-password', { currentPassword: pw, newPassword: 'dlouheheslo2' }, { token: u })
check('station account sees its monitoring', (await api('GET', '/monitoring/overview', undefined, { token: u })).stations.length === 1 && (await api('GET', `/incidents/${inc.id}`, undefined, { token: u })).id === inc.id)
await api('GET', `/stations/${other.id}/archive/timeline`, undefined, { token: u, status: 404 }); await api('PUT', `${S}/recording`, { enabled: false, points: ['output'], retentionDays: 1 }, { token: u, status: 403 }); await api('GET', '/notification-channels', undefined, { token: u, status: 403 })
const w = await api('POST', '/maintenance-windows', { scope: 'station', targetId: st.id, from: new Date(Date.now() - 1000).toISOString(), to: new Date(Date.now() + 600e3).toISOString(), reason: 'Výměna mixpultu' }); check('maintenance is active', w.active)
const before = hooks.length
stopStudio('st-a')
const quiet = await until('incident during maintenance', 30_000, async () => (await api('GET', `/incidents?stationId=${st.id}&state=active`)).items[0]); await sleep(6000)
check('it is muted and nobody is woken up', quiet?.muted && hooks.length === before)
ac.abort(); web.close(); zs.close()
if (!process.env.KEEP) { for (const p of [`/notification-rules/${rule.id}`, `/notification-channels/${hook.id}`, `/notification-channels/${zab.id}`, `/maintenance-windows/${w.id}`, S, `/stations/${other.id}`]) await api('DELETE', p); for (const x of (await api('GET', '/users')).filter?.((x: any) => x.username === `u-${slug}`) ?? []) await api('DELETE', `/users/${x.id}`) }
finish()
