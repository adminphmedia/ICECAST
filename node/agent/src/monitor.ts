/** Runs in worker threads: listens to stations like a listener would and measures what comes out. */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type Socket } from 'node:net'
import type { TLSSocket } from 'node:tls'
import { isMainThread, parentPort } from 'node:worker_threads'
import type { LevelFrame, LevelMinute, MonitorReport, MonitorTarget, ProbeReport, ProbeTarget, ProblemType } from '../../../api/src/monitoring.ts'
import { Meter, Talk, type Second } from './dsp.ts'
import { Tracker } from './rules.ts'
import { DATA } from './util.ts'

export type WorkerTarget = MonitorTarget & { stationId: string }
export type ToWorker = { type: 'targets'; list: WorkerTarget[] } | { type: 'probes'; list: ProbeTarget[]; seconds: number } | { type: 'watch'; stationIds: string[]; until: number }
export type FromWorker =
  | { type: 'report'; monitors: MonitorReport[]; probes: ProbeReport[] } | { type: 'event'; event: Parameters<ConstructorParameters<typeof Tracker>[2]>[0] }
  | { type: 'minutes'; list: LevelMinute[] } | { type: 'frames'; list: LevelFrame[] } | { type: 'clip'; id: string; stationId: string; file: string; seconds: number }

const send = (m: FromWorker) => parentPort!.postMessage(m)
const RING_SECONDS = 120, RING_BYTES = 8e6
const FORMAT: Record<string, string> = { mp3: 'mp3', aac: 'aac', 'he-aac': 'aac', 'he-aac-v2': 'aac' }
/** Problems worth a recording of how it sounded. */
const AUDIBLE: ProblemType[] = ['silence', 'stream-down', 'low-level', 'high-level', 'clipping', 'channel-missing', 'antiphase', 'repeating', 'hum']

let watched = new Set<string>(), watchUntil = 0, frames: LevelFrame[] = []

