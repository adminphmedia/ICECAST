import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { closeSync, cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Worker } from 'node:worker_threads'
import { loadGeo, setGates, startGate } from './gate.ts'
import type { DesiredState } from '../../../api/src/compile.ts'
import type { InstanceReport, LinkReport, SourceQuality, StationReport } from '../../../api/src/live.ts'
import type { LevelFrame, MonitorReport, ProbeReport } from '../../../api/src/monitoring.ts'
import type { SyncBody } from '../../../api/src/routes/agent.ts'
import { engineCommand } from './engine.ts'
import { compare, decode, ffmpeg, printOf, sound } from './fingerprint.ts'
import { beforeAfter, findStreams } from './sound.ts'
import { hostStat } from './host.ts'
import { Icecast } from './icecast.ts'
import { glance, inspect } from './inspect.ts'
import { applyRecorders, durationOf, extract, keepSeal, onSegment, pendingUploads, recorderReports, recorderServices, recordingOn, remoteSpace, remove, restoreUploads, storageError, tendRecorders, tendUploads, testStorage, type Upload, verify } from './archive.ts'
import type { FromWorker, ToWorker, WorkerTarget } from './monitor.ts'
import { cutSpot, forgetSpots, hlsAgain, hlsFeed, MarkReader } from './breaks.ts'
import { segue, type Side } from './segue.ts'
import { Dj, type Item } from './dj.ts'
import { hlsClean, hlsEnded, hlsRequest, hlsStat } from './hls.ts'
import { Quality } from './quality.ts'
import type { JoinStatus } from './join.ts'
import { Tracker } from './rules.ts'
import { execText, Service } from './service.ts'
import { applyTakes, sendTakes, tendTakes } from './takes.ts'
import { analyse, checkScript } from './analyse.ts'
import { capLog, DATA, log, readJson, readText, sleep, Tail, writeAtomic } from './util.ts'

const VERSION = '3.0.0'
const API = (process.env.ORCA_API_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '') + '/api/v1'
const STATE = `${DATA}/agent/state.json`, QUEUE = `${DATA}/agent/queue.json`, TOKEN = `${DATA}/agent/token`
mkdirSync(`${DATA}/agent`, { recursive: true }); mkdirSync(`${DATA}/cache`, { recursive: true }); mkdirSync(`${DATA}/web/files`, { recursive: true })
cpSync('/usr/share/icecast2/web', `${DATA}/web`, { recursive: true })

type Inst = { d: DesiredState['instances'][0]; svc: Service; ice: Icecast; report: InstanceReport | null; access: Tail; accessState: string; known: Map<string, string | null>; bytes: Map<string, number>; failures: number }
type Stn = { d: DesiredState['stations'][0]; svc: Service; events: Tail; status: { sources: Record<string, { up: boolean; held: boolean; drops?: number; l?: number; r?: number; peak?: number; poor?: boolean }>; outputs: Record<string, string>; queues?: Record<string, number>; mode?: string } | null; dj: Dj | null; sent: Item[]; allowed: string; onAir: string; upOutputs: Set<string>; since: Map<string, string>; forced: string; tracker: Tracker; quality: Map<string, Quality>; judged: Record<string, SourceQuality>; links: Record<string, LinkReport>; content: 'music' | 'speech'; contentSince: number }
type Queue = Pick<SyncBody, 'events' | 'minutes' | 'hosts' | 'sessions' | 'results' | 'levels' | 'segments'> & { clips: { id: string; stationId: string; file: string; seconds: number }[]; uploads: Upload[] }

const instances = new Map<string, Inst>(), stations = new Map<string, Stn>()
let state = readJson<DesiredState | null>(STATE, null), applied = 0, applyError: string | null = null, failedRevision = 0, token = process.env.ORCA_NODE_TOKEN || (readText(TOKEN)?.trim() ?? '')
const queue: Queue & { offsets: Record<string, { inode: number; offset: number }> } = { events: [], minutes: [], hosts: [], sessions: [], results: [], levels: [], segments: [], clips: [], uploads: [], offsets: {}, ...readJson(QUEUE, {}) }
restoreUploads(queue.uploads)
let dirty = false, seq = 0
const event = (kind: string, d: Record<string, unknown> = {}, at = Date.now() / 1000) => { seq = Math.max(seq + 1, Date.now() * 1000); queue.events.push({ ...d, seq, at, kind }); dirty = true }
const saveQueue = () => {
  // About a week without the API; the oldest statistics go first.
  queue.uploads = pendingUploads()
  for (const k of ['events', 'minutes', 'hosts', 'sessions', 'levels', 'segments'] as const) if (queue[k].length > 200_000) (queue[k] as unknown[]).splice(0, queue[k].length - 200_000)
  for (const i of instances.values()) queue.offsets[`i:${i.d.id}`] = i.access.saved
  for (const s of stations.values()) queue.offsets[`s:${s.d.id}`] = s.events.saved
  writeAtomic(QUEUE, JSON.stringify(queue)); dirty = false
}

// ---- Icecast ------------------------------------------------------------------------------

const instDir = (id: string) => `${DATA}/instances/${id}`, stnDir = (id: string) => `${DATA}/stations/${id}`
const listFiles = (dir: string, base = ''): string[] => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? listFiles(join(dir, e.name), `${base}${e.name}/`) : [base + e.name]) : []

function writeInstance(d: DesiredState['instances'][0]): boolean {
  const dir = instDir(d.id)
  let changed = false
  mkdirSync(`${dir}/log`, { recursive: true }); mkdirSync(`${dir}/recordings`, { recursive: true })
  for (const [f, text] of Object.entries(d.files)) if (readText(`${dir}/${f}`) !== text) { writeAtomic(`${dir}/${f}`, text); changed = true }
  for (const f of listFiles(`${dir}/auth`, 'auth/')) if (!(f in d.files)) rmSync(`${dir}/${f}`)
  for (const f of ['allow-ip', 'deny-ip', 'tls.crt', 'tls.key']) if (!(f in d.files) && existsSync(`${dir}/${f}`)) { rmSync(`${dir}/${f}`); changed = true }
  return changed
}
function makeInstance(d: DesiredState['instances'][0]): Inst {
  const dir = instDir(d.id)
  const inst: Inst = {
    d, ice: new Icecast({ id: d.id, port: d.port, adminUser: d.adminUser, adminPassword: d.adminPassword }), report: null, access: new Tail(`${dir}/log/access.log`, queue.offsets[`i:${d.id}`]), accessState: '', known: new Map(), bytes: new Map(), failures: 0,
    svc: new Service({ name: `icecast:${d.name}`, kind: 'icecast', id: d.id, pidFile: `${dir}/icecast.pid.json`, logFile: `${dir}/log/output.log`, command: () => [inst.d.engine === 'icecast-kh' ? '/opt/icecast-kh/bin/icecast' : 'icecast2', ['-c', `${dir}/icecast.xml`]] }),
  }
  inst.svc.onRestart = () => event('service-restart', { instanceId: d.id, service: inst.svc.name })
  return inst
}
async function answers(ice: Icecast, ms: number): Promise<string | null> {
  const until = Date.now() + ms
  let last = ''
  while (Date.now() < until) { try { await ice.stats({}); return null } catch (e) { last = (e as Error).message } await sleep(300) }
  return last || 'no answer'
}
const errorTail = (id: string, from: number) => (readText(`${instDir(id)}/log/error.log`) ?? '').slice(from).split('\n').filter(l => /\bEROR\b|parser error/i.test(l) && /CONFIG|config|socket|listen|bind|parser|tls/i.test(l) && !/listener|client/i.test(l)).slice(-3).map(l => l.replace(/^\[.*?\]\s*/, '')).join('; ')

