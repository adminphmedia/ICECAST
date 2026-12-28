/**
 * One source received over several links at once. The engine starts this program and reads clean PCM from it.
 * All links are decoded all the time and lined up to the sample, so when one of them fails or falls silent, the next piece of sound
 * simply comes from another one. Argument: base64 of {status, latencyMs, links: [{url} | {sdp}]}.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

export type LinkStatus = { up: boolean; aligned: boolean; used: boolean; delayMs: number | null; error: string | null; restarts: number }
export type JoinStatus = { at: number; links: LinkStatus[]; switches: number; lastSwitchAt: number | null }
const RATE = 48000, KEEP = RATE * 16, CHUNK = 960

/** The last seconds of one link. Positions count samples since the link was opened. */
export class Track {
  end = 0; private b = new Int16Array(KEEP * 2); private rest: Buffer = Buffer.alloc(0)
  push(d: Buffer): void {
    const all = this.rest.length ? Buffer.concat([this.rest, d]) : d, n = all.length >> 2
    for (let i = 0; i < n; i++) { const p = (this.end + i) % KEEP * 2; this.b[p] = all.readInt16LE(i * 4); this.b[p + 1] = all.readInt16LE(i * 4 + 2) }
    this.end += n; this.rest = Buffer.from(all.subarray(n * 4))
  }
  get start(): number { return Math.max(0, this.end - KEEP) }
  has(from: number, n: number): boolean { return from >= this.start && from + n <= this.end }
  read(from: number, n: number, out: Int16Array): void { for (let i = 0; i < n; i++) { const p = (from + i) % KEEP * 2; out[i * 2] = this.b[p]!; out[i * 2 + 1] = this.b[p + 1]! } }
  mono(from: number, n: number, step = 1): Float64Array {
    const x = new Float64Array(Math.floor(n / step))
    for (let i = 0; i < x.length; i++) { let v = 0; for (let k = 0; k < step; k++) { const p = (from + i * step + k) % KEEP * 2; v += this.b[p]! + this.b[p + 1]! } x[i] = v / step }
    return x
  }
  peak(from: number, n: number): number { let m = 0; for (let i = 0; i < n; i++) { const p = (from + i) % KEEP * 2; m = Math.max(m, Math.abs(this.b[p]!), Math.abs(this.b[p + 1]!)) } return m }
}

function fft(re: Float64Array, im: Float64Array, back = false): void {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j]!, re[i]!]; [im[i], im[j]] = [im[j]!, im[i]!] } }
  for (let len = 2; len <= n; len <<= 1) {
    const a = 2 * Math.PI / len * (back ? 1 : -1), half = len >> 1, wr = new Float64Array(half), wi = new Float64Array(half)
    for (let k = 0; k < half; k++) { wr[k] = Math.cos(a * k); wi[k] = Math.sin(a * k) }
    for (let i = 0; i < n; i += len) for (let k = 0; k < half; k++) {
      const p = i + k, q = p + half, tr = re[q]! * wr[k]! - im[q]! * wi[k]!, ti = re[q]! * wi[k]! + im[q]! * wr[k]!
      re[q] = re[p]! - tr; im[q] = im[p]! - ti; re[p]! += tr; im[p]! += ti
    }
  }
}
/** Where a piece of one signal is found in another: the place with the highest similarity and how good it is (1 = the same). */
export function locate(piece: Float64Array, whole: Float64Array): { at: number; like: number } | null {
  let size = 1; while (size < whole.length + piece.length) size <<= 1
  const a = new Float64Array(size), ai = new Float64Array(size), b = new Float64Array(size), bi = new Float64Array(size)
  a.set(whole); b.set(piece); fft(a, ai); fft(b, bi)
  for (let i = 0; i < size; i++) { const r = a[i]! * b[i]! + ai[i]! * bi[i]!, m = ai[i]! * b[i]! - a[i]! * bi[i]!; a[i] = r; ai[i] = m }
  fft(a, ai, true)
  let power = 0; for (const v of piece) power += v * v
  let sum = 0; for (let i = 0; i < piece.length; i++) sum += whole[i]! ** 2
  let best = -1, like = 0
  for (let s = 0; s + piece.length <= whole.length; s++) {
    const c = a[s]! / size / Math.sqrt(power * sum + 1)
    if (c > like) { like = c; best = s }
    sum += (whole[s + piece.length] ?? 0) ** 2 - whole[s]! ** 2
  }
  return best < 0 ? null : { at: best, like }
}
/** Sample of `b` that sounds the same as sample `at` of `a`. */
export function align(a: Track, b: Track, at: number): number | null {
  const step = 6, n = RATE * 1.5, from = Math.min(at, a.end - n)
  if (from < a.start || b.end - b.start < n * 1.3 || a.peak(from, n) < 300) return null
  const rough = locate(a.mono(from, n, step), b.mono(b.start, b.end - b.start, step))
  if (!rough || rough.like < 0.6) return null
  const near = b.start + rough.at * step - step * 2, fine = locate(a.mono(from, RATE / 2), b.mono(Math.max(b.start, near), RATE / 2 + step * 4))
  return fine && fine.like > 0.6 ? Math.max(b.start, near) + fine.at + at - from : null
}

