import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { ffmpeg } from './fingerprint.ts'
import { lookup } from 'node:dns/promises'
import { isPrivate } from './inspect.ts'
import { DATA } from './util.ts'
import { type Mark, readHlsMarks, readSplice } from './scte35.ts'

// ---- pieces of HLS for the API -------------------------------------------------------------------------------------------
type Feed = { stationId: string; outputId: string; segmentSeconds: number; streams: { name: string; bandwidth: number; codecs: string }[]; sequence: number; discontinuity: number; pieces: { name: string; seconds: number; endedAt: number; gap: boolean }[] }
const list = (text: string) => {
  const out: { file: string; seconds: number; gap: boolean }[] = []
  let seconds = 0, gap = false
  for (const l of text.split(/\r?\n/)) if (l.startsWith('#EXTINF:')) seconds = parseFloat(l.slice(8)); else if (l === '#EXT-X-DISCONTINUITY') gap = true; else if (l && !l.startsWith('#')) { out.push({ file: l, seconds, gap }); gap = false }
  return { sequence: Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] ?? 0), discontinuity: Number(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/.exec(text)?.[1] ?? 0), items: out }
}
const pushed = new Map<string, string>(), ended = new Map<string, number>()
/** What the lists of an output hold now, or nothing when it is the same as the last time. All bitrates are cut at the same places. */
export function hlsFeed(stationId: string, o: { outputId: string; mountName: string; segmentSeconds: number }, now = Date.now()): Feed | null {
  const dir = `${DATA}/web${o.mountName}`; if (!existsSync(`${dir}/live.m3u8`)) return null
  const streams = [...readFileSync(`${dir}/live.m3u8`, 'utf8').matchAll(/#EXT-X-STREAM-INF:(.*)\r?\n(a\d+)\.m3u8/g)].map(m => ({ name: m[2]!, bandwidth: Number(/BANDWIDTH=(\d+)/.exec(m[1]!)?.[1] ?? 0), codecs: /CODECS="([^"]*)"/.exec(m[1]!)?.[1] ?? '' }))
  if (!streams.length) return null
  const all = streams.map(s => list(existsSync(`${dir}/${s.name}.m3u8`) ? readFileSync(`${dir}/${s.name}.m3u8`, 'utf8') : '')), first = Math.max(...all.map(l => l.sequence)), last = Math.min(...all.map(l => l.sequence + l.items.length)), a = all[0]!
  if (last <= first) return null
  const pieces = a.items.slice(first - a.sequence, last - a.sequence).map(p => {
    const f = `${dir}/${p.file}`, key = `${f}|${p.seconds}`; if (!ended.has(key)) ended.set(key, existsSync(f) ? statSync(f).mtimeMs : now)
    return { name: /_(\d+)\.ts$/.exec(p.file)?.[1] ?? '0', seconds: p.seconds, endedAt: Math.round(ended.get(key)!), gap: p.gap }
  })
  if (ended.size > 20_000) ended.clear()
  const feed = { stationId, outputId: o.outputId, segmentSeconds: o.segmentSeconds, streams, sequence: first, discontinuity: a.discontinuity + a.items.slice(0, first - a.sequence).filter(p => p.gap).length, pieces }, key = `${first}|${pieces.at(-1)!.name}|${pieces.length}|${Math.floor(now / 10_000)}`
  if (pushed.get(o.outputId) === key) return null
  pushed.set(o.outputId, key)
  return feed
}
export const hlsAgain = () => pushed.clear()

/** A file from an advertising network. Such an address comes from outside, so it must not lead into the network of the server. */
async function fetchLimited(url: string, max: number, allowPrivate: boolean): Promise<Buffer> {
  let u = new URL(url)
  for (let hop = 0; hop < 6; hop++) {
    if (!/^https?:$/.test(u.protocol)) break
    if (!allowPrivate && (await lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true })).some(a => isPrivate(a.address))) throw new Error('The address leads into a private network')
    const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(30_000) }), next = r.status >= 300 && r.status < 400 ? r.headers.get('location') : null
    if (next) { await r.body?.cancel(); u = new URL(next, u); continue }
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`)
    const parts: Uint8Array[] = []; let n = 0
    for await (const c of r.body) { parts.push(c); n += c.length; if (n > max) throw new Error('The file is too large') }
    return Buffer.concat(parts)
  }
  throw new Error('The address cannot be opened')
}

// ---- spots ---------------------------------------------------------------------------------------------------------------
const ADS = `${DATA}/web/hls/_ads`
/** Cuts a spot to pieces of about the length that the broadcast has. Two ways, one with more pieces and one with fewer, let the API keep the time. */
export async function cutSpot(a: { key: string; segmentSeconds: number; kbps: number[]; gainDb: number; url?: string; allowPrivate?: boolean; file?: { cueIn: number | null; cueOut: number | null } }, file: string | null): Promise<{ seconds: number; counts: Record<string, number[]> }> {
  if (!/^[0-9a-f]{20}$/.test(a.key)) throw new Error('Bad key')
  const tmp = `${DATA}/tmp-ad-${a.key}`, src = file ?? `${tmp}.src`, wav = `${tmp}.wav`, dir = `${ADS}/${a.key}`
  try {
    if (!file) writeFileSync(src, await fetchLimited(a.url!, 30 << 20, a.allowPrivate === true))
    let gain = a.gainDb
    // The loudness of spots from outside is not known in advance.
    if (!file) { const l = Number(/I:\s+(-?[\d.]+) LUFS\s+Threshold/.exec(await loudness(src))?.[1] ?? NaN); if (Number.isFinite(l)) gain = Math.max(-12, Math.min(9, -16 - l)) }
    await ffmpeg(['-y', ...(a.file?.cueIn ? ['-ss', String(a.file.cueIn)] : []), ...(a.file?.cueOut ? ['-to', String(a.file.cueOut)] : []), '-i', src, '-map', '0:a:0', '-af', `volume=${gain}dB,alimiter=limit=0.95:level=0`, '-ac', '2', '-ar', '48000', '-f', 'wav', wav])
    const seconds = (statSync(wav).size - 44) / 4 / 48000, S = a.segmentSeconds
    if (seconds < 1 || seconds > 600) throw new Error('A spot has to be between one second and ten minutes long')
    const want = [...new Set([Math.floor(seconds / S), Math.ceil(seconds / S)])].filter(n => n > 0 && Math.round(seconds / n) <= Math.ceil(S)), counts: Record<string, number[]> = {}
    rmSync(`${dir}.new`, { recursive: true, force: true })
    for (const n of want) {
      const to = `${dir}.new/${n}`; mkdirSync(to, { recursive: true, mode: 0o755 })
      let parts: number[] | null = null
      for (const k of a.kbps) {
        await ffmpeg(['-y', '-i', wav, '-c:a', 'aac', '-b:a', `${k}k`, '-f', 'segment', '-segment_format', 'mpegts', '-segment_list', `${to}/a${k}.csv`, '-segment_times', Array.from({ length: n - 1 }, (_, i) => ((i + 1) * seconds / n).toFixed(4)).join(',') || String(seconds + 9), `${to}/a${k}_%d.ts`])
        const t = readFileSync(`${to}/a${k}.csv`, 'utf8').trim().split('\n').map(l => { const [, x, y] = l.split(','); return Math.round((Number(y) - Number(x)) * 1000) / 1000 })
        if (t.length !== n) throw new Error('The spot could not be cut'); parts ??= t; rmSync(`${to}/a${k}.csv`)
      }
      counts[n] = parts!
    }
    if (!want.length) throw new Error('The spot is too short for the length of the pieces')
    rmSync(dir, { recursive: true, force: true }); renameSync(`${dir}.new`, dir)
    return { seconds: Math.round(seconds * 1000) / 1000, counts }
  } finally { for (const f of [wav, ...(file ? [] : [src])]) rmSync(f, { force: true }); rmSync(`${dir}.new`, { recursive: true, force: true }) }
}
const loudness = (f: string) => new Promise<string>(done => { const p = spawn('ffmpeg', ['-hide_banner', '-nostats', '-i', f, '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] }); let t = ''; p.stderr.on('data', d => { t = (t + d).slice(-4000) }); p.on('close', () => done(t)); p.on('error', () => done('')) })
export function forgetSpots(keys: string[]): void { if (existsSync(ADS)) for (const d of readdirSync(ADS)) if (keys.includes(d)) rmSync(`${ADS}/${d}`, { recursive: true, force: true }) }

// ---- marks in a source ----------------------------------------------------------------------------------------------------
/** Watches one source for marks of advertising breaks: in the list of an HLS stream, or in the data of a transport stream. */
export class MarkReader {
  url: string; error: string | null = null; seenAt: number | null = null
  private stopped = false; private p: ChildProcess | null = null; private known = new Set<string>(); private first = true; private tell: (m: Mark) => void
  constructor(url: string, tell: (m: Mark) => void) { this.url = url; this.tell = tell; if (/\.m3u8(\?|$)/.test(url)) void this.poll(url); else this.open() }
  private once(id: string, m: Mark): void { if (this.known.has(id)) return; this.known.add(id); if (this.known.size > 500) this.known.delete(this.known.values().next().value!); this.seenAt = Date.now(); if (!this.first && !m.cancelled) this.tell(m) }
  private async poll(start: string): Promise<void> {
    let url = start
    while (!this.stopped) {
      let wait = 2000
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'ORCA-Engine/1.0' } }), text = await r.text(); if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const sub = /#EXT-X-STREAM-INF[^\n]*\n([^#\s]\S*)/.exec(text)
        if (sub) { url = new URL(sub[1]!, r.url).href; continue }
        for (const m of readHlsMarks(text)) this.once(m.id, m)
        this.first = false; this.error = null; wait = Math.max(1, Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(text)?.[1] ?? 4) / 2) * 1000
      } catch (e) { this.error = (e as Error).message.slice(0, 200); url = start }
      await new Promise(r => setTimeout(r, wait))
    }
  }
  private open(): void {
    if (this.stopped) return
    this.first = false
    let b: Buffer = Buffer.alloc(0), text = ''
    const p = this.p = spawn('ffmpeg', ['-hide_banner', '-nostats', '-v', 'error', '-i', this.url, '-map', '0:d', '-c', 'copy', '-f', 'data', '-'], { stdio: ['ignore', 'pipe', 'pipe'] })
    p.stdout!.on('data', (d: Buffer) => {
      b = Buffer.concat([b, d]); this.error = null
      for (;;) { const i = b.indexOf(0xfc); if (i < 0) { b = Buffer.alloc(0); break } b = Buffer.from(b.subarray(i)); if (b.length < 3) break; const n = ((b[1]! & 15) << 8 | b[2]!) + 3; if (b.length < n) { if (n > 4096) { b = Buffer.from(b.subarray(1)); continue } break } const s = b.subarray(0, n), m = readSplice(s); if (m) { this.once(`${m.eventId}|${m.out}|${m.cancelled}`, m); b = Buffer.from(b.subarray(n)) } else b = Buffer.from(b.subarray(1)) }
    })
    p.stderr!.on('data', d => { text = String(d).trim().replace(/\/\/[^@/\s]*@/g, '//…@').slice(0, 200) })
    let over = false; const again = () => { if (over) return; over = true; this.error = text || 'closed'; if (!this.stopped) setTimeout(() => this.open(), 10_000) }
    p.on('error', again); p.on('close', again)
  }
  stop(): void { this.stopped = true; this.p?.kill('SIGKILL') }
}