async function applyInstance(d: DesiredState['instances'][0]): Promise<void> {
  let inst = instances.get(d.id)
  if (!inst) { inst = makeInstance(d); instances.set(d.id, inst) }
  const old = inst.d, first = old === d
  try { await checkPorts(d.id, d.files['icecast.xml']!) } catch (e) { if (!first) throw new Error(`${d.name}: ${(e as Error).message}`) }
  const changed = writeInstance(d)
  const target = { id: d.id, port: d.port, adminUser: d.adminUser, adminPassword: d.adminPassword }
  inst.d = d; inst.svc.name = `icecast:${d.name}`; inst.ice.t = target
  if (!inst.svc.running) { inst.svc.start(); event('server-start', { instanceId: d.id }) }
  else if (!first && old.engine !== d.engine) { await inst.svc.stop(); inst.svc.start(); event('service-restart', { instanceId: d.id, service: inst.svc.name }) }
  else if (changed) inst.svc.signal('SIGHUP')
  else return
  const size = existsSync(`${instDir(d.id)}/log/error.log`) ? statSync(`${instDir(d.id)}/log/error.log`).size : 0
  if (changed) await sleep(700)
  const problem = await answers(inst.ice, first || !changed ? 10_000 : 5000)
  const parse = errorTail(d.id, size)
  if (!problem && !/CONFIG|parser/.test(parse)) { if (changed) event('config-applied', { instanceId: d.id }); return }
  const message = `${d.name}: ${parse || `no answer on port ${d.port} (${problem}). Is the port used by another program?`}`
  log(message)
  if (!first) {
    writeInstance(old); inst.d = old; inst.ice.t = { id: old.id, port: old.port, adminUser: old.adminUser, adminPassword: old.adminPassword }
    inst.svc.signal('SIGHUP')
    await sleep(500)
    if (await answers(inst.ice, 5000)) { await inst.svc.stop(); inst.svc.start() }
  }
  throw new Error(message)
}

// ---- stations -----------------------------------------------------------------------------