class Monitor {
  t: WorkerTarget; tracker: Tracker
  private stopped = false; private req: ReturnType<typeof httpRequest> | null = null; private ff: ChildProcess | null = null; private meter = new Meter(); private talk = new Talk()
  private last: Second | null = null; private lastSecondAt = 0; private lastByteAt = 0; private everReceived = 0; private began = Date.now(); private pause = 1000
  private info = { since: null as string | null, httpStatus: null as number | null, connectMs: null as number | null, firstByteMs: null as number | null, firstAudioMs: null as number | null, error: null as string | null, codec: null as string | null, sampleRate: null as number | null, channels: null as number | null, decodeErrors: 0 }
  private ring: { at: number; b: Buffer }[] = []; private ringBytes = 0; private head: Buffer = Buffer.alloc(0)
  private rate: { at: number; n: number }[] = []; private drops: number[] = []; private clips = new Map<string, number>()
  private minute = 0; private row = { lufs: [] as number[], peak: [] as number[], silent: 0, bad: 0 }
  private hour = new Date().getUTCHours(); private pair: LevelFrame | null = null
  constructor(t: WorkerTarget) {
    this.t = t
    this.tracker = new Tracker(t.stationId, t.rules, event => { send({ type: 'event', event }); if (event.kind === 'problem-start' && AUDIBLE.includes(event.problem)) this.clip(event.id, event.problem) })
    this.meter.onSecond = s => this.second(s)
    this.meter.onHop = h => {
      if (!watched.has(t.stationId) || Date.now() > watchUntil) return
      // Two measurements of 100 ms make one frame.
      if (!this.pair) { this.pair = { stationId: t.stationId, l: h.rmsL, r: h.rmsR, peakL: h.peakL, peakR: h.peakR, lufs: h.lufsM }; return }
      const p = this.pair; this.pair = null
      frames.push({ stationId: t.stationId, l: Math.max(p.l, h.rmsL), r: Math.max(p.r, h.rmsR), peakL: Math.max(p.peakL, h.peakL), peakR: Math.max(p.peakR, h.peakR), lufs: h.lufsM })
    }
    this.connect()
  }
  private get target() { return this.t.mount! }
  private connect(): void {
    if (this.stopped) return
    const t0 = Date.now(), i = this.info
    let done = false
    const again = (error: string | null) => {
      if (done) return
      done = true
      this.ff?.stdin?.destroy(); this.ff?.kill('SIGKILL'); this.ff = null
      this.req?.destroy(); this.req = null
      if (this.stopped) return
      i.error = error
      if (i.since) { this.drops.push(Date.now()); i.since = null; this.pause = 500 } else this.pause = Math.min(10_000, this.pause * 2)
      setTimeout(() => this.connect(), this.pause)
    }
    Object.assign(i, { httpStatus: null, firstByteMs: null, firstAudioMs: null, connectMs: null })
    this.req = httpRequest({ host: '127.0.0.1', port: this.target.port, path: encodeURI(this.target.mountName), headers: { 'User-Agent': 'ORCA-Monitor/1.0' }, agent: false, timeout: 12_000 }, res => {
      i.httpStatus = res.statusCode ?? null
      if (res.statusCode !== 200) { res.resume(); return again(`HTTP ${res.statusCode}`) }
      this.head = Buffer.alloc(0); this.rate = []
      const type = res.headers['content-type'] ?? '', f = FORMAT[this.target.codec ?? ''] ?? (/mpeg/.test(type) ? 'mp3' : /aac/.test(type) ? 'aac' : 'ogg')
      const ff = this.ff = spawn('ffmpeg', ['-hide_banner', '-nostats', '-v', 'info', '-probesize', '65536', '-analyzeduration', '1000000', '-f', f, '-i', 'pipe:0', '-map', '0:a:0', '-f', 'f32le', '-ar', '48000', '-ac', '2', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, LD_LIBRARY_PATH: '/usr/local/lib' } })
      ff.on('error', e => again(e.message)); ff.on('exit', () => again(i.error ?? 'decoder ended')); ff.stdin!.on('error', () => {})
      let rest: Buffer = Buffer.alloc(0), started = false
      ff.stdout!.on('data', (d: Buffer) => {
        i.firstAudioMs ??= Date.now() - t0
        const all = rest.length ? Buffer.concat([rest, d]) : d, n = all.length - all.length % 8
        rest = Buffer.from(all.subarray(n))
        const x = new Float32Array(all.buffer.slice(all.byteOffset, all.byteOffset + n))
        this.meter.push(x); this.talk.push(x)
      })
      ff.stderr!.on('data', (d: Buffer) => {
        const text = d.toString(), a = /Stream #0.*?Audio: (\w+)[^,]*, (\d+) Hz, ([\w.]+)/.exec(text)
        if (a && !started) { started = true; i.codec = a[1] === 'mp3float' ? 'mp3' : a[1]!; i.sampleRate = Number(a[2]); i.channels = a[3] === 'mono' ? 1 : 2 }
        // Joining a stream in the middle of a frame gives a few errors that mean nothing.
        else if (started && Date.now() - t0 > 5000) i.decodeErrors += (text.match(/\n/g) ?? []).length
      })
      res.on('data', (d: Buffer) => {
        const now = Date.now()
        i.firstByteMs ??= now - t0
        i.since ??= new Date(now).toISOString()
        i.error = null; this.lastByteAt = now; this.everReceived ||= now; this.pause = 1000
        if (ff.stdin!.writableLength < 4e6) ff.stdin!.write(d)
        if (this.head.length < 16384) this.head = Buffer.concat([this.head, d])
        this.ring.push({ at: now, b: d }); this.ringBytes += d.length
        while (this.ring.length && (this.ring[0]!.at < now - RING_SECONDS * 1000 || this.ringBytes > RING_BYTES)) this.ringBytes -= this.ring.shift()!.b.length
        if (now - t0 > 4000) this.rate.push({ at: now, n: d.length })   // the first seconds arrive in one burst
        while (this.rate.length && this.rate[0]!.at < now - 20_000) this.rate.shift()
      })
      res.on('end', () => again('The server closed the stream')); res.on('error', e => again(e.message)); res.on('close', () => again(i.error ?? 'closed'))
    })
    this.req.on('socket', s => s.once('connect', () => { i.connectMs = Date.now() - t0 }))
    this.req.on('timeout', () => again('No data')); this.req.on('error', e => again(e.message)); this.req.end()
  }
  private bitrate(): number | null {
    const a = this.rate[0], b = this.rate.at(-1)
    return a && b && b.at - a.at > 8000 ? Math.round(this.rate.slice(1).reduce((n, x) => n + x.n, 0) * 8 / (b.at - a.at)) : null
  }
  private second(s: Second): void {
    const r = this.t.rules, k = this.tracker, now = Date.now(), silent = Math.max(s.rmsL, s.rmsR) < (r.silence.threshold ?? -50)
    this.last = s; this.lastSecondAt = now
    k.check('silence', silent, Math.max(s.rmsL, s.rmsR))
    k.check('channel-missing', !silent && Math.abs(s.rmsL - s.rmsR) > r['channel-missing'].threshold! && Math.min(s.rmsL, s.rmsR) < -55, s.rmsL < s.rmsR ? 0 : 1)
    k.check('low-level', !silent && s.lufsS < r['low-level'].threshold!, s.lufsS)
    k.check('high-level', s.lufsS > r['high-level'].threshold!, s.lufsS)
    k.check('clipping', s.clipped > r.clipping.threshold!, s.clipped)
    k.check('antiphase', !silent && s.correlation < r.antiphase.threshold!, s.correlation)
    k.check('mono', !silent && this.info.channels !== 1 && s.correlation > r.mono.threshold!, s.correlation)
    k.check('hum', s.hum > r.hum.threshold!, s.hum)
    k.check('repeating', s.repeats > 0, s.repeats)
    this.row.lufs.push(s.lufsS); this.row.peak.push(Math.max(s.peakL, s.peakR)); if (silent) this.row.silent++
    if (k.active().some(p => p !== 'mono' && p !== 'hum')) this.row.bad++
  }
  /** Once a second, also when nothing arrives. */
  tick(): void {
    const now = Date.now(), r = this.t.rules, k = this.tracker, t = this.target, i = this.info
    if (i.since && now - this.lastByteAt > 10_000) this.req?.destroy(new Error('No data'))
    const receiving = now - this.lastByteAt < 4000 && now - this.lastSecondAt < 6000
    if (now - this.began > 15_000 || this.everReceived) k.check('stream-down', !receiving && i.httpStatus !== 401 && i.httpStatus !== 403)   // protected for listeners, not down
    this.drops = this.drops.filter(x => now - x < 600_000)
    k.check('reconnects', this.drops.length >= r.reconnects.threshold!, this.drops.length)
    const base = (c: string) => c.startsWith('he-aac') ? 'aac' : c
    k.check('format', receiving && !!t.codec && !!i.codec && (base(t.codec) !== i.codec || (!!t.sampleRate && t.sampleRate !== i.sampleRate)))
    const b = this.bitrate()
    k.check('bitrate', receiving && !t.vbr && !!t.bitrate && t.codec !== 'flac' && b !== null && Math.abs(b - t.bitrate) / t.bitrate * 100 > r.bitrate.threshold!, b)
    const m = Math.floor(now / 60_000), h = new Date(now).getUTCHours()
    if (this.minute && m !== this.minute) {
      const w = this.row, power = w.lufs.filter(v => v > -70)
      send({ type: 'minutes', list: [{ bucket: new Date(this.minute * 60_000).toISOString(), stationId: this.t.stationId, lufs: w.lufs, peak: w.peak, lufsAvg: power.length ? Math.round(100 * Math.log10(power.reduce((n, v) => n + 10 ** (v / 10), 0) / power.length)) / 10 : null, peakMax: w.peak.length ? Math.max(...w.peak) : -120, silentSeconds: w.silent, badSeconds: w.bad, seconds: w.lufs.length, bitrateKbps: b }] })
      this.row = { lufs: [], peak: [], silent: 0, bad: 0 }
    }
    this.minute = m
    if (h !== this.hour) { this.hour = h; this.meter.reset() }
  }
  report(): MonitorReport {
    const now = Date.now(), fresh = now - this.lastSecondAt < 6000, s = fresh ? this.last : null, { decodeErrors, ...i } = this.info
    return {
      id: this.t.stationId, mountName: this.target.mountName, receiving: now - this.lastByteAt < 4000, ...i, reconnects: this.drops.length, decodeErrors, bitrateKbps: this.bitrate(), ...(fresh ? this.meter.summary() : { lufsI: null, lra: null }),
      lufsM: s?.lufsM ?? null, lufsS: s?.lufsS ?? null, rmsL: s?.rmsL ?? null, rmsR: s?.rmsR ?? null, peakL: s?.peakL ?? null, peakR: s?.peakR ?? null, truePeak: s?.truePeak ?? null, correlation: s?.correlation ?? null, clipped: s?.clipped ?? null, hum: s?.hum ?? null,
      speech: fresh && this.talk.value !== null ? Math.round(this.talk.value * 100) / 100 : null, spectrum: fresh ? this.meter.spectrum : [], problems: this.tracker.active(),
    }
  }
  /** Saves the sound from before the problem until 45 s after it was noticed. */
  private clip(id: string, problem: string): void {
    if (Date.now() - (this.clips.get(problem) ?? 0) < 600_000) return
    this.clips.set(problem, Date.now())
    const codec = this.target.codec
    setTimeout(() => {
      if (!this.ring.length) return
      const dir = `${DATA}/agent/clips`, raw = `${dir}/${id}.raw`, first = this.ring[0]!.at
      mkdirSync(dir, { recursive: true })
      // Ogg needs the headers from the beginning of the stream.
      const ogg = this.head.subarray(0, 4).toString('latin1') === 'OggS'
      writeFileSync(raw, Buffer.concat([...(ogg ? [this.head] : []), ...this.ring.map(x => x.b)]), { mode: 0o600 })
      spawn('ffmpeg', ['-v', 'error', '-y', ...(FORMAT[codec ?? ''] ? ['-f', FORMAT[codec!]!] : []), '-i', raw, '-map', '0:a:0', '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', `${dir}/${id}.mp3`], { stdio: 'ignore', env: { PATH: process.env.PATH, LD_LIBRARY_PATH: '/usr/local/lib' } })
        .on('exit', c => { if (c === 0) send({ type: 'clip', id, stationId: this.t.stationId, file: `${dir}/${id}.mp3`, seconds: Math.round((Date.now() - first) / 1000) }) }).on('error', () => {})
    }, this.stopped ? 0 : 45_000)
  }
  update(t: WorkerTarget): void { this.t = t; this.tracker.rules = t.rules }
  stop(): void { this.stopped = true; this.tracker.close(); this.req?.destroy(); this.ff?.kill('SIGKILL') }
}

