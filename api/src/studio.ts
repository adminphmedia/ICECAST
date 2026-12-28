import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import type { WebSocket } from 'ws'
import { one, type Row } from './db.ts'
import { derive, sha256 } from './crypto.ts'
import { env } from './env.ts'
import { bus, listenersOf, stationReport } from './live.ts'
import { q } from './db.ts'
import { WebmToOgg } from './ogg.ts'
import { encoderOf } from './routes/playout.ts'

// ---- a studio in the browser ---------------------------------------------------------------------------------------
export type Session = { id: string; stationId: string; stationName: string; sourceId: string; sourceName: string; username: string; startedAt: Date; bytes: number; close: (why: string) => void }
export const sessions = new Map<string, Session>()

/** Connects to Icecast the way a studio program does and passes the sound on. */
async function openMount(st: Row, s: Row, name: string, type: string): Promise<{ socket: Socket; dead: Promise<string> }> {
  const e = await encoderOf({ station_id: st.id, source_id: s.id }), n = await one('select token_hash from nodes where id=$1', [st.node_id])
  if (!e) throw new Error('The source has no mount or password')
  const near = !!env.localNodeToken && n?.token_hash === sha256(env.localNodeToken), host = near ? env.localNodeHost : e.host
  return new Promise((done, fail) => {
    const socket = e.tls && !near ? tlsConnect({ host, port: e.port, servername: host }) : connect({ host, port: e.port }), t = setTimeout(() => socket.destroy(new Error('Icecast does not answer')), 8000)
    let head = '', open = false, end: (why: string) => void = () => {}
    const dead = new Promise<string>(r => { end = r })
    socket.setNoDelay(true)
    socket.once(e.tls && !near ? 'secureConnect' : 'connect', () => socket.write(`PUT ${encodeURI(e.mount)} HTTP/1.1\r\nHost: ${host}:${e.port}\r\nAuthorization: Basic ${Buffer.from(`${e.username}:${e.password}`).toString('base64')}\r\nUser-Agent: ORCA-WebStudio/1\r\nContent-Type: ${type}\r\nIce-Public: 0\r\nIce-Name: ${encodeURIComponent(name)}\r\nExpect: 100-continue\r\n\r\n`))
    socket.on('data', d => {
      if (open) return
      head += d.toString('latin1')
      const code = /^HTTP\/1\.\d (\d{3})/.exec(head)?.[1]
      if (!code || !head.includes('\r\n\r\n')) return
      clearTimeout(t)
      if (code === '100' || code === '200') { open = true; done({ socket, dead }) } else { socket.destroy(); fail(new Error(code === '401' ? 'Icecast refused the password of the source' : code === '403' || code === '409' ? 'Somebody else is already broadcasting to this source' : `Icecast answered ${code}`)) }
    })
    socket.on('error', x => { clearTimeout(t); fail(x); end(x.message) }); socket.on('close', () => { clearTimeout(t); fail(new Error('Icecast closed the connection')); end('closed') })
  })
}
/** The browser first says what it will send, then sends pieces of the recording, and between them the names of songs. */
export function serve(ws: WebSocket, x: { id: string; st: Row; s: Row; username: string }, title: (artist: string | null, title: string, fileId: string | null) => Promise<void>): void {
  let conv: WebmToOgg | null = null, link: Awaited<ReturnType<typeof openMount>> | null = null, started = false, over = false, chain = Promise.resolve()
  const say = (o: object) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(o)) }, ses: Session = { id: x.id, stationId: x.st.id, stationName: x.st.name, sourceId: x.s.id, sourceName: x.s.data.name, username: x.username, startedAt: new Date(), bytes: 0, close: why => stop(why) }
  const stop = (why: string) => { if (over) return; over = true; clearInterval(stats); clearTimeout(idle); say({ type: 'ended', reason: why }); if (link) { try { if (conv) link.socket.write(conv.end()) } catch { /* going away anyway */ } link.socket.end() } sessions.delete(x.id); bus.emit('studio', x.st.id); setTimeout(() => ws.close(1000), 200) }
  let idle = setTimeout(() => stop('no_sound'), 20_000)
  const stats = setInterval(() => void (async () => {
    const r = stationReport(x.st.node_id, x.st.id), outs = await q('select * from outputs where station_id=$1 and enabled', [x.st.id])
    say({ type: 'state', connected: !!link, received: !!r?.sources[x.s.id]?.up, onAir: !!r && Object.values(r.outputs).some(o => o.source === x.s.id), listeners: listenersOf(x.st, outs), seconds: Math.round((Date.now() - ses.startedAt.getTime()) / 1000), bytes: ses.bytes, waitingBytes: link?.socket.writableLength ?? 0 })
  })().catch(() => {}), 2000)
  ws.on('message', (data: Buffer, binary: boolean) => {
    chain = chain.then(async () => {
      if (over) return
      if (!binary) {
        const m = JSON.parse(data.toString()) as { type?: string; mime?: string; artist?: string | null; title?: string; /** A song from the library; its details then go to the history and the reports. */ fileId?: string }
        if (m.type === 'start' && !started) {
          started = true
          const mime = String(m.mime ?? '').toLowerCase()
          if (!/^(audio|video)\/webm|^audio\/ogg/.test(mime)) { say({ type: 'error', code: 'unsupported_format', message: 'The browser has to record audio/webm or audio/ogg with Opus' }); return stop('unsupported_format') }
          conv = mime.includes('ogg') ? null : new WebmToOgg()
          link = await openMount(x.st, x.s, x.st.name, 'audio/ogg')
          void link.dead.then(why => stop(why === 'closed' ? 'icecast_closed' : why))
          sessions.set(x.id, ses); bus.emit('studio', x.st.id); say({ type: 'live' })
        } else if (m.type === 'meta' && typeof m.title === 'string' && m.title.trim()) await title(m.artist?.trim().slice(0, 200) || null, m.title.trim().slice(0, 200), /^[0-9a-f-]{36}$/.test(m.fileId ?? '') ? m.fileId! : null)
        else if (m.type === 'stop') stop('stopped')
        return
      }
      if (!link) return
      clearTimeout(idle); idle = setTimeout(() => stop('no_sound'), 20_000)
      ses.bytes += data.length
      // A connection that cannot keep up would only grow in memory.
      if (link.socket.writableLength > 4e6) return stop('too_slow')
      const b = conv ? conv.push(data) : data
      if (b.length) link.socket.write(b)
    }).catch(e => { say({ type: 'error', code: 'failed', message: (e as Error).message }); stop('failed') })
  })
  ws.on('close', () => stop('disconnected')); ws.on('error', () => stop('disconnected'))
}

// ---- program for a computer in the studio --------------------------------------------------------------------------
const FILE = new URL('../../encoder/orca-encoder.mjs', import.meta.url)
let pack: { body: Buffer; version: string; sha256: string; signature: string } | null = null
/** The program accepts only an update signed with the key it learned when it was paired. */
const key = () => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), createHash('sha256').update(derive('studio-update')).digest()]), format: 'der', type: 'pkcs8' })
export const updateKey = () => createPublicKey(key()).export({ format: 'der', type: 'spki' }).toString('base64')
export function studioPackage() {
  if (!pack) { const body = readFileSync(FILE); pack = { body, version: /const VERSION = '([\d.]+)'/.exec(body.toString())![1]!, sha256: createHash('sha256').update(body).digest('hex'), signature: sign(null, body, key()).toString('base64') } }
  return pack
}
