import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import type { DesiredState } from '../../../api/src/compile.ts'
import type { InstanceReport, StationReport } from '../../../api/src/live.ts'
import type { SyncBody } from '../../../api/src/routes/agent.ts'
import { engineCommand } from './engine.ts'
import { hostStat } from './host.ts'
import { Icecast } from './icecast.ts'
import { inspect } from './inspect.ts'
import { Service } from './service.ts'
import { capLog, DATA, log, readJson, readText, sleep, Tail, writeAtomic } from './util.ts'

const VERSION = '1.0.0'
const API = (process.env.ORCA_API_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '') + '/api/v1'
const STATE = `${DATA}/agent/state.json`, QUEUE = `${DATA}/agent/queue.json`, TOKEN = `${DATA}/agent/token`
mkdirSync(`${DATA}/agent`, { recursive: true }); mkdirSync(`${DATA}/cache`, { recursive: true }); mkdirSync(`${DATA}/web/files`, { recursive: true })
cpSync('/usr/share/icecast2/web', `${DATA}/web`, { recursive: true })

type Inst = { d: DesiredState['instances'][0]; svc: Service; ice: Icecast; report: InstanceReport | null; access: Tail; accessState: string; known: Map<string, string | null>; bytes: Map<string, number>; failures: number }
type Stn = { d: DesiredState['stations'][0]; svc: Service; events: Tail; status: { sources: Record<string, { up: boolean; held: boolean }>; outputs: Record<string, string> } | null; upOutputs: Set<string>; since: Map<string, string>; forced: string }
type Queue = Pick<SyncBody, 'events' | 'minutes' | 'hosts' | 'sessions' | 'results'>