// ---- checks of public addresses ------------------------------------------------------------------

async function probe(t: ProbeTarget): Promise<Omit<ProbeReport, 'failingSince'>> {
  const u = new URL(t.url), t0 = Date.now(), tls = u.protocol === 'https:', host = u.hostname.replace(/^\[|\]$/g, '')
  const r: Omit<ProbeReport, 'failingSince'> = { id: t.id, stationId: t.stationId, url: t.url, ok: false, step: 'dns', error: null, ip: null, httpStatus: null, dnsMs: null, connectMs: null, tlsMs: null, firstAudioMs: null, certificateNotAfter: null, checkedAt: new Date().toISOString() }
  try {
    if (isIP(host)) r.ip = host; else r.ip = (await lookup(host)).address
    r.dnsMs = Date.now() - t0
    r.step = 'connect'
    const body = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      const q = (tls ? httpsRequest : httpRequest)({ host: r.ip!, ...(tls && !isIP(host) ? { servername: host } : {}), port: u.port || (tls ? 443 : 80), path: u.pathname + u.search, headers: { Host: u.host, 'User-Agent': 'ORCA-Probe/1.0' }, agent: false }, (res: IncomingMessage) => {
        r.httpStatus = res.statusCode ?? null
        if (tls) { const c = (res.socket as TLSSocket).getPeerCertificate(); if (c?.valid_to) r.certificateNotAfter = new Date(c.valid_to).toISOString() }
        if (res.statusCode !== 200) { q.destroy(); return reject(new Error(`HTTP ${res.statusCode}`)) }
        r.step = 'audio'
        const end = () => { clearTimeout(limit); q.destroy(); resolve(Buffer.concat(chunks)) }
        const limit = setTimeout(end, 3000)
        res.on('data', (d: Buffer) => { r.firstAudioMs ??= Date.now() - t0; chunks.push(d); size += d.length; if (size > 40_000) end() })
        res.on('end', end); res.on('error', () => end())
      })
      const limit = setTimeout(() => q.destroy(new Error('Timeout')), 10_000)
      q.on('close', () => clearTimeout(limit))
      q.on('socket', (s: Socket) => {
        s.once('connect', () => { r.connectMs = Date.now() - t0 - r.dnsMs!; r.step = tls ? 'tls' : 'http' })
        s.once('secureConnect', () => { r.tlsMs = Date.now() - t0 - r.dnsMs! - r.connectMs!; r.step = 'http' })
      })
      q.on('error', reject); q.end()
    })
    if (body.length < 2000) throw new Error('No audio')
    const good = await new Promise<boolean>(resolve => {
      const f = spawn('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-map', '0:a:0', '-f', 'null', '-'], { stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: process.env.PATH, LD_LIBRARY_PATH: '/usr/local/lib' } })
      f.on('error', () => resolve(false)); f.on('exit', c => resolve(c === 0)); f.stdin.on('error', () => {}); f.stdin.end(body)
    })
    if (!good) throw new Error('The audio cannot be decoded')
    r.ok = true; r.step = null
  } catch (e) { r.error = (e as Error).message.slice(0, 200) }
  return r
}

