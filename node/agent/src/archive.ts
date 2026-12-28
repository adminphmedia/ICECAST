import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, normalize } from 'node:path'
import type { ArchiveStorage, RecorderTarget, SegmentReport } from '../../../api/src/monitoring.ts'
import * as remote from './remote.ts'
import { locking } from './s3.ts'
import { execText, Service } from './service.ts'
import { capLog, DATA, log } from './util.ts'

export const ARCHIVE = `${DATA}/archive`
const CODECS: Record<string, string> = { mp3: 'libmp3lame', aac: 'aac', 'he-aac': 'aac', 'he-aac-v2': 'aac', opus: 'libopus', vorbis: 'libvorbis', flac: 'flac' }
type Target = RecorderTarget & { stationId: string }

/** One continuous recording. ffmpeg runs on its own, so neither the agent nor the broadcast depends on it, nor the other way round. */
class Recorder {
  t: Target; svc: Service; lastSegmentAt: string | null = null; busy = false
  constructor(t: Target) {
    this.t = t
    const dir = this.dir
    mkdirSync(dir, { recursive: true })
    this.svc = new Service({ name: `recorder:${t.stationId}:${t.point}`, kind: 'recorder', id: `${t.stationId}:${t.point}`, pidFile: `${dir}/recorder.pid.json`, logFile: `${dir}/recorder.log`, command: () => {
      const x = this.t, auth = x.username ? `${encodeURIComponent(x.username)}:${encodeURIComponent(x.password ?? '')}@` : '', e = x.encode
      return ['ffmpeg', ['-hide_banner', '-nostats', '-v', 'warning', '-user_agent', 'ORCA-Recorder/1.0', '-rw_timeout', '15000000', '-i', `http://${auth}127.0.0.1:${x.port}${encodeURI(x.mountName)}`, '-map', '0:a:0',
        ...(e ? ['-c:a', CODECS[e.codec]!, '-ar', String(e.sampleRate), '-ac', String(e.channels), ...(e.bitrateKbps ? ['-b:a', `${e.bitrateKbps}k`] : [])] : ['-c', 'copy']),
        '-f', 'segment', '-segment_time', String(x.segmentSeconds), '-segment_atclocktime', '1', '-segment_format', 'matroska', '-segment_format_options', 'cluster_time_limit=200',   // a cut can start at any fifth of a second
        '-reset_timestamps', '1', '-strftime', '1', `${dir}/%s.mka`]]
    } })
  }
  get dir() { return `${ARCHIVE}/incoming/${this.t.stationId}-${this.t.point}` }
}

const recorders = new Map<string, Recorder>()
export const recorderReports = (stationId: string) => [...recorders.values()].filter(r => r.t.stationId === stationId).map(r => ({ point: r.t.point, running: r.svc.running, lastSegmentAt: r.lastSegmentAt }))
export const recorderServices = () => [...recorders.values()].map(r => r.svc)
export const recordingOn = (instanceId: string, mount: string) => [...recorders.values()].filter(r => r.t.instanceId === instanceId && r.t.mountName === mount && r.svc.running).length
let storage: ArchiveStorage | null = null