const instances = new Map<string, Inst>(), stations = new Map<string, Stn>()
let state = readJson<DesiredState | null>(STATE, null), applied = 0, applyError: string | null = null, failedRevision = 0, token = process.env.ORCA_NODE_TOKEN || (readText(TOKEN)?.trim() ?? '')
const queue: Queue & { offsets: Record<string, { inode: number; offset: number }> } = { events: [], minutes: [], hosts: [], sessions: [], results: [], offsets: {}, ...readJson(QUEUE, {}) }
let dirty = false, seq = 0
const event = (kind: string, d: Record<string, unknown> = {}, at = Date.now() / 1000) => { seq = Math.max(seq + 1, Date.now() * 1000); queue.events.push({ ...d, seq, at, kind }); dirty = true }
const saveQueue = () => {
  // About a week without the API; the oldest statistics go first.
  for (const k of ['events', 'minutes', 'hosts', 'sessions'] as const) if (queue[k].length > 200_000) (queue[k] as unknown[]).splice(0, queue[k].length - 200_000)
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
async function files(dir: string, want: { id: string; sha256: string; ext: string }[]): Promise<void> {
  mkdirSync(dir, { recursive: true })
  for (const m of want) await download(m.id, m.sha256, `${dir}/${m.id}${m.ext}`)
  const keep = new Set(want.map(m => m.id + m.ext))
  for (const f of readdirSync(dir)) if (!keep.has(f)) rmSync(`${dir}/${f}`)
}
/** Ports that Icecast would have to open anew. Checked before the change: a failed reload would cost it the ports it already has. */
async function checkPorts(id: string, xml: string): Promise<void> {
  const ports = (x: string) => new Set([...x.matchAll(/<listen-socket(?![^>]*virtual)[\s\S]*?<\/listen-socket>/g)].map(m => Number(/<port>(\d+)/.exec(m[0])?.[1])))
  const have = instances.get(id)?.svc.running ? ports(readText(`${instDir(id)}/icecast.xml`) ?? '') : new Set<number>()
  for (const p of ports(xml)) if (!have.has(p)) await new Promise<void>((resolve, reject) => { const s = createServer(); s.on('error', e => reject(new Error((e as NodeJS.ErrnoException).code === 'EACCES' ? `Port ${p} needs administrator rights, use 1024 or higher` : `Port ${p} is used by another program`))); s.listen(p, () => s.close(() => resolve())) })
}
function makeStation(d: DesiredState['stations'][0]): Stn {
  const dir = stnDir(d.id)
  const s: Stn = { d, status: null, upOutputs: new Set(), since: new Map(), forced: '', events: new Tail(`${dir}/engine.log`, queue.offsets[`s:${d.id}`]), svc: new Service({ name: `engine:${d.id}`, kind: 'engine', id: d.id, pidFile: `${dir}/engine.pid.json`, logFile: `${dir}/engine.log`, command: () => ['liquidsoap', [`${dir}/engine.liq`]] }) }
  s.svc.onRestart = () => { s.status = null; event('service-restart', { stationId: d.id, service: 'engine' }) }
  return s
}
const socketOf = (s: Stn) => s.svc.socket

/** Manual selections from the newest settings, also while older settings are still being deployed. */
const forced = new Map<string, DesiredState['stations'][0]['forced']>()
async function applyForced(s: Stn): Promise<void> {
  const now = Date.now(), pick = (o: string) => (forced.get(s.d.id) ?? s.d.forced).filter(f => (f.outputId === o || f.outputId === null) && (!f.untilAt || Date.parse(f.untilAt) > now)).at(-1)?.sourceId ?? ''
  const want = Object.fromEntries(s.d.outputs.map(o => [o, pick(o)])), key = JSON.stringify(want)
  if (key === s.forced) return
  for (const [o, v] of Object.entries(want)) writeAtomic(`${stnDir(s.d.id)}/forced-${o}`, v)
  if (s.svc.running && s.status) for (const [o, v] of Object.entries(want)) await engineCommand(socketOf(s), `orca.force ${o} ${v || '-'}`)
  s.forced = key
}
async function applyStation(d: DesiredState['stations'][0]): Promise<void> {
  const dir = stnDir(d.id), file = `${dir}/engine.liq`
  mkdirSync(dir, { recursive: true })
  let mediaError: Error | null = null
  // A failed download must not hold back the rest of the station.
  try { await files(`${dir}/media`, d.media) } catch (e) { mediaError = e as Error }
  for (const [id, list] of Object.entries(d.playlists)) { const t = list.filter(f => existsSync(f)).join('\n') + '\n'; if (readText(`${dir}/${id}.m3u`) !== t) writeAtomic(`${dir}/${id}.m3u`, t) }
  let s = stations.get(d.id)
  if (!s) { s = makeStation(d); stations.set(d.id, s) }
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
  s.status = null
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
  // Engines of removed stations stop before their mounts disappear.
  for (const [id, s] of stations) if (!next.stations.some(x => x.id === id)) { s.svc.wanted = false; await s.svc.stop(); stations.delete(id); delete queue.offsets[`s:${id}`]; rmSync(stnDir(id), { recursive: true, force: true }) }
  // Removed servers stop first: a new one may use the same port.
  for (const [id, i] of instances) if (!next.instances.some(x => x.id === id)) { i.svc.wanted = false; await i.svc.stop(); instances.delete(id); delete queue.offsets[`i:${id}`]; rmSync(instDir(id), { recursive: true, force: true }) }
  for (const d of next.instances) await attempt(() => applyInstance(d))
  // Several stations at a time: starting an engine is slow, but starting all at once would starve the ones on air.
  const todo = [...next.stations]
  await Promise.all(Array.from({ length: 3 }, async () => { for (let d = todo.shift(); d; d = todo.shift()) { const x = d; await attempt(() => applyStation(x)) } }))
  applied = next.revision
  applyError = errors.length ? errors.join(' | ').slice(0, 1000) : null
  failedRevision = errors.length ? next.revision : 0
  // The cause may pass on its own, such as an interrupted download or a port in use.
  if (failedRevision) setTimeout(() => { if (failedRevision === next.revision) failedRevision = 0 }, 300_000).unref()
  if (!errors.length) { state = next; writeAtomic(STATE, JSON.stringify(next)) }
  log(`Revision ${next.revision} ${errors.length ? 'applied with errors' : 'applied'}`)
}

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
    } catch { s.status = null }
  }))
}
const started = Date.now()

