import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

/** Where the song is loud for the last time. After that only its ending fades away, so the next song may begin. */
export function loudEnd(peaks: number[], step: number): number {
  // Short gaps between beats do not count as quiet.
  const near = 8, wide = peaks.map((_, i) => Math.max(...peaks.slice(Math.max(0, i - near + 1), i + 1))), usual = [...wide].sort((a, b) => a - b)[Math.floor(wide.length * 0.7)] ?? 0
  const last = peaks.findLastIndex(v => v > usual * 10 ** (-10 / 20))
  return last < 0 ? peaks.length * step : (last + 1) * step
}
/** Reads a file once: its length, loudness, silence at both ends and points for drawing. */
export function analyse(file: string): Promise<{ seconds: number; lufs: number | null; cueIn: number; cueOut: number; loudEnd: number; points: number[] }> {
  const rate = 8000, per = 400
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-filter_complex', `[0:a:0]asplit[a][b];[a]ebur128=framelog=quiet[l];[l]anullsink;[b]aresample=${rate},pan=mono|c0=0.5*c0+0.5*c1[o]`, '-map', '[o]', '-f', 's16le', '-'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const peaks: number[] = []
    let max = 0, n = 0, total = 0, text = '', rest: Buffer = Buffer.alloc(0)
    p.stdout.on('data', (d: Buffer) => {
      const b = rest.length ? Buffer.concat([rest, d]) : d, len = b.length & ~1
      for (let i = 0; i < len; i += 2) { const v = Math.abs(b.readInt16LE(i)); if (v > max) max = v; if (++n === per) { peaks.push(max / 32768); max = 0; n = 0 } }
      total += len / 2; rest = b.subarray(len)
    })
    p.stderr.on('data', d => { text = (text + d).slice(-20_000) })
    p.on('error', reject)
    p.on('close', code => {
      if (code !== 0 || !total) return reject(new Error('The file cannot be read'))
      if (n) peaks.push(max / 32768)
      const seconds = Math.round(total / rate * 100) / 100, loud = 10 ** (-45 / 20), first = peaks.findIndex(v => v > loud), last = peaks.findLastIndex(v => v > loud), step = Math.max(1, Math.ceil(peaks.length / 1200)), points: number[] = []
      for (let i = 0; i < peaks.length; i += step) points.push(Math.round(Math.max(...peaks.slice(i, i + step)) * 1000) / 1000)
      const l = Number(/Integrated loudness:\s+I:\s+(-?[\d.]+) LUFS/.exec(text)?.[1] ?? NaN)
      resolve({ seconds, lufs: Number.isFinite(l) && l > -70 ? l : null, cueIn: first < 0 ? 0 : Math.max(0, Math.round((first * per / rate - 0.05) * 100) / 100), cueOut: last < 0 ? seconds : Math.min(seconds, Math.round(((last + 1) * per / rate + 0.1) * 100) / 100), loudEnd: Math.min(seconds, Math.round(loudEnd(peaks, per / rate) * 100) / 100), points })
    })
  })
}
/** Only checks the types; nothing from the script runs. */
export function checkScript(code: string): Promise<{ valid: boolean; error: string | null }> {
  const dir = mkdtempSync(`${tmpdir()}/check-`), file = `${dir}/check.liq`
  writeFileSync(file, `%include "/opt/orca/orca.liq"\ns = (blank():source(audio=pcm(stereo)))\n${code}\ns = (custom(s):source(audio=pcm(stereo)))\noutput.dummy(mksafe(s))\n`)
  return new Promise(resolve => execFile('liquidsoap', ['--check', file], { timeout: 60_000, env: { PATH: process.env.PATH, HOME: '/tmp', LIQ_CACHE_USER_DIR: '/data/cache' } }, (e, out, err) => {
    rmSync(dir, { recursive: true, force: true })
    const t = `${out}${err}`, line = /line (\d+)/.exec(t)
    resolve(e ? { valid: false, error: (line ? `Line ${Number(line[1]) - 2}: ` : '') + (/Error \d+:?[\s\S]*/.exec(t)?.[0] ?? t).trim().slice(0, 800) } : { valid: true, error: null })
  }))
}
