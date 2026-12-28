import { lookup } from 'node:dns/promises'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { isIP, connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { execText } from './service.ts'

/** Addresses inside the server or its network must not be reachable through the inspector. */
export function isPrivate(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/i, '')
  if (isIP(v4) === 4) {
    const [a, b, c] = v4.split('.').map(Number) as [number, number, number]
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19))
  }
  const h = ip.toLowerCase()
  return !/^[23]/.test(h) || h.startsWith('2001:db8') || h.startsWith('2002:') || h.startsWith('2001:0:') || h.startsWith('2001::')
}

type Answer = { status: number; headers: Record<string, string>; body: Buffer; dnsMs: number; connectMs: number; firstMs: number | null; seconds: number }

/** Small HTTP client: old servers answer "ICY 200 OK", which the built-in one refuses. */
async function fetchAudio(u: URL, seconds: number, allowPrivate: boolean): Promise<Answer> {
  const t0 = Date.now(), host = u.hostname.replace(/^\[|\]$/g, '')
  const addr = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => { throw new Error('dns_failed') })
  // The checked address is the one that is used, so the name cannot change in between.
  const target = addr.find(a => allowPrivate || !isPrivate(a.address))
  if (!target) throw new Error('private_address')
  const dnsMs = Date.now() - t0, port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0, head: { status: number; headers: Record<string, string>; at: number } | null = null, first: number | null = null, connectMs = 0, buf: Buffer = Buffer.alloc(0)
    const s: Socket = u.protocol === 'https:' ? tlsConnect({ host: target.address, port, ...(isIP(host) ? {} : { servername: host }) }) : connect({ host: target.address, port })
    const fail = (m: string) => { clearTimeout(limit); s.destroy(); reject(new Error(m)) }
    let limit = setTimeout(() => fail('timeout'), 12_000)
    const done = () => { clearTimeout(limit); s.destroy(); if (!head) return fail('bad_response'); let body: Buffer = Buffer.concat(chunks); if (/chunked/i.test(head.headers['transfer-encoding'] ?? '')) body = dechunk(body); resolve({ status: head.status, headers: head.headers, body, dnsMs, connectMs, firstMs: first, seconds: (Date.now() - head.at) / 1000 }) }
    s.once(u.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
      connectMs = Date.now() - t0 - dnsMs
      const auth = u.username ? `Authorization: Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}\r\n` : ''
      s.write(`GET ${u.pathname}${u.search} HTTP/1.0\r\nHost: ${u.host}\r\nUser-Agent: ORCA-Inspector/1.0\r\nAccept: */*\r\nIcy-MetaData: 1\r\n${auth}Connection: close\r\n\r\n`)
    })
    s.on('error', e => head ? done() : fail(/certificate|self.signed|altname/i.test(e.message) ? 'tls_error' : 'connect_failed'))
    s.on('end', done)
    s.on('data', (d: Buffer) => {
      if (!head) {
        buf = Buffer.concat([buf, d])
        const end = buf.indexOf('\r\n\r\n')
        if (end < 0) { if (buf.length > 65536) fail('bad_response'); return }
        const [line, ...rest] = buf.toString('latin1', 0, end).split('\r\n'), m = /^(?:HTTP\/[\d.]+|ICY) (\d{3})/.exec(line!)
        if (!m) return fail('bad_response')
        head = { status: Number(m[1]), headers: Object.fromEntries(rest.map(l => [l.slice(0, l.indexOf(':')).trim().toLowerCase(), l.slice(l.indexOf(':') + 1).trim()])), at: Date.now() }
        clearTimeout(limit)
        limit = setTimeout(done, seconds * 1000)
        d = Buffer.from(buf.subarray(end + 4))
        if (head.status >= 300) return done()
      }
      if (!d.length) return
      first ??= Date.now() - t0
      chunks.push(d); size += d.length
      if (size > 4e6) done()
    })
  })
}
function dechunk(b: Buffer): Buffer {
  const out: Buffer[] = []
  for (let p = 0; ;) { const e = b.indexOf('\r\n', p); if (e < 0) break; const n = parseInt(b.toString('latin1', p, e), 16); if (!n) break; out.push(b.subarray(e + 2, e + 2 + n)); p = e + 4 + n }
  return Buffer.concat(out)
}
function splitIcy(b: Buffer, every: number): { audio: Buffer; title: string | null } {
  const out: Buffer[] = []
  let title: string | null = null
  for (let p = 0; p < b.length;) {
    out.push(b.subarray(p, p + every)); p += every
    if (p >= b.length) break
    const n = b[p]! * 16; p++
    const t = /StreamTitle='(.*?)';/s.exec(b.toString('utf8', p, p + n))?.[1]
    if (t) title = t
    p += n
  }
  return { audio: Buffer.concat(out), title }
}

