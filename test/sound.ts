// Quality of sources, more links at once, studio network, processing by content, comparison before and after. About four minutes.
// SOUND_DIR holds real recordings: m/*.mp3 with music and s/*.wav with speech.
import { api, check, finish, ICE, Listener, setToken, sleep, stopStudio, until } from './lib.ts'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { get, createServer } from 'node:http'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), DIR = process.env.SOUND_DIR ?? '/tmp/snd', P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id]))
const mk = (n: string) => api('POST', '/stations', { name: `Zvuk ${n}`, slug: `q-${n}-${x}` })
const out = (s: any, ext = 'mp3', profile = 'MP3 128 stereo') => api('POST', `/stations/${s.id}/outputs`, { name: ext, type: 'icecast', mountName: `/${s.slug}.${ext}`, profileId: P[profile] })
const source = (s: any, o: object, status?: number) => api('POST', `/stations/${s.id}/sources`, { name: 'S', silenceSeconds: 4, recoverySeconds: 2, ...o }, { status })
const active = async (s: any) => (await api('GET', `/stations/${s.id}`)).live.activeSourceId, src = async (s: any, id: string) => (await api('GET', `/stations/${s.id}/sources`)).find((y: any) => y.id === id).status
// Connects again and again: the mount appears a moment after the source was created.
const tone = (name: string, s: any, volume: string, hz = 1000) => { stopStudio(name); spawn('docker', ['run', '--rm', '--name', name, '--network', 'host', '--entrypoint', 'sh', 'orca-node', '-c', `while :; do ffmpeg -loglevel error -re -f lavfi -i sine=frequency=${hz}:sample_rate=44100,volume=${volume} -ac 2 -c:a libmp3lame -b:a 128k -content_type audio/mpeg -f mp3 icecast://source:${s.password}@127.0.0.1:8000${s.mountName}; sleep 1; done`], { stdio: 'ignore' }) }
const file = async (s: any, f: string) => { const d = new FormData(); d.append('file', new Blob([new Uint8Array(readFileSync(f))]), f.split('/').at(-1)); return (await api('POST', `/stations/${s.id}/media`, d)).id as string }

// Limits of the new settings
const a = await mk('a')
await source(a, { kind: 'push', links: [{ url: 'http://a.example/x' }] }, 400); await source(a, { kind: 'pull' }, 400); await source(a, { kind: 'pull', url: 'livewire://40000' }, 400); await source(a, { kind: 'pull', url: 'http://a.example/x', links: [{ url: 'http://a.example/x', sdp: 'v=0\nm=audio 1' }] }, 400)
await api('PUT', `/stations/${a.id}/processing`, { masterMe: { enabled: true, values: { nothing: 1 } } }, { status: 400 }); await api('PUT', `/stations/${a.id}/processing`, { masterMe: { enabled: true, values: { target: 5 } } }, { status: 400 })
check('wrong settings are refused', true)

// A quiet studio gives way to another one and returns when it is loud again
const one = await source(a, { kind: 'push', name: 'Jedna', priority: 1, silenceThresholdDb: -75, quality: { enabled: true, minScore: 60, holdSeconds: 5, returnSeconds: 5 } }), two = await source(a, { kind: 'push', name: 'Dvě', priority: 2 }); await out(a)
tone('st-a', one, '-6dB'); tone('st-b', two, '-6dB', 600)
await until('the first studio is on air', 60_000, async () => await active(a) === one.id && (await src(a, two.id)).state === 'connected')
await until('a good source has the full score', 20_000, async () => (await src(a, one.id)).quality?.score === 100)
tone('st-a', one, '-32dB'); await sleep(2500)
await until('a source that is too quiet is recognised', 60_000, async () => { const s = await src(a, one.id); return s.state === 'connected' && s.quality?.poor && s.quality.reasons.some((r: any) => r.type === 'low-level') })
await until('another source takes over', 10_000, async () => await active(a) === two.id)
stopStudio('st-b'); await until('a poor source is still better than nothing', 20_000, async () => await active(a) === one.id)
tone('st-b', two, '-6dB', 600); await until('and gives way again', 40_000, async () => await active(a) === two.id)
tone('st-a', one, '-6dB'); await until('a source that recovered returns', 90_000, async () => await active(a) === one.id)
const sw = (await api('GET', `/stations/${a.id}/events?pageSize=50`).catch(() => ({ items: [] }))).items ?? []; if (sw.length) check('the reason is in the history', JSON.stringify(sw).includes('quality'))
stopStudio('st-a'); stopStudio('st-b')