// ---- worker ----------------------------------------------------------------------------------------

if (!isMainThread) {
  const monitors = new Map<string, Monitor>(), probes = new Map<string, { t: ProbeTarget; next: number; busy: boolean; last: ProbeReport | null }>()
  let every = 30
  parentPort!.on('message', (m: ToWorker) => {
    if (m.type === 'watch') { watched = new Set(m.stationIds); watchUntil = m.until }
    else if (m.type === 'targets') {
      const key = (t: WorkerTarget) => JSON.stringify(t.mount)
      for (const [id, x] of monitors) { const t = m.list.find(t => t.stationId === id); if (!t || key(t) !== key(x.t)) { x.stop(); monitors.delete(id) } else x.update(t) }
      for (const t of m.list) if (t.mount && !monitors.has(t.stationId)) monitors.set(t.stationId, new Monitor(t))
    } else {
      every = m.seconds
      for (const id of probes.keys()) if (!m.list.some(p => p.id === id)) probes.delete(id)
      m.list.forEach((t, i) => { const p = probes.get(t.id); if (p?.t.url === t.url) p.t = t; else probes.set(t.id, { t, next: Date.now() + 8000 + i * 1000 * every / m.list.length, busy: false, last: null }) })
    }
  })
  setInterval(() => {
    for (const x of monitors.values()) if (x.t.mount) x.tick()
    let running = [...probes.values()].filter(p => p.busy).length
    for (const p of probes.values()) if (!p.busy && Date.now() >= p.next && running < 8) {
      p.busy = true; running++
      p.next = Date.now() + every * 1000
      void probe(p.t).then(r => { p.last = { ...r, failingSince: r.ok ? null : p.last?.failingSince ?? r.checkedAt } }).finally(() => { p.busy = false })
    }
  }, 1000)
  setInterval(() => send({ type: 'report', monitors: [...monitors.values()].map(x => x.report()), probes: [...probes.values()].map(p => p.last).filter(p => p !== null) }), 2000)
  setInterval(() => { if (frames.length) { send({ type: 'frames', list: frames }); frames = [] } }, 400)
}