async function download(id: string, sha: string, file: string): Promise<void> {
  if (existsSync(file)) return
  const res = await fetch(`${API}/agent/media/${id}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(120_000) })
  if (!res.ok) throw new Error(`Audio file ${id}: ${res.status}`)
  const b = Buffer.from(await res.arrayBuffer())
  if (createHash('sha256').update(b).digest('hex') !== sha) throw new Error(`Audio file ${id} arrived damaged`)
  writeAtomic(file, b, 0o644)
}
async function files(dir: string, want: { id: string; sha256: string; ext: string }[], keepRest = false): Promise<void> {
  mkdirSync(dir, { recursive: true })
  for (const m of want) await download(m.id, m.sha256, `${dir}/${m.id}${m.ext}`)
  if (keepRest) return
  const keep = new Set(want.map(m => m.id + m.ext))
  for (const f of readdirSync(dir)) if (!keep.has(f)) rmSync(`${dir}/${f}`)
}
/** Ports that Icecast would have to open anew. Checked before the change: a failed reload would cost it the ports it already has. */
async function checkPorts(id: string, xml: string): Promise<void> {
  const ports = (x: string) => new Set([...x.matchAll(/<listen-socket(?![^>]*virtual)[\s\S]*?<\/listen-socket>/g)].map(m => Number(/<port>(\d+)/.exec(m[0])?.[1])))
  const have = instances.get(id)?.svc.running ? ports(readText(`${instDir(id)}/icecast.xml`) ?? '') : new Set<number>()
  for (const p of ports(xml)) if (!have.has(p)) await new Promise<void>((resolve, reject) => { const s = createServer(); s.on('error', e => reject(new Error((e as NodeJS.ErrnoException).code === 'EACCES' ? `Port ${p} needs administrator rights, use 1024 or higher` : `Port ${p} is used by another program`))); s.listen(p, () => s.close(() => resolve())) })
}
const problem = (e: { kind: string; at: number }) => { const { kind, at, ...d } = e; event(kind, d, at) }
function makeStation(d: DesiredState['stations'][0]): Stn {
  const dir = stnDir(d.id)
  const s: Stn = { d, dj: null, sent: [], allowed: '', onAir: '', status: null, upOutputs: new Set(), since: new Map(), forced: '', quality: new Map(), judged: {}, links: {}, content: 'music', contentSince: 0, tracker: new Tracker(d.id, d.monitor.rules, problem), events: new Tail(`${dir}/engine.log`, queue.offsets[`s:${d.id}`]), svc: new Service({ name: `engine:${d.id}`, kind: 'engine', id: d.id, pidFile: `${dir}/engine.pid.json`, logFile: `${dir}/engine.log`, command: () => ['liquidsoap', [`${dir}/engine.liq`]] }) }
  s.svc.onRestart = () => { s.status = null; s.sent = []; s.allowed = ''; event('service-restart', { stationId: d.id, service: 'engine' }) }
  return s
}
const socketOf = (s: Stn) => s.svc.socket

/** Manual selections from the newest settings, also while older settings are still being deployed. */
const forced = new Map<string, DesiredState['stations'][0]['forced']>()
async function applyForced(s: Stn): Promise<void> {
  const now = Date.now(), pick = (o: string) => (forced.get(s.d.id) ?? s.d.forced).filter(f => (f.outputId === o || f.outputId === null) && (!f.untilAt || Date.parse(f.untilAt) > now)).at(-1)?.sourceId
    // A choice by hand comes before the programme.
    ?? s.d.plan?.findLast(p => p.sourceId && (!p.outputIds || p.outputIds.includes(o)) && Date.parse(p.from) <= now && Date.parse(p.to) > now)?.sourceId ?? ''
  const want = Object.fromEntries(s.d.outputs.map(o => [o, pick(o)])), key = JSON.stringify(want)
  if (key === s.forced) return
  for (const [o, v] of Object.entries(want)) writeAtomic(`${stnDir(s.d.id)}/forced-${o}`, v)
  if (s.svc.running && s.status) for (const [o, v] of Object.entries(want)) await engineCommand(socketOf(s), `orca.force ${o} ${v || '-'}`)
  s.forced = key
}
/** Presenters whose time has come may broadcast, the others may not. */
async function applyWindows(s: Stn): Promise<void> {
  const now = Date.now(), want = Object.fromEntries(Object.entries(s.d.windows ?? {}).map(([id, w]) => [id, w.some(x => Date.parse(x.from) <= now && Date.parse(x.to) > now)])), key = JSON.stringify(want)
  if (key === s.allowed || !s.status) return
  for (const [id, on] of Object.entries(want)) await engineCommand(socketOf(s), `orca.allow ${id} ${on ? 1 : 0}`)
  s.allowed = key
}
/** Judges the sources every five seconds and tells the engine which of them are too bad to be used. */
async function judge(s: Stn): Promise<void> {
  for (const [id, v] of Object.entries(s.status?.sources ?? {})) {
    const o = s.d.quality?.[id]; if (!o) continue
    const at = s.d.sources[id], m = at && instances.get(at.instanceId)?.report?.mounts.find(m => m.mountName === at.mountName)
    let links: LinkReport | null = null
    if (s.d.joined?.includes(id)) { const j = readJson<JoinStatus | null>(`${stnDir(s.d.id)}/links-${id}.json`, null); if (j && Date.now() - j.at < 10_000) links = { switches: j.switches, lastSwitchAt: j.lastSwitchAt, links: j.links } }
    if (links) s.links[id] = links; else delete s.links[id]
    let q = s.quality.get(id); if (!q) s.quality.set(id, q = new Quality())
    const r = q.update(v, o, m ? { bytesIn: m.bytesIn, declaredKbps: m.bitrateKbps } : undefined, links ? { up: links.links.filter(l => l.up).length, all: links.links.length } : undefined), poor = o.act && r.poor
    s.judged[id] = { ...r, poor }
    // The engine is the one that remembers: after its restart nothing is poor.
    if (v.poor !== undefined && v.poor !== poor) await engineCommand(socketOf(s), `orca.poor ${id} ${poor ? 1 : 0}`)
  }
}
/** Speech and music are processed in different ways when the station wants it. */
async function followContent(s: Stn): Promise<void> {
  const o = s.d.byContent; if (!o || !s.status) { s.content = 'music'; s.contentSince = 0; return }
  const v = pool.flatMap(p => p.monitors).find(m => m.id === s.d.id)?.speech ?? null, now = Date.now()
  const want = v === null ? s.content : s.content === 'music' ? (v > 0.6 ? 'speech' : 'music') : v < 0.35 ? 'music' : 'speech'
  if (want === s.content) s.contentSince = 0
  else { s.contentSince ||= now; if (now - s.contentSince >= o.holdSeconds * 1000) { s.content = want; s.contentSince = 0 } }
  if (s.status.mode && s.status.mode !== s.content) { await engineCommand(socketOf(s), `orca.mode ${s.content}`); s.status.mode = s.content }
}
/** Keeps one song waiting in the engine; the rest of the queue can still be changed. */
async function tendDj(s: Stn): Promise<void> {
  if (!s.dj || !s.status || s.svc.busy) return
  const id = s.dj.d.sourceId, now = Date.now()
  s.dj.fill(now, 6, id => event('voice-missed', { stationId: s.d.id, voiceId: id }))
  await mixVoices(s)
  const push = async (i: Item) => { const before = s.sent.at(-1) ?? s.dj!.now; s.sent = [...s.sent.slice(-9), i]; await engineCommand(socketOf(s), `orca.push ${id} ${s.dj!.uri(i, stnDir(s.d.id), before)}`) }
  const urgent = s.onAir === id ? s.dj.urgent(now) : null
  if (urgent && !s.sent.some(i => i.force && i.playlistId === urgent.playlistId && now - i.playAt < 120e3)) {
    ;(await recall(s)).upcoming.unshift(urgent)
    return
  }
  // A jingle is over before the next song would be ready, so another one waits behind it.
  const waiting = s.status.queues?.[id] ?? 1
  if (waiting < 1 || (waiting < 2 && (s.sent.at(-1)?.seconds ?? 60) < 10)) { const i = s.dj.take(); if (i) { if (s.status.queues) s.status.queues[id] = waiting + 1; await push(i) } }
  // The song before it is cut short once the urgent one waits as the next.
  const next = s.sent.at(-1)
  if (next?.force && s.dj.now?.id !== next.id && now - next.playAt < 60e3) { await engineCommand(socketOf(s), `orca.skip ${id}`) }
}
const mixing = new Set<Stn>()
/** The end of one song, a recorded voice and the beginning of the next one become one piece of sound. */
async function mixVoices(s: Stn): Promise<void> {
  const w = s.dj?.toMix(); if (!w || mixing.has(s)) return
  mixing.add(s)
  const dir = stnDir(s.d.id), v = s.dj!.d.voices?.find(v => v.id === w.item.voice!.id)
  try {
    if (!v || !existsSync(`${dir}/media/${v.fileId}${v.ext}`)) throw new Error('the recording is not on this server')
    mkdirSync(`${dir}/voices`, { recursive: true })
    for (const f of readdirSync(`${dir}/voices`)) if (Date.now() - statSync(`${dir}/voices/${f}`).mtimeMs > 6 * 3600e3) rmSync(`${dir}/voices/${f}`)
    const side = (t: typeof w.before): Side | null => t && (t.cueOut ?? t.seconds) ? { file: `${dir}/media/${t.id}${t.ext}`, cueIn: t.cueIn ?? 0, cueOut: (t.cueOut ?? t.seconds)!, gainDb: t.gainDb } : null
    const file = `${dir}/voices/${w.item.id}-${Date.now().toString(36)}.flac`
    s.dj!.mixed(w.item, w.key, { file, ...await segue(side(w.before), { ...v, file: `${dir}/media/${v.fileId}${v.ext}` }, side(w.after), ['-c:a', 'flac', '-f', 'flac', file]) })
  } catch (e) { s.dj?.drop(w.item.id); event('voice-missed', { stationId: s.d.id, voiceId: w.item.voice!.id, error: (e as Error).message.slice(0, 300) }) } finally { mixing.delete(s) }
}
/** Without what only this program needs. */
const plain = ({ undo: _u, ...i }: Item): Item => i
/** Songs handed over to the engine that have not started yet. */
function pending(s: Stn): Item[] { const i = s.sent.findIndex(x => x.id === s.dj?.now?.id); return i < 0 ? s.sent.filter(x => !s.dj?.history.some(h => h.trackId === x.trackId && h.at >= x.playAt - 60e3)) : s.sent.slice(i + 1) }
/** Takes them back, so that the list can be changed from its very first song. */
async function recall(s: Stn): Promise<Dj> {
  if (!s.dj) throw new Error('The station has no AutoDJ')
  const back = pending(s)
  if (back.length) { await engineCommand(socketOf(s), `orca.flush ${s.dj.d.sourceId}`); s.sent = s.sent.filter(i => !back.includes(i)); s.dj.upcoming.unshift(...back); if (s.status?.queues) s.status.queues[s.dj.d.sourceId] = 0 }
  return s.dj
}
async function applyStation(d: DesiredState['stations'][0]): Promise<void> {
  const dir = stnDir(d.id), file = `${dir}/engine.liq`
  mkdirSync(dir, { recursive: true })
  // The station has just moved here and its music is already waiting.
  const spare = `${DATA}/spare/${d.id}`
  if (existsSync(spare)) { if (!existsSync(`${dir}/media`)) renameSync(spare, `${dir}/media`); else rmSync(spare, { recursive: true, force: true }) }
  let mediaError: Error | null = null
  // A failed download must not hold back the rest of the station.
  try { await files(`${dir}/media`, d.media) } catch (e) { mediaError = e as Error }
  for (const [id, list] of Object.entries(d.playlists)) { const t = list.filter(f => existsSync(f)).join('\n') + '\n'; if (readText(`${dir}/${id}.m3u`) !== t) writeAtomic(`${dir}/${id}.m3u`, t) }
  let s = stations.get(d.id)
  if (!s) { s = makeStation(d); stations.set(d.id, s) }
  s.tracker.rules = d.monitor.rules
  if (!d.dj) s.dj = null; else if (s.dj) s.dj.set(d.dj, d.plan ?? []); else s.dj = new Dj(d.dj, d.plan ?? [], `${dir}/dj.json`)
  const previous = readText(file)
  if (previous !== d.script || !s.svc.running) {
    s.d = d
    await applyForced(s)
    writeAtomic(file, d.script)
    s.svc.wanted = true
    try { await startEngine(s) } catch (e) {
      // The previous engine, if there was one, has not been touched and plays on.
      if (previous !== null && previous !== d.script) writeAtomic(file, previous); else { s.svc.wanted = false; rmSync(file, { force: true }) }
      throw new Error(`Station ${d.name}: ${(e as Error).message}`)
    }
  } else { s.d = d; await applyForced(s) }
  if (mediaError) throw new Error(`Station ${d.name}: ${mediaError.message}`)
}
/** Starts the new engine next to the running one. The old one stops only when the new one is ready to take over. */
async function startEngine(s: Stn): Promise<void> {
  const old = { pid: s.svc.running ? s.svc.pid : 0, socket: s.svc.socket, since: s.svc.since }, log0 = `${stnDir(s.d.id)}/engine.log`, size = existsSync(log0) ? statSync(log0).size : 0
  s.status = null; s.sent = []; s.allowed = ''
  s.svc.busy = true
  try {
    s.svc.start()
    for (let i = 0; i < 300 && s.svc.running && !existsSync(s.svc.socket); i++) await sleep(200)
    if (!s.svc.running || !existsSync(s.svc.socket)) {
      const text = readFileSync(log0).subarray(size).toString()
      if (s.svc.running) await Service.kill(s.svc.pid, s.svc.name)
      s.svc.adopt(old)
      throw new Error(/Error \d+:[\s\S]{0,300}/.exec(text)?.[0].trim() ?? 'the engine did not start')
    }
    if (old.pid) { await sleep(1500); await Service.kill(old.pid, `${s.svc.name} (previous)`) }   // sources need a moment to fill their buffers
  } finally { s.svc.busy = false }
}

// ---- desired state --------------------------------------------------------------------------

let applying: Promise<void> | null = null
async function apply(next: DesiredState): Promise<void> {
  const errors: string[] = [], attempt = async (f: () => Promise<void>) => { try { await f() } catch (e) { errors.push((e as Error).message); log((e as Error).message) } }
  await attempt(() => files(`${DATA}/web/files`, next.webFiles ?? []))
  setGates(next.gates ?? {})
  const spare = `${DATA}/spare`, keep = next.spare ?? []
  if (existsSync(spare)) for (const id of readdirSync(spare)) if (!keep.some(s => s.id === id) && !next.stations.some(s => s.id === id)) rmSync(`${spare}/${id}`, { recursive: true, force: true })
  if (next.geo) await attempt(async () => { const f = `${DATA}/geo-${next.geo!.slice(0, 16)}.mmdb`; await download('geo', next.geo!, f); await loadGeo(f, next.geo!); for (const x of readdirSync(DATA)) if (/^geo-.*\.mmdb$/.test(x) && !f.endsWith(x)) rmSync(`${DATA}/${x}`) })
  hlsClean(new Set(next.stations.flatMap(d => (d.hls ?? []).map(h => h.mountName))))
  // Engines of removed stations stop before their mounts disappear.
  for (const [id, s] of stations) if (!next.stations.some(x => x.id === id)) { s.svc.wanted = false; s.tracker.close(); await s.svc.stop(); stations.delete(id); delete queue.offsets[`s:${id}`]; rmSync(stnDir(id), { recursive: true, force: true }) }
  // Removed servers stop first: a new one may use the same port.
  for (const [id, i] of instances) if (!next.instances.some(x => x.id === id)) { i.svc.wanted = false; await i.svc.stop(); instances.delete(id); delete queue.offsets[`i:${id}`]; rmSync(instDir(id), { recursive: true, force: true }) }
  for (const d of next.instances) await attempt(() => applyInstance(d))
  // Several stations at a time: starting an engine is slow, but starting all at once would starve the ones on air.
  const todo = [...next.stations]
  await Promise.all(Array.from({ length: 3 }, async () => { for (let d = todo.shift(); d; d = todo.shift()) { const x = d; await attempt(() => applyStation(x)) } }))
  await attempt(() => applyTakes(next.stations.flatMap(d => (d.takes ?? []).map(t => ({ ...t, stationId: d.id })))))
  await attempt(() => applyRecorders(next.stations.flatMap(d => d.recorders.map(r => ({ ...r, stationId: d.id }))), next.storage))
  applyMonitors(next)
  // Copies for other servers may take long, so they are not waited for.
  void (async () => { for (const s of keep) await files(`${spare}/${s.id}`, s.media).catch(e => log(`Copy for a standby: ${(e as Error).message}`)) })()
  applied = next.revision
  applyError = errors.length ? errors.join(' | ').slice(0, 1000) : null
  failedRevision = errors.length ? next.revision : 0
  // The cause may pass on its own, such as an interrupted download or a port in use.
  if (failedRevision) setTimeout(() => { if (failedRevision === next.revision) failedRevision = 0 }, 300_000).unref()
  if (!errors.length) { state = next; writeAtomic(STATE, JSON.stringify(next)) }
  log(`Revision ${next.revision} ${errors.length ? 'applied with errors' : 'applied'}`)
}

// ---- listening to the stations -----------------------------------------------------------------

type Pool = { w: Worker; monitors: MonitorReport[]; probes: ProbeReport[]; }
const pool: Pool[] = []
let frames: LevelFrame[] = [], monitored: DesiredState | null = null
function startWorker(i: number): Pool {
  const p: Pool = { w: new Worker(new URL('./monitor.ts', import.meta.url), { execArgv: ['--disable-warning=ExperimentalWarning'] }), monitors: [], probes: [] }
  p.w.on('message', (m: FromWorker) => {
    if (m.type === 'report') { p.monitors = m.monitors; p.probes = m.probes }
    else if (m.type === 'event') problem(m.event)
    else if (m.type === 'minutes') { queue.levels.push(...m.list); dirty = true }
    else if (m.type === 'clip') { queue.clips.push({ id: m.id, stationId: m.stationId, file: m.file, seconds: m.seconds }); dirty = true }
    else if (m.type === 'frames') { frames.push(...m.list); void pushFrames() }
  })
  p.w.on('error', e => log(`Monitor: ${(e as Error).message}`))
  p.w.on('exit', () => { p.monitors = []; p.probes = []; setTimeout(() => { event('problems-reset', { scope: 'monitor' }); pool[i] = startWorker(i); if (monitored) applyMonitors(monitored) }, 2000) })
  return p
}
/** Decoding runs in ffmpeg and measuring in worker threads, so the agent itself stays quick. */
function applyMonitors(d: DesiredState): void {
  monitored = d
  const list: WorkerTarget[] = d.stations.filter(s => s.monitor.mount).map(s => ({ ...s.monitor, stationId: s.id })), want = Math.max(1, Math.min(cpus().length - 1, Math.ceil(list.length / 25)))
  while (pool.length < want) pool.push(startWorker(pool.length))
  pool.forEach((p, i) => {
    const post = (m: ToWorker) => p.w.postMessage(m)
    post({ type: 'targets', list: list.filter((_, n) => n % pool.length === i) })
    post({ type: 'probes', list: d.probes.filter((_, n) => n % pool.length === i), seconds: d.probeSeconds })
  })
}
let pushing = false
async function pushFrames(): Promise<void> {
  if (pushing) return
  pushing = true
  try { while (frames.length) { const list = frames.splice(0); await call('/agent/levels', { method: 'POST', body: JSON.stringify({ frames: list }) }, 3000) } } catch { frames = [] } finally { pushing = false }
}
/** Sends a finished file to the API. */
async function upload(id: string, file: string, query: Record<string, string>): Promise<void> {
  const r = await fetch(`${API}/agent/clips/${id}?${new URLSearchParams(query)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(statSync(file).size), Authorization: `Bearer ${token}` }, body: createReadStream(file) as any, duplex: 'half', signal: AbortSignal.timeout(1800_000) } as RequestInit)
  if (!r.ok) throw new Error(`API answered ${r.status}`)
}
/** Sound that only the API needs, for speech recognition and listening tests. */
async function uploadAudio(id: string, file: string): Promise<void> {
  const r = await fetch(`${API}/agent/audio/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(statSync(file).size), Authorization: `Bearer ${token}` }, body: createReadStream(file) as any, duplex: 'half', signal: AbortSignal.timeout(300_000) } as RequestInit)
  if (!r.ok) throw new Error(`API answered ${r.status}`)
}
async function sendClips(): Promise<void> {
  while (connected && queue.clips.length) {
    const c = queue.clips[0]!
    if (existsSync(c.file)) await upload(c.id, c.file, { stationId: c.stationId, seconds: String(c.seconds), kind: 'incident' })
    rmSync(c.file, { force: true }); rmSync(c.file.replace(/mp3$/, 'raw'), { force: true })
    queue.clips.shift(); dirty = true
  }
}
onSegment(s => { queue.segments.push(s); dirty = true })

// ---- measuring ------------------------------------------------------------------------------

type Minute = Queue['minutes'][0]
let minute = 0
const current = new Map<string, Minute>(), hosts: ReturnType<typeof hostStat>[] = []
let host = hostStat()

function closeMinute(): void {
  const m = Math.floor(Date.now() / 60_000)
  if (minute && m !== minute) {
    queue.minutes.push(...current.values()); current.clear()
    if (hosts.length) {
      const avg = (f: (h: typeof host) => number) => Math.round(hosts.reduce((n, h) => n + f(h), 0) / hosts.length * 10) / 10
      queue.hosts.push({ bucket: new Date(minute * 60_000).toISOString(), cpuPercent: avg(h => h.cpuPercent), memoryPercent: avg(h => h.memoryUsedBytes / h.memoryTotalBytes * 100), netOutBps: avg(h => h.netOutBps), netInBps: avg(h => h.netInBps), diskPercent: avg(h => h.diskUsedBytes / h.diskTotalBytes * 100) })
      hosts.length = 0
    }
    dirty = true
  }
  minute = m
}
/** The recorder and the monitor listen too, but they are not an audience. */
async function ownListeners(i: Inst): Promise<void> {
  await Promise.all(i.report!.mounts.map(async m => {
    if (!m.listeners || !(m.mountName in i.d.publicMounts)) return
    const own = pool.flatMap(p => p.monitors).filter(x => x.mountName === m.mountName && x.receiving && i.d.publicMounts[m.mountName]?.stationId === x.id).length + recordingOn(i.d.id, m.mountName)
    // For small numbers one listener matters, so they are counted one by one.
    const real = m.listeners <= 30 ? await i.ice.listeners(m.mountName).then(l => l.length, () => null) : null
    const less = m.listeners - (real ?? Math.max(0, m.listeners - own))
    m.listeners -= less; m.listenerPeak = Math.max(m.listeners, m.listenerPeak - own); i.report!.listeners -= less
  }))
}
async function measure(): Promise<void> {
  host = hostStat(); hosts.push(host)
  writeFileSync(`${DATA}/agent/alive`, '')
  closeMinute()
  await Promise.all([...instances.values()].map(async i => {
    try { i.report = await i.ice.stats(i.d.publicMounts); i.failures = 0 } catch {
      i.report = null
      // Running but silent for half a minute: a hung server does not come back on its own.
      if (++i.failures >= 6 && i.svc.running && !applying) { i.failures = 0; log(`${i.svc.name}: does not answer, restarting`); event('service-restart', { instanceId: i.d.id, service: i.svc.name, reason: 'no-answer' }); await i.svc.stop() }
    }
    if (i.report) await ownListeners(i)
    if (i.report) for (const h of [...stations.values()].flatMap(s => s.d.hls ?? [])) if (h.instanceId === i.d.id) {
      const m = hlsStat(h), info = i.d.publicMounts[h.mountName]
      if (m) { i.report.mounts.push(m); i.report.listeners += m.listeners }
      for (const x of hlsEnded(h)) { queue.sessions.push({ instanceId: i.d.id, mountName: h.mountName, stationId: info?.stationId ?? null, codec: 'aac', bitrate: h.bitrateKbps, endedAt: new Date(x.endedAt).toISOString(), duration: x.duration, ip: x.ip, username: null, userAgent: x.userAgent, referer: x.referer, bytesOut: x.bytesOut }); dirty = true }
    }
    const seen = new Map((i.report?.mounts ?? []).map(m => [m.mountName, m]))
    for (const [name, info] of Object.entries(i.d.publicMounts)) {
      const m = seen.get(name), key = `${i.d.id}|${name}`
      const row = current.get(key) ?? { bucket: new Date(minute * 60_000).toISOString(), instanceId: i.d.id, mountName: name, stationId: info.stationId, samples: 0, listenersSum: 0, listenersMax: 0, bytesOut: 0, onlineSamples: 0 }
      const before = i.bytes.get(name)
      row.samples++; row.onlineSamples += m ? 1 : 0; row.listenersSum += m?.listeners ?? 0; row.listenersMax = Math.max(row.listenersMax, m?.listeners ?? 0)
      if (m && before !== undefined) row.bytesOut += Math.max(0, m.bytesOut >= before ? m.bytesOut - before : m.bytesOut)
      if (m) i.bytes.set(name, m.bytesOut)
      current.set(key, row)
    }
    // Encoders connecting and leaving.
    if (i.report) for (const s of stations.values()) for (const [sid, src] of Object.entries(s.d.sources)) if (src.instanceId === i.d.id) {
      const m = seen.get(src.mountName), was = i.known.get(sid), is = m ? m.startedAt ?? 'on' : null
      if (was === undefined && is) { i.known.set(sid, is); if (Date.parse(is) < started) continue }
      if (is && is !== was) { if (was) event('source-disconnect', { stationId: s.d.id, instanceId: i.d.id, sourceId: sid, mountName: src.mountName }); event('source-connect', { stationId: s.d.id, instanceId: i.d.id, sourceId: sid, mountName: src.mountName, ip: m!.sourceIp, userAgent: m!.sourceAgent }) }
      if (!is && was) event('source-disconnect', { stationId: s.d.id, instanceId: i.d.id, sourceId: sid, mountName: src.mountName })
      i.known.set(sid, is)
    }
    readAccess(i)
  }))
  await Promise.all([...stations.values()].map(async s => {
    readEvents(s)
    capLog(`${stnDir(s.d.id)}/engine.log`)
    if (!s.svc.running) { s.status = null; return }
    try {
      const st = JSON.parse(await engineCommand(socketOf(s), 'orca.status')), first = !s.status
      for (const [id, v] of Object.entries(st.sources as Record<string, { up: boolean }>)) if (s.status?.sources[id]?.up !== v.up) s.since.set(id, new Date().toISOString())
      s.status = st
      if (first) s.forced = ''
      await applyForced(s)
      await judge(s)
    } catch { s.status = null }
  }))
  for (const s of stations.values()) if (!s.svc.busy) {
    // What the first output plays tells whether the station is on air and on which source.
    const first = s.d.outputs.map(o => s.status?.outputs[o]).find(v => v !== undefined), on = first && first !== '?' ? first : '', known = s.d.monitor.order.length > 0 && Date.now() - s.svc.since > 20_000
    s.tracker.check('offline', known && !on)
    s.tracker.check('backup', known && !!on && on !== s.d.monitor.order[0] && s.d.monitor.order.length > 1 && !JSON.parse(s.forced || '{}')[s.d.outputs[0]!])
  }
  if (!applying) {
    const online = (id: string, mount: string) => !!instances.get(id)?.report?.mounts.some(m => m.mountName === mount && m.online), full = host.diskTotalBytes > 0 && host.diskUsedBytes / host.diskTotalBytes > 0.97
    tendRecorders(online, full); tendTakes(online, full)
  }
  if (connected) void sendTakes(upload)
  void tendUploads(); void sendClips().catch(e => log(`Recording: ${(e as Error).message}`))
}
const started = Date.now()
/** Tells the API at once what every HLS list with inserted advertising holds. */
let feeding = false
async function sendFeeds(): Promise<void> {
  if (feeding || !connected) return
  feeding = true
  try { for (const s of stations.values()) for (const h of s.d.hls ?? []) if (h.feed) { const f = hlsFeed(s.d.id, h); if (f) await call('/agent/hls', { method: 'POST', body: JSON.stringify(f) }, 3000) } } catch { hlsAgain() } finally { feeding = false }
}
const readers = new Map<string, MarkReader>()
/** Marks of breaks count only while their source is on air. */
function watchMarks(): void {
  const want = new Map([...stations.values()].flatMap(s => Object.entries(s.d.marks ?? {}).map(([id, url]) => [id, { s, url }] as const)))
  for (const [id, r] of readers) if (want.get(id)?.url !== r.url) { r.stop(); readers.delete(id) }
  for (const [id, { s, url }] of want) if (!readers.has(id)) readers.set(id, new MarkReader(url, m => { const now = stations.get(s.d.id); if (now?.status && now.status.outputs[now.d.outputs[0]!] === id) event('ad-mark', { stationId: s.d.id, out: m.out, seconds: m.seconds, eventId: m.eventId }) }))
}

const ACCESS = /^(\S+) \S+ (\S+) \[([^\]]+)\] "(\S+) (\S+)[^"]*" (\d+) (\d+) "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)" (\d+)$/
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function readAccess(i: Inst): void {
  for (const l of i.access.lines()) {
    const m = ACCESS.exec(l)
    if (!m || m[4] !== 'GET' || !['200', '206'].includes(m[6]!)) continue
    let mount: string
    try { mount = decodeURI(m[5]!.split('?')[0]!) } catch { continue }
    const piece = /^(\/hls\/[^/]+)\/.*\.ts$/.exec(mount)
    // Pieces of advertising belong to the station in whose stream they are.
    if (piece) { const own = piece[1] === '/hls/_ads' ? `/hls/${/[?&]s=([a-z0-9-]+)/.exec(m[5]!)?.[1] ?? '_ads'}` : piece[1]!; if (!/^ORCA-/.test(m[9]!)) hlsRequest(own, Date.now(), m[1]!, m[9] === '-' ? null : m[9]!, m[8] === '-' ? null : m[8]!, Number(m[7])); continue }
    if (m[6] !== '200') continue
    const info = i.d.publicMounts[mount], t = /^(\d+)\/(\w+)\/(\d+):(\d+):(\d+):(\d+) ([+-])(\d\d)(\d\d)$/.exec(m[3]!)
    if (!info || !t || /^(ORCA-|Icecast)/.test(m[9]!)) continue
    const ended = Date.UTC(+t[3]!, MONTHS.indexOf(t[2]!), +t[1]!, +t[4]!, +t[5]!, +t[6]!) - (t[7] === '+' ? 1 : -1) * (+t[8]! * 60 + +t[9]!) * 60_000
    queue.sessions.push({ instanceId: i.d.id, mountName: mount, stationId: info.stationId, codec: info.codec, bitrate: info.bitrate, endedAt: new Date(ended).toISOString(), duration: Number(m[10]), ip: m[1]!, username: m[2] === '-' ? null : m[2]!, userAgent: m[9] === '-' ? null : m[9]!, referer: m[8] === '-' ? null : m[8]!, bytesOut: Number(m[7]) })
    dirty = true
  }
}
function readEvents(s: Stn): void {
  for (const l of s.events.lines()) {
    if (!l.startsWith('@@ORCA ')) continue
    try {
      const { kind, at, ...d } = JSON.parse(l.slice(7))
      if (kind === 'output-up') s.upOutputs.add(d.output); else if (kind === 'output-down') s.upOutputs.delete(d.output)
      else if (kind === 'dj-track') { const i = s.sent.find(x => x.id === d.id) ?? s.dj?.upcoming.find(x => x.id === d.id); if (i && s.dj) { if (!s.sent.includes(i)) { s.sent.push(i); s.dj.drop(i.id) } s.dj.started(i, at * 1000); if (i.voice) event('voice-played', { stationId: s.d.id, voiceId: i.voice.id }, at); else event('dj-track', { stationId: s.d.id, id: i.id, trackId: i.trackId, playlistId: i.playlistId, by: i.by }, at) } }
      else if (kind === 'switch' && d.output === s.d.outputs[0]) {
        // A song that was interrupted does not go on hours later: the next time starts with a new one.
        if (s.dj && d.from === s.dj.d.sourceId) void engineCommand(socketOf(s), `orca.skip ${d.from}`).catch(() => {})
        s.onAir = d.to
      } else if (kind === 'insert-start' || kind === 'insert-end') event(kind, { stationId: s.d.id, id: d.id ?? null }, at)
      if (['switch', 'metadata', 'source-held'].includes(kind)) event(kind, { ...d, stationId: s.d.id }, at)
    } catch { /* an unfinished line */ }
  }
}

// ---- commands ---------------------------------------------------------------------------------

const instOf = (a: any) => { const i = instances.get(a.instanceId); if (!i) throw new Error('Unknown Icecast'); return i }
const stnOf = (a: any) => { const s = stations.get(a.stationId); if (!s) throw new Error('The station is not running'); return s }
const djOf = (a: any) => { const s = stnOf(a); if (!s.dj) throw new Error('This station has no AutoDJ'); return s.dj }
/** The complete list. The API cannot make the agent run anything else. */
const COMMANDS: Record<string, (a: any) => Promise<unknown>> = {
  'instance.reload': async a => { instOf(a).svc.signal('SIGHUP') },
  service: async a => {
    const svc = [...[...instances.values(), ...stations.values()].map(x => x.svc), ...recorderServices()].find(s => a.id ? s.id === a.id : s.name === a.name)
    if (!svc) throw new Error('Unknown service')
    if (a.action !== 'start') { await svc.stop() }
    svc.wanted = a.action !== 'stop'; svc.failedAt = []; svc.nextTry = 0
    if (a.action !== 'stop' && !svc.running) svc.start()
  },
  'mount.listeners': async a => instOf(a).ice.listeners(a.mount),
  'mount.kill-listener': async a => void await instOf(a).ice.get('killclient', { mount: a.mount, id: a.listenerId }),
  'mount.move': async a => void await instOf(a).ice.get('moveclients', { mount: a.mount, destination: a.destination, ...(a.listenerId ? { id: a.listenerId } : {}) }),
  /** Sends away some of the listeners before maintenance; their players connect again, now to another server. */
  'mount.drain': async a => { const i = instOf(a); for (const l of (await i.ice.listeners(a.mount)).slice(0, a.count)) await i.ice.get('killclient', { mount: a.mount, id: l.id }).catch(() => {}) },
  'mount.metadata': async a => {
    const s = [...stations.values()].find(s => s.d.id === instOf(a).d.publicMounts[a.mount]?.stationId)
    if (s?.status) return void await engineCommand(socketOf(s), `orca.meta ${JSON.stringify({ artist: a.artist ?? '', title: a.title })}`)
    await instOf(a).ice.get('metadata', { mount: a.mount, mode: 'updinfo', charset: 'UTF-8', song: a.artist ? `${a.artist} - ${a.title}` : a.title, ...(a.url ? { url: a.url } : {}) })
  },
  'mount.fallback': async a => void await instOf(a).ice.get('fallbacks', { mount: a.mount, fallback: a.fallbackMount }),
  'mount.kill-source': async a => void await instOf(a).ice.get('killsource', { mount: a.mount }),
  'mount.dump-stop': async a => void await instOf(a).ice.get('dumpfilecontrol', { mount: a.mount, action: 'kill' }),
  'logs.mark': async a => void await instOf(a).ice.get('marklog'),
  'logs.read': async a => {
    const f = `${instDir(instOf(a).d.id)}/log/${{ error: 'error', access: 'access', playlist: 'playlist' }[a.type as string]}.log`
    const words = String(a.search ?? '').toLowerCase(), lv = { error: /EROR/, warning: /EROR|WARN/, information: /EROR|WARN|INFO/ }[a.level as string]
    let all = existsSync(f) ? readFileSync(f, 'utf8').slice(-20e6).split('\n').filter(Boolean) : []
    if (all.length < a.lines && existsSync(`${f}.old`)) all = [...readFileSync(`${f}.old`, 'utf8').split('\n').filter(Boolean), ...all]
    return all.filter(l => (!words || l.toLowerCase().includes(words)) && (a.type !== 'error' || !lv || lv.test(l))).slice(-a.lines).map(text => {
      const m = a.type === 'error' ? /^\[(\d{4}-\d\d-\d\d\s+\d\d:\d\d:\d\d)\]\s+(EROR|WARN|INFO|DBUG|MARK)?/.exec(text) : null
      return { time: m?.[1] ?? /\[([^\]]+)\]/.exec(text)?.[1] ?? null, level: m ? { EROR: 'error', WARN: 'warning', INFO: 'information', DBUG: 'debug', MARK: 'mark' }[m[2] ?? ''] ?? null : null, text }
    })
  },
  /** Finds words in everything the server has written down. */
  'logs.search': async a => {
    const words = String(a.search).toLowerCase(), out: { source: string; id: string | null; time: string | null; text: string }[] = []
    const files: [string, string | null, string][] = [['agent', null, `${DATA}/agent/agent.log`], ...[...instances.values()].flatMap(i => ['error', 'access'].map(k => [`icecast-${k}`, i.d.id, `${instDir(i.d.id)}/log/${k}.log`] as [string, string, string])), ...[...stations.values()].map(s => ['engine', s.d.id, `${stnDir(s.d.id)}/engine.log`] as [string, string, string])]
    for (const [source, id, f] of files) {
      if (a.source && a.source !== source || !existsSync(f)) continue
      const size = statSync(f).size, fd = openSync(f, 'r'), b = Buffer.alloc(Math.min(size, 5e6))
      readSync(fd, b, 0, b.length, size - b.length); closeSync(fd)
      // Addresses may contain passwords.
      out.push(...b.toString('utf8').split('\n').filter(l => l.toLowerCase().includes(words)).slice(-a.lines).map(l => ({ source, id, time: /\d{4}[-/]\d\d[-/]\d\d[T ]+\d\d:\d\d:\d\d/.exec(l)?.[0]?.replace(/\s+/, ' ').replaceAll('/', '-') ?? /\[([^\]]{10,40})\]/.exec(l)?.[1] ?? null, text: l.slice(0, 1000).replace(/\/\/[^@/\s]*@/g, '//…@').replace(/(token|pass|password|key)=[^&\s"]+/gi, '$1=…') })))
    }
    return out
  },
  /** The way to another computer and the losses on it. */
  'net.trace': a => new Promise((done, fail) => execFile('mtr', ['-j', '-c', '5', '-i', '0.5', '-w', String(a.host)], { timeout: 35_000 }, (e, text: string) => {
    try { done((JSON.parse(text).report.hubs as Record<string, number | string>[]).map(h => ({ hop: Number(h.count), host: h.host === '???' ? null : h.host, lossPercent: h['Loss%'], averageMs: h.Avg, worstMs: h.Wrst }))) } catch { fail(new Error(e?.message.includes('ENOENT') ? 'The program mtr is missing on the server' : 'The way could not be measured')) }
  })),
  'engine.meta': async a => void await engineCommand(socketOf(stnOf(a)), `orca.meta ${JSON.stringify({ artist: a.artist, title: a.title })}`),
  'autodj.skip': async a => { const s = stnOf(a); if (s.dj) await engineCommand(socketOf(s), `orca.skip ${s.dj.d.sourceId}`) },
  'autodj.enqueue': async a => { const s = stnOf(a), i = (await recall(s)).enqueue(a.trackId, a.position ?? 0, a.by ?? 'admin'); await tendDj(s); return i },
  'autodj.remove': async a => { const s = stnOf(a), had = (await recall(s)).remove(a.itemId); await tendDj(s); if (!had) throw new Error('The song is no longer in the queue') },
  'autodj.move': async a => { const s = stnOf(a); try { (await recall(s)).move(a.itemId, a.position) } finally { await tendDj(s) } },
  'autodj.preview': async a => djOf(a).preview(Math.min(200, a.count ?? 20), a.from ? Date.parse(a.from) : Date.now()).map(plain),
  /** Plays files over the programme on all outputs, one after another. */
  'insert.play': async a => {
    const s = stnOf(a), dir = stnDir(s.d.id)
    await files(`${dir}/inserts`, a.files, true)
    for (const f of a.files) await engineCommand(socketOf(s), `orca.insert annotate:orca_id="${f.ref}",orca_quiet="1":${dir}/inserts/${f.id}${f.ext}`)
  },
  'insert.stop': async a => void await engineCommand(socketOf(stnOf(a)), 'orca.insert -'),
  /** How a transition will sound, with a few seconds more on both sides. */
  'voice.preview': async a => {
    const s = stnOf(a), dir = `${stnDir(s.d.id)}/media`, side = (t: { id: string; ext: string; cueIn: number; cueOut: number; gainDb: number } | null) => t && { ...t, file: `${dir}/${t.id}${t.ext}` }, f = `${DATA}/tmp-${a.voice.fileId}${a.voice.ext}`, o = `${DATA}/tmp-${a.uploadId}.mp3`
    try { await download(a.voice.fileId, a.voice.sha256, f); const r = await segue(side(a.before), { ...a.voice, file: f }, side(a.after), ['-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', o], 8); await uploadAudio(a.uploadId, o); return { seconds: r.seconds, voiceAt: r.voiceAt, afterAt: r.afterAt } } finally { rmSync(f, { force: true }); rmSync(o, { force: true }) }
  },
  /** Points for drawing the sound of a file, and its loudness. */
  'media.analyse': async a => {
    if (a.sha256) { const f = `${DATA}/tmp-${a.fileId}${a.ext}`; try { await download(a.fileId, a.sha256, f); return await analyse(f) } finally { rmSync(f, { force: true }) } }
    const s = stnOf(a), t = s.d.media.find(m => m.id === a.fileId); if (!t) throw new Error('The file is not on this server yet'); return analyse(`${stnDir(s.d.id)}/media/${t.id}${t.ext}`)
  },
  'script.check': async a => checkScript(a.code),
  'engine.release': async a => void await engineCommand(socketOf(stnOf(a)), `orca.release ${a.sourceId}`),
  /** An uploaded episode in a format that podcast programs do not play. It may be large, so it goes through the disk. */
  'archive.convert': async a => {
    const f = `${DATA}/tmp-${a.clipId}`, o = `${f}.mp3`
    try {
      const r = await fetch(`${API}/agent/media/${a.fileId}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1800_000) }); if (!r.ok || !r.body) throw new Error(`Audio file: ${r.status}`)
      await pipeline(Readable.fromWeb(r.body as never), createWriteStream(f))
      await ffmpeg(['-y', '-i', f, '-map', '0:a:0', '-map_metadata', '-1', '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', o], undefined, 3600_000)
      await upload(a.clipId, o, { stationId: a.stationId, kind: 'clip', ext: 'mp3' })
      return { seconds: await durationOf(o) }
    } finally { rmSync(f, { force: true }); rmSync(o, { force: true }) }
  },
  'archive.extract': async a => { const r = await extract(a); try { await upload(a.clipId, r.file, { stationId: a.stationId, kind: 'clip', ext: r.ext }) } finally { rmSync(r.file, { force: true }) } },
  'archive.seal': async a => keepSeal(a),
  'archive.delete': async a => remove(a.files),
  'archive.verify': async a => verify(a.files),
  'archive.test-storage': async a => testStorage(a.storage),
  /** The same moment at several places: studio, server, public address, a receiver of FM or DAB+. */
  'dna.compare': async a => compare(a.points, a.seconds, a.until),
  /** Fingerprint of a recorded period or of an uploaded file. */
  'dna.print': async a => {
    if (a.fileId) { const f = `${DATA}/tmp-${a.fileId}${a.ext}`; try { await download(a.fileId, a.sha256, f); return await printOf(await decode(['-i', f])) } finally { rmSync(f, { force: true }) } }
    const r = await extract({ ...a, format: 'flac' }); try { return { ...await printOf(await decode(['-i', r.file])), ...(a.sound ? await sound(r.file) : {}) } } finally { rmSync(r.file, { force: true }) }
  },
  /** Compressed fingerprint of a whole song for the AcoustID database. */
  'dna.acoustid': async a => { const f = `${DATA}/tmp-${a.fileId}${a.ext}`; try { await download(a.fileId, a.sha256, f); return { fingerprint: (await ffmpeg(['-t', '120', '-i', f, '-map', '0:a:0', '-f', 'chromaprint', '-fp_format', 'base64', '-'])).toString().trim() } } finally { rmSync(f, { force: true }) } },
  /** A recorded period in the form that speech recognition wants. */
  'speech.audio': async a => { const r = await extract({ ...a, format: 'flac' }), o = `${r.file}.mp3`; try { await ffmpeg(['-y', '-i', r.file, '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k', '-f', 'mp3', o], undefined, 300_000); await uploadAudio(a.uploadId, o) } finally { rmSync(r.file, { force: true }); rmSync(o, { force: true }) } },
  /** Short samples in different formats for a blind listening test. All end as the same kind of file, so that nothing gives the format away. */
  'codec.sample': async a => {
    const f = `${DATA}/tmp-${a.fileId}${a.ext}`, t = `${DATA}/tmp-${a.uploadId}`
    try {
      await download(a.fileId, a.sha256, f)
      const cut = ['-ss', String(a.from), '-t', String(a.seconds), '-i', f, '-map', '0:a:0', '-ac', '2', '-ar', '48000']
      if (a.codec === 'original') await ffmpeg(['-y', ...cut, '-c:a', 'flac', '-f', 'flac', `${t}.flac`])
      else {
        const wav = await ffmpeg([...cut, '-f', 'wav', '-']), k = `${a.bitrateKbps}k`, enc: Record<string, string[]> = { mp3: ['-c:a', 'libmp3lame', '-b:a', k, '-f', 'mp3'], aac: ['-c:a', 'aac', '-b:a', k, '-f', 'adts'], opus: ['-c:a', 'libopus', '-b:a', k, '-f', 'ogg'], vorbis: ['-c:a', 'libvorbis', '-b:a', k, '-f', 'ogg'] }
        if (a.codec.startsWith('he-aac')) { writeFileSync(`${t}.wav`, wav); const r = await execText('fdkaac', ['-p', a.codec === 'he-aac' ? '5' : '29', '-b', String(a.bitrateKbps * 1000), '-f', '2', '-S', '-o', `${t}.enc`, `${t}.wav`]); if (r.code !== 0) throw new Error('The sample could not be encoded') }
        else if (enc[a.codec]) writeFileSync(`${t}.enc`, await ffmpeg(['-i', '-', ...enc[a.codec]!, '-'], wav)); else throw new Error('This format is not used in the test')
        await ffmpeg(['-y', '-i', `${t}.enc`, '-ac', '2', '-ar', '48000', '-c:a', 'flac', '-f', 'flac', `${t}.flac`])
      }
      await uploadAudio(a.uploadId, `${t}.flac`)
    } finally { for (const x of [f, `${t}.wav`, `${t}.enc`, `${t}.flac`]) rmSync(x, { force: true }) }
  },
  /** What the processing does: the same seconds before it and after it. */
  'processing.compare': async a => { const s = stnOf(a); if (!s.status) throw new Error('The station is not on air'); return beforeAfter(`${stnDir(s.d.id)}/tap`, a.seconds, on => engineCommand(socketOf(s), `orca.tap ${on ? 1 : 0}`), (which, file) => uploadAudio(a.uploads[which], file)) },
  /** A spot in small pieces, to be put into HLS in place of the broadcast. */
  'ads.cut': async a => {
    const f = a.file ? `${DATA}/tmp-${a.key}-${a.file.id}${a.file.ext}` : null
    try { if (f) await download(a.file.id, a.file.sha256, f); return await cutSpot(a, f) } finally { if (f) rmSync(f, { force: true }) }
  },
  'ads.forget': async a => forgetSpots(a.keys),
  /** Streams announced in the studio network. */
  'net.streams': a => findStreams(a.seconds),
  inspect: a => inspect(a.url, a.allowPrivate === true),
  /** A quick look at many streams of others: answers, format and title, without decoding the sound. */
  observe: async a => {
    const list = [...a.items] as { id: string; url: string }[], out: object[] = []
    await Promise.all(Array.from({ length: 12 }, async () => { for (let i = list.shift(); i; i = list.shift()) out.push({ id: i.id, ...await glance(i.url, a.allowPrivate === true) }) }))
    return out
  },
}
async function execute(c: { id: string; kind: string; args: unknown }): Promise<void> {
  try {
    const f = COMMANDS[c.kind]
    if (!f) throw new Error('Unknown command')
    if (applying && c.kind === 'service') await applying
    queue.results.push({ id: c.id, ok: true, result: (await f(c.args)) ?? null })
  } catch (e) { queue.results.push({ id: c.id, ok: false, error: (e as Error).message }) }
  wake()
}

