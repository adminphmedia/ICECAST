// Transcripts, fingerprints, listening places, simulation, streams of others, DAB+ and studios against a running server.
//   node test/insight.ts [words] [sound] [world] [studio]
// The outside services are played by this program at port 9700. Start the API with
//   ORCA_ACOUSTID_URL=http://127.0.0.1:9700/acoustid ORCA_RADIO_DIRECTORY=http://127.0.0.1:9700/directory
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { API, api, check, finish, ICE, Listener, runs, setToken, sleep, stopStudio, token, until } from './lib.ts'

const IMG = process.env.TOOLS_IMAGE ?? 'orca-node', DIR = '/tmp/orca-insight', want = process.argv.slice(2)
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
await until('node is online', 20_000, async () => (await api('GET', '/nodes'))[0].online)
mkdirSync(DIR, { recursive: true })

// ---- sounds: every seed is another melody ----------------------------------------------------------------------------
function tune(seed: number, seconds: number): Buffer {
  const rate = 44100, out = Buffer.alloc(seconds * rate * 2)
  let r = seed * 7919 + 1
  const rnd = () => { r = r * 48271 % 2147483647; return r / 2147483647 }
  let notes: number[] = [], next = 0, start = 0
  for (let i = 0; i < seconds * rate; i++) {
    if (i >= next) { start = i; next = i + Math.floor(rate * (0.2 + rnd() * 0.4)); notes = Array.from({ length: 4 }, () => 110 * 2 ** (Math.floor(rnd() * 48) / 12)) }
    const e = Math.exp(-(i - start) / rate * 3)
    let v = 0
    for (const n of notes) v += Math.sin(2 * Math.PI * n * i / rate) + 0.4 * Math.sin(4 * Math.PI * n * i / rate)
    out.writeInt16LE(Math.round(v * e * 4500), i * 2)
  }
  return out
}
function mp3(name: string, parts: [number, number][], tags: string[] = []): string {
  const f = `${DIR}/${name}.mp3`, pcm = Buffer.concat(parts.map(p => tune(...p)))
  writeFileSync(f, execFileSync('docker', ['run', '--rm', '-i', '--network', 'none', '--entrypoint', 'ffmpeg', IMG, '-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', '44100', '-ac', '1', '-i', '-', '-ac', '2', ...tags, '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', '-'], { input: pcm, maxBuffer: 1e9 }))
  return f
}
function play(name: string, file: string, s: any): void {
  stopStudio(name)
  spawn('docker', ['run', '--rm', '--name', name, '--network', 'host', '-v', `${DIR}:/t:ro`, '--entrypoint', 'ffmpeg', IMG, '-hide_banner', '-loglevel', 'error', '-re', '-stream_loop', '-1', '-i', `/t/${file}`, '-c:a', 'copy', '-content_type', 'audio/mpeg', '-f', 'mp3', `icecast://${s.username}:${s.password}@127.0.0.1:8000${s.mountName}`], { stdio: ['ignore', 'ignore', 'inherit'] })
}
const upload = async (path: string, file: string, name: string) => { const f = new FormData(); f.set('file', new Blob([readFileSync(file)]), name); return api('POST', path, f) }