export async function applyRecorders(want: Target[], s: ArchiveStorage | null): Promise<void> {
  storage = s
  for (const [k, r] of recorders) if (!want.some(t => `${t.stationId}:${t.point}` === k)) { r.svc.wanted = false; await r.svc.stop(); await collect(r, true); recorders.delete(k); rmSync(r.dir, { recursive: true, force: true }) }
  for (const t of want) {
    const k = `${t.stationId}:${t.point}`, r = recorders.get(k)
    if (!r) { recorders.set(k, new Recorder(t)); continue }
    const { storage: a, ...x } = r.t, { storage: b, ...y } = t, changed = JSON.stringify(x) !== JSON.stringify(y)
    r.t = t
    if (changed && r.svc.running) { await r.svc.stop(); r.svc.failedAt = [] }
  }
}
/** Called every few seconds. A recorder runs only while its mount exists and the disk has room. */
export function tendRecorders(online: (instanceId: string, mount: string) => boolean, diskFull: boolean): void {
  for (const r of recorders.values()) {
    const on = online(r.t.instanceId, r.t.mountName) && !diskFull
    if (r.svc.wanted !== on) { r.svc.wanted = on; r.svc.failedAt = []; r.svc.nextTry = 0; if (on && !r.svc.running) r.svc.pid = 0; if (diskFull && r.svc.running) void r.svc.stop() }
    r.svc.tend()
    capLog(`${r.dir}/recorder.log`, 1e6)
    if (!r.busy) { r.busy = true; void collect(r, !r.svc.running).catch(e => log(`Archive: ${(e as Error).message}`)).finally(() => { r.busy = false }) }
  }
}

let done: (s: SegmentReport) => void = () => {}
export const onSegment = (f: typeof done) => { done = f }
/** ffmpeg writes the length only when a file ends properly, so it is measured from the content. */
export async function durationOf(file: string): Promise<number> {
  const r = await execText('ffmpeg', ['-hide_banner', '-nostdin', '-i', file, '-map', '0:a:0', '-c', 'copy', '-f', 'null', '-'], 60_000), t = [...r.text.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1)
  return t ? Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]) : 0
}
const hashOf = (file: string) => new Promise<string>((res, rej) => { const h = createHash('sha256'); createReadStream(file).on('data', d => h.update(d)).on('error', rej).on('end', () => res(h.digest('hex'))) })

async function collect(r: Recorder, all: boolean): Promise<void> {
  const files = readdirSync(r.dir).filter(f => /^\d+\.mka$/.test(f)).sort((a, b) => parseInt(a) - parseInt(b))
  if (!all) files.pop()   // still being written
  for (const f of files) {
    const file = `${r.dir}/${f}`, st = statSync(file), seconds = st.size > 500 ? await durationOf(file) : 0
    if (seconds < 0.5) { rmSync(file, { force: true }); continue }
    // The end is exact. The first file after a connection also holds the few seconds the server sends in advance.
    const end = st.mtimeMs, start = end - seconds * 1000, path = `${r.t.stationId}/${r.t.point}/${new Date(start).toISOString().slice(0, 10)}/${Math.round(start)}.mka`
    const codec = /Audio: (\w+)/.exec((await execText('ffmpeg', ['-hide_banner', '-nostdin', '-i', file], 20_000)).text)?.[1] ?? null, sha256 = await hashOf(file)
    mkdirSync(dirname(`${ARCHIVE}/${path}`), { recursive: true })
    renameSync(file, `${ARCHIVE}/${path}`)
    r.lastSegmentAt = new Date(end).toISOString()
    const seg: SegmentReport = { id: randomUUID(), stationId: r.t.stationId, point: r.t.point, startedAt: new Date(start).toISOString(), endedAt: r.lastSegmentAt, path, sizeBytes: st.size, sha256, codec, local: true, remote: false }
    done(seg)
    if (r.t.storage !== 'local') queueUpload(seg, r.t.storage === 'remote')
  }
}

// ---- remote storage -----------------------------------------------------------------------------

