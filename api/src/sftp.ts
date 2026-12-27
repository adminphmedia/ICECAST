import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { open, rm, type FileHandle } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import ssh2, { type Attributes, type Connection, type FileEntry, type SFTPWrapper } from 'ssh2'
import type { FastifyBaseLogger } from 'fastify'
import { q, one, type Row } from './db.ts'
import { verifyPassword } from './crypto.ts'
import { env } from './env.ts'
import { touchNode } from './compile.ts'
import { readTags, storageUse } from './library.ts'
import { mediaPath, storeMedia } from './media.ts'

const { Server, utils } = ssh2, { STATUS_CODE: S, OPEN_MODE: M } = utils.sftp
const AUDIO = /\.(mp3|aac|m4a|ogg|oga|opus|flac|wav)$/i

/** The library of a station as folders. Programs for scheduling music copy whole trees of files this way. */
export function startSftp(port: number, log: FastifyBaseLogger): () => void {
  const keyFile = `${env.dataDir}/sftp-host-key`
  if (!existsSync(keyFile)) { mkdirSync(env.dataDir, { recursive: true }); writeFileSync(keyFile, utils.generateKeyPairSync('ed25519').private, { mode: 0o600 }) }
  const failures = new Map<string, { n: number; at: number }>()
  const server = new Server({ hostKeys: [readFileSync(keyFile)], ident: 'ORCA' }, (c, info) => session(c, info.ip, failures, log))
  server.on('error', (err: Error) => log.error({ err }, 'sftp')).listen(port, '0.0.0.0')
  return () => server.close()
}
function session(c: Connection, ip: string, failures: Map<string, { n: number; at: number }>, log: FastifyBaseLogger): void {
  let user: Row | null = null
  c.on('error', () => {})
  c.on('authentication', async ctx => {
    try {
      const f = failures.get(ip)
      if (f && f.n >= 10 && Date.now() - f.at < 900e3) return ctx.reject()
      const u = await one('select u.*, s.node_id from sftp_users u join stations s on s.id=u.station_id where u.username=$1 and u.enabled and s.active', [ctx.username])
      let ok = false
      if (ctx.method === 'password') ok = !!u?.password_hash && await verifyPassword(ctx.password, u.password_hash)
      else if (ctx.method === 'publickey' && u?.public_key) {
        const k = utils.parseKey(u.public_key)
        if (!(k instanceof Error)) { const mine = k.getPublicSSH(); ok = mine.length === ctx.key.data.length && timingSafeEqual(mine, ctx.key.data) && (!ctx.signature || k.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true) }
      } else return ctx.reject(['password', 'publickey'])
      if (!ok) { failures.set(ip, { n: (f && Date.now() - f.at < 900e3 ? f.n : 0) + 1, at: Date.now() }); return ctx.reject(['password', 'publickey']) }
      if (ctx.method === 'password' || ctx.signature) { user = u; failures.delete(ip) }
      ctx.accept()
    } catch { ctx.reject() }
  })
  c.on('ready', () => { void q('update sftp_users set last_login_at=now() where id=$1', [user!.id]); c.on('session', accept => { accept().on('sftp', a => files(a(), user!, log)) }) })
}

