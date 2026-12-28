// AutoDJ, schedule, presenters, announcements, metadata, connections, access, HLS, public pages, reports.
// The parts have stations of their own and run at the same time: node programme.ts [music] [schedule] [links] [public]
import { api, API, check, finish, ICE, Listener, runs, setToken, sleep, stopStudio, studio, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id]))
const parts = process.argv.slice(2), want = (p: string) => !parts.length || parts.includes(p)
const tone = (hz: number, sec: number, artist: string, title: string) => execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100:duration=${sec},volume=2`, '-ac', '2', '-metadata', `artist=${artist}`, '-metadata', `title=${title}`, '-metadata', 'TSRC=CZA012400001', '-metadata', 'composer=Jan Autor', '-b:a', '128k', '-f', 'mp3', '-'], { maxBuffer: 1 << 26 })
const sounds = { a: tone(400, 14, 'Anna', 'První'), b: tone(600, 14, 'Bára', 'Druhá'), c: tone(800, 14, 'Cyril', 'Třetí'), jingle: tone(1500, 3, '', ''), speech: tone(2200, 5, '', '') }
/** A station with an AutoDJ, three songs and two playlists. */
async function setup(name: string) {
  const st = await api('POST', '/stations', { name: `${name} ${x}`, slug: `${name.toLowerCase()}-${x}`, timezone: 'Europe/Prague' }), S = `/stations/${st.id}`
  const up = async (b: Buffer, file: string, folder = '') => { const f = new FormData(); f.append('file', new Blob([new Uint8Array(b)]), file); return api('POST', `${S}/library?folder=${encodeURIComponent(folder)}`, f) }
  const s1 = await up(sounds.a, '01 a.mp3', 'Hity/Nové'), s2 = await up(sounds.b, '02 b.mp3', 'Hity'), s3 = await up(sounds.c, '03 c.mp3', 'Klid')
  await api('PUT', `${S}/library/${s3.id}`, { category: 'klid', weight: 2 })
  const main = await api('POST', `${S}/playlists`, { name: 'Hlavní', order: 'sequential', folders: ['Hity'] }), calm = await api('POST', `${S}/playlists`, { name: 'Klid', kind: 'plan', categories: ['klid'] })
  const auto = await api('POST', `${S}/sources`, { name: 'AutoDJ', kind: 'autodj', priority: 5, silenceSeconds: 5, recoverySeconds: 2, autodj: { crossfadeSeconds: 1, artistMinutes: 0, titleMinutes: 0 } })
  const out = await api('POST', `${S}/outputs`, { name: 'mp3', type: 'icecast', mountName: `/${st.slug}.mp3`, profileId: P['MP3 128 stereo'], delaySeconds: 0 })
  return { st, S, up, s1, s2, s3, main, calm, auto, out, end: async () => { if (!process.env.KEEP) await api('DELETE', S) } }
}
/** The server has taken over the last change. */
const applied = async () => { for (let i = 0; i < 60; i++) { const n = (await api('GET', '/nodes'))[0]; if (n.appliedRevision === n.desiredRevision) return; await sleep(300) } }
const onAir = (t: any) => until(`${t.st.name}: AutoDJ is on air`, 90_000, async () => (await api('GET', t.S)).live.activeSourceId === t.auto.id)
const enc = (d: any) => `icecast://${d.username}:${d.password}@127.0.0.1:8000${d.mountName}`
async function music() {
const t = await setup('Music'); const { st, S, up, s1, s2, s3, main, calm, auto, out } = t; void [st, up, s1, s2, s3, main, calm, auto, out]
// ---- library -------------------------------------------------------------------------------
check('tags are read', s1.artist === 'Anna' && s1.title === 'První' && s1.isrc === 'CZA012400001' && s1.composer === 'Jan Autor' && Math.abs(s1.seconds - 14) < 0.2, s1)
check('folders', (await api('GET', `${S}/library/folders`)).folders.some((f: any) => f.name === 'Hity/Nové'))
check('search', (await api('GET', `${S}/library?search=druh`)).total === 1)
const jingle = await up(sounds.jingle, 'jingle.mp3', 'Znělky'); await api('POST', `${S}/playlists`, { name: 'Znělky', kind: 'songs', everySongs: 2, music: false, fileIds: [jingle.id] })
check('playlist from a folder with subfolders', main.trackCount === 2, main)
const imp = await api('POST', `${S}/playlists/import`, { name: 'Dovoz', text: '#EXTM3U\n#EXTINF:14,Anna - První\nC:\\Hudba\\01 a.mp3\nneni.mp3\n' }); check('import of M3U', imp.found === 1 && imp.missing.length === 1, imp); await api('DELETE', `${S}/playlists/${imp.playlist.id}`)

await onAir(t)
// ---- AutoDJ on air ---------------------------------------------------------------------------
const l = new Listener(`${ICE}${out.mountName}`)
await until('queue', 20_000, async () => (await api('GET', `${S}/queue`)).next.length >= 4)
await until('title of the song with its cover data', 30_000, async () => { const n = await api('GET', `${S}/now-playing`); return ['Anna', 'Bára'].includes(n?.artist) && n.isrc === 'CZA012400001' })
check('preview does not change the queue', (await api('GET', `${S}/queue/preview?count=20`)).items.length === 20)
await sleep(45_000)
await api('POST', `${S}/queue`, { fileId: s3.id, position: 0 }); await api('POST', `${S}/skip`)
await until('song put into the queue plays after a skip', 15_000, async () => (await api('GET', `${S}/now-playing`))?.artist === 'Cyril')
await sleep(3000)
const t1 = l.tones(); console.log('    ', runs(t1)); check('both songs alternate with a jingle after two of them', /(39|4[0-2])0.*(59|6[0-2])0.*1[45]\d0/.test(runs(t1)) && !t1.slice(2).includes(0), '')
const hist = (await api('GET', `${S}/tracks`)).items; check('jingles are not in the history', hist.length > 0 && hist.every((h: any) => h.artist), hist.map((h: any) => h.title))

// ---- announcement over the programme ------------------------------------------------------------
const f = new FormData(); f.append('kind', 'recording'); f.append('file', new Blob([new Uint8Array(sounds.speech)]), 'hlaseni.mp3'); const file = await api('POST', '/files', f)
const n0 = l.tones().length; const an = await api('POST', '/announcements', { stationIds: [st.id], fileId: file.id }); check('announcement accepted', an.results[0].ok, an)
await sleep(12_000); const t2 = l.tones().slice(n0 - 1); console.log('    ', runs(t2)); check('announcement is heard and the music comes back', t2.some(h => Math.abs(h - 2200) < 60) && t2.at(-1)! < 1000 && t2.at(-1)! > 300)

// a small script of one's own
const bad = await api('POST', `${S}/custom-script/check`, { code: 'def custom(s) =\n  nesmysl(s)\nend' }); check('wrong own script is refused', !bad.valid && bad.error, bad)
await api('PUT', `${S}/custom-script`, { code: 'def custom(s) =\n  amplify(0.5, s)\nend', enabled: true }); await sleep(3000); await until('own script is used', 60_000, async () => (await api('GET', S)).live.activeSourceId === auto.id)
l.close(); await api('DELETE', `/files/${file.id}`)
await t.end()
}
async function schedule() {
const t = await setup('Schedule'); await onAir(t); const { st, S, up, s1, s2, s3, main, calm, auto, out } = t; void [st, up, s1, s2, s3, main, calm, auto, out]
// ---- schedule and presenters -------------------------------------------------------------------------
const local = (ms: number) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague', dateStyle: 'short', timeStyle: 'short' }).format(Date.now() + ms).split(' ') as [string, string]
const [date, time] = local(70_000), pr = await api('POST', `${S}/programmes`, { title: 'Klidná hodina', host: 'Eva', kind: 'playlist', refId: calm.id, date, startTime: time, durationMinutes: 2 })
const sch = await api('GET', `${S}/schedule`); check('schedule', sch.items.length === 1 && sch.items[0].title === 'Klidná hodina', sch)
await until('planned playlist starts on time', 140_000, async () => { const q = await api('GET', `${S}/queue`), n = await api('GET', `${S}/now-playing`); return n?.artist === 'Cyril' && q.next.filter((i: any) => i.music !== false).some((i: any) => i.playlistId === calm.id) })
check('programme now', (await api('GET', `${S}/schedule`)).current?.title === 'Klidná hodina')
await api('PUT', `${S}/programmes/${pr.id}/days/${date}`, { cancelled: true }); check('one day cancelled', (await api('GET', `${S}/schedule`)).items.length === 0)
await until('a cancelled programme gives way', 60_000, async () => ['Anna', 'Bára'].includes((await api('GET', `${S}/now-playing`))?.artist))
const now = local(0), soon = local(-3600e3), dj = await api('POST', `${S}/djs`, { name: 'Petr Hlas', windows: [{ days: [1, 2, 3, 4, 5, 6, 7], from: soon[1], to: soon[1] === now[1] ? '23:59' : now[1] }] })
await applied(); let stop = studio('st-d', 1000, enc(dj)); await sleep(12_000)
check('a presenter outside the agreed time does not get on air', (await api('GET', S)).live.activeSourceId === auto.id, { active: (await api('GET', S)).live, auto: auto.id, dj: dj.id })
await api('PUT', `${S}/djs/${dj.id}`, { name: 'Petr Hlas', windows: [] })
await until('a presenter without limits goes on air at once', 25_000, async () => (await api('GET', S)).live.activeSourceId === dj.id)
stop(); await until('AutoDJ returns after the presenter', 25_000, async () => (await api('GET', S)).live.activeSourceId === auto.id)

stopStudio('st-d')
await t.end()
}
async function links() {
const t = await setup('Links'); await onAir(t); const { st, S, up, s1, s2, s3, main, calm, auto, out } = t; void [st, up, s1, s2, s3, main, calm, auto, out]
// ---- metadata and connections -------------------------------------------------------------------------------
const got: { url: string; body: string; sig?: string }[] = []; let fail = 1
const web = createServer((req, res) => { let b = ''; req.on('data', d => { b += d }); req.on('end', () => { if (req.url === '/now.json') return res.end(JSON.stringify({ on: [{ who: 'HOST SYSTÉM', what: 'Titul (Official Video)' }] })); if (req.url === '/flaky' && fail-- > 0) { res.statusCode = 500; return res.end('x') } got.push({ url: req.url!, body: b, sig: req.headers['x-orca-signature'] as string }); res.end('ok') }) }).listen(9191)
await api('POST', '/integrations', { name: 'Háček', type: 'webhook', stationId: st.id, triggers: ['song-changed'], config: { url: 'http://127.0.0.1:9191/hook', secret: 'tajne' } })
const flaky = await api('POST', '/integrations', { name: 'Zlobí', type: 'webhook', stationId: st.id, triggers: ['live-connect', 'live-disconnect'], config: { url: 'http://127.0.0.1:9191/flaky' } })
await api('POST', '/integrations', { name: 'Adresa', type: 'http', stationId: st.id, triggers: ['song-changed'], config: { url: 'http://127.0.0.1:9191/set?a={artist}&t={title}' } })
const ti = await api('POST', '/integrations', { name: 'TuneIn', type: 'tunein', stationId: st.id, triggers: ['song-changed'], config: { partnerId: 'p', partnerKey: 'k', stationId: 's1', url: 'http://127.0.0.1:9191/tunein' } }); check('secrets are hidden', ti.config.partnerKey === '********')
check('test of a connection', (await api('POST', `/integrations/${ti.id}/test`, {})).ok)
await until('song is sent to the webhook with a signature', 40_000, () => got.some(g => g.url === '/hook' && g.sig?.startsWith('sha256=') && JSON.parse(g.body).fields.artist))
await until('song is sent as an address', 10_000, () => got.some(g => g.url.startsWith('/set?a=') && !g.url.includes('{')))
const dj = await api('POST', `${S}/djs`, { name: 'Jana Živá', windows: [] })
await applied(); const stop = studio('st-e', 1000, enc(dj)); await until('failed delivery is repeated', 60_000, () => got.some(g => g.url === '/flaky')); stop()
check('history of deliveries', (await api('GET', `/integrations/${flaky.id}/deliveries`)).items.some((d: any) => d.status === 'sent' && d.attempts === 2))
await until('AutoDJ again', 25_000, async () => (await api('GET', S)).live.activeSourceId === auto.id)
const input = { id: 'web', type: 'http-json', url: 'http://127.0.0.1:9191/now.json', map: { artist: 'on[0].who', title: 'on[0].what' }, intervalSeconds: 5 }
const tm = await api('POST', `${S}/metadata/test`, { input, normalise: { brackets: true, caps: true } }); check('test of an input', tm.ok && tm.result.artist === 'Host Systém' && tm.result.title === 'Titul', tm)
await api('PUT', `${S}/metadata/settings`, { inputs: [input, { id: 'stream', type: 'icy' }], normalise: { brackets: true, caps: true } })
await until('title from another system wins', 20_000, async () => (await api('GET', `${S}/now-playing`))?.title === 'Titul')
await until('and gets into the stream', 15_000, async () => (await api('GET', `${S}/overview`)).live.some((m: any) => `${m.artist} - ${m.title}`.includes('Host Systém') && m.title.includes('Titul')))
{ const songs = new Set<string>(), into = async () => (await api('GET', `${S}/overview`)).live.some((m: any) => m.title.includes('Titul')); let kept = 0, seen = 0
  for (let i = 0; i < 25; i++) { songs.add((await api('GET', `${S}/queue`)).now?.title ?? ''); seen++; if (await into()) kept++; await sleep(1000) }
  check('it stays there when the AutoDJ changes songs', songs.size > 1 && await until('title is back', 8_000, into) && kept > seen * 0.6, { songs: [...songs], kept, seen }) }
check('DAB+ text', (await (await fetch(`${API}/api/v1/public/stations/${st.slug}/dls.txt`)).text()).includes('Host Systém - Titul'))
await api('PUT', `${S}/metadata/settings`, { inputs: [{ id: 'stream', type: 'icy' }] })

// ---- HLS ----------------------------------------------------------------------------------------------------------
const hls = await api('POST', `${S}/outputs`, { name: 'HLS', type: 'hls', hls: { segmentSeconds: 2, windowMinutes: 1, bitratesKbps: [64, 128] } })
await until('HLS plays', 60_000, async () => { const r = await fetch(`${ICE}${hls.mountName}/live.m3u8`); return r.ok && (await r.text()).includes('#EXT-X-STREAM-INF') })
await sleep(8000)
const probe = execFileSync('docker', ['run', '--rm', '--network', 'host', '--entrypoint', 'ffprobe', 'orca-node', '-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', `${ICE}${hls.mountName}/live.m3u8`]).toString(); check('HLS can be read', probe.includes('aac'), probe.trim())

const l = new Listener(`${ICE}${out.mountName}`)
// ---- access ------------------------------------------------------------------------------------------------------------
const ip = execFileSync('sh', ['-c', "hostname -I | awk '{print $1}'"]).toString().trim(), url = `http://${ip}:8000${out.mountName}`, code = async (u: string) => { const ac = new AbortController(); try { const r = await fetch(u, { signal: ac.signal }); return r.status } catch { return 0 } finally { ac.abort() } }
const acc = { countryMode: 'off', countries: [], allowNetworks: [], denyNetworks: [], tokenRequired: true, maxPerIp: null }
check('open station', await code(url) === 200)
await api('PUT', `${S}/access`, acc)
await until('without a ticket nobody gets in', 20_000, async () => [401, 403].includes(await code(url)))
const link = await api('POST', `${S}/access/links`, { validHours: 1 }); check('with a ticket yes', await code(url + link.query) === 200)
check('the player has a ticket', (await api('GET', `/public/stations/${st.slug}`, undefined, { token: '' })).streams[0].url.includes('token='))
await api('POST', `${S}/access/revoke`); await until('withdrawn tickets stop working', 20_000, async () => await code(url + link.query) !== 200)
await api('PUT', `${S}/access`, { ...acc, tokenRequired: false, denyNetworks: [`${ip}/32`] }); await until('blocked address', 20_000, async () => await code(url) !== 200 && await code(`${ICE}${out.mountName}`) === 200)
await api('PUT', `${S}/access`, { ...acc, tokenRequired: false }); await until('open again', 20_000, async () => await code(url) === 200)
check('listener was not dropped by any of it', !l.ended && l.gaps < 3000, `${l.gaps} ms`)

l.close(); web.close(); stopStudio('st-e')
await t.end()
}
async function publicPages() {
const t = await setup('Publicpages'); await onAir(t); const { st, S, up, s1, s2, s3, main, calm, auto, out } = t; void [st, up, s1, s2, s3, main, calm, auto, out]
const l = new Listener(`${ICE}${out.mountName}`)
// ---- public pages ----------------------------------------------------------------------------------------------------------
await api('PUT', `${S}/public-page`, { requests: { enabled: true, moderated: true, perHour: 2, categories: [] }, onDemand: { enabled: true, rightsConfirmed: true, playlistIds: [calm.id], allowDownload: false } })
const get = async (p: string) => { const r = await fetch(`${API}${p}`, { headers: { 'Accept-Language': 'cs' } }); return { s: r.status, t: await r.text(), h: r.headers } }
for (const p of ['', '/schedule', '/history', '/requests', '/on-demand', '/podcasts', '/qr.svg', '/manifest.webmanifest', '/sw.js']) { const r = await get(`/player/${st.slug}${p}`); check(`page ${p || '/'}`, r.s === 200 && r.t.length > 100, r.s) }
await api('POST', `/public/stations/${st.slug}/requests`, { fileId: s2.id, name: 'Karel' }, { token: '' }); const rq = (await api('GET', `${S}/requests?status=waiting`)).items; check('request of a listener', rq.length === 1 && rq[0].name === 'Karel')
await api('POST', `/public/stations/${st.slug}/requests`, { fileId: s2.id }, { token: '', status: 429 })
await api('POST', `${S}/requests/${rq[0].id}`, { accept: true }); await until('accepted request is played', 45_000, async () => (await api('GET', `${S}/requests?status=played`)).total === 1)
const od = await api('GET', `/public/stations/${st.slug}/on-demand`, undefined, { token: '' }); const audio = await fetch(`${API}${od[0].url}`, { headers: { Range: 'bytes=0-99' } }); check('listening on demand', od.length === 1 && audio.status === 206)
check('SI and PI', (await get(`/api/v1/public/stations/${st.slug}/spi/SI.xml`)).t.includes('<serviceInformation') && (await get(`/api/v1/public/stations/${st.slug}/spi/20260101_PI.xml`)).t.includes('<epg'))

// ---- numbers, reports, podcast ---------------------------------------------------------------------------------------------------
for (const p of ['summary', 'devices', 'os', 'apps', 'countries', 'cities', 'retention', 'new-vs-returning', 'heatmap', 'flow', 'programmes', 'forecast']) await api('GET', `${S}/audience/${p}`)
for (const p of ['tracks', 'artists', 'rotation', 'impact', 'report/check?type=osa', 'report/check?type=intergram']) await api('GET', `${S}/music/${p}`)
await until('listening appears in the audience', 90_000, async () => (await api('GET', `${S}/audience/summary`)).peak >= 1)
await until('songs for OSA', 45_000, async () => (await api('GET', `${S}/music/report/check?type=osa`)).songs >= 2)
const blocks = ['summary', 'trend', 'heatmap', 'devices', 'apps', 'countries', 'programmes', 'tracks', 'artists', 'rotation', 'impact', 'incidents', 'availability', 'osa', 'intergram']
for (const [format, sign] of [['pdf', '%PDF'], ['xlsx', 'PK'], ['csv', '\uFEFF']] as const) {
  const r = await api('POST', '/reports', { name: 'Zkouška', stationIds: [st.id], blocks, format, period: 'thisMonth' }), run = await api('POST', `/reports/${r.id}/run`, {}), d = await fetch(`${API}/api/v1/reports/${r.id}/runs/${run.id}/download`, { headers: { Authorization: `Bearer ${(await import('./lib.ts')).token}` } }), b = Buffer.from(await d.arrayBuffer())
  check(`report ${format}`, run.status === 'done' && b.toString(format === 'csv' ? 'utf8' : 'latin1', 0, 4).startsWith(sign), run.error ?? b.length); if (process.env.KEEP) (await import('node:fs')).writeFileSync(`/tmp/report.${format}`, b); await api('DELETE', `/reports/${r.id}`)
}
l.close()
await t.end()
}
await Promise.all([want('music') && music(), want('schedule') && schedule(), want('links') && links(), want('public') && publicPages()])
finish()