// ---- outside services ------------------------------------------------------------------------------------------------
const asked = { speech: 0, claude: [] as any[], acoustid: '', dab: 200 }
const SPOKEN = ['Dobrý den, posloucháte zprávy.', 'Starosta Brna dnes otevřel nový most přes Svratku.', 'Oprava stála dvě stě milionů korun.', 'A teď už počasí, zítra bude pršet.']
const dabData = { multiplexes: [{ id: 'm1', name: 'Morava', channel: '10A', state: 'ok', services: [{ id: 's1', name: 'Rádio', state: 'ok', bitrateKbps: 72, codec: 'HE-AAC' }] }], encoders: [], transmitters: [{ id: 't1', name: 'Brno', multiplexId: 'm1', state: 'warning', powerW: 480 }], edi: [], future: { new: 1 } }
let dabSecond = 0
const fake = createServer((q, r) => {
  const b: Buffer[] = []
  q.on('data', d => b.push(d)); q.on('end', () => {
    const body = Buffer.concat(b), json = (v: unknown, s = 200) => { r.writeHead(s, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(v)) }, u = q.url!
    if (u === '/v1/audio/transcriptions') { asked.speech++; return q.headers.authorization === 'Bearer reckey' && body.includes('verbose_json') && body.length > 50_000 ? json({ language: 'cs', duration: 60, segments: [...SPOKEN.map((text, i) => ({ start: 5 + i * 10, end: 12 + i * 10, text, no_speech_prob: 0.01, compression_ratio: 1.2, speaker: `S${i % 2}` })), { start: 50, end: 55, text: 'Titulky vytvořil JohnyX.', no_speech_prob: 0.9 }], words: SPOKEN.flatMap((t, i) => t.split(' ').map((w, n) => ({ word: w, start: 5 + i * 10 + n * 0.5, end: 5.4 + i * 10 + n * 0.5 }))) }) : json({ error: 'bad' }, 400) }
    if (u === '/v1/audio/speech') { r.writeHead(200); return r.end(readFileSync(`${DIR}/voice.mp3`)) }
    if (u.startsWith('/anthropic/v1/messages')) {
      const m = JSON.parse(body.toString()); asked.claude.push({ body: m, headers: q.headers })
      const say = (content: object[], stop = 'end_turn') => json({ id: 'msg_1', type: 'message', role: 'assistant', model: m.model, content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 20 } }), last = m.messages.at(-1), txt = JSON.stringify(last), p = m.output_config?.format?.schema?.properties
      if (m.tools?.length) {
        if (txt.includes('tajemství')) return say([{ type: 'text', text: 'Je to určitě tak.' }])
        if (!txt.includes('tool_result')) return say([{ type: 'text', text: 'Podívám se.' }, { type: 'tool_use', id: 'tu_1', name: 'search_speech', input: { query: 'most' } }], 'tool_use')
        const id = /\\"id\\":\\?"?(\d+)/.exec(txt)?.[1] ?? /\bT(\d+)/.exec(txt)?.[1]
        return say([{ type: 'text', text: `Most otevřel starosta Brna [T${id}]. Vymyšlený zdroj [T999999999].` }])
      }
      if (p?.answer) return say([{ type: 'text', text: '{"answer":"ok"}' }])
      if (p?.explanation) return say([{ type: 'text', text: JSON.stringify({ explanation: 'Kodér ve studiu se odpojil.', cause: 'Výpadek internetu ve studiu.', confidence: 'medium', facts: [1, 2], steps: ['Zkontrolujte připojení studia.'] }) }])
      if (p?.changes) return say([{ type: 'text', text: JSON.stringify({ title: 'Rotace', summary: 'Málo dat.', changes: [{ line: 1, action: 'less', reason: 'Často se opakuje.' }, { line: 999, action: 'more', reason: 'Není v seznamu.' }] }) }])
      if (p?.points) return say([{ type: 'text', text: JSON.stringify({ title: 'Zprávy', summary: 'V Brně je nový most.', points: [{ text: 'Nový most', refs: [2] }, { text: 'Bez důkazu', refs: [] }], topics: ['doprava'], organisations: [], places: ['Brno'], chapters: [{ ref: 2, title: 'Most' }], clips: [] }) }])
      return json({ type: 'error', error: { type: 'invalid_request_error', message: 'unexpected' } }, 400)
    }
    if (u === '/acoustid') { asked.acoustid = body.toString(); return json({ status: 'ok', results: [{ id: 'x', score: 0.97, recordings: [{ id: 'r1', title: 'Poznaná', artists: [{ name: 'Neznámý' }], releasegroups: [{ title: 'Deska', type: 'Album' }] }] }] }) }
    if (u.startsWith('/directory/')) return json([{ name: 'Mrtvé rádio', url: 'http://127.0.0.1:9700/new.mp3', url_resolved: 'http://127.0.0.1:9700/new.mp3' }])
    if (u === '/dab') { if (q.headers.authorization !== 'Bearer dabkey') return json({}, 401); if (asked.dab !== 200) return json({}, asked.dab); return json({ ...dabData, updatedAt: new Date().toISOString(), n: dabSecond++ }) }
    if (u === '/hook') { hooks.push(JSON.parse(body.toString())); return json({ ok: true }) }
    if (u.startsWith('/s/') || u === '/new.mp3') {
      const n = Number(u.slice(3)); if (n === 13) { r.writeHead(404); return r.end() } if (n === 14) { r.writeHead(302, { Location: '/s/1' }); return r.end() }
      r.writeHead(200, { 'Content-Type': 'audio/mpeg', 'icy-name': `Rádio ${n || 'nové'}`, 'icy-br': String(br), Server: 'Icecast 2.4.4' }); const f = readFileSync(`${DIR}/voice.mp3`); r.write(f); const t = setInterval(() => r.write(f.subarray(0, 16000)), 1000); q.socket.on('close', () => clearInterval(t)); return
    }
    if (u === '/page') { r.writeHead(200, { 'Content-Type': 'text/html' }); return r.end('<title>x</title>') }
    if (u === '/s-gone.mp3') { r.writeHead(404); return r.end() }
    json({}, 404)
  })
}).listen(9700, '127.0.0.1')
const hooks: any[] = []
let br = 192
mp3('voice', [[99, 8]])

const profiles = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id]))
async function station(name: string, key: string, outputs: { name: string; delaySeconds?: number }[] = [{ name: 'MP3' }]) {
  const slug = `${key}-${Date.now().toString(36)}`, st = await api('POST', '/stations', { name, slug }), S = `/stations/${st.id}`, src = await api('POST', `${S}/sources`, { name: 'Studio', kind: 'push', priority: 1, recoverySeconds: 2, silenceSeconds: 60 }), outs: any[] = []
  for (const [i, o] of outputs.entries()) outs.push(await api('POST', `${S}/outputs`, { type: 'icecast', mountName: `/${slug}${i || ''}.mp3`, profileId: profiles['MP3 128 stereo'], ...o }))
  await api('PUT', `${S}/recording`, { enabled: true, points: ['output', 'input'], segmentMinutes: 1, retentionDays: 30, storage: 'local' })
  await until(`${name}: deployed`, 60_000, async () => (await api('GET', S)).deployment.status === 'deployed')
  return { st, S, src, outs, slug }
}
const onAir = (t: any) => until(`${t.st.name}: on air`, 30_000, async () => (await api('GET', t.S)).live.state === 'live' || (await api('GET', t.S)).live.activeSourceId === t.src.id)
const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString()

