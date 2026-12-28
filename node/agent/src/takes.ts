import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import type { DesiredState } from '../../../api/src/compile.ts'
import { durationOf } from './archive.ts'
import { execText, Service } from './service.ts'
import { capLog, DATA, log, readJson, writeAtomic } from './util.ts'

/** Entries of presenters, recorded from their own mount: exactly what they send, one file for each connection. */
type Take = NonNullable<DesiredState['stations'][0]['takes']>[0] & { stationId: string }
const ROOT = `${DATA}/takes`, OUT = `${ROOT}/out`
/** Kinds of sound that go into a usual file without another encoding. */
const FILE: Record<string, { ext: string; args: string[] }> = { mp3: { ext: 'mp3', args: ['-f', 'mp3'] }, aac: { ext: 'm4a', args: ['-movflags', '+faststart', '-f', 'ipod'] }, opus: { ext: 'ogg', args: ['-f', 'ogg'] }, vorbis: { ext: 'ogg', args: ['-f', 'ogg'] }, flac: { ext: 'flac', args: ['-f', 'flac'] } }

class Taker {
  t: Take; svc: Service; busy = false
  constructor(t: Take) {
    this.t = t
    const dir = this.dir
    mkdirSync(dir, { recursive: true })
    this.svc = new Service({ name: `take:${t.sourceId}`, kind: 'recorder', id: `take:${t.sourceId}`, pidFile: `${dir}/recorder.pid.json`, logFile: `${dir}/recorder.log`, command: () => ['ffmpeg', ['-hide_banner', '-nostats', '-v', 'warning', '-user_agent', 'ORCA-Recorder/1.0', '-rw_timeout', '15000000', '-i', `http://${encodeURIComponent(this.t.username)}:${encodeURIComponent(this.t.password)}@127.0.0.1:${this.t.port}${encodeURI(this.t.mountName)}`,
      // Nobody talks for twelve hours, but a forgotten studio must not make one endless file.
      '-map', '0:a:0', '-c', 'copy', '-f', 'segment', '-segment_time', '43200', '-segment_format', 'matroska', '-reset_timestamps', '1', '-strftime', '1', `${dir}/%s.mka`]] })
  }
  get dir() { return `${ROOT}/${this.t.sourceId}` }
}
const takers = new Map<string, Taker>()

export async function applyTakes(want: Take[]): Promise<void> {
  for (const [id, k] of takers) if (!want.some(t => t.sourceId === id)) { k.svc.wanted = false; await k.svc.stop(); await finish(k, true); takers.delete(id); rmSync(k.dir, { recursive: true, force: true }) }
  for (const t of want) {
    const k = takers.get(t.sourceId)
    if (!k) { takers.set(t.sourceId, new Taker(t)); continue }
    const changed = JSON.stringify(k.t) !== JSON.stringify(t); k.t = t
    if (changed && k.svc.running) { await k.svc.stop(); k.svc.failedAt = [] }
  }
}
export function tendTakes(online: (instanceId: string, mount: string) => boolean, diskFull: boolean): void {
  for (const k of takers.values()) {
    const on = online(k.t.instanceId, k.t.mountName) && !diskFull
    if (k.svc.wanted !== on) { k.svc.wanted = on; k.svc.failedAt = []; k.svc.nextTry = 0; if (on && !k.svc.running) k.svc.pid = 0; if (diskFull && k.svc.running) void k.svc.stop() }
    k.svc.tend(); capLog(`${k.dir}/recorder.log`, 1e6)
    if (!k.busy) { k.busy = true; void finish(k, !k.svc.running).catch(e => log(`Recording of a presenter: ${(e as Error).message}`)).finally(() => { k.busy = false }) }
  }
}
/** A finished recording becomes a file that every player knows, and waits for the API. */
async function finish(k: Taker, all: boolean): Promise<void> {
  const files = readdirSync(k.dir).filter(f => /^\d+\.mka$/.test(f)).sort((a, b) => parseInt(a) - parseInt(b))
  if (!all) files.pop()
  for (const f of files) {
    const file = `${k.dir}/${f}`, st = statSync(file), seconds = st.size > 500 ? await durationOf(file) : 0
    // A connection of a second or two is an attempt, not an entry.
    if (seconds < 3) { rmSync(file, { force: true }); continue }
    const id = randomUUID(), codec = /Audio: (\w+)/.exec((await execText('ffmpeg', ['-hide_banner', '-nostdin', '-i', file], 20_000)).text)?.[1] ?? '', to = FILE[codec]
    mkdirSync(OUT, { recursive: true })
    let ext = 'mka', body = file
    if (to) {
      const r = await execText('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-y', '-i', file, '-map', '0:a:0', '-c', 'copy', '-map_metadata', '-1', ...to.args, `${file}.tmp`], 1800_000)
      if (r.code === 0) { ext = to.ext; body = `${file}.tmp` } else { log(`Recording of a presenter: ${r.text.slice(0, 300)}`); rmSync(`${file}.tmp`, { force: true }) }
    }
    renameSync(body, `${OUT}/${id}.${ext}`)
    writeAtomic(`${OUT}/${id}.json`, JSON.stringify({ stationId: k.t.stationId, sourceId: k.t.sourceId, from: new Date(st.mtimeMs - seconds * 1000).toISOString(), to: new Date(st.mtimeMs).toISOString(), ext }))
    rmSync(file, { force: true })
  }
}
let sending = false, retryAt = 0, wait = 10_000
/** Recordings wait on this server until the API has them, also over a restart. */
export async function sendTakes(upload: (id: string, file: string, query: Record<string, string>) => Promise<void>): Promise<void> {
  if (sending || Date.now() < retryAt || !existsSync(OUT)) return
  sending = true
  try {
    for (const f of readdirSync(OUT).filter(f => f.endsWith('.json'))) {
      const id = f.slice(0, -5), m = readJson<{ stationId: string; sourceId: string; from: string; to: string; ext: string } | null>(`${OUT}/${f}`, null), file = m && `${OUT}/${id}.${m.ext}`
      if (file && existsSync(file)) await upload(id, file, { ...m!, kind: 'take' })
      if (file) rmSync(file, { force: true })
      rmSync(`${OUT}/${f}`, { force: true })
    }
    wait = 10_000
  } catch (e) { retryAt = Date.now() + wait; wait = Math.min(600_000, wait * 2); log(`Recording of a presenter: ${(e as Error).message}`) } finally { sending = false }
}