// ---- talking to the API -------------------------------------------------------------------------

let wake = () => {}
let connected = true, revisionSeen = 0
const call = async (path: string, init: RequestInit = {}, ms = 15_000) => {
  const r = await fetch(API + path, { ...init, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(ms) })
  if (!r.ok) throw new Error(`API answered ${r.status}`)
  return r.json() as Promise<any>
}
async function sync(): Promise<void> {
  const part = { events: queue.events.slice(0, 500), minutes: queue.minutes.slice(0, 2000), hosts: queue.hosts.slice(0, 200), sessions: queue.sessions.slice(0, 2000), results: queue.results.slice(), levels: queue.levels.slice(0, 500), segments: queue.segments.slice(0, 500) }
  const body: SyncBody = {
    agentVersion: VERSION, appliedRevision: applied, applyError, failedRevision, ...part,
    report: {
      host, instances: [...instances.values()].map(i => i.report ?? { id: i.d.id, online: false, version: null, startedAt: null, listeners: 0, clients: 0, sources: 0, listenerConnections: 0, sourceConnections: 0, bandwidthOutBps: 0, bandwidthInBps: 0, mounts: [] }),
      services: [...[...instances.values()].map(i => ({ ...i.svc.report(), connections: i.report?.clients ?? null })), ...[...stations.values()].map(s => s.svc.report()), ...recorderServices().map(s => s.report()), { name: 'agent', kind: 'agent', id: null, status: 'running', since: new Date(started).toISOString(), restarts: 0, cpuPercent: null, memoryBytes: process.memoryUsage.rss(), openFiles: null, connections: null }],
      monitors: pool.flatMap(p => p.monitors), probes: pool.flatMap(p => p.probes), storage: { error: storageError, waiting: pendingUploads().length, ...(remoteSpace ?? { totalBytes: null, freeBytes: null }) },
      stations: [...stations.values()].map((s): StationReport => ({ id: s.d.id, running: s.svc.running && !!s.status, sources: Object.fromEntries(Object.entries(s.status?.sources ?? {}).map(([id, v]) => [id, { up: v.up, held: v.held, since: s.since.get(id) ?? null, lastError: null, ...(s.judged[id] ? { quality: s.judged[id] } : {}), ...(s.links[id] ? { links: s.links[id] } : {}) }])), outputs: Object.fromEntries(Object.entries(s.status?.outputs ?? {}).map(([id, v]) => [id, { source: v === '?' ? '' : v, up: s.upOutputs.has(id) }])), recorders: recorderReports(s.d.id), ...(s.d.byContent ? { content: s.content } : {}), ...(s.dj ? { dj: { now: s.dj.now && plain(s.dj.now), next: [...pending(s), ...s.dj.upcoming].slice(0, 12).map(plain) } } : {}) })),
    },
  }
  const r = await call('/agent/sync', { method: 'POST', body: JSON.stringify(body) })
  for (const k of ['events', 'minutes', 'hosts', 'sessions', 'results', 'levels', 'segments'] as const) if (part[k].length) { (queue[k] as unknown[]).splice(0, part[k].length); dirty = true }
  if (r.watch?.length) for (const p of pool) p.w.postMessage({ type: 'watch', stationIds: r.watch, until: Date.now() + 6000 } satisfies ToWorker)
  if (!connected) { connected = true; log('The API is back') }
  if (r.state) {
    // Switching a source by hand must not wait for another station to start.
    for (const d of (r.state as DesiredState).stations) forced.set(d.id, d.forced)
    if (applying) for (const st of stations.values()) if (st.status) await applyForced(st).catch(e => log(`Switch: ${(e as Error).message}`))
  }
  if (r.state && !applying && r.state.revision !== failedRevision) { applying = apply(r.state).catch(e => log(`Apply failed: ${e.message}`)).finally(() => { applying = null; wake() }) }
}
async function syncLoop(): Promise<never> {
  for (;;) {
    try { await sync() } catch (e) { if (connected) { connected = false; log(`The API is not reachable (${(e as Error).message}). Broadcasting goes on with the last settings.`) } }
    if (dirty) try { saveQueue() } catch (e) { log(`Cannot save: ${(e as Error).message}`) }
    await new Promise<void>(r => { const t = setTimeout(r, connected ? 2000 : 5000); wake = () => { clearTimeout(t); r() } })
  }
}
async function commandLoop(): Promise<never> {
  for (;;) {
    try {
      const r = await call(`/agent/commands?revision=${revisionSeen}`, {}, 35_000)
      for (const c of r.commands) void execute(c)
      if (r.revision !== revisionSeen) { revisionSeen = r.revision; wake() }
    } catch { await sleep(3000) }
  }
}
async function every(ms: number, f: () => Promise<void> | void): Promise<never> { for (;;) { const t = Date.now(); try { await f() } catch (e) { log(`Error: ${(e as Error).stack}`) } await sleep(Math.max(200, ms - (Date.now() - t))) } }