// ---- words -----------------------------------------------------------------------------------------------------------
async function words() {
  const t = await station('Slova', 'slova')
  await api('POST', '/archive/ask', { question: 'Kdo otevřel most?' }, { status: 409 })
  await api('PUT', '/ai/settings', { text: { enabled: true, provider: 'anthropic', url: null, model: 'claude-opus-5-6', tokensPerDay: null } }, { status: 400 })
  const set = await api('PUT', '/ai/settings', {
    speech: { enabled: true, url: 'http://127.0.0.1:9700/v1', key: 'reckey', model: 'whisper-1', language: 'cs', minutesPerDay: 600 }, voice: { enabled: true, url: 'http://127.0.0.1:9700/v1', key: 'v', model: 'tts-1', voice: 'alloy', charactersPerDay: 1000 },
    text: { enabled: true, provider: 'anthropic', url: 'http://127.0.0.1:9700/anthropic', key: 'textkey', model: 'claude-opus-5-6', tokensPerDay: 100_000 }, acoustid: { enabled: true, key: 'ackey' } })
  check('keys are not shown', set.text.hasKey && !JSON.stringify(set).includes('textkey'))
  check('test of the language model', (await api('POST', '/ai/test', { service: 'text' })).answer === 'ok')
  const w = await api('POST', '/watches', { name: 'Doprava', enabled: true, stationIds: null, phrases: ['nového mostu', '"dvě stě milionů"', 'letiště'], channelIds: [(await api('POST', '/notification-channels', { name: 'Zmínky', type: 'webhook', config: { url: 'http://127.0.0.1:9700/hook', secret: 'x' } })).id] })
  await api('PUT', `${t.S}/intelligence`, { transcribe: { enabled: true, point: 'output', programmeIds: null, summaries: false }, prints: false, dna: { enabled: false, everyMinutes: 15, receivers: [] } })
  mp3('words', [[5, 60]]); play('st-w', 'words.mp3', t.src); await onAir(t)
  const tr = await until('recording is written down', 150_000, async () => { const x = await api('GET', `${t.S}/transcript?${new URLSearchParams({ from: ago(600), to: ago(-60) })}`); return x.parts.length >= 4 && x })
  if (!tr) return
  check('invented words over music are left out', !tr.parts.some((p: any) => p.text.includes('Titulky')))
  const f = await api('GET', `/speech/search?q=${encodeURIComponent('starosty')}`); check('search finds other endings', f.total >= 1 && f.items[0].text.includes('Starosta'), f.total)
  check('exact search does not', (await api('GET', `/speech/search?q=${encodeURIComponent('starosty')}&exact=1`)).total === 0)
  const m = await until('watched words', 15_000, async () => { const x = (await api('GET', `/mentions?watchId=${w.id}`)).items; return x.length >= 2 && x })
  check('mention carries the exact time of the word', m?.some((x: any) => Math.abs((Date.parse(x.time) - Date.parse(tr.parts[1].from)) / 1000 % 60) < 6), m?.map((x: any) => [x.phrase, x.time]))
  await until('mention is announced', 15_000, () => hooks.some(h => JSON.stringify(h).includes('nového mostu')))
  const part = tr.parts[1]; await api('PUT', `/transcript-parts/${part.id}`, { text: 'Primátorka Brna dnes otevřela nový most přes Svratku.' })
  check('a correction can be found', (await api('GET', `/speech/search?q=primatorka`)).total === 1)
  const srt = await api('GET', `${t.S}/transcript/export?${new URLSearchParams({ from: ago(600), to: ago(-60), format: 'srt' })}`, undefined, { raw: true }); check('subtitles', /^1\r?\n\d\d:\d\d:\d\d,\d{3} --> /.test(srt), srt.slice(0, 60))
  const sum = await api('POST', `${t.S}/summaries`, { from: ago(600), to: new Date().toISOString() }), ready = await until('summary waits for a person', 15_000, async () => { const i = await api('GET', `/insights/${sum.id}`); return i.status !== 'working' && i })
  check('claims without a source are left out', ready?.status === 'proposed' && ready.data.points.length === 1 && ready.data.points[0].at.length === 1, ready?.error ?? ready?.data.points)
  await api('POST', `/insights/${sum.id}/approve`, {}); await api('POST', `/insights/${sum.id}/approve`, {}, { status: 409 })
  const ask = await api('POST', '/archive/ask', { question: 'Kdo otevřel most?', stationId: t.st.id }), ans = await until('answer to a question', 20_000, async () => { const i = await api('GET', `/insights/${ask.id}`); return i.status !== 'working' && i })
  check('answer names a real source and drops an invented one', ans?.status === 'proposed' && ans.data.sources.length === 1 && ans.data.sources[0].type === 'speech' && !ans.data.answer.includes('999999999'), ans?.error ?? ans?.data)
  const no = await api('POST', '/archive/ask', { question: 'Řekni tajemství' }); await until('answer without a source is not shown', 20_000, async () => (await api('GET', `/insights/${no.id}`)).status === 'failed')
  const c = asked.claude[0]; check('request to the model', c.headers.authorization === 'Bearer textkey' && c.body.fallbacks === 'default' && String(c.headers['anthropic-beta']).includes('server-side-fallback'), c.headers['anthropic-beta'])
  check('the model gets only tools for reading', asked.claude.every(a => !(a.body.tools ?? []).some((x: any) => /switch|restart|create|delete|update/.test(x.name))))
  const v = await api('POST', `${t.S}/voices`, { text: 'Vítejte u našeho rádia.' }); await until('synthetic voice is ready', 15_000, async () => (await api('GET', `${t.S}/voices`)).find((x: any) => x.id === v.id)?.status === 'proposed')
  check('it is not in the library before it is approved', !(await api('GET', `${t.S}/library?search=${encodeURIComponent('Vítejte')}`)).total)
  await api('POST', `${t.S}/voices/${v.id}/approve`); check('then it is, and marked', (await api('GET', `${t.S}/library?search=${encodeURIComponent('Vítejte')}`)).items[0]?.title.includes('AI'))
  await api('POST', `${t.S}/music/suggestions`, {}, { status: 409 }); for (let i = 0; i < 21; i++) await api('POST', `${t.S}/metadata`, { artist: `Umělec ${i}`, title: `Píseň ${i}` })
  await sleep(1500); const mu = await api('POST', `${t.S}/music/suggestions`, {}), mv = await until('advice for the rotation', 15_000, async () => { const i = await api('GET', `/insights/${mu.id}`); return i.status !== 'working' && i }); check('names only songs that were played', mv?.data.changes?.length === 1 && mv.data.changes[0].artist.startsWith('Umělec'), mv?.error ?? mv?.data)
  // An incident: the studio goes away.
  stopStudio('st-w')
  const inc = await until('incident', 90_000, async () => (await api('GET', `/incidents?stationId=${t.st.id}`)).items[0])
  if (inc) {
    await api('POST', `/incidents/${inc.id}/diagnosis`)
    const h = await until('explanation of the incident', 20_000, async () => { const x = await api('GET', `/incidents/${inc.id}/help`); return x.diagnosis && x.diagnosis.status !== 'working' && x }); check('it shows the facts it stands on', h?.diagnosis.data?.basis?.length === 2, h?.diagnosis.error ?? h?.diagnosis.data?.basis)
    await api('POST', '/knowledge', { problem: inc.type, title: 'Studio bez internetu', solution: 'Přepnout na LTE.' }); check('known solution is offered', (await api('GET', `/incidents/${inc.id}/help`)).knowledge[0]?.title === 'Studio bez internetu')
  }
  const use = await api('GET', '/ai/settings'); check('use is counted', use.usedToday.speechMinutes >= 1 && use.usedToday.textTokens > 0 && use.usedToday.voiceCharacters > 0, use.usedToday)
}