const ACCESS = /^(\S+) \S+ (\S+) \[([^\]]+)\] "(\S+) (\S+)[^"]*" (\d+) (\d+) "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)" (\d+)$/
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function readAccess(i: Inst): void {
  for (const l of i.access.lines()) {
    const m = ACCESS.exec(l)
    if (!m || m[4] !== 'GET' || m[6] !== '200') continue
    let mount: string
    try { mount = decodeURI(m[5]!.split('?')[0]!) } catch { continue }
    const info = i.d.publicMounts[mount], t = /^(\d+)\/(\w+)\/(\d+):(\d+):(\d+):(\d+) ([+-])(\d\d)(\d\d)$/.exec(m[3]!)
    if (!info || !t || /^ORCA-/.test(m[9]!)) continue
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
      if (['switch', 'metadata', 'source-held'].includes(kind)) event(kind, { ...d, stationId: s.d.id }, at)
    } catch { /* an unfinished line */ }
  }
}

// ---- commands ---------------------------------------------------------------------------------

const instOf = (a: any) => { const i = instances.get(a.instanceId); if (!i) throw new Error('Unknown Icecast'); return i }
const stnOf = (a: any) => { const s = stations.get(a.stationId); if (!s) throw new Error('The station is not running'); return s }
/** The complete list. The API cannot make the agent run anything else. */
const COMMANDS: Record<string, (a: any) => Promise<unknown>> = {
  'instance.reload': async a => { instOf(a).svc.signal('SIGHUP') },
  service: async a => {
    const svc = [...instances.values(), ...stations.values()].map(x => x.svc).find(s => a.id ? s.id === a.id : s.name === a.name)
    if (!svc) throw new Error('Unknown service')
    if (a.action !== 'start') { await svc.stop() }
    svc.wanted = a.action !== 'stop'; svc.failedAt = []; svc.nextTry = 0
    if (a.action !== 'stop' && !svc.running) svc.start()
  },
  'mount.listeners': async a => instOf(a).ice.listeners(a.mount),
  'mount.kill-listener': async a => void await instOf(a).ice.get('killclient', { mount: a.mount, id: a.listenerId }),
  'mount.move': async a => void await instOf(a).ice.get('moveclients', { mount: a.mount, destination: a.destination, ...(a.listenerId ? { id: a.listenerId } : {}) }),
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
  'engine.meta': async a => void await engineCommand(socketOf(stnOf(a)), `orca.meta ${JSON.stringify({ artist: a.artist, title: a.title })}`),
  'engine.release': async a => void await engineCommand(socketOf(stnOf(a)), `orca.release ${a.sourceId}`),
  inspect: a => inspect(a.url, a.allowPrivate === true),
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
  const part = { events: queue.events.slice(0, 500), minutes: queue.minutes.slice(0, 2000), hosts: queue.hosts.slice(0, 200), sessions: queue.sessions.slice(0, 2000), results: queue.results.slice() }
  const body: SyncBody = {
    agentVersion: VERSION, appliedRevision: applied, applyError, failedRevision, ...part,
    report: {
      host, instances: [...instances.values()].map(i => i.report ?? { id: i.d.id, online: false, version: null, startedAt: null, listeners: 0, clients: 0, sources: 0, listenerConnections: 0, sourceConnections: 0, bandwidthOutBps: 0, bandwidthInBps: 0, mounts: [] }),
      services: [...[...instances.values()].map(i => ({ ...i.svc.report(), connections: i.report?.clients ?? null })), ...[...stations.values()].map(s => s.svc.report()), { name: 'agent', kind: 'agent', id: null, status: 'running', since: new Date(started).toISOString(), restarts: 0, cpuPercent: null, memoryBytes: process.memoryUsage.rss(), openFiles: null, connections: null }],
      stations: [...stations.values()].map((s): StationReport => ({ id: s.d.id, running: s.svc.running && !!s.status, sources: Object.fromEntries(Object.entries(s.status?.sources ?? {}).map(([id, v]) => [id, { ...v, since: s.since.get(id) ?? null, lastError: null }])), outputs: Object.fromEntries(Object.entries(s.status?.outputs ?? {}).map(([id, v]) => [id, { source: v === '?' ? '' : v, up: s.upOutputs.has(id) }])) })),
    },
  }
  const r = await call('/agent/sync', { method: 'POST', body: JSON.stringify(body) })
  for (const k of ['events', 'minutes', 'hosts', 'sessions', 'results'] as const) if (part[k].length) { (queue[k] as unknown[]).splice(0, part[k].length); dirty = true }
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