type Config = { status: string; latencyMs: number; links: { url?: string; sdp?: string }[] }
class Link {
  t = new Track(); shift: number | null = null; status: LinkStatus = { up: false, aligned: false, used: false, delayMs: null, error: null, restarts: 0 }; lastAt = 0
  private p: ChildProcess | null = null; private pause = 1000; private input: string[]
  constructor(c: { url?: string; sdp?: string }) {
    if (c.sdp) { const f = `${mkdtempSync(`${tmpdir()}/sdp-`)}/a.sdp`; writeFileSync(f, c.sdp); this.input = ['-protocol_whitelist', 'file,udp,rtp', '-reorder_queue_size', '200', '-i', f] }
    else { const u = c.url!; this.input = [...(/^https?:/.test(u) ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '2', '-rw_timeout', '8000000', '-user_agent', 'ORCA-Engine/1.0'] : /^(srt|rtmps?):/.test(u) ? ['-rw_timeout', '8000000'] : []), '-i', u] }
    this.open()
  }
  private open(): void {
    this.t = new Track(); this.shift = null
    const p = this.p = spawn('ffmpeg', ['-hide_banner', '-nostats', '-v', 'error', '-fflags', 'nobuffer', '-probesize', '200000', '-analyzeduration', '1000000', ...this.input, '-map', '0:a:0', '-f', 's16le', '-ar', String(RATE), '-ac', '2', '-'], { stdio: ['ignore', 'pipe', 'pipe'] })
    p.stdout!.on('data', d => { this.t.push(d); this.lastAt = Date.now(); this.status.up = true; this.status.error = null; this.pause = 1000 })
    p.stderr!.on('data', d => { const l = String(d).trim().split('\n').at(-1)!.replace(/\/\/[^@/\s]*@/g, '//…@').slice(0, 200); if (l) this.status.error = l })
    let over = false
    const end = () => { if (over) return; over = true; this.status.up = false; this.status.restarts++; setTimeout(() => this.open(), this.pause); this.pause = Math.min(10_000, this.pause * 2) }
    p.on('error', e => { this.status.error = e.message; end() }); p.on('close', end)
  }
  /** A link that is open but brings nothing is opened again. */
  tend(): void { if (Date.now() - this.lastAt > 500) this.status.up = false; if (this.lastAt && Date.now() - this.lastAt > 12_000) { this.lastAt = Date.now(); this.p?.kill('SIGKILL') } }
  stop(): void { this.p?.kill('SIGKILL') }
}