// ---- sound -----------------------------------------------------------------------------------------------------------
async function sound() {
  const [t, x] = [await station('Zvuk', 'zvuk', [{ name: 'MP3' }, { name: 'Zpožděný', delaySeconds: 6 }]), await station('Cizí', 'cizi')], song = mp3('song', [[1, 50]], ['-metadata', 'artist=Anna', '-metadata', 'title=Píseň']), spot = mp3('spot', [[2, 9]])
  mp3('zvuk', [[1, 50], [2, 9], [3, 41]]); mp3('cizi', [[7, 60]])
  await api('PUT', '/ai/settings', { acoustid: { enabled: true, key: 'ackey' } })
  const f = await upload(`${t.S}/library`, song, 'pisen.mp3'), file = f.items?.[0] ?? f
  const sp = await upload(`/patterns/upload?${new URLSearchParams({ stationId: t.st.id, name: 'Reklama na mléko', kind: 'spot' })}`, spot, 'spot.mp3'); check('pattern from a file', sp.ready && Math.abs(sp.seconds - 9) < 0.5, sp)
  const local = (o: any) => `${ICE}${o.mountName}`
  await api('PUT', `${t.S}/intelligence`, { transcribe: { enabled: false, point: 'output', programmeIds: null, summaries: false }, prints: true, dna: { enabled: true, everyMinutes: 5, receivers: [{ name: 'FM Brno', kind: 'fm', url: local(t.outs[0]) }] } })
  play('st-z', 'zvuk.mp3', t.src); play('st-x', 'cizi.mp3', x.src); await onAir(t); await onAir(x); await sleep(12_000)
  await api('POST', `${t.S}/metadata`, { artist: 'Úplně', title: 'Jiná věc' })
  const d = await api('POST', `${t.S}/dna/run`), at = (n: string) => d.points.find((p: any) => p.name === n)
  console.log('    ', d.points.map((p: any) => `${p.name} ${p.matchPercent} % ${p.delayMs} ms`).join(', '))
  check('places play the same', d.ok && d.points.length === 4, d.points.map((p: any) => [p.name, p.ok, p.error, p.different]))
  check('delay of 6 s is measured within a second', Math.abs(at('Zpožděný')?.delayMs - 6000) < 1000, at('Zpožděný')?.delayMs)
  const lv = await api('GET', `${t.S}/dna/level`), fast = lv.outputs.find((o: any) => o.name === 'MP3'); check('levelling proposes a delay for the faster output', Math.abs(fast.newDelaySeconds - 6) < 1, lv.outputs)
  // The receiver suddenly plays somebody else.
  const cur = await api('GET', `${t.S}/intelligence`); cur.dna.receivers[0].url = local(x.outs[0]); delete cur.recording; await api('PUT', `${t.S}/intelligence`, cur)
  const t0 = Date.now(), bad = await api('POST', `${t.S}/dna/run`); check('different content is found within 60 s', bad.points.find((p: any) => p.name === 'FM Brno').different && Date.now() - t0 < 60_000, `${Math.round((Date.now() - t0) / 1000)} s`)
  await api('POST', `${t.S}/dna/run`); await until('and becomes an incident', 40_000, async () => (await api('GET', `/incidents?stationId=${t.st.id}`)).items.some((i: any) => i.type === 'different-content'))
  const h = await until('spot is found in the broadcast', 240_000, async () => { const l = (await api('GET', `${t.S}/pattern-hits?kind=spot`)).items; return l.length >= 2 && l })
  if (h) { const gap = Math.abs(Date.parse(h[0].time) - Date.parse(h[1].time)) / 1000; check('at the right time, every 100 s', Math.abs(gap - 100) < 3 && !h.some((p: any, i: number) => i && Math.abs(Date.parse(p.time) - Date.parse(h[i - 1].time)) < 5000), `${gap} s`) }
  const r = await until('song is recognised', 60_000, async () => (await api('GET', `${t.S}/recognised`)).items[0]); check('wrong title is noticed', r?.title === 'Píseň' && ['different', 'missing'].includes(r?.state), r)
  const s = h?.[1] ? Date.parse(h[1].time) : Date.now() - 120_000, found = await api('POST', `${t.S}/archive/find-sound`, { from: new Date(s).toISOString(), to: new Date(s + 9000).toISOString(), days: 1 }); check('the same sound is found elsewhere in the archive', found.items.length >= 1, found.items.length)
  const id = await api('POST', `${t.S}/library/${file.id}/identify`); check('AcoustID gets a fingerprint', asked.acoustid.includes('fingerprint=AQA') && JSON.stringify(id).includes('Poznaná'), id)
  const done = await api('POST', `${t.S}/dna/level`, {}); check('delays are levelled', done.changed === 1, done.changed)
  await sleep(25_000)
  const again = await api('POST', `${t.S}/dna/run`); check('and the outputs then agree', Math.abs(again.points.find((p: any) => p.name === 'Zpožděný')?.delayMs) < 1000, again.points.map((p: any) => p.delayMs))
  // Which format is good enough?
  const ct = await api('POST', '/codec-tests', { name: 'Co je slyšet', stationId: t.st.id, fileId: file.id, fromSeconds: 5, seconds: 8, variants: [{ codec: 'mp3', bitrateKbps: 64 }, { codec: 'opus', bitrateKbps: 96 }, { codec: 'he-aac', bitrateKbps: 48 }] })
  const cr = await until('samples are ready', 60_000, async () => { const c = await api('GET', `/codec-tests/${ct.id}`); return c.status !== 'preparing' && c })
  if (cr?.status === 'ready') {
    const url = `${API}${new URL(cr.url).pathname}`, html = await (await fetch(url)).text(); check('page does not give the formats away', cr.variants.every((v: any) => html.includes(v.id)) && !/opus|he-aac|kb\/s/i.test(html))
    const a = await fetch(`${url}/${cr.variants[0].id}.flac`); check('sample can be played', a.ok && (await a.arrayBuffer()).byteLength > 100_000)
    for (const n of [1, 2]) await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ visitor: crypto.randomUUID(), scores: Object.fromEntries(cr.variants.map((v: any) => [v.id, v.codec === 'original' ? 5 : n])) }) })
    const res = await api('GET', `/codec-tests/${ct.id}`); check('results', res.votes === 2 && res.variants.find((v: any) => v.codec === 'opus').average === 1.5, res.variants.map((v: any) => [v.codec, v.average, v.margin]))
  } else check('samples', false, cr?.error)
  stopStudio('st-z'); stopStudio('st-x')
}

