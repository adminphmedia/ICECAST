// Advertising put into HLS for every listener in place of the breaks in the broadcast, and marks of the breaks (SCTE-35).
// The API needs ORCA_ALLOW_PRIVATE_ADS=1, because the test plays the advertising network on this machine. About three minutes.
import { api, API, check, finish, runs, setToken, sleep, steady, stopStudio, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { spliceInsert } from '../api/src/scte35.ts'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), st = await api('POST', '/stations', { name: 'Vkládání', slug: `ssai-${x}` }), S = `/stations/${st.id}`
const tone = (hz: number, s: number) => execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100:duration=${s},volume=2`, '-ac', '2', '-b:a', '128k', '-f', 'mp3', '-'], { maxBuffer: 1e8 })
const src = await api('POST', `${S}/sources`, { name: 'Studio', kind: 'push' })
await api('PUT', `${S}/ad-insertion`, { enabled: true }, { status: 400 }); await api('PUT', `${S}/ad-insertion`, { enabled: true, rightsConfirmed: true }, { status: 400 })
const first = await api('GET', `${S}/ad-insertion`); check('what is missing is told', !first.configured && first.missing.join() === 'hls_output,rights', first.missing)
await api('POST', `${S}/outputs`, { name: 'HLS', type: 'hls', mountName: `/hls/${st.slug}`, hls: { segmentSeconds: 2, segments: 10, bitratesKbps: [64, 128] } })
const set = await api('PUT', `${S}/ad-insertion`, { enabled: true, rightsConfirmed: true, scteOut: true, titlePatterns: ['reklama'] }); check('switched on, with the name of who confirmed it', set.enabled && set.confirmedBy === 'admin' && !!set.url && !!set.markedUrl)
steady('st-a', 1000, src)
await until('lists for listeners are made', 90_000, async () => (await api('GET', `${S}/ad-insertion`)).running)
const day = { from: new Date(Date.now() - 3600e3).toISOString(), to: new Date(Date.now() + 86400e3).toISOString() }
const f = new FormData(); f.append('file', new Blob([new Uint8Array(tone(1800, 7))]), 'spot.mp3'); const spot = await api('POST', '/spots?advertiser=Pekárna', f); await api('PUT', `/spots/${spot.id}`, { status: 'approved' })
const c = await api('POST', '/campaigns', { name: `Vkládaná ${x}`, advertiser: 'Pekárna', type: 'insert', stationIds: [st.id], ...day, spotIds: [spot.id], price: { model: 'cpm', amount: 100 } }); await api('POST', `/campaigns/${c.id}/start`)
await until('the studio is on air', 30_000, async () => (await api('GET', S)).live.activeSourceId === src.id)
await until('the spot is ready in pieces', 100_000, async () => (await api('GET', `${S}/ad-insertion`)).spots.some((s: any) => s.ready))

/** A listener as a player is: reads the list again and again, fetches every new piece, and plays them one after another. */
class Hls {
  parts: { url: string; body: Buffer; ad: boolean; ok: boolean }[] = []; problems: string[] = []; seqs: number[] = []; private over = false; private had = new Set<number>(); private at: string; done: Promise<void>
  constructor(url: string) { this.at = url; this.done = this.run() }
  private async run() {
    const master = await (await fetch(this.at)).text(), list = new URL(/^s\S+a128\.m3u8|^marked\S+a128\.m3u8|^a128\.m3u8/m.exec(master)![0], this.at)
    while (!this.over) {
      const r = await fetch(list), t = await r.text(); if (!r.ok) { this.problems.push(`list ${r.status}`); await sleep(500); continue }
      let seq = Number(/MEDIA-SEQUENCE:(\d+)/.exec(t)![1]), gap = false; const target = Number(/TARGETDURATION:(\d+)/.exec(t)![1])
      for (const l of t.split('\n')) {
        if (l === '#EXT-X-DISCONTINUITY') gap = true
        if (l.startsWith('#EXTINF:') && Math.round(parseFloat(l.slice(8))) > target) this.problems.push(`${l} over ${target}`)
        if (!l || l.startsWith('#')) continue
        const ad = l.includes('/ssai/')
        if (!this.had.has(seq)) {
          if (this.seqs.length && seq !== this.seqs.at(-1)! + 1) this.problems.push(`from ${this.seqs.at(-1)} to ${seq}`)
          const p = await fetch(new URL(l.replace(/^https?:\/\/[^/]+(?=\/ssai)/, API), list)); if (!p.ok) this.problems.push(`${p.status} ${l}`)
          if (this.parts.length && this.parts.at(-1)!.ad !== ad && !gap) this.problems.push('no discontinuity')
          this.parts.push({ url: l, body: Buffer.from(await p.arrayBuffer()), ad, ok: p.ok }); this.had.add(seq); this.seqs.push(seq)
        }
        seq++; gap = false
      }
      await sleep(700)
    }
  }
  async stop() { this.over = true; await this.done }
  /** The tone of every piece. */
  tones() { return this.parts.slice(1).map(p => { if (!p.ok) return 0; const pcm = execFileSync('docker', ['run', '--rm', '-i', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'quiet', '-i', '-', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { input: p.body, maxBuffer: 1e8 }); let n = 0; for (let i = 2; i < pcm.length; i += 2) if (pcm.readInt16LE(i - 2) < 0 !== pcm.readInt16LE(i) < 0) n++; return pcm.length ? Math.round(n / 2 / (pcm.length / 16000) / 100) * 100 : 0 }) }
}
const url = `${API}/ssai/${st.slug}/live.m3u8`
const a = new Hls(url), m = new Hls(`${API}/ssai/${st.slug}/marked.m3u8`); await sleep(5000)
const b = await api('POST', `${S}/ad-breaks`, { seconds: 14, note: 'ruční' }); check('the break is on air', (await api('GET', `${S}/ad-insertion`)).activeBreak?.id === b.id)
await sleep(5000)
const marks = await (await fetch(`${API}/ssai/${st.slug}/marked/a128.m3u8`)).text(); check('partners get marks in the list', /#EXT-X-DATERANGE:ID="break-\d+".*SCTE35-OUT=0xFC/.test(marks) && /#EXT-X-CUE-OUT:DURATION=14/.test(marks), marks.split('\n').filter(l => /CUE|DATER/.test(l)).slice(0, 3))
await sleep(16_000); await a.stop(); await m.stop()
const t = a.tones(); check('the listener hears the broadcast, twice the spot, the broadcast', /^1000×\d+ 1800×(6|7|8) 1000×\d+$/.test(runs(t)), runs(t)); check('without a missing piece', !a.problems.length, a.problems)
check('others hear the broadcast as it is', runs(m.tones()).split(' ').length === 1 && !m.problems.length, [runs(m.tones()), m.problems])
const rep = await until('played spots are counted', 10_000, async () => { const r = await api('GET', `/campaigns/${c.id}/report`); return r.impressions >= 2 && r.completed >= 2 && r }); if (!rep) check('report', false, await api('GET', `/campaigns/${c.id}/report`))
check('and the break knows them', (await api('GET', `${S}/ad-breaks`)).items[0].inserted === 2)
const pub = await api('GET', `/public/stations/${st.slug}`, undefined, { token: '' }); check('players get the list with a way back', pub.streams[0].url.includes('/ssai/') && pub.streams[0].fallbackUrl.includes('/hls/'), pub.streams[0])

// A title that says advertising; an open break ended by hand
await api('POST', `${S}/metadata`, { artist: '', title: 'REKLAMA' }).catch(e => check('title', false, String(e))); await until('a title opens a break', 8000, async () => (await api('GET', `${S}/ad-insertion`)).activeBreak?.source === 'title')
await api('POST', `${S}/metadata`, { artist: 'Kapela', title: 'Píseň' }); await until('the next one closes it', 8000, async () => !(await api('GET', `${S}/ad-insertion`)).activeBreak)
await sleep(3000); const open = await api('POST', `${S}/ad-breaks`, {}); check('a break without a length', open.open && open.seconds === 240, open); await api('POST', `${S}/ad-breaks/end`); check('ended by hand', !(await api('GET', `${S}/ad-insertion`)).activeBreak); await api('POST', `${S}/ad-breaks/end`, undefined, { status: 404 })

// The advertising network gives a spot of its own
await api('POST', `/campaigns/${c.id}/pause`).catch(() => api('POST', `/campaigns/${c.id}/stop`)); let asked = 0
const net = createServer((q, r) => { if (q.url!.startsWith('/vast')) { asked++; r.setHeader('Content-Type', 'application/xml'); r.end(`<VAST version="3.0"><Ad id="1"><InLine><AdSystem>T</AdSystem><AdTitle>Síť</AdTitle><Impression>http://127.0.0.1:9712/seen</Impression><Creatives><Creative><Linear><Duration>00:00:06</Duration><MediaFiles><MediaFile type="audio/mpeg" delivery="progressive" bitrate="128">http://127.0.0.1:9712/net.mp3</MediaFile></MediaFiles></Linear></Creative></Creatives></InLine></Ad></VAST>`) } else if (q.url === '/net.mp3') { r.setHeader('Content-Type', 'audio/mpeg'); r.end(tone(2600, 6)) } else { r.end() } }).listen(9712)
const v = await api('POST', '/campaigns', { name: `Síť ${x}`, advertiser: 'Síť', type: 'insert', stationIds: [st.id], ...day, spotIds: [], vastUrl: 'http://127.0.0.1:9712/vast' }).catch(e => { check('campaign of a network', false, String(e)); return null })
if (v) {
  await api('POST', `/campaigns/${v.id}/start`); const n = new Hls(url); await sleep(3000); await api('POST', `${S}/ad-breaks`, { seconds: 60 }); await sleep(40_000); await n.stop(); await api('POST', `${S}/ad-breaks/end`)
  const w = runs(n.tones()); check('the spot of the network is cut and inserted while the break lasts', w.includes('2600×') && !n.problems.length, [w, n.problems, asked]); await api('DELETE', `/campaigns/${v.id}`).catch(() => {})
}
net.close()

