import { spawn } from 'node:child_process'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'

/** Runs ffmpeg with the lowest priority: it must never take the processor from the broadcast. */
export function ffmpeg(args: string[], input?: Buffer, ms = 120_000): Promise<Buffer> {
  return new Promise((done, fail) => {
    const p = spawn('nice', ['-n', '15', 'ffmpeg', '-hide_banner', '-nostats', '-v', 'error', '-threads', '1', ...args], { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] }), out: Buffer[] = []
    let err = ''
    const t = setTimeout(() => p.kill('SIGKILL'), ms)
    p.stdout!.on('data', d => out.push(d)); p.stderr!.on('data', d => { err = (err + d).slice(-2000) })
    p.on('error', fail)
    p.on('close', code => { clearTimeout(t); if (code === 0 || (code !== null && out.length)) done(Buffer.concat(out)); else fail(new Error(err.split('\n').filter(Boolean).at(-1)?.replace(/https?:\S+/g, '…').slice(0, 300) ?? 'The sound cannot be read')) })
    p.stdin?.on('error', () => {})
    p.stdin?.end(input)
  })
}
const RATE = 11_025
export type Print = { fp: string; seconds: number; peakDb: number }
/** Chromaprint: one 32-bit number for every 0.124 s. */
export async function printOf(pcm: Buffer): Promise<Print> {
  let peak = 0
  for (let i = 0; i + 1 < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)))
  const fp = await ffmpeg(['-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', '-', '-f', 'chromaprint', '-fp_format', 'raw', '-'], pcm)
  return { fp: fp.toString('base64'), seconds: pcm.length / 2 / RATE, peakDb: peak ? Math.round(200 * Math.log10(peak / 32768)) / 10 : -100 }
}
export const decode = (input: string[], data?: Buffer) => ffmpeg([...input, '-map', '0:a:0', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'], data)

/** Quietest level and crest of the sound. A higher floor than usual means noise, a lower crest than usual means distortion. */
export async function sound(file: string): Promise<{ floorDb: number | null; crestDb: number | null }> {
  const pcm = await decode(['-i', file]), n = RATE / 10, levels: number[] = [], crests: number[] = []
  for (let p = 0; p + n * 2 <= pcm.length; p += n * 2) {
    let sum = 0, peak = 0
    for (let i = p; i < p + n * 2; i += 2) { const v = pcm.readInt16LE(i) / 32768; sum += v * v; peak = Math.max(peak, Math.abs(v)) }
    if (!sum) continue
    const rms = 10 * Math.log10(sum / n); levels.push(rms); if (rms > -40) crests.push(20 * Math.log10(peak) - rms)
  }
  const at = (l: number[], q: number) => l.length < 50 ? null : Math.round(l.sort((a, b) => a - b)[Math.floor(l.length * q)]! * 10) / 10
  return { floorDb: at(levels, 0.02), crestDb: at(crests, 0.5) }
}

/** Everything that arrives until the common moment. The end of each recording is then what a listener would get right now. */
function collect(url: string, until: number): Promise<Buffer> {
  return new Promise((done, fail) => {
    const parts: Buffer[] = []
    let size = 0, hops = 0
    const open = (u: string) => {
      const q = (u.startsWith('https:') ? httpsGet : httpGet)(u, { headers: { 'User-Agent': 'ORCA-STREAM-Monitor/1' }, timeout: 10_000 }, r => {
        if (r.statusCode! >= 300 && r.statusCode! < 400 && r.headers.location && hops++ < 5) { r.resume(); q.destroy(); return open(new URL(r.headers.location, u).href) }
        if (r.statusCode !== 200) { q.destroy(); return fail(new Error(`HTTP ${r.statusCode}`)) }
        r.on('data', (d: Buffer) => { if (Date.now() < until && size < 20e6) { parts.push(d); size += d.length } })
        const end = () => { clearTimeout(t); q.destroy(); size > 2000 ? done(Buffer.concat(parts)) : fail(new Error('No data')) }, t = setTimeout(end, Math.max(0, until - Date.now()))
        r.on('end', end); r.on('error', end)
      })
      q.on('timeout', () => q.destroy(new Error('No answer'))); q.on('error', fail)
    }
    open(url)
  })
}
export async function compare(points: { id: string; url: string }[], seconds: number, common?: number): Promise<({ id: string; ok: boolean; error: string | null } & Partial<Print>)[]> {
  // Several servers stop at the same moment, unless their clocks differ too much.
  const own = Date.now() + seconds * 1000, until = common && Math.abs(common - own) < 10_000 ? common : own
  const got = await Promise.all(points.map(p => collect(p.url, until).then(data => ({ p, data, error: null as string | null }), e => ({ p, data: null, error: (e as Error).message }))))
  const out = []
  // One after another, so that a small server is not overloaded.
  for (const g of got) try { if (!g.data) throw new Error(g.error!); out.push({ id: g.p.id, ok: true, error: null, ...await printOf(await decode(['-i', '-'], g.data)) }) } catch (e) { out.push({ id: g.p.id, ok: false, error: (e as Error).message.slice(0, 300) }) }
  return out
}