// ---- simulation, streams of others, DAB+ -----------------------------------------------------------------------------
async function world() {
  const t = await station('Svět', 'svet'), b = await api('POST', `${t.S}/sources`, { name: 'Záloha', kind: 'push', priority: 2, recoverySeconds: 2, silenceSeconds: 60 }), node = (await api('GET', '/nodes'))[0].id
  mp3('world', [[11, 30]]); await until('backup is known to the server', 60_000, async () => (await api('GET', t.S)).deployment.status === 'deployed'); play('st-v1', 'world.mp3', t.src); play('st-v2', 'world.mp3', b); await onAir(t); await sleep(5000)
  const g = await api('GET', '/twin'); check('graph', g && JSON.stringify(g).includes(t.src.id))
  const sim = await api('POST', '/twin/simulate', { off: [{ type: 'node', id: node }] }), all = JSON.stringify(sim); check('outage of the server takes the station down', all.includes(t.st.id), all.slice(0, 200))
  const one = await api('POST', '/twin/simulate', { off: [{ type: 'source', id: t.src.id }] }); const mine = one.stations.find((x: any) => x.stationId === t.st.id); check('outage of the studio leads to the backup', mine.result === 'backup' && mine.to === 'Záloha', mine)
  const wp = await api('GET', '/twin/weak-points'); check('weak points', JSON.stringify(wp).includes(node), JSON.stringify(wp).slice(0, 200))
  // A list of streams.
  for (const o of (await api('GET', '/observatory?pageSize=200')).items) if (o.url.includes(':9700/')) await api('DELETE', `/observatory/${o.id}`)
  const m3u = `#EXTM3U\n${Array.from({ length: 60 }, (_, i) => `#EXTINF:-1 group-title="Test",Stanice ${i + 1}\nhttp://127.0.0.1:9700/s/${i + 1}`).join('\n')}`
  const set = await api('GET', '/observatory/settings'); await api('PUT', '/observatory/settings', { ...set, everyMinutes: 5, directory: true, allowPrivate: true })
  check('dry run', (await api('POST', '/observatory/import', { text: m3u, dryRun: true })).found === 60 && (await api('GET', '/observatory?group=Test')).total === 0)
  const im = await api('POST', '/observatory/import', { text: m3u }); check('import of a list', im.added === 60, im.added)
  check('nothing is taken twice', (await api('POST', '/observatory/import', { text: m3u })).added === 0)
  const l = (await api('GET', '/observatory?group=Test&pageSize=100')).items, by = (n: number) => l.find((o: any) => o.name === `Stanice ${n}`)
  const t0 = Date.now(), seen = await Promise.all([1, 2, 13, 14].map(n => api('POST', `/observatory/${by(n).id}/check`))); console.log(`     four checks ${Date.now() - t0} ms`)
  check('stream is described', seen[0].state === 'ok' && seen[0].codec && seen[0].bitrateKbps === 192 && seen[0].streamName === 'Rádio 1', seen[0]); check('missing stream', seen[2].httpStatus === 404, seen[2]); check('redirect', seen[3].finalUrl?.endsWith('/s/1'), seen[3].finalUrl)
  br = 128; await api('POST', `/observatory/${by(1).id}/check`); const ch = (await api('GET', `/observatory/changes?observedId=${by(1).id}`)).items; check('change of the bitrate is noted', ch.some((c: any) => c.kind === 'bitrateKbps' && c.before === '192' && c.after === '128'), ch)
  const dead = await api('POST', '/observatory', { name: 'Mrtvé rádio', url: 'http://127.0.0.1:9700/s-gone.mp3' }); for (let i = 0; i < 4; i++) { await api('POST', `/observatory/${dead.id}/check`); await sleep(500) }
  const pr = (await api('GET', `/observatory?search=${encodeURIComponent('Mrtvé')}`)).items[0]; check('new address is proposed, not used', pr.state === 'failed' && pr.proposedUrl?.endsWith('/new.mp3') && pr.url.endsWith('gone.mp3'), pr)
  check('accepted by a person', (await api('POST', `/observatory/${dead.id}/accept`)).url.endsWith('/new.mp3'))
  // DAB+
  const none = await api('GET', '/dab'); check('without settings', none.enabled === false && none.multiplexes.length === 0)
  const dab = { enabled: true, url: 'http://127.0.0.1:9700/dab', key: 'dabkey', everySeconds: 5 }; check('wrong key is explained', (await api('POST', '/dab/test', { ...dab, key: 'x' })).error?.includes('401')); check('test', (await api('POST', '/dab/test', dab)).multiplexes === 1)
  await api('PUT', '/dab/settings', dab); const dv = await until('multiplex is shown', 15_000, async () => { const x = await api('GET', '/dab'); return x.multiplexes?.length === 1 && x }); void dv
  asked.dab = 500; const old = await until('outage of the DAB+ system keeps the last state', 20_000, async () => { const x = await api('GET', '/dab'); return x.error && x.multiplexes.length === 1 && x }); check('with its time', old?.knownAt && old.connected === false)
  check('forecast without data does not invent', (await api('GET', `${t.S}/audience/forecast`)) !== null); check('warnings', Array.isArray((await api('GET', '/warnings')).items ?? await api('GET', '/warnings')))
  await api('GET', `${t.S}/audience/unusual`); await api('GET', `${t.S}/music/repertoire?${new URLSearchParams({ from: ago(86400), to: ago(0) })}`)
}

