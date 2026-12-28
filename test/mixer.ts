// The mixing desk of the web studio (docs/api/studio-mixer.ts) in a real browser, on air. Needs playwright with Chromium: PLAYWRIGHT=/path/to/node_modules/playwright
import { api, API, check, finish, ICE, Listener, runs, setToken, sleep, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const { chromium } = await import(process.env.PLAYWRIGHT ? `${process.env.PLAYWRIGHT}/index.mjs` : 'playwright') as any
const x = Date.now().toString(36), P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id])), st = await api('POST', '/stations', { name: `Pult ${x}`, slug: `pult-${x}` }), S = `/stations/${st.id}`
const up = async (hz: number, sec: number, artist: string, title: string) => { const b = execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=${sec},volume=2`, '-ac', '2', '-metadata', `artist=${artist}`, '-metadata', `title=${title}`, '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', '-']), f = new FormData(); f.append('file', new Blob([new Uint8Array(b)]), `${title}.mp3`); return api('POST', `${S}/library`, f) }
const a = await up(400, 12, 'Anna', 'První'), b = await up(800, 12, 'Bára', 'Druhá'); await api('PUT', `${S}/library/${a.id}`, { overlap: 3, isrc: 'CZA012400001' })
const dj = await api('POST', `${S}/djs`, { name: 'Petr', password: 'studio-heslo-1' }); await api('POST', `${S}/outputs`, { name: 'mp3', type: 'icecast', mountName: `/${st.slug}.mp3`, profileId: P['MP3 128 stereo'], delaySeconds: 0 })
await until('the server is ready', 60_000, async () => { const n = (await api('GET', '/nodes'))[0]; return n.appliedRevision === n.desiredRevision })
// The interface runs on another address, so songs come from a foreign one.
const js = stripTypeScriptTypes(readFileSync(new URL('../docs/api/studio-mixer.ts', import.meta.url), 'utf8')), web = createServer((q, r) => { r.setHeader('Content-Type', q.url === '/m.js' ? 'text/javascript' : 'text/html'); r.end(q.url === '/m.js' ? js : '<!doctype html><button>ON</button>') }).listen(5999, '127.0.0.1')
const br = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--no-proxy-server'] }), page = await br.newPage(); page.on('pageerror', (e: Error) => check('no error in the page', false, e.message)); page.on('console', (m: any) => { if (m.type() === 'error') console.log('     browser:', m.text()) })
await page.goto('http://127.0.0.1:5999/'); await page.click('button')
const began = await page.evaluate(async ({ api, station, username }: any) => {
  const w = window as any, { StudioMixer } = await import('/m.js' as string), k = await (await fetch(`${api}/api/v1/studio/sign-in`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ station, username, password: 'studio-heslo-1' }) })).json()
  const songs = (await (await fetch(`${api}/api/v1/studio/library`, { headers: { Authorization: `Bearer ${k.libraryToken}` } })).json()).items
  const ws = w.ws = new WebSocket(k.url), m = w.m = new StudioMixer({ onTitle: (s: any) => { w.titles.push(s.title); ws.send(JSON.stringify({ type: 'meta', artist: s.artist, title: s.title, fileId: s.id })) } }); w.titles = []; w.log = []
  await m.start()
  // The voice of the presenter: a tone that can be switched on and off.
  const c = new AudioContext(), o = c.createOscillator(), g = w.voice = c.createGain(), d = c.createMediaStreamDestination(); o.frequency.value = 2000; g.gain.value = 0; o.connect(g).connect(d); o.start(); m.setMicrophone(d.stream); m.microphoneOn = true
  const an = m.context.createAnalyser(); an.fftSize = 8192; an.smoothingTimeConstant = 0; m.context.createMediaStreamSource(m.output).connect(an)
  const bins = new Float32Array(an.frequencyBinCount), at = (hz: number) => bins[Math.round(hz / (48000 / 8192))]
  setInterval(() => { an.getFloatFrequencyData(bins); w.log.push([Math.round(performance.now()), ...[400, 800, 2000].map(h => Math.round(at(h)!)), m.ducked]) }, 100)
  await new Promise(r => { ws.onmessage = e => { if (JSON.parse(e.data).type === 'live') r(0) }; ws.onopen = () => { ws.send(JSON.stringify({ type: 'start', mime: 'audio/webm;codecs=opus' })); const rec = new MediaRecorder(m.output, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 128000 }); rec.ondataavailable = async e => { if (e.data.size && ws.readyState === 1) ws.send(await e.data.arrayBuffer()) }; rec.start(250) } })
  m.queue = songs; return songs.map((s: any) => s.title)
}, { api: API, station: st.slug, username: dj.username })
check('songs in the browser', began.join() === 'První,Druhá', began)
await until('the studio is on air', 40_000, async () => (await api('GET', S)).live.activeSourceId === dj.id)
const l = new Listener(`${ICE}/${st.slug}.mp3`); await sleep(1500)
await page.evaluate(() => { const w = window as any; w.log.length = 0; w.zero = performance.now(); return w.m.next() })
await until('the title with the details of the song', 10_000, async () => { const n = await api('GET', `${S}/now-playing`); return n?.title === 'První' && n.fileId === a.id && n.isrc === 'CZA012400001' })
await sleep(1500); await page.evaluate(() => { (window as any).voice.gain.value = 0.5 }); await sleep(2000); await page.evaluate(() => { (window as any).voice.gain.value = 0 })
await sleep(18_000)
const r = await page.evaluate(() => { const w = window as any; return { titles: w.titles, decks: w.m.decks.map((d: any) => d.view.state), log: w.log.map((e: any) => [(e[0] - w.zero) / 1000, ...e.slice(1)]) } }), log = r.log as [number, number, number, number, boolean][]
const avg = (n: number[]) => n.reduce((p, c) => p + c, 0) / n.length, talk = log.filter(e => e[3] > -40), clear = log.filter(e => e[0] > 0.6 && e[1] > -60 && e[3] < -60 && !e[4] && e[2] < -60)
const down = avg(clear.slice(0, 5).map(e => e[1])) - avg(talk.slice(6, 16).map(e => e[1])); check('music goes down under the voice by 14 dB', Math.abs(down - 14) < 2.5, Math.round(down * 10) / 10)
const back = avg(clear.slice(-5).map(e => e[1])) - avg(clear.slice(0, 5).map(e => e[1])); check('and comes back', Math.abs(back) < 1, back)
const both = log.filter(e => e[1] > -50 && e[2] > -50); check('the next song begins on its own three seconds before the end', both.length >= 25 && both.length <= 34, both.length / 10); check('titles were sent, the decks are empty', r.titles.join() === 'První,Druhá' && r.decks.join() === 'empty,empty', r.titles)
const err = log.filter(e => e[0] > 0.5 && e[0] < 20 && Math.max(e[1], e[2], e[3]) < -60); check('no silence between', !err.length, err.length)
l.close(); const t = runs(l.tones()); console.log('    ', t); check('listeners heard it', /(39|40|41)0×\d+.*(79|80|81)0×\d/.test(t))
check('both songs are in the history with their identity', (await api('GET', `${S}/tracks`)).items.filter((i: any) => ['První', 'Druhá'].includes(i.title)).length === 2)
await page.evaluate(() => (window as any).ws.send('{"type":"stop"}')); await br.close(); web.close(); await api('DELETE', S)
finish()
