import { createSocket } from 'node:dgram'
import { networkInterfaces } from 'node:os'
import { rmSync } from 'node:fs'
import { FREQUENCIES, Meter } from './dsp.ts'
import { ffmpeg } from './fingerprint.ts'
import { sleep } from './util.ts'

export type SoundMeasure = { lufs: number | null; lra: number | null; truePeak: number; crestDb: number; correlation: number; spectrum: number[] }
/** The same numbers that the monitoring shows, for a piece of sound in a file. */
export async function measureFile(file: string): Promise<SoundMeasure> {
  const pcm = await ffmpeg(['-i', file, '-f', 'f32le', '-ar', '48000', '-ac', '2', '-']), m = new Meter(), sum = FREQUENCIES.map(() => 0)
  let n = 0, peak = -120, top = -120, power = 0, corr = 0
  m.onSecond = s => { n++; peak = Math.max(peak, s.truePeak); top = Math.max(top, s.peakL, s.peakR); power += (10 ** (s.rmsL / 10) + 10 ** (s.rmsR / 10)) / 2; corr += s.correlation; m.spectrum.forEach((v, i) => { sum[i]! += 10 ** (v / 10) }) }
  const all = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.length - pcm.length % 8)))
  for (let i = 0; i < all.length; i += 9600) m.push(all.subarray(i, i + 9600))
  if (!n) throw new Error('No sound was recorded')
  const r = (v: number) => Math.round(v * 10) / 10, db = (v: number) => v > 0 ? 10 * Math.log10(v) : -120
  return { lufs: m.summary().lufsI, lra: m.summary().lra, truePeak: peak, crestDb: r(top - db(power / n)), correlation: Math.round(corr / n * 100) / 100, spectrum: sum.map(v => r(db(v / n))) }
}
/** Records the sound before and after the processing at the same time. `tap` tells the engine to start and to stop. */
export async function beforeAfter(base: string, seconds: number, tap: (on: boolean) => Promise<unknown>, send: (which: 'before' | 'after', file: string) => Promise<void>): Promise<{ frequencies: number[]; before: SoundMeasure; after: SoundMeasure }> {
  const out: Partial<Record<'before' | 'after', SoundMeasure>> = {}
  try {
    await tap(true); await sleep(seconds * 1000 + 300); await tap(false); await sleep(500)
    for (const k of ['before', 'after'] as const) {
      const wav = `${base}-${k}.wav`, mp3 = `${base}-${k}.mp3`
      out[k] = await measureFile(wav)
      await ffmpeg(['-y', '-i', wav, '-c:a', 'libmp3lame', '-b:a', '256k', '-f', 'mp3', mp3]); await send(k, mp3)
    }
  } finally { await tap(false).catch(() => {}); for (const k of ['before', 'after']) for (const x of ['wav', 'mp3']) rmSync(`${base}-${k}.${x}`, { force: true }) }
  return { frequencies: FREQUENCIES, before: out.before!, after: out.after! }
}

export type Announced = { name: string; origin: string; address: string | null; port: number | null; codec: string | null; sampleRate: number | null; channels: number | null; sdp: string }
/** A message of the session announcement protocol: AES67 devices and Dante controllers send it every few seconds. */
export function readSap(b: Buffer): { sdp: string; gone: boolean } | null {
  if (b.length < 8 || b[0]! >> 5 !== 1 || b[0]! & 3) return null
  const start = 4 + (b[0]! & 16 ? 16 : 4) + b[1]! * 4, text = b.subarray(start).toString('utf8'), at = text.indexOf('v=0')
  return at < 0 ? null : { sdp: text.slice(at).replace(/\0+$/, ''), gone: !!(b[0]! & 4) }
}
export function describe(sdp: string, origin: string): Announced {
  const g = (r: RegExp) => r.exec(sdp)?.[1]?.trim() ?? null, map = /^a=rtpmap:\d+ ([\w-]+)\/(\d+)(?:\/(\d+))?/m.exec(sdp)
  return { name: g(/^s=(.*)$/m) || origin, origin, address: g(/^c=IN IP4 ([\d.]+)/m), port: Number(g(/^m=audio (\d+)/m)) || null, codec: map?.[1] ?? null, sampleRate: map ? Number(map[2]) : null, channels: map ? Number(map[3] ?? 1) : null, sdp }
}
/** Listens to announcements in the networks of this server. */
export async function findStreams(seconds: number): Promise<Announced[]> {
  const found = new Map<string, Announced>(), s = createSocket({ type: 'udp4', reuseAddr: true })
  s.on('message', (b, from) => { const m = readSap(b); if (!m) return; const d = describe(m.sdp, from.address), key = `${d.origin} ${d.address} ${d.port} ${d.name}`; if (m.gone) found.delete(key); else found.set(key, d) })
  await new Promise<void>((done, fail) => { s.on('error', fail); s.bind(9875, () => done()) })
  try {
    let joined = 0
    for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (a.family === 'IPv4') for (const g of ['239.255.255.255', '224.2.127.254']) try { s.addMembership(g, a.address); joined++ } catch { /* an interface without multicast */ }
    if (!joined) throw new Error('The server has no network that can receive multicast')
    await sleep(seconds * 1000)
  } finally { s.close() }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}
