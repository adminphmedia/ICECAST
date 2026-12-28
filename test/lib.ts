import { execFileSync, spawn } from 'node:child_process'
export const API = process.env.API ?? 'http://127.0.0.1:8080'
export const ICE = process.env.ICE ?? 'http://127.0.0.1:8000'
/** Address of this computer as the API sees it. For an API in a container of its own network: HOOKS=http://172.17.0.1 */
export const HOOKS = process.env.HOOKS ?? 'http://127.0.0.1'
export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
export let token = process.env.TOKEN ?? ''
export const setToken = (t: string) => { token = t }
export async function api(method: string, path: string, body?: unknown, o: { status?: number; token?: string; raw?: boolean } = {}): Promise<any> {
  const t = o.token ?? token, form = body instanceof FormData
  const r = await fetch(`${API}/api/v1${path}`, { method, headers: { ...(t ? { Authorization: `Bearer ${t}` } : {}), ...(body !== undefined && !form ? { 'Content-Type': typeof body === 'string' ? 'text/xml' : 'application/json' } : {}) }, body: body === undefined ? undefined : form ? body : typeof body === 'string' ? body : JSON.stringify(body) })
  const text = await r.text()
  if (o.status ? r.status !== o.status : !r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 500)}`)
  return o.raw ? text : text ? JSON.parse(text) : null
}
let failed = 0
export function check(name: string, ok: unknown, detail: unknown = ''): void { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok && detail === '' ? '' : ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`); if (!ok) failed++ }
export const finish = () => { console.log(failed ? `${failed} FAILED` : 'ALL OK'); process.exit(failed ? 1 : 0) }
export async function until<T>(what: string, ms: number, f: () => Promise<T | false | null | undefined> | T | false | null | undefined): Promise<T | null> {
  const t = Date.now()
  while (Date.now() - t < ms) { const v = await Promise.resolve(f()).catch(() => null); if (v) { check(what, true, `(${((Date.now() - t) / 1000).toFixed(1)} s)`); return v as T } await sleep(300) }
  check(what, false, `not within ${ms / 1000} s`)
  return null
}
const IMG = process.env.TOOLS_IMAGE ?? 'orca-node'
/** ffmpeg from the node image plays the role of a studio encoder: a steady tone of a known frequency. */
export function studio(name: string, hz: number, url: string, codec = ['-c:a', 'libmp3lame', '-b:a', '192k', '-content_type', 'audio/mpeg', '-f', 'mp3']): () => void {
  stopStudio(name)
  spawn('docker', ['run', '--rm', '--name', name, '--network', 'host', '--entrypoint', 'ffmpeg', IMG, '-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100,volume=2`, '-ac', '2', ...codec, url], { stdio: ['ignore', 'inherit', 'inherit'] })
  return () => stopStudio(name)
}
/** The same, but it tries again and again: a mount appears a moment after its source was created. */
export function steady(name: string, hz: number, s: { password: string; mountName: string }): void {
  stopStudio(name)
  spawn('docker', ['run', '--rm', '--name', name, '--network', 'host', '--entrypoint', 'sh', IMG, '-c', `while :; do ffmpeg -loglevel quiet -re -f lavfi -i sine=frequency=${hz}:sample_rate=44100,volume=2 -ac 2 -c:a libmp3lame -b:a 192k -content_type audio/mpeg -f mp3 icecast://source:${s.password}@127.0.0.1:8000${s.mountName}; sleep 1; done`], { stdio: 'ignore' })
}
export const stopStudio = (name: string) => { try { execFileSync('docker', ['kill', '-s', 'KILL', name], { stdio: 'ignore' }) } catch { /* not running */ } }
/** Records the stream continuously and reports the loudest frequency of every second. */
export class Listener {
  chunks: Buffer[] = []; ended = false; started = Date.now(); gaps = 0; private ac = new AbortController(); headers: Headers | null = null; private last = Date.now()
  constructor(url: string, headers: Record<string, string> = {}) { void this.run(url, headers) }
  private async run(url: string, headers: Record<string, string>) {
    try { const r = await fetch(url, { signal: this.ac.signal, headers }); this.headers = r.headers; if (!r.ok) throw new Error(String(r.status)); for await (const c of r.body!) { this.gaps = Math.max(this.gaps, Date.now() - this.last); this.last = Date.now(); this.chunks.push(Buffer.from(c)) } } catch { /* closed */ }
    this.ended = true
  }
  close() { this.ac.abort() }
  tones(): number[] {
    const pcm = execFileSync('docker', ['run', '--rm', '-i', '--network', 'none', '--entrypoint', 'ffmpeg', IMG, '-hide_banner', '-loglevel', 'quiet', '-i', '-', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { input: Buffer.concat(this.chunks), maxBuffer: 1e9, stdio: ['pipe', 'pipe', 'ignore'] })
    const out: number[] = []
    for (let p = 0; p + 16000 <= pcm.length; p += 16000) {
      let cross = 0, peak = 0
      for (let i = 2; i < 16000; i += 2) { const a = pcm.readInt16LE(p + i - 2), b = pcm.readInt16LE(p + i); if (a < 0 !== b < 0) cross++; peak = Math.max(peak, Math.abs(b)) }
      out.push(peak < 200 ? 0 : Math.round(cross / 2 / 10) * 10)
    }
    return out
  }
}
export const runs = (t: number[]) => t.reduce<string[]>((a, x) => { const l = a.at(-1)?.split('×'); if (l && Math.abs(Number(l[0]) - x) <= 20) a[a.length - 1] = `${l[0]}×${Number(l[1]) + 1}`; else a.push(`${x}×1`); return a }, []).join(' ')