function main(c: Config): void {
  const links = c.links.map(l => new Link(l)), latency = Math.round(c.latencyMs / 1000 * RATE), began = Date.now()
  let on: Link | null = null, pos = 0, next = 0, switches = 0, lastSwitchAt: number | null = null, quiet = 0, last: Int16Array | null = null
  const out = new Int16Array(CHUNK * 2), other = new Int16Array(CHUNK * 2)
  const stop = () => { for (const l of links) l.stop(); process.exit(0) }
  process.stdout.on('error', stop); process.on('SIGTERM', stop); process.on('SIGINT', stop)
  const use = (l: Link, at: number) => {
    // Everything that was measured against the previous link is now measured against this one.
    const base = l.shift
    for (const x of links) x.shift = x === l ? 0 : base !== null && x.shift !== null ? x.shift - base : null
    if (on) { switches++; lastSwitchAt = Date.now() }
    on = l; pos = at; quiet = 0
  }
  const ready = (l: Link, n = CHUNK) => l !== on && l.shift !== null && l.t.has(pos + l.shift, n)
  const start = () => {
    const up = links.filter(l => l.status.up && l.t.end > latency)
    // Every link gets a moment to appear, so that the common place is chosen with all of them in mind.
    if (!up.length || (up.length < links.length && Date.now() - began < 6000)) return
    const l = up[0]!; on = null; for (const x of links) x.shift = null
    let at = l.t.end - latency
    for (const x of up.slice(1)) { const s = align(l.t, x.t, Math.max(l.t.start, at - RATE)); if (s === null) continue; x.shift = s - Math.max(l.t.start, at - RATE); at = Math.min(at, x.t.end - x.shift - latency / 2) }
    use(l, Math.max(l.t.start, Math.round(at))); switches = Math.max(0, switches); next = performance.now()
  }
  const emit = (b: Int16Array) => { if (process.stdout.writableLength < RATE * 4 * 5) process.stdout.write(Buffer.from(b.slice().buffer)) }
  const step = () => {
    if (!on) return start()
    // The source may run a little faster or slower than this computer: the pace follows the amount of sound that waits.
    const depth = on.t.end - pos
    let l = on
    if (!l.t.has(pos, CHUNK)) {
      if (pos < l.t.start) { pos = l.t.start; return }
      const x = links.find(x => ready(x, CHUNK * 5)) ?? links.find(x => ready(x))
      if (!x) { if (!l.status.up) { on = null } else next = performance.now() + 20; return }
      use(x, pos + x.shift!); l = x
    }
    l.t.read(pos, CHUNK, out)
    // Silence on one link while another one plays means a fault on the way.
    quiet = l.t.peak(pos, CHUNK) < 12 ? quiet + 1 : 0
    if (quiet > 15) { const x = links.find(x => ready(x) && x.t.peak(pos + x.shift!, CHUNK) > 200); if (x) { use(x, pos + x.shift!); x.t.read(pos, CHUNK, out); last = other.fill(0) } }
    if (last) { for (let i = 0; i < 480; i++) for (let k = 0; k < 2; k++) out[i * 2 + k] = Math.round(out[i * 2 + k]! * i / 480 + last[i * 2 + k]! * (1 - i / 480)); last = null }
    pos += CHUNK; emit(out)
    next += 20 * (depth > latency * 2 ? 0.995 : depth < latency / 4 ? 1.005 : 1)
  }
  setInterval(() => { for (let n = 0; n < 60 && (!on || performance.now() >= next); n++) { const was = on; step(); if (!on && !was) break } if (performance.now() - next > 3000) next = performance.now() }, 10)
  let turn = 0
  setInterval(() => {
    for (const l of links) l.tend()
    // One comparison at a time; a link that is already lined up is checked again now and then, because a lost packet moves it.
    const list = links.filter(l => l !== on && l.status.up), l = list.find(x => x.shift === null) ?? list[turn++ % Math.max(1, list.length)]
    if (on && l) { const s = align(on.t, l.t, Math.max(on.t.start, pos - RATE)); if (s !== null) l.shift = s - Math.max(on.t.start, pos - RATE); else if (!l.status.up) l.shift = null }
    for (const x of links) { x.status.used = x === on; x.status.aligned = x === on || (x.status.up && x.shift !== null); x.status.delayMs = x === on ? 0 : on && x.shift !== null && x.status.up ? Math.round((on.t.end - (x.t.end - x.shift)) / 48) : null }
    try { writeFileSync(`${c.status}.new`, JSON.stringify({ at: Date.now(), links: links.map(x => x.status), switches, lastSwitchAt } satisfies JoinStatus)); renameSync(`${c.status}.new`, c.status) } catch { /* full disk */ }
  }, 2000)
}
if (process.argv[2] && process.argv[1]?.endsWith('join.ts')) main(JSON.parse(Buffer.from(process.argv[2], 'base64').toString()))