// ---- start ----------------------------------------------------------------------------------------

log(`Agent ${VERSION} starting`)
// Problems noticed before a restart are looked for again from the beginning.
event('problems-reset', { scope: 'all' })
startGate()
// The last known settings start at once, without waiting for the API.
if (state) { applying = apply(state).finally(() => { applying = null }); await applying }
while (!token) {
  const code = process.env.ORCA_ENROLL_CODE
  if (!code) { log('Set ORCA_NODE_TOKEN or ORCA_ENROLL_CODE'); await sleep(30_000); continue }
  try { token = (await call('/agent/enroll', { method: 'POST', body: JSON.stringify({ code }) })).token; writeAtomic(TOKEN, token); log('Enrolled') } catch (e) { log(`Enrolment failed: ${(e as Error).message}`); await sleep(10_000) }
}
// Broadcasting processes are separate and keep running when the agent ends.
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => { try { saveQueue() } catch { /* full disk */ } process.exit(0) })
process.on('unhandledRejection', e => log(`Unexpected: ${(e as Error)?.stack ?? e}`))
void syncLoop(); void commandLoop()
void every(1000, () => { if (!applying) for (const x of [...instances.values(), ...stations.values()]) x.svc.tend() })
void every(5000, measure)
void every(400, sendFeeds)
void every(3000, watchMarks)
// Also while new settings are being applied: that can take minutes when music is downloaded for one station, and the AutoDJ of the others would run out of songs.
void every(1000, async () => { await Promise.all([...stations.values()].filter(s => s.status && !s.svc.busy).map(async s => { try { readEvents(s); await applyForced(s); await applyWindows(s); await followContent(s); await tendDj(s) } catch { /* the engine is busy or restarting */ } })) })