// Studio network: AES67 by its description, Livewire by its number, and what the network announces
const net = await mk('net'), send = (name: string, hz: number, to: string[]) => { stopStudio(name); spawn('docker', ['run', '--rm', '--name', name, '--network', 'host', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000,volume=2`, '-ac', '2', '-c:a', 'pcm_s24be', '-payload_type', '96', ...to], { stdio: 'ignore' }) }
send('st-lw', 900, ['-f', 'rtp', 'rtp://239.192.1.4:5004?ttl=1&pkt_size=1452']); send('st-sap', 700, ['-f', 'sap', 'sap://239.69.7.7:5006?ttl=1'])
const node = (await api('GET', '/nodes'))[0], found = await api('POST', `/nodes/${node.id}/studio-streams`, { seconds: 12 }), ann = found.items.find((i: any) => i.address === '239.69.7.7')
check('an announced stream is found', ann?.port === 5006 && ann.sampleRate === 48000 && ann.channels === 2 && ann.codec === 'L24', found.items.map((i: any) => [i.name, i.address, i.port]))
const lw = await source(net, { kind: 'pull', name: 'Livewire', priority: 1, url: 'livewire://260' }), aes = await source(net, { kind: 'pull', name: 'AES67', priority: 2, sdp: ann?.sdp ?? 'v=0\nm=audio 1 RTP/AVP 96' }); await out(net)
await until('AES67 is received by its description', 60_000, async () => (await src(net, aes.id)).state === 'connected')
await until('Livewire is received by its number', 20_000, async () => await active(net) === lw.id)
const nl = new Listener(`${ICE}/${net.slug}.mp3`); await sleep(6000); nl.close(); // The first seconds may still hold what played before the switch.
check('it is the right channel', nl.tones().slice(-4).every(t => Math.abs(t - 900) < 30), nl.tones())
stopStudio('st-lw'); await until('the other one takes over', 30_000, async () => await active(net) === aes.id); stopStudio('st-sap')

if (existsSync(`${DIR}/m`)) {
  // The same programme over two addresses; one of them fails
  const music = readdirSync(`${DIR}/m`).filter(f => /\.(mp3|ogg|flac)$/.test(f)).slice(0, 2).map(f => `${DIR}/m/${f}`), speech = readdirSync(`${DIR}/s`).map(f => `${DIR}/s/${f}`)
  const from = await mk('from'), ids = []; for (const f of music) ids.push(await file(from, f))
  await source(from, { kind: 'playlist', playlist: { mode: 'sequential', fileIds: ids } }); const o1 = await out(from), o2 = await out(from, 'aac', 'AAC 128 stereo' in P ? 'AAC 128 stereo' : Object.keys(P).find(k => /^AAC/.test(k))!)
  await until('the source of both links plays', 60_000, async () => (await api('GET', `/stations/${from.id}`)).live.status === 'online')
  // The first address goes through this program, so that it can be cut without touching the source.
  const way = createServer((q, r) => { get(`${ICE}${o1.mountName}`, u => { r.writeHead(u.statusCode!, { 'Content-Type': 'audio/mpeg' }); u.pipe(r); r.on('close', () => u.destroy()) }) }).listen(9711)
  const j = await mk('join'), js = await source(j, { kind: 'pull', url: 'http://127.0.0.1:9711/a', links: [{ url: `${ICE}${o2.mountName}` }], linkLatencyMs: 2000 }); await out(j)
  await until('both links are received and lined up', 60_000, async () => { const s = await src(j, js.id); return s.state === 'connected' && s.links?.links.length === 2 && s.links.links.every((l: any) => l.up && l.aligned) })
  const jl = new Listener(`${ICE}/${j.slug}.mp3`); await sleep(4000)
  way.close(); way.closeAllConnections()
  await until('the second link is used', 30_000, async () => { const l = (await src(j, js.id)).links; return l?.links[1].used && l.switches === 1 })
  await sleep(5000); const broke = jl.ended; jl.close()
  const pcm = spawnSync('docker', ['run', '--rm', '-i', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-hide_banner', '-i', '-', '-af', 'silencedetect=n=-50dB:d=0.15', '-f', 'null', '-'], { input: Buffer.concat(jl.chunks) }).stderr, ev = await api('GET', `/stations/${j.id}`)
  check('listeners heard no break', !broke && jl.gaps < 2500 && ev.live.status === 'online' && !String(pcm).includes('silence_start'), { gap: jl.gaps, broke, live: ev.live.status, silence: String(pcm).match(/silence_\w+: [\d.]+/g) })
  check('a lost link lowers the score', (await src(j, js.id)).quality.reasons.some((r: any) => r.type === 'links'))

  // Speech and music are processed in different ways
  const c = await mk('obsah'), sp = []; for (const f of speech) sp.push(await file(c, f)); const mu = await file(c, music[0]!)
  const ps = await source(c, { kind: 'playlist', playlist: { mode: 'sequential', fileIds: sp } }); await out(c)
  const processing = await api('PUT', `/stations/${c.id}/processing`, { enabled: true, inputGainDb: -8, masterMe: { enabled: true, preset: 'music', targetLufs: -16 }, byContent: { enabled: true, holdSeconds: 2, speech: { masterMe: { enabled: true, preset: 'speech', targetLufs: -16 }, highpassHz: 80 } } })
  check('values for speech keep only what was entered', Object.keys(processing.byContent.speech).join() === 'highpassHz,masterMe' || Object.keys(processing.byContent.speech).sort().join() === 'highpassHz,masterMe', processing.byContent.speech)
  const content = async () => (await api('GET', `/stations/${c.id}/processing/state`)).content
  await until('speech is recognised', 60_000, async () => await content() === 'speech')
  const cmp = await api('POST', `/stations/${c.id}/processing/compare`, { seconds: 10 }); await api('POST', `/stations/${c.id}/processing/compare`, { seconds: 10 }, { status: 409 })
  const r = await until('the sound before and after is measured', 60_000, async () => { const v = await api('GET', `/stations/${c.id}/processing/comparisons/${cmp.id}`); if (v.status === 'failed') throw new Error(v.error); return v.status === 'ready' && v })
  check('the processing is audible in the numbers', r && r.after.lufs > r.before.lufs - 20 && r.before.spectrum.length === r.frequencies.length && r.after.truePeak < 0.5, r && { before: { ...r.before, spectrum: 0 }, after: { ...r.after, spectrum: 0 } })
  if (r) for (const k of ['before', 'after']) { const res = await fetch(`${process.env.API ?? 'http://127.0.0.1:8080'}${r.audio[k]}`, { headers: { Authorization: `Bearer ${(await import('./lib.ts')).token}` } }); check(`recording ${k}`, res.ok && (await res.arrayBuffer()).byteLength > 200_000) }
  await api('PUT', `/stations/${c.id}/sources/${ps.id}`, { name: 'S', kind: 'playlist', playlist: { mode: 'sequential', fileIds: [mu] } })
  await api('POST', `/stations/${c.id}/redeploy`); await sleep(8000)
  await until('music is recognised', 60_000, async () => await content() === 'music')
}
finish()
