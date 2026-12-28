#!/usr/bin/env node
/*
 * ORCA Encoder: sends the sound of a studio to ORCA STREAM and lets the administrator look after it from afar.
 * Needs Node.js 20 or newer and FFmpeg. It only opens connections outwards; no port is opened in the studio.
 *
 *   node orca-encoder.mjs pair <address of the server> <code> [--allow-recording]
 *   node orca-encoder.mjs run
 *   node orca-encoder.mjs devices
 *   node orca-encoder.mjs install        starts it together with the computer
 */
import { spawn, execFile, execFileSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, hostname, platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = '1.0.0'
const ME = fileURLToPath(import.meta.url), WIN = platform() === 'win32'
const DIR = process.env.ORCA_ENCODER_DIR ?? join(WIN ? process.env.LOCALAPPDATA ?? homedir() : join(homedir(), '.config'), 'orca-encoder')
const FFMPEG = process.env.FFMPEG ?? 'ffmpeg'
const CONFIG = join(DIR, 'config.json'), CURRENT = join(DIR, 'current.mjs'), PREVIOUS = join(DIR, 'previous.mjs'), GOOD = join(DIR, 'good'), SOUND = join(DIR, 'sound.pid')
const log = (...a) => console.log(new Date().toISOString(), ...a)
const read = () => { try { return JSON.parse(readFileSync(CONFIG, 'utf8')) } catch { return null } }
const save = c => { mkdirSync(DIR, { recursive: true }); writeFileSync(CONFIG + '.new', JSON.stringify(c, null, 2), { mode: 0o600 }); renameSync(CONFIG + '.new', CONFIG) }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const run = (cmd, args, ms) => new Promise(r => execFile(cmd, args, { timeout: ms, maxBuffer: 1e7, windowsHide: true }, (e, out, err) => r({ ok: !e, text: String(out) + String(err), missing: e?.code === 'ENOENT' })))

// ---- pairing -------------------------------------------------------------------------------------------------------
async function pair(url, code, allowRecording) {
  if (!/^https?:\/\//.test(url ?? '') || !code) throw new Error('Use: orca-encoder.mjs pair https://radio.example.com CODE [--allow-recording]')
  const server = url.replace(/\/+$/, ''), r = await fetch(`${server}/api/v1/studio-agent/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, version: VERSION, platform: platform(), computer: hostname() }) }), d = await r.json().catch(() => null)
  if (!r.ok) throw new Error(d?.error?.message ?? `The server answered ${r.status}`)
  save({ server, token: d.token, updateKey: d.updateKey, allowRecording, state: null })
  log(`Paired with the station ${d.station}. Start it with: node ${ME} run`)
}

// ---- sound ---------------------------------------------------------------------------------------------------------
async function devices() {
  const r = WIN ? await run(FFMPEG, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], 15e3) : platform() === 'darwin' ? await run(FFMPEG, ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], 15e3) : await run('arecord', ['-L'], 10e3)
  if (r.missing) return []
  if (WIN) return [...r.text.matchAll(/"([^"]+)" \(audio\)/g)].map(m => ({ format: 'dshow', device: `audio=${m[1]}`, name: m[1] }))
  if (platform() === 'darwin') return [...(r.text.split('audio devices:')[1] ?? '').matchAll(/\[(\d+)\] (.+)/g)].map(m => ({ format: 'avfoundation', device: `:${m[1]}`, name: m[2].trim() }))
  const out = [], lines = r.text.split('\n')
  for (let i = 0; i < lines.length; i++) if (/^(default|pulse|pipewire|plughw:|hw:|dsnoop:)/.test(lines[i])) out.push({ format: 'alsa', device: lines[i].trim(), name: /^\s/.test(lines[i + 1] ?? '') ? `${lines[i].trim()} – ${lines[i + 1].trim()}` : lines[i].trim() })
  return out
}
const FORMAT = WIN ? 'dshow' : platform() === 'darwin' ? 'avfoundation' : 'alsa', DEVICE = platform() === 'darwin' ? ':0' : 'default'
const inputOf = c => c.input.type === 'test' ? ['-re', '-f', 'lavfi', '-i', `sine=frequency=${c.input.frequency ?? 1000}:sample_rate=48000,volume=2`] : c.input.type === 'url' ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '10', '-i', c.input.url] : ['-thread_queue_size', '1024', '-f', c.input.format ?? FORMAT, ...((c.input.format ?? FORMAT) === 'dshow' ? ['-audio_buffer_size', '50'] : []), '-i', c.input.device || DEVICE]
const CODEC = { mp3: ['-c:a', 'libmp3lame', '-content_type', 'audio/mpeg', '-f', 'mp3'], aac: ['-c:a', 'aac', '-content_type', 'audio/aac', '-f', 'adts'], opus: ['-c:a', 'libopus', '-content_type', 'audio/ogg', '-f', 'ogg'], flac: ['-c:a', 'flac', '-content_type', 'audio/ogg', '-f', 'ogg'] }
let state = null, child = null, since = null, restarts = 0, failures = 0, lastError = null, level = { l: null, r: null, at: 0 }, standby = false, wanted = 0
/** When this program was killed, its ffmpeg may still be sending and would keep the place on the server taken. */
async function orphan() {
  const pid = Number(existsSync(SOUND) ? readFileSync(SOUND, 'utf8') : 0)
  if (!pid) return
  const r = WIN ? await run('tasklist', ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], 10e3) : await run('ps', ['-p', String(pid), '-o', 'args='], 10e3)
  if (/ffmpeg/i.test(r.text) && (WIN || r.text.includes('ORCA-Encoder/'))) { log('Stopping the sound of the previous run'); try { process.kill(pid) } catch { /* it has just ended */ } await sleep(1500) }
  rmSync(SOUND, { force: true })
}
const db = x => { const n = Number(x); return Number.isFinite(n) ? Math.round(n * 10) / 10 : -100 }
let ending = Promise.resolve()
function stopSound() {
  wanted++
  const c = child
  child = null; since = null
  if (!c) return
  // The server keeps the place taken until the old connection is closed, so the next one has to wait for that.
  ending = new Promise(r => { c.once('close', r); c.kill(WIN ? undefined : 'SIGTERM'); setTimeout(() => { if (c.exitCode === null) c.kill('SIGKILL'); setTimeout(r, 1000).unref() }, 3000).unref() })
}
async function startSound() {
  stopSound()
  const turn = wanted
  await ending
  if (turn !== wanted) return
  const c = state?.config, my = wanted
  if (!c?.enabled || !state.encoder) { lastError = c?.enabled ? 'The source has no address' : null; return }
  const e = standby && state.standby ? state.standby : state.encoder
  if (/[^\x21-\x7e]/.test(e.password + e.username)) { lastError = 'The password contains characters that cannot be sent'; return }
  const args = ['-hide_banner', '-nostats', '-loglevel', 'error', ...inputOf(c), '-vn', '-af', `volume=${c.gainDb ?? 0}dB,aresample=${c.sampleRate},aformat=channel_layouts=${c.channels === 1 ? 'mono' : 'stereo'},asetnsamples=${Math.round(c.sampleRate / 4)},astats=metadata=1:reset=1:measure_overall=none:measure_perchannel=RMS_level,ametadata=mode=print:file=-:direct=1`, '-ac', String(c.channels), ...(c.codec === 'flac' ? [] : ['-b:a', `${c.bitrateKbps}k`]), ...(CODEC[c.codec] ?? CODEC.mp3), ...(e.tls ? ['-tls', '1'] : []), '-user_agent', `ORCA-Encoder/${VERSION}`, `icecast://${encodeURIComponent(e.username)}:${encodeURIComponent(e.password)}@${e.host}:${e.port}${encodeURI(e.mount)}`]
  const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  try { writeFileSync(SOUND, String(p.pid ?? '')) } catch { /* only for cleaning up */ }
  let err = '', begun = Date.now(), buf = ''
  child = p; since = new Date().toISOString()
  p.stdout.on('data', d => { buf = (buf + d).slice(-4000); const l = [...buf.matchAll(/astats\.1\.RMS_level=(\S+)/g)].at(-1), r = [...buf.matchAll(/astats\.2\.RMS_level=(\S+)/g)].at(-1); if (l) level = { l: db(l[1]), r: r ? db(r[1]) : db(l[1]), at: Date.now() } })
  p.stderr.on('data', d => { err = (err + d).slice(-1500) })
  const gone = async why => {
    if (my !== wanted) return
    child = null; since = null; restarts++; lastError = why.replace(/icecast:\/\/\S+/g, 'the server').slice(0, 300); log('The sound has stopped:', lastError)
    failures = Date.now() - begun > 60e3 ? 1 : failures + 1
    // Three tries at the main server, then the other one in turn.
    if (state.standby && failures >= 3) standby = !standby
    await sleep(Math.min(15e3, 1000 * failures))
    if (my === wanted) startSound()
  }
  p.on('error', x => gone(x.code === 'ENOENT' ? 'FFmpeg is not installed' : x.message))
  p.on('close', () => gone(err.trim().split('\n').at(-1) || 'FFmpeg ended'))
}
/** Twenty seconds at most, and only where the studio has allowed it when pairing. */
async function record(seconds) {
  const cfg = read(), file = join(tmpdir(), `orca-test-${process.pid}.mp3`)
  if (!cfg.allowRecording) throw new Error('The studio has not allowed test recordings')
  const was = child !== null
  // Most sound cards on Windows can be opened only once.
  if (was) { stopSound(); await sleep(1000) }
  try {
    const r = await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...inputOf(state.config), '-t', String(Math.min(20, seconds)), '-af', `volume=${state.config.gainDb ?? 0}dB`, '-c:a', 'libmp3lame', '-b:a', '128k', file], 60e3)
    if (!r.ok) throw new Error(r.text.trim().split('\n').at(-1) || 'Recording failed')
    return readFileSync(file)
  } finally { rmSync(file, { force: true }); if (was) startSound() }
}

// ---- talking to the server -----------------------------------------------------------------------------------------
let results = []
async function call(cfg, path, init = {}) {
  const r = await fetch(`${cfg.server}/api/v1/studio-agent/${path}`, { ...init, headers: { Authorization: `Bearer ${cfg.token}`, ...init.headers }, signal: AbortSignal.timeout(20e3) })
  if (r.status === 401) throw Object.assign(new Error('This computer is no longer paired'), { gone: true })
  if (!r.ok) throw new Error(`The server answered ${r.status}`)
  return r
}
async function execute(cfg, c) {
  try {
    let result = null
    if (c.kind === 'restart') { failures = 0; standby = false; startSound() }
    else if (c.kind === 'devices') result = await devices()
    else if (c.kind === 'test-recording') { const b = await record(c.args.seconds ?? 10); await call(cfg, `recordings/${c.id}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: b }); result = { bytes: b.length } }
    else if (c.kind === 'update') { await update(cfg); results.push({ id: c.id, ok: true, result: null }); await sync(cfg); stopSound(); await ending; process.exit(75) }
    else if (c.kind === 'rollback') { if (!existsSync(PREVIOUS)) throw new Error('There is no previous version'); renameSync(PREVIOUS, CURRENT); results.push({ id: c.id, ok: true, result: null }); await sync(cfg); stopSound(); await ending; process.exit(75) }
    else throw new Error('Unknown command')
    results.push({ id: c.id, ok: true, result })
  } catch (e) { results.push({ id: c.id, ok: false, error: e.message }) }
}
async function update(cfg) {
  const r = await call(cfg, 'package'), body = Buffer.from(await r.arrayBuffer()), signature = Buffer.from(r.headers.get('x-orca-signature') ?? '', 'base64')
  if (!verify(null, body, createPublicKey({ key: Buffer.from(cfg.updateKey, 'base64'), format: 'der', type: 'spki' }), signature)) throw new Error('The update is not signed by the server this computer was paired with')
  if (createHash('sha256').update(body).digest('hex') === createHash('sha256').update(readFileSync(ME)).digest('hex')) throw new Error('This version is already installed')
  mkdirSync(DIR, { recursive: true }); writeFileSync(CURRENT + '.new', body); writeFileSync(PREVIOUS, readFileSync(ME)); rmSync(GOOD, { force: true }); renameSync(CURRENT + '.new', CURRENT)
}
let first = true
async function sync(cfg) {
  const sent = results, fresh = Date.now() - level.at < 3000
  const r = await (await call(cfg, 'sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: VERSION, revision: state?.revision ?? 0, report: { computer: hostname(), platform: platform(), running: child !== null, since, restarts, error: lastError, levelLeftDb: fresh ? level.l : null, levelRightDb: fresh ? level.r : null, standby, allowRecording: !!cfg.allowRecording, canRollback: existsSync(PREVIOUS) }, results: sent }) })).json()
  results = results.filter(x => !sent.includes(x))
  if (first) { first = false; try { writeFileSync(GOOD, VERSION) } catch { /* only a mark */ } }
  if (r.revision !== state?.revision) { state = { revision: r.revision, config: r.config, encoder: r.encoder, standby: r.standby }; save({ ...read(), state }); failures = 0; standby = false; log('New settings', r.revision); startSound() }
  for (const c of r.commands) void execute(cfg, c)
}
async function work() {
  const cfg = read()
  if (!cfg?.token) throw new Error('Pair this computer first')
  process.on('SIGTERM', () => { stopSound(); process.exit(0) }); process.on('SIGINT', () => { stopSound(); process.exit(0) })
  // The last known settings are enough to broadcast, even when the administration does not answer.
  state = cfg.state
  await orphan()
  if (state) startSound()
  for (;;) {
    try { await sync(cfg) } catch (e) { if (e.gone) { log(e.message); stopSound(); await sleep(60e3) } }
    await sleep(3000)
  }
}
/** Runs the newest version and goes back to the one before when the new one cannot reach the server. */
async function supervise() {
  let quick = 0, old = null
  const end = s => { old?.kill(s); setTimeout(() => process.exit(0), 500) }
  process.on('SIGTERM', () => end('SIGTERM')); process.on('SIGINT', () => end('SIGINT'))
  for (;;) {
    const file = existsSync(CURRENT) ? CURRENT : ME, begun = Date.now(), p = spawn(process.execPath, [file, 'work'], { stdio: 'inherit', windowsHide: true })
    old = p
    const back = () => { log('The new version does not work, going back'); if (existsSync(PREVIOUS)) renameSync(PREVIOUS, CURRENT); else rmSync(CURRENT, { force: true }); writeFileSync(GOOD, 'back') }
    const watch = setTimeout(() => { if (file === CURRENT && !existsSync(GOOD)) { back(); p.kill() } }, Number(process.env.ORCA_ENCODER_PROBATION ?? 90) * 1000)
    const code = await new Promise(r => { p.on('exit', r); p.on('error', () => r(1)) })
    clearTimeout(watch)
    if (code === 75) { quick = 0; continue }
    quick = Date.now() - begun < 30e3 ? quick + 1 : 0
    if (file === CURRENT && !existsSync(GOOD) && quick >= 3) { back(); quick = 0 }
    await sleep(Math.min(30e3, 2000 * (quick + 1)))
  }
}
function install() {
  if (!read()?.token) throw new Error('Pair this computer first')
  if (WIN) { execFileSync('schtasks', ['/create', '/f', '/sc', 'onlogon', '/tn', 'ORCA Encoder', '/tr', `"${process.execPath}" "${ME}" run`], { stdio: 'inherit' }); return log('It starts when the user signs in. Start it now with: schtasks /run /tn "ORCA Encoder"') }
  const unit = join(homedir(), '.config/systemd/user/orca-encoder.service')
  mkdirSync(join(homedir(), '.config/systemd/user'), { recursive: true })
  writeFileSync(unit, `[Unit]\nDescription=ORCA Encoder\nAfter=network-online.target sound.target\n\n[Service]\nExecStart="${process.execPath}" "${ME}" run\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`)
  log(`Written ${unit}. Turn it on with:\n  systemctl --user daemon-reload && systemctl --user enable --now orca-encoder && sudo loginctl enable-linger $USER`)
}

const [cmd, ...args] = process.argv.slice(2)
try {
  if (cmd === 'pair') await pair(args[0], args[1], args.includes('--allow-recording'))
  else if (cmd === 'run') await supervise()
  else if (cmd === 'work') await work()
  else if (cmd === 'devices') console.log((await devices()).map(d => `${d.format}  ${d.device}  ${d.name}`).join('\n') || 'No sound inputs were found')
  else if (cmd === 'install') install()
  else console.log(readFileSync(ME, 'utf8').split('*/')[0].split('\n').slice(2).map(l => l.replace(/^ \* ?/, '')).join('\n'))
} catch (e) { console.error(e.message); process.exit(1) }