type Problem = { code: string; severity: 'info' | 'warning' | 'critical' }
export async function inspect(url: string, allowPrivate = false) {
  const redirects: string[] = [], problems: Problem[] = [], bad = (code: string, severity: Problem['severity'] = 'warning') => problems.push({ code, severity })
  let u = new URL(url), a: Answer | null = null, failure: string | null = null
  for (let hop = 0; hop < 6; hop++) {
    try { a = await fetchAudio(u, 8, allowPrivate) } catch (e) { failure = (e as Error).message; break }
    let next: string | undefined = a.status >= 300 && a.status < 400 ? a.headers.location : undefined
    const start = a.body.toString('latin1', 0, 4096)
    if (a.status === 200 && !next && (/mpegurl|scpls/i.test(a.headers['content-type'] ?? '') || /^\s*(#EXTM3U|\[playlist\])/i.test(start))) {
      if (start.includes('#EXT-X-')) { bad('hls_playlist', 'info'); break }
      next = /^(?:File\d+=)?(https?:\/\/\S+)/im.exec(start)?.[1]
      if (next) bad('playlist_link', 'info')
    }
    if (!next) break
    u = new URL(next, u)
    if (!/^https?:$/.test(u.protocol)) { failure = 'bad_redirect'; break }
    redirects.push(u.href)
    a = null
  }
  const h = a?.headers ?? {}, icy = Object.fromEntries(Object.entries(h).filter(([k]) => /^(icy|ice)-/.test(k)))
  const r = {
    ok: false, finalUrl: u.href.replace(/\/\/[^@/]*@/, '//'), redirects, https: u.protocol === 'https:', httpStatus: a?.status ?? null, server: h.server ?? null, codec: null as string | null, bitrateKbps: null as number | null, measuredBitrateKbps: null as number | null, sampleRate: null as number | null, channels: null as number | null,
    dnsMs: a?.dnsMs ?? null, connectMs: a?.connectMs ?? null, firstAudioMs: a?.firstMs ?? null, lufs: null as number | null, peakDb: null as number | null, silent: false, icy, title: null as string | null, compatibility: [] as { platform: string; ok: boolean; note: string | null }[], problems,
  }
  if (!r.https) bad('no_https')
  if (failure) { bad(failure, 'critical'); return r }
  if (!a || a.status !== 200) { bad('http_error', 'critical'); return r }
  const every = Number(h['icy-metaint']), { audio, title } = every > 0 ? splitIcy(a.body, every) : { audio: a.body, title: null }
  r.title = title
  if (!every && !/ogg/.test(h['content-type'] ?? '')) bad('no_metadata', 'info')
  if (audio.length < 4000) { bad('no_audio', 'critical'); return r }
  const dir = await mkdtemp(join(tmpdir(), 'inspect-')), file = join(dir, 'audio')
  try {
    await writeFile(file, audio)
    // The bytes are analysed from a file; ffmpeg itself may not open anything else.
    const safe = ['-protocol_whitelist', 'file']
    const probe = await execText('ffprobe', ['-v', 'error', ...safe, '-show_entries', 'stream=codec_type,codec_name,profile,sample_rate,channels,bit_rate', '-of', 'json', file])
    const s = (() => { try { return JSON.parse(probe.out).streams?.find((x: any) => x.codec_type === 'audio') } catch { return null } })()
    if (!s) { bad('unknown_format', 'critical'); return r }
    r.codec = s.codec_name === 'aac' ? /HE-AACv2/.test(s.profile) ? 'he-aac-v2' : /HE-AAC/.test(s.profile) ? 'he-aac' : 'aac' : s.codec_name
    r.sampleRate = Number(s.sample_rate) || null; r.channels = s.channels ?? null
    r.bitrateKbps = Number(/^\d+/.exec(h['icy-br'] ?? '')?.[0]) || Number(/bitrate=(\d+)/.exec(h['ice-audio-info'] ?? '')?.[1]) || null
    const lv = await execText('ffmpeg', ['-hide_banner', '-nostats', ...safe, '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'])
    const sum = lv.text.slice(lv.text.lastIndexOf('Summary:')), f = (x: RegExp) => { const v = Number(x.exec(sum)?.[1]); return Number.isFinite(v) ? v : null }
    r.lufs = f(/I:\s+(-?[\d.]+) LUFS/); r.peakDb = f(/Peak:\s+(-?[\d.]+) dBFS/)
    const len = /time=(\d+):(\d+):([\d.]+)/g, times = [...lv.text.matchAll(len)].at(-1)
    const dur = times ? Number(times[1]) * 3600 + Number(times[2]) * 60 + Number(times[3]) : 0
    if (dur > 1) r.measuredBitrateKbps = Math.round(audio.length * 8 / dur / 1000)
    r.silent = r.lufs === null || r.lufs <= -60
    r.ok = true
    if (r.silent) bad('silence', 'critical'); else { if (r.lufs! < -26) bad('too_quiet'); if (r.lufs! > -9) bad('too_loud') }
    if (r.peakDb !== null && r.peakDb > 0) bad('clipping')
    if (r.bitrateKbps && r.measuredBitrateKbps && Math.abs(r.bitrateKbps - r.measuredBitrateKbps) / r.measuredBitrateKbps > 0.25) bad('bitrate_mismatch')
    if (r.channels === 1) bad('mono', 'info')
    if (redirects.length > 2) bad('many_redirects', 'info')
    if (a.firstMs! > 3000) bad('slow_start')
    const c = r.codec!, p = (platform: string, good: boolean, note: string | null = null) => r.compatibility.push({ platform, ok: good, note: good ? null : note })
    const web = r.https ? null : 'no_https', ogg = ['opus', 'vorbis', 'flac'].includes(c)
    p('chrome', r.https, web); p('firefox', r.https, web); p('safari', r.https && !ogg, web ?? 'codec'); p('ios', r.https && !ogg, web ?? 'codec'); p('android', r.https, web); p('alexa', r.https && ['mp3', 'aac', 'he-aac', 'he-aac-v2'].includes(c), web ?? 'codec'); p('sonos', ['mp3', 'aac', 'he-aac', 'he-aac-v2'].includes(c), 'codec'); p('hardware_radios', c === 'mp3', 'codec')
    return r
  } finally { await rm(dir, { recursive: true, force: true }) }
}

const KINDS: [RegExp, string][] = [[/mpeg|mp3/i, 'mp3'], [/aacp/i, 'he-aac'], [/aac|mp4/i, 'aac'], [/opus/i, 'opus'], [/flac/i, 'flac'], [/ogg/i, 'vorbis']]
/** Does somebody's stream answer, in which format and with what title? Nothing is kept from the sound. */
export async function glance(url: string, allowPrivate = false) {
  const r = { ok: false, error: null as string | null, httpStatus: null as number | null, finalUrl: url, movedTo: null as string | null, server: null as string | null, name: null as string | null, codec: null as string | null, bitrateKbps: null as number | null, title: null as string | null, firstAudioMs: null as number | null }
  try {
    let u = new URL(url), permanent = true
    for (let hop = 0; hop < 6; hop++) {
      const a = await fetchAudio(u, 2, allowPrivate), h = a.headers, start = a.body.toString('latin1', 0, 4096)
      let next: string | undefined = a.status >= 300 && a.status < 400 ? h.location : undefined
      if (next) permanent &&= a.status === 301 || a.status === 308
      else if (a.status === 200 && /^\s*(#EXTM3U|\[playlist\])/i.test(start)) {
        if (start.includes('#EXT-X-')) return { ...r, ok: true, httpStatus: 200, finalUrl: u.href, codec: 'hls', firstAudioMs: a.firstMs }
        permanent = false; next = /^(?:File\d+=)?(https?:\/\/\S+)/im.exec(start)?.[1]
      }
      if (next) { u = new URL(next, u); if (!/^https?:$/.test(u.protocol)) throw new Error('bad_redirect'); continue }
      const every = Number(h['icy-metaint']), { audio, title } = every > 0 ? splitIcy(a.body, every) : { audio: a.body, title: null }, type = h['content-type'] ?? ''
      Object.assign(r, { httpStatus: a.status, finalUrl: u.href.replace(/\/\/[^@/]*@/, '//'), movedTo: hop && permanent ? u.href : null, server: h.server ?? null, name: h['icy-name'] || h['ice-name'] || null, title, firstAudioMs: a.firstMs, codec: type.includes('ogg') && start.includes('OpusHead') ? 'opus' : KINDS.find(([x]) => x.test(type))?.[1] ?? null, bitrateKbps: Number(/^\d+/.exec(h['icy-br'] ?? '')?.[0]) || Number(/bitrate=(\d+)/.exec(h['ice-audio-info'] ?? '')?.[1]) || null })
      r.error = a.status !== 200 ? 'http_error' : /text\/html/.test(type) ? 'not_audio' : audio.length < 2000 ? 'no_audio' : null
      r.ok = r.error === null
      return r
    }
    throw new Error('many_redirects')
  } catch (e) { r.error = (e as Error).message.slice(0, 100); return r }
}
