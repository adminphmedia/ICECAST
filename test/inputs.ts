// SFTP, countries and tickets, SRT / RTMP / RTP sources with the full processing, a podcast from the archive.
// The parts run at the same time: node inputs.ts [sftp] [geo] [net] [podcast]. The API needs ORCA_SFTP_LISTEN=2022.
import { api, API, check, finish, ICE, Listener, runs, setToken, sleep, stopStudio, studio, until } from './lib.ts'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id])), parts = process.argv.slice(2)
const mk = async (n: string, source: object) => {
  const st = await api('POST', '/stations', { name: `Vstupy ${n}`, slug: `v-${n}-${x}` }), S = `/stations/${st.id}`
  const src = await api('POST', `${S}/sources`, { name: 'S', silenceSeconds: 5, recoverySeconds: 2, ...source }), out = await api('POST', `${S}/outputs`, { name: 'mp3', type: 'icecast', mountName: `/${st.slug}.mp3`, profileId: P['MP3 128 stereo'], delaySeconds: 0 })
  return { st, S, src, out, on: async () => (await api('GET', S)).live.status === 'online', enc: `icecast://${src.username ?? 'source'}:${src.password}@127.0.0.1:8000${src.mountName}` }
}
/** An encoder that calls again after a while, as real ones do. */
const loop = (name: string, hz: number, url: string, codec?: string[]) => { let on = true; void (async () => { while (on) { studio(name, hz, url, codec); await sleep(6000); while (on && execFileSync('docker', ['ps', '-q', '--filter', `name=^${name}$`]).length) await sleep(1500) } })(); return () => { on = false; stopStudio(name) } }
async function sftp() {
  const { S } = await mk('sftp', { kind: 'autodj' }), u = await api('POST', `${S}/sftp-users`, { username: `hudba-${x}` })
  const { Client } = createRequire(new URL('../api/package.json', import.meta.url))('ssh2')
  const open = (password: string) => new Promise<any>((ok, no) => { const c = new Client(); c.on('ready', () => ok(c)).on('error', no).connect({ host: '127.0.0.1', port: Number(process.env.SFTP_PORT ?? 2022), username: u.username, password }) })
  check('SFTP: wrong password is refused', await open('spatne').then(() => false, () => true))
  const c = await open(u.password), s = await new Promise<any>((ok, no) => c.sftp((e: any, s: any) => e ? no(e) : ok(s))), call = (f: string, ...a: any[]) => new Promise<any>((ok, no) => s[f](...a, (e: any, r: any) => e ? no(e) : ok(r)))
  const song = execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=40', '-metadata', 'artist=Sever', '-metadata', 'title=Soubor', '-b:a', '320k', '-f', 'mp3', '-'], { maxBuffer: 1 << 26 })
  await call('mkdir', '/Nové'); await call('writeFile', '/Nové/píseň.mp3', song)
  let l = (await api('GET', `${S}/library`)).items; check('SFTP: file is in the library with its tags and folder', l.length === 1 && l[0].artist === 'Sever' && l[0].folder === 'Nové' && l[0].sizeBytes === song.length, l)
  check('SFTP: listing', (await call('readdir', '/')).some((f: any) => f.filename === 'Nové') && (await call('readdir', '/Nové'))[0].filename === 'píseň.mp3')
  check('SFTP: the file comes back unchanged', song.equals(await call('readFile', '/Nové/píseň.mp3')))
  await call('writeFile', '/Nové/píseň.mp3', song); await call('rename', '/Nové/píseň.mp3', '/jina.mp3')
  l = (await api('GET', `${S}/library`)).items; check('SFTP: sent again and moved, still one file', l.length === 1 && l[0].name === 'jina.mp3' && l[0].folder === '', l)
  check('SFTP: other files are refused', await call('writeFile', '/x.sh', 'rm').then(() => false, () => true)); check('SFTP: no way out of the folder', await call('readFile', '/../../etc/passwd').then(() => false, () => true))
  await call('unlink', '/jina.mp3'); check('SFTP: delete', (await api('GET', `${S}/library`)).total === 0); c.end(); await api('DELETE', S)
}
async function geo() {
  if (!process.env.GEO_FILE) return console.log('     GEO_FILE is not set, countries were not tested')
  const f = new FormData(); f.append('file', new Blob([readFileSync(process.env.GEO_FILE)]), 'g.mmdb'); check('database of countries accepted', (await api('POST', '/system/geo', f)).available)
  const t = await mk('geo', { kind: 'push' }), stop = loop('st-geo', 900, t.enc); await until('protected station is on air', 60_000, t.on)
  const put = (o: object) => api('PUT', `${t.S}/access`, { countryMode: 'off', countries: [], allowNetworks: [], denyNetworks: [], tokenRequired: false, maxPerIp: null, ...o })
  const get = async (ip: string, q = '') => { const ac = new AbortController(), r = await fetch(`${ICE}${t.out.mountName}${q}`, { headers: { 'X-Forwarded-For': ip, Connection: 'close' }, signal: ac.signal }); ac.abort(); return r.status }
  await put({ countryMode: 'allow', countries: ['GB'] }); await until('listener from another country is refused', 25_000, async () => await get('89.160.20.112') === 401)
  check('listener from an allowed country gets in', await get('81.2.69.142') === 200); check('unknown country gets in', await get('198.51.100.7') === 200)
  await put({ countryMode: 'deny', countries: ['GB'] }); await until('the other way round', 25_000, async () => await get('81.2.69.142') === 401 && await get('89.160.20.112') === 200)
  await put({ tokenRequired: true, allowNetworks: ['89.160.0.0/16'] }); await until('without a ticket no', 25_000, async () => await get('81.2.69.142') === 401)
  const link = await api('POST', `${t.S}/access/links`, { validHours: 1 }); check('with a ticket yes, and an allowed network without it', await get('81.2.69.142', link.query) === 200 && await get('89.160.20.112') === 200)
  await api('POST', `${t.S}/access/revoke`); await until('withdrawn ticket', 25_000, async () => await get('81.2.69.142', link.query) === 401)
  await put({ maxPerIp: 1 }); await sleep(8000); const l = new Listener(`${ICE}${t.out.mountName}`, { 'X-Forwarded-For': '81.2.69.142' }); await sleep(1500); check('second connection from one address is refused', await get('81.2.69.142') === 401); l.close()
  stop(); await api('DELETE', t.S)
}
async function net() {
  const srt = await mk('srt', { kind: 'pull', url: 'srt://:9123' }), rtmp = await mk('rtmp', { kind: 'pull', url: 'rtmp://127.0.0.1:19350/live/x' }), rtp = await mk('rtp', { kind: 'pull', url: 'rtp://127.0.0.1:15004' })
  const band = (frequency: number) => ({ frequency, thresholdDb: -20, ratio: 3, attackMs: 10, releaseMs: 100, gainDb: 0 })
  await api('PUT', `${srt.S}/processing`, { enabled: true, normalize: { enabled: false, targetLufs: -16 }, compressor: { enabled: false, thresholdDb: -18, ratio: 2, attackMs: 20, releaseMs: 300 }, highpassHz: 30, equalizer: [], stereoWidth: 1, agc: { enabled: true, targetLufs: -18, maxGainDb: 10, speed: 'fast' }, multiband: { enabled: true, bands: [band(200), band(2000), band(8000)] }, stereoTool: { enabled: true, preset: 'x.sts' } })
  const ends = [loop('st-srt', 700, 'srt://127.0.0.1:9123?mode=caller', ['-c:a', 'aac', '-b:a', '192k', '-f', 'mpegts']), loop('st-rtmp', 800, 'rtmp://127.0.0.1:19350/live/x', ['-c:a', 'aac', '-b:a', '192k', '-f', 'flv', '-listen', '1']), loop('st-rtp', 1100, 'rtp://127.0.0.1:15004', ['-c:a', 'aac', '-b:a', '192k', '-f', 'rtp_mpegts'])]
  await Promise.all([[srt, 700, 'SRT with all processing'], [rtmp, 800, 'RTMP'], [rtp, 1100, 'RTP']].map(async ([t, hz, name]: any) => {
    if (!await until(`${name}: on air`, 80_000, t.on)) return
    const l = new Listener(`${ICE}${t.out.mountName}`); await sleep(16_000); l.close(); const r = l.tones().slice(5, -1); check(`${name}: clean tone`, r.length > 6 && r.every(v => Math.abs(v - hz) <= 20), runs(r))
  }))
  ends.forEach(f => f()); for (const t of [srt, rtmp, rtp]) await api('DELETE', t.S)
}
async function podcast() {
  const t = await mk('pod', { kind: 'push' }), stop = loop('st-pod', 1300, t.enc)
  await api('PUT', `${t.S}/recording`, { enabled: true, points: ['output'], segmentMinutes: 1, retentionDays: 3 })
  const body = { slug: `pod-${x}`, title: 'Rozhovory & hosté', author: 'Rádio', autoPublish: true, rightsConfirmed: true }, p = await api('POST', `${t.S}/podcasts`, body)
  await until('recorded station is on air', 60_000, t.on)
  // A programme that lasts one minute; its episode is made by the server alone, three minutes after its end.
  const [date, startTime] = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague', dateStyle: 'short', timeStyle: 'short' }).format(Date.now() + 65_000).split(' '); await api('POST', `${t.S}/programmes`, { title: 'Rozhovor', kind: 'info', date, startTime, durationMinutes: 1, podcastId: p.id })
  const e: any = await until('episode is made after the programme', 420_000, async () => (await api('GET', `${t.S}/podcasts/${p.id}/episodes`)).items.find((i: any) => i.status === 'published' || i.status === 'failed'))
  check('episode is published', e?.status === 'published', e)
  const xml = await (await fetch(`${API}/podcasts/${p.slug}/feed.xml`)).text(), file = /enclosure url="[^"]*(\/podcasts\/[^"]+)" length="(\d+)"/.exec(xml); check('feed', !!file && xml.includes('Rozhovory &#38; hosté'), xml.slice(0, 200))
  const audio = Buffer.from(await (await fetch(`${API}${file?.[1]}`)).arrayBuffer())
  const sec = execFileSync('docker', ['run', '--rm', '-i', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-v', 'error', '-i', '-', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { input: audio, maxBuffer: 1 << 26 }).length / 16000
  check('the file has the length from the feed', audio.length === Number(file?.[2]) && Math.abs(sec - 60) < 1.5, { bytes: audio.length, sec })
  check('part of the file', (await fetch(`${API}${file?.[1]}`, { headers: { Range: 'bytes=0-99' } })).status === 206); stop(); await api('DELETE', t.S)
}
const all = { sftp, geo, net, podcast }
await Promise.all(Object.entries(all).filter(([k]) => !parts.length || parts.includes(k)).map(([k, f]) => f().catch(e => check(k, false, (e as Error).message))))
for (const n of ['geo', 'srt', 'rtmp', 'rtp', 'pod']) stopStudio(`st-${n}`)
finish()