export type Upload = { seg: SegmentReport; dropLocal: boolean }
let uploads: Upload[] = [], uploading = false, retryAt = 0
export const pendingUploads = () => uploads
export const restoreUploads = (u: Upload[]) => { uploads = u }
function queueUpload(seg: SegmentReport, dropLocal: boolean): void { uploads.push({ seg, dropLocal }) }
export let storageError: string | null = null, remoteSpace: { totalBytes: number; freeBytes: number } | null = null
let spaceAt = 0, wait = 60_000
export async function tendUploads(): Promise<void> {
  if (uploading || !storage || Date.now() < retryAt || (!uploads.length && Date.now() - spaceAt < 300_000)) return
  uploading = true
  try {
    // Also finds out about a missing disk when there is nothing to copy.
    if (Date.now() - spaceAt > 300_000) { remoteSpace = await remote.space(storage); spaceAt = Date.now() }
    for (let u = uploads[0]; u; u = uploads[0]) {
      const file = `${ARCHIVE}/${u.seg.path}`
      if (existsSync(file)) {
        await remote.put(storage, u.seg.path, file, u.seg.sha256)
        if (u.dropLocal) rmSync(file, { force: true })
        done({ ...u.seg, local: !u.dropLocal, remote: true })
      }
      uploads.shift()
    }
    storageError = null; wait = 60_000
    // The recordings wait on the local disk and go on in the same order once the storage answers again.
  } catch (e) { storageError = (e as Error).message; remoteSpace = null; spaceAt = 0; retryAt = Date.now() + wait; wait = Math.min(600_000, wait * 2); log(`Archive storage: ${storageError}`) } finally { uploading = false }
}
export async function testStorage(s: ArchiveStorage): Promise<{ totalBytes: number; freeBytes: number } | { lock: boolean } | null> {
  const file = `${DATA}/agent/storage-test`, sha256 = createHash('sha256').update('ORCA STREAM').digest('hex')
  writeFileSync(file, 'ORCA STREAM')
  // The test object must stay deletable.
  const t = s.type === 's3' ? { ...s, lockDays: null } : s
  if (t.type === 'nas') await remote.prepareNas()
  await remote.put(t, 'orca-test.txt', file, sha256)
  if (t.type === 's3') { const r = await fetch(remote.source(t, 'orca-test.txt'), { signal: AbortSignal.timeout(15_000) }); if (await r.text() !== 'ORCA STREAM') throw new Error(`Reading back failed (${r.status})`) }
  await remote.del(t, 'orca-test.txt')
  retryAt = 0; spaceAt = 0
  if (s.type === 's3') { const lock = await locking(s).catch(() => null); if (s.lockDays && lock === false) throw new Error('The bucket has no Object Lock, so it cannot keep recordings unchangeable. Object Lock is switched on when a bucket is made'); return lock === null ? null : { lock } }
  return remote.space(t)
}

/** The list of a day lies next to the recordings, on the disk and on the storage, so the archive can be checked without this program. */
export async function keepSeal(a: { stationId: string; name: string; manifest: string; token: string | null }): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(a.stationId) || !/^\d{6}-[\d-]{10}$/.test(a.name)) throw new Error('Bad name')
  for (const [ext, body] of [['json', Buffer.from(a.manifest)], ['tsr', a.token ? Buffer.from(a.token, 'base64') : null]] as const) {
    if (!body) continue
    const path = `${a.stationId}/seals/${a.name}.${ext}`, file = `${ARCHIVE}/${path}`
    mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body)
    if (storage) await remote.put(storage, path, file, createHash('sha256').update(body).digest('hex'))
  }
}

// ---- reading and deleting --------------------------------------------------------------------------