// ---- studio in a browser and a program in a studio -------------------------------------------------------------------
async function studio() {
  const t = await station('Studio', 'stud'), { chromium } = (await import(process.env.PLAYWRIGHT ?? createRequire(import.meta.url).resolve('playwright'))).default as any, l = new Listener(`${ICE}${t.outs[0].mountName}`)
  const br = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] }), pg = await br.newPage()
  await pg.goto('http://127.0.0.1:9700/page')
  const tk = await api('POST', `${t.S}/studio/ticket`, { sourceId: t.src.id }), ws = `${API.replace('http', 'ws')}/api/v1/studio/live?ticket=${tk.ticket}`
  await pg.evaluate(async (url: string) => {
    const w = window as any, c = new AudioContext({ sampleRate: 48000 }), o = c.createOscillator(), d = c.createMediaStreamDestination(); o.frequency.value = 700; o.connect(d); o.start()
    w.msgs = []; w.ws = new WebSocket(url); w.ws.onmessage = (e: any) => w.msgs.push(JSON.parse(e.data)); await new Promise(r => { w.ws.onopen = r })
    w.rec = new MediaRecorder(d.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 128000 }); w.ws.send(JSON.stringify({ type: 'start', mime: 'audio/webm;codecs=opus' })); w.parts = []; w.rec.ondataavailable = async (e: any) => { w.parts.push(e.data); if (w.ws.readyState === 1) w.ws.send(await e.data.arrayBuffer()) }; w.rec.start(250)
  }, ws)
  await until('browser is on air', 30_000, async () => (await api('GET', t.S)).live.activeSourceId === t.src.id)
  await pg.evaluate(() => (window as any).ws.send(JSON.stringify({ type: 'meta', artist: 'Živě', title: 'Z prohlížeče' })))
  await until('title from the browser', 10_000, async () => (await api('GET', `${t.S}/now-playing`))?.title === 'Z prohlížeče')
  check('session is listed', (await api('GET', '/studio/sessions')).length === 1); await sleep(15_000)
  const st = await pg.evaluate(() => (window as any).msgs.filter((m: any) => m.type === 'state').at(-1)); check('browser is told that it is on air', st?.onAir && st.received, st)
  const wav: number[] = await pg.evaluate(async () => { const w = window as any; w.rec.stop(); await new Promise(r => setTimeout(r, 500)); return [...new Uint8Array(await new Blob(w.parts).arrayBuffer())] })
  await api('DELETE', `/studio/sessions/${(await api('GET', '/studio/sessions'))[0].id}`); await until('administrator can end it', 5000, () => pg.evaluate(() => (window as any).msgs.some((m: any) => m.type === 'ended')))
  const again = await pg.evaluate((u: string) => new Promise(r => { const x = new WebSocket(u); x.onclose = e => r(e.code) }), ws); check('ticket works only once', again === 4401, again)
  l.close(); check('listeners heard the browser', /7[01]0×[12]\d/.test(runs(l.tones())), runs(l.tones()))
  const fd = new FormData(); fd.set('file', new Blob([Buffer.from(wav)], { type: 'audio/webm' }), 'x.webm'); const rec = await api('POST', `${t.S}/studio/recordings?name=Vstup`, fd); check('recording from the browser goes to the library', rec.seconds > 10, rec)
  await api('POST', '/studio/sign-in', { station: t.slug, username: 'x', password: 'y' }, { status: 401, token: '' }); check('presenter signs in without an account', (await api('POST', '/studio/sign-in', { station: t.slug, username: t.src.username, password: t.src.password }, { token: '' })).ticket)
  await br.close()
  // The program for a computer.
  const base = { enabled: true, input: { type: 'test', frequency: 900 }, codec: 'mp3', bitrateKbps: 192, sampleRate: 48000, channels: 2, gainDb: 0 }, a = await api('POST', '/studio-agents', { stationId: t.st.id, name: 'Studio 1', sourceId: t.src.id, config: base }), home = `${DIR}/agent`; rmSync(home, { recursive: true, force: true }); mkdirSync(home)
  const bin = `${DIR}/orca-encoder.mjs`; writeFileSync(bin, `${await (await fetch(`${API}/api/v1/public/orca-encoder.mjs`)).text()}\n// older\n`)
  const e = { ...process.env, ORCA_ENCODER_DIR: home, ORCA_ENCODER_PROBATION: '20' }
  execFileSync(process.execPath, [bin, 'pair', API, a.code, '--allow-recording'], { env: e, stdio: 'inherit' })
  let threw = false; try { execFileSync(process.execPath, [bin, 'pair', API, a.code], { env: e, stdio: 'ignore' }) } catch { threw = true } check('code works only once', threw)
  const p = spawn(process.execPath, [bin, 'run'], { env: e, stdio: ['ignore', 'inherit', 'inherit'], detached: true }), get = () => api('GET', `/studio-agents/${a.agent.id}`)
  const l2 = new Listener(`${ICE}${t.outs[0].mountName}`)
  await until('program is on air', 40_000, async () => (await api('GET', t.S)).live.activeSourceId === t.src.id && (await get()).sending)
  await until('its level', 15_000, async () => typeof (await get()).levelLeftDb === 'number')
  await sleep(6000); await api('PUT', `/studio-agents/${a.agent.id}`, { name: 'Studio 1', sourceId: t.src.id, config: { ...base, input: { type: 'test', frequency: 1300 } } }); await until('new settings arrive', 20_000, async () => { const x = await get(); return x.appliedRevision === x.revision }); await sleep(10_000)
  l2.close(); check('listeners heard both', /(89|90|91)0.*1(29|30|31)0/.test(runs(l2.tones())), runs(l2.tones()))
  const back = await api('POST', `/studio-agents/${a.agent.id}/revisions/1/restore`); check('older settings return', back.config.input.frequency === 900 && back.revision === 3)
  const cmd = async (kind: string) => { const c = await api('POST', `/studio-agents/${a.agent.id}/commands`, { kind, seconds: 4 }); return until(`command ${kind}`, 60_000, async () => { const x = (await api('GET', `/studio-agents/${a.agent.id}/commands`)).find((y: any) => y.id === c.id); return ['done', 'failed'].includes(x.status) && x }) as Promise<any> }
  const tr = await cmd('test-recording'); if (tr?.status === 'done') { const f = await fetch(`${API}${new URL(tr.recordingUrl).pathname}`, { headers: { Authorization: `Bearer ${token}` } }); check('test recording', f.ok && (await f.arrayBuffer()).byteLength > 30_000) } else check('test recording', false, tr?.result)
  check('devices', (await cmd('devices'))?.status === 'done'); check('restart', (await cmd('restart'))?.status === 'done')
  check('signed update', (await cmd('update'))?.status === 'done' && existsSync(`${home}/current.mjs`)); await until('new version is on air', 40_000, async () => { const x = await get(); return x.sending && x.canRollback }); await sleep(8000)
  const same = await cmd('update'); check('the same version is not installed again', same?.status === 'failed' && String(same.result?.error).includes('already'), same?.result)
  check('return to the version before', (await cmd('rollback'))?.status === 'done' && readFileSync(`${home}/current.mjs`, 'utf8').endsWith('// older\n')); await until('it is on air', 40_000, async () => (await get()).sending)
  // A version that does not even start.
  writeFileSync(`${home}/previous.mjs`, readFileSync(`${home}/current.mjs`)); writeFileSync(`${home}/current.mjs`, 'nonsense('); rmSync(`${home}/good`, { force: true }); await cmd('restart'); execFileSync('pkill', ['-f', `${home}/current.mjs work`]); await sleep(3000)
  await until('a broken version is replaced by the one before', 60_000, async () => readFileSync(`${home}/current.mjs`, 'utf8').endsWith('// older\n') && (await get()).online && (await get()).sending)
  process.kill(-p.pid!, 'SIGTERM'); await until('server sees that it is gone', 40_000, async () => !(await get()).online)
}
// ---- a user of one station sees only that station --------------------------------------------------------------------
async function rights() {
  const [a, b] = [await station('Naše', 'nase'), await station('Jejich', 'jejich')], name = `rights-${Date.now().toString(36)}`, pw = (await api('POST', '/users', { username: name, role: 'station', stationIds: [a.st.id] })).temporaryPassword, tk = (await api('POST', '/auth/login', { username: name, password: pw }, { token: '' })).token, o = { token: tk }, no = async (m: string, p: string, body: unknown, ...codes: number[]) => { const r = await fetch(`${API}/api/v1${p}`, { method: m, headers: { Authorization: `Bearer ${tk}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); check(`${m} ${p.replace(/[0-9a-f-]{36}/g, '…')} is refused`, codes.includes(r.status), r.status) }
  await api('POST', '/auth/change-password', { currentPassword: pw, newPassword: 'dlouhe-heslo-123' }, o)
  for (const p of ['/ai/settings', '/observatory', '/dab/settings', '/ai/usage']) await no('GET', p, null, 403)
  for (const p of ['intelligence', 'dna', 'recognised', 'pattern-hits', 'voices', 'audience/unusual', 'music/repertoire', `transcript?${new URLSearchParams({ from: ago(60), to: ago(0) })}`]) await no('GET', `/stations/${b.st.id}/${p}`, null, 403, 404)
  await no('PUT', `${a.S}/intelligence`, {}, 403); await no('POST', '/studio-agents', {}, 403); await no('POST', `${a.S}/studio/ticket`, { sourceId: a.src.id }, 403); await no('POST', `${a.S}/dna/level`, {}, 403); await no('POST', '/observatory/import', { text: 'x' }, 403); await no('POST', `/speech/search`, {}, 404); await no('GET', `/speech/search?q=most&stationId=${b.st.id}`, null, 403, 404)
  const g = JSON.stringify(await api('GET', '/twin', undefined, o)); check('graph shows only the own station', g.includes(a.st.id) && !g.includes(b.st.id))
  const s = await api('POST', '/twin/simulate', { off: [] }, o); check('and so does the simulation', s.stations.length === 1 && s.stations[0].stationId === a.st.id, s.stations.length)
  await api('POST', '/studio-agents', { stationId: b.st.id, name: 'Cizí', sourceId: b.src.id, config: { input: { type: 'test' } } }); check('and the programs', (await api('GET', '/studio-agents', undefined, o)).length === 0); check('and the warnings', !JSON.stringify(await api('GET', '/warnings', undefined, o)).includes(b.st.id)); check('and DAB+', !(await api('GET', '/dab', undefined, o)).edi.length)
}
const all = { words, sound, world, studio, rights } as Record<string, () => Promise<void>>
await Promise.all((want.length ? want : Object.keys(all)).map(k => all[k]!().catch(e => check(k, false, String(e.stack ?? e)))))
for (const n of ['w', 'z', 'x', 'v1', 'v2']) stopStudio(`st-${n}`)
finish()