type Open = { read: FileHandle; size: number } | { write: FileHandle; tmp: string; path: string; written: number } | { list: FileEntry[]; sent: boolean }
const clean = (p: string) => '/' + p.split('/').reduce<string[]>((a, x) => { if (x === '..') a.pop(); else if (x && x !== '.') a.push(x); return a }, []).join('/')
function files(s: SFTPWrapper, u: Row, log: FastifyBaseLogger): void {
  const st = u.station_id as string, handles = new Map<number, Open>(), made = new Set<string>()
  let next = 1
  const all = () => q("select * from media_files where station_id=$1 and kind='music'", [st]), full = (m: Row) => `/${m.meta.folder ? `${m.meta.folder}/` : ''}${m.name}`
  const dirs = (l: Row[]) => { const d = new Set(['/', ...made]); for (const m of l) { const p = (m.meta.folder ?? '').split('/').filter(Boolean); p.forEach((_: string, i: number) => d.add('/' + p.slice(0, i + 1).join('/'))) } return d }
  const attrs = (m: Row | null): Attributes => { const t = m ? Math.floor(m.created_at.getTime() / 1000) : Math.floor(Date.now() / 1000); return { mode: m ? 0o100644 : 0o040755, uid: 0, gid: 0, size: m ? Number(m.size_bytes) : 0, atime: t, mtime: t } }
  const put = (o: Open) => { const h = Buffer.alloc(4); h.writeUInt32BE(next); handles.set(next++, o); return h }, get = (h: Buffer) => h.length === 4 ? handles.get(h.readUInt32BE()) : undefined
  const safe = (id: number, f: () => Promise<void>) => void f().catch(err => { log.warn({ err: (err as Error).message }, 'sftp'); s.status(id, S.FAILURE, (err as Error).message.slice(0, 200)) })
  const stat = (id: number, path: string) => safe(id, async () => { const p = clean(path), l = await all(), m = l.find(x => full(x) === p); if (m) s.attrs(id, attrs(m)); else if (dirs(l).has(p)) s.attrs(id, attrs(null)); else s.status(id, S.NO_SUCH_FILE) })
  s.on('REALPATH', (id, p) => { const n = clean(p); s.name(id, [{ filename: n, longname: n, attrs: attrs(null) }]) })
  s.on('STAT', stat).on('LSTAT', stat).on('FSTAT', (id, h) => { const o = get(h); s.attrs(id, { ...attrs(null), mode: 0o100644, size: o && 'size' in o ? o.size : o && 'written' in o ? o.written : 0 }) })
  s.on('SETSTAT', id => s.status(id, S.OK)).on('FSETSTAT', id => s.status(id, S.OK))
  s.on('OPENDIR', (id, p) => safe(id, async () => {
    const at = clean(p), l = await all(), d = dirs(l), pre = at === '/' ? '/' : `${at}/`
    if (!d.has(at)) return void s.status(id, S.NO_SUCH_FILE)
    const line = (n: string, a: Attributes) => ({ filename: n, longname: `${a.mode & 0o040000 ? 'd' : '-'}rw-r--r-- 1 orca orca ${a.size} ${new Date(a.mtime * 1000).toUTCString().slice(8, 11)} ${new Date(a.mtime * 1000).getUTCDate()} ${new Date(a.mtime * 1000).getUTCFullYear()} ${n}`, attrs: a })
    s.handle(id, put({ sent: false, list: [...[...d].filter(x => x !== '/' && x.startsWith(pre) && !x.slice(pre.length).includes('/') && x !== at).map(x => line(x.slice(pre.length), attrs(null))), ...l.filter(m => full(m).startsWith(pre) && !full(m).slice(pre.length).includes('/')).map(m => line(m.name, attrs(m)))] }))
  }))
  s.on('READDIR', (id, h) => { const o = get(h); if (!o || !('list' in o)) return void s.status(id, S.FAILURE); if (o.sent || !o.list.length) return void s.status(id, S.EOF); const part = o.list.splice(0, 100); if (!o.list.length) o.sent = true; s.name(id, part) })
  s.on('OPEN', (id, p, flags) => safe(id, async () => {
    const path = clean(p)
    if (flags & M.WRITE) {
      if (!AUDIO.test(path)) return void s.status(id, S.PERMISSION_DENIED, 'Only audio files can be stored here')
      const quota = (await one("select (data->>'storageQuotaBytes')::float8 b from stations where id=$1", [st]))?.b
      if (quota && (await storageUse(st)).usedBytes >= quota) return void s.status(id, S.FAILURE, 'The storage of the station is full')
      mkdirSync(`${env.dataDir}/media`, { recursive: true })
      const tmp = `${env.dataDir}/media/sftp-${createHash('sha256').update(`${st}${path}${Math.random()}`).digest('hex').slice(0, 24)}.part`
      return void s.handle(id, put({ write: await open(tmp, 'w', 0o600), tmp, path, written: 0 }))
    }
    const m = (await all()).find(x => full(x) === path)
    if (!m) return void s.status(id, S.NO_SUCH_FILE)
    s.handle(id, put({ read: await open(mediaPath(m.id), 'r'), size: Number(m.size_bytes) }))
  }))
  s.on('READ', (id, h, off, len) => safe(id, async () => { const o = get(h); if (!o || !('read' in o)) return void s.status(id, S.FAILURE); if (off >= o.size) return void s.status(id, S.EOF); const b = Buffer.alloc(Math.min(len, 1 << 18)), r = await o.read.read(b, 0, b.length, off); if (r.bytesRead) s.data(id, b.subarray(0, r.bytesRead)); else s.status(id, S.EOF) }))
  s.on('WRITE', (id, h, off, data) => safe(id, async () => { const o = get(h); if (!o || !('write' in o)) return void s.status(id, S.FAILURE); if (off + data.length > 500 << 20) return void s.status(id, S.FAILURE, 'The file is larger than 500 MB'); await o.write.write(data, 0, data.length, off); o.written = Math.max(o.written, off + data.length); s.status(id, S.OK) }))
  s.on('CLOSE', (id, h) => safe(id, async () => {
    const o = get(h)
    handles.delete(h.readUInt32BE())
    if (o && 'read' in o) await o.read.close()
    if (o && 'write' in o) {
      await o.write.close()
      try {
        const cut = o.path.lastIndexOf('/'), folder = o.path.slice(1, Math.max(1, cut)), name = o.path.slice(cut + 1), old = (await all()).find(x => full(x) === o.path)
        const m = await readTags(await storeMedia({ filename: name, file: createReadStream(o.tmp) }, 'music', st), folder)
        if (old) {
          // A file sent again keeps its places in the playlists.
          for (const p of await q('select * from playlists where station_id=$1', [st])) if (p.data.fileIds.includes(old.id)) await q('update playlists set data=$2 where id=$1', [p.id, JSON.stringify({ ...p.data, fileIds: p.data.fileIds.map((x: string) => x === old.id ? m.id : x) })])
          await q('delete from media_files where id=$1', [old.id]); await rm(mediaPath(old.id), { force: true })
        }
        later(u.node_id)
      } finally { await rm(o.tmp, { force: true }) }
    }
    s.status(id, S.OK)
  }))
  s.on('REMOVE', (id, p) => safe(id, async () => { const m = (await all()).find(x => full(x) === clean(p)); if (!m) return void s.status(id, S.NO_SUCH_FILE); await q('delete from media_files where id=$1', [m.id]); await rm(mediaPath(m.id), { force: true }); later(u.node_id); s.status(id, S.OK) }))
  s.on('MKDIR', (id, p) => { made.add(clean(p)); s.status(id, S.OK) })
  s.on('RMDIR', (id, p) => safe(id, async () => { const at = clean(p); if ((await all()).some(m => full(m).startsWith(`${at}/`))) return void s.status(id, S.FAILURE, 'The folder is not empty'); made.delete(at); s.status(id, S.OK) }))
  s.on('RENAME', (id, a, b) => safe(id, async () => {
    const from = clean(a), to = clean(b), l = await all(), hit = l.filter(m => full(m) === from || full(m).startsWith(`${from}/`))
    if (!hit.length && !made.has(from)) return void s.status(id, S.NO_SUCH_FILE)
    if (l.some(m => full(m) === to)) return void s.status(id, S.FAILURE, 'The name is already used')
    for (const m of hit) { const n = to + full(m).slice(from.length), cut = n.lastIndexOf('/'); await q('update media_files set name=$2, meta=$3 where id=$1', [m.id, n.slice(cut + 1), JSON.stringify({ ...m.meta, folder: n.slice(1, Math.max(1, cut)) })]) }
    if (made.delete(from)) made.add(to)
    later(u.node_id); s.status(id, S.OK)
  }))
  s.on('close', () => { for (const o of handles.values()) { if ('read' in o) void o.read.close().catch(() => {}); if ('write' in o) { void o.write.close().catch(() => {}); rmSync(o.tmp, { force: true }) } } handles.clear() })
}
/** Hundreds of files copied at once are announced to the server together. */
const waiting = new Map<string, NodeJS.Timeout>()
function later(node: string): void { clearTimeout(waiting.get(node)); waiting.set(node, setTimeout(() => { waiting.delete(node); void touchNode(node).catch(() => {}) }, 3000)) }