const safe = (path: string) => { if (normalize(path) !== path || path.startsWith('..') || !/^[0-9a-f-]{36}\/(input|output)\/[\d-]{10}\/\d+\.mka$/.test(path)) throw new Error('Bad path'); return path }
export async function remove(files: { path: string; local: boolean; remote: boolean }[]): Promise<string[]> {
  const gone: string[] = []
  for (const f of files) {
    // Without the storage the file stays listed and is deleted later.
    try { if (f.remote) { if (!storage) throw new Error('The storage is not set'); await remote.del(storage, safe(f.path)) } rmSync(`${ARCHIVE}/${safe(f.path)}`, { force: true }); gone.push(f.path) } catch (e) { log(`Archive: cannot delete ${f.path}: ${(e as Error).message}`) }
  }
  return gone
}
export async function verify(files: { path: string; sha256: string; local: boolean }[]): Promise<string[]> {
  const bad: string[] = []
  for (const f of files) {
    const p = `${ARCHIVE}/${safe(f.path)}`
    if (f.local) { if (!existsSync(p) || await hashOf(p) !== f.sha256) bad.push(f.path); continue }
    if (!storage) throw new Error('The storage is not set')
    // A storage that does not answer says nothing about the file.
    if (storage.type === 'nas') await remote.space(storage)
    const h = await remote.hash(storage, f.path).catch(() => '')
    if (h !== null && h !== f.sha256) bad.push(f.path)
  }
  return bad
}
const EXT: Record<string, string> = { mp3: 'mp3', aac: 'm4a', opus: 'ogg', vorbis: 'ogg', flac: 'flac' }
const OUT: Record<string, string[]> = { mp3: ['-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3'], aac: ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-f', 'ipod'], wav: ['-c:a', 'pcm_s16le', '-f', 'wav'], flac: ['-c:a', 'flac', '-f', 'flac'] }
/** Cuts a period out of the recorded files. "original" copies the audio without another encoding. */
export async function extract(a: { segments: { path: string; startedAt: string; endedAt: string; codec: string | null }[]; from: string; to: string; format: string }): Promise<{ file: string; ext: string }> {
  const id = randomUUID(), base = `${DATA}/agent/clips/${id}`, from = Date.parse(a.from), to = Date.parse(a.to), list = ['ffconcat version 1.0']
  mkdirSync(dirname(base), { recursive: true })
  let covered = from
  for (const s of a.segments) {
    const start = Date.parse(s.startedAt), end = Date.parse(s.endedAt), p = `${ARCHIVE}/${safe(s.path)}`, lo = Math.max(covered, start), hi = Math.min(to, end)
    if (hi - lo < 50) continue
    if (!existsSync(p) && !storage) throw new Error('A recorded file is missing')
    if (!existsSync(p) && storage!.type === 'nas') await remote.space(storage!)   // fails quickly when the NAS is away
    list.push(`file '${existsSync(p) ? `file:${p}` : remote.source(storage!, s.path)}'`, `inpoint ${((lo - start) / 1000).toFixed(3)}`, `outpoint ${((hi - start) / 1000).toFixed(3)}`)
    covered = hi
  }
  if (list.length === 1) throw new Error('Nothing was recorded in this period')
  writeFileSync(`${base}.txt`, list.join('\n') + '\n', { mode: 0o600 })
  const same = new Set(a.segments.map(s => s.codec)).size === 1, format = a.format === 'original' && !same ? 'mp3' : a.format, picture = format === 'png'
  const ext = picture ? 'png' : format === 'original' ? EXT[a.segments[0]!.codec ?? ''] ?? 'mka' : format === 'aac' ? 'm4a' : format
  const out = picture ? ['-lavfi', 'showspectrumpic=s=1600x480:legend=1:scale=log:fscale=log:color=viridis', '-frames:v', '1', '-f', 'image2'] : format === 'original' ? ['-c', 'copy', ...(ext === 'm4a' ? ['-movflags', '+faststart', '-f', 'ipod'] : ext === 'ogg' ? ['-f', 'ogg'] : [])] : OUT[format]!
  try {
    const r = await execText('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-y', '-protocol_whitelist', 'file,http,https,tcp,tls,crypto', '-safe', '0', '-f', 'concat', '-i', `${base}.txt`, ...(picture ? [] : ['-map', '0:a:0', '-map_metadata', '-1']), ...out, `${base}.${ext}`], 3600_000)
    if (r.code !== 0) { rmSync(`${base}.${ext}`, { force: true }); throw new Error(r.text.split('\n').filter(Boolean).at(-1)?.replace(/https?:\S+/g, '…').slice(0, 300) ?? 'ffmpeg failed') }
  } finally { rmSync(`${base}.txt`, { force: true }) }
  return { file: `${base}.${ext}`, ext }
}