// Marks from a network: in the list of an HLS source
await api('PUT', `${S}/ad-insertion`, { enabled: true, rightsConfirmed: true, scteIn: true, scteDelaySeconds: 1 }); stopStudio('st-a')
const other = await api('POST', '/stations', { name: 'Síťové', slug: `sit-${x}` }), os = await api('POST', `/stations/${other.id}/sources`, { name: 'S', kind: 'push' }); await api('POST', `/stations/${other.id}/outputs`, { name: 'HLS', type: 'hls', mountName: `/hls/${other.slug}`, hls: { segmentSeconds: 2, segments: 8, bitratesKbps: [128] } })
steady('st-b', 700, os); let mark = '', where = 0
const HLS = process.env.ICE ?? 'http://127.0.0.1:8000', proxy = createServer(async (q, r) => {
  const u = await fetch(`${HLS}/hls/${other.slug}${q.url}`).catch(() => null); if (!u?.ok) { r.statusCode = 404; return void r.end() }
  let body: Buffer | string = Buffer.from(await u.arrayBuffer())
  if (q.url!.endsWith('a128.m3u8') && mark) { const L = body.toString().split('\n'); let s = Number(/SEQUENCE:(\d+)/.exec(body.toString())![1]); where ||= s + L.filter(l => l && !l.startsWith('#')).length - 1; const o: string[] = []; for (const l of L) { if (l.startsWith('#EXTINF') && s === where) o.push(mark); o.push(l); if (l && !l.startsWith('#')) s++ } body = o.join('\n') }
  r.setHeader('Content-Type', u.headers.get('content-type') ?? ''); r.end(body)
}).listen(9713)
await until('the network broadcasts', 60_000, async () => (await fetch('http://127.0.0.1:9713/a128.m3u8')).ok)
const pull = await api('POST', `${S}/sources`, { name: 'Síť', kind: 'pull', url: 'http://127.0.0.1:9713/a128.m3u8', priority: 1 })
await until('it is received', 60_000, async () => (await api('GET', `/stations/${st.id}`)).live.activeSourceId === pull.id); await sleep(8000)
mark = `#EXT-X-DATERANGE:ID="77",START-DATE="${new Date().toISOString()}",SCTE35-OUT=0x${spliceInsert({ eventId: 77, out: true, seconds: 20 }).toString('hex')}`
const got = await until('a mark of the network opens a break', 15_000, async () => { const z = (await api('GET', `${S}/ad-insertion`)).activeBreak; return z?.source === 'scte35' && z }); check('with its length', got && Math.abs(got.seconds - 20) < 0.2, got)
stopStudio('st-b'); proxy.close(); await api('DELETE', `/stations/${other.id}`); await api('DELETE', S)
finish()
