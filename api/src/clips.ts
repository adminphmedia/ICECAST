import { createHmac } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { q, one, type Row } from './db.ts'
import { derive, safeEqual } from './crypto.ts'
import { env } from './env.ts'
import { ApiError, invalid, notFound } from './errors.ts'
import { command, nodeOnline, waitCommand } from './live.ts'

/** Pieces of sound: recordings of incidents, excerpts of the archive, exports and shares. */
export const clipPath = (id: string) => `${env.dataDir}/clips/${id}`
const key = derive('signed-links')
const sign = (s: string) => createHmac('sha256', key).update(s).digest('base64url').slice(0, 32)
/** An audio element cannot send the sign-in, so it gets an address that works for a limited time. */
export function signed(path: string, seconds: number): { url: string; expiresAt: string } {
  const exp = Math.floor(Date.now() / 1000) + seconds
  return { url: `/api/v1${path}?exp=${exp}&sig=${sign(`${path}|${exp}`)}`, expiresAt: new Date(exp * 1000).toISOString() }
}
export function checkSigned(path: string, p: { exp: number; sig: string }): void {
  if (!safeEqual(p.sig, sign(`${path}|${p.exp}`)) || p.exp * 1000 < Date.now()) throw new ApiError(403, 'link_expired', 'The link has expired')
}
export const shareToken = (id: string) => `${id}.${sign(`share|${id}`)}`
export const shareId = (token: string) => { const [id, s] = token.split('.'); return id && s && safeEqual(s, sign(`share|${id}`)) ? id : null }
export const MIME: Record<string, string> = { mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav', mka: 'audio/x-matroska', png: 'image/png' }

export async function storeClip(id: string, body: Readable, ext: string): Promise<number> {
  await mkdir(`${env.dataDir}/clips`, { recursive: true })
  const tmp = `${clipPath(id)}.part`
  try { await pipeline(body, createWriteStream(tmp, { mode: 0o600 })); await rename(tmp, clipPath(id)) } finally { await rm(tmp, { force: true }) }
  const size = (await stat(clipPath(id))).size
  await q("update clips set status='ready', ext=$2, size_bytes=$3, error=null where id=$1", [id, ext, size])
  return size
}
export async function deleteClips(where: string, params: unknown[] = []): Promise<void> {
  for (const c of await q(`delete from clips where ${where} returning id`, params)) await rm(clipPath(c.id), { force: true })
}
/** With ranges, so that a player can seek. */
export async function sendClip(req: FastifyRequest, rep: FastifyReply, c: Row, download: boolean): Promise<unknown> {
  const size = await stat(clipPath(c.id)).then(s => s.size, () => { throw notFound() }), m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  const name = `${(c.name ?? 'orca').replace(/[/\\\0-\x1f"]/g, '_')}.${c.ext}`
  rep.type(MIME[c.ext] ?? 'application/octet-stream').header('Accept-Ranges', 'bytes').header('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`)
  let start = 0, end = size - 1
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])) } else start = Math.max(0, size - Number(m[2]))
    if (start > end) return rep.code(416).header('Content-Range', `bytes */${size}`).send()
    rep.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  rep.header('Content-Length', end - start + 1)
  return rep.send(createReadStream(clipPath(c.id), { start, end }))
}

export type ClipRequest = { station: Row; kind: 'play' | 'export' | 'share' | 'spectrogram' | 'podcast'; point: string; from: Date; to: Date; format: string; name: string; createdBy: string; expiresAt: Date | null; passwordHash?: string | null; downloadable?: boolean }
export async function segments(stationId: string, point: string, from: Date, to: Date): Promise<Row[]> {
  return q('select * from archive_segments where station_id=$1 and point=$2 and started_at<$4 and ended_at>$3 order by started_at', [stationId, point, from, to])
}
/** Asks the server that holds the recording to cut out a period. The clip is ready when the server has sent the file. */
export async function cut(r: ClipRequest): Promise<Row> {
  const list = await segments(r.station.id, r.point, r.from, r.to)
  if (!list.length) throw invalid('from', 'no_recording', 'Nothing was recorded in this period')
  const node = list[0]!.node_id, parts = list.filter(s => s.node_id === node)
  if (!nodeOnline(node)) throw new ApiError(502, 'node_offline', 'The server with the recordings is offline')
  const c = (await one('insert into clips(station_id,kind,name,point,format,from_at,to_at,expires_at,password_hash,downloadable,created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *', [r.station.id, r.kind, r.name, r.point, r.format, r.from, r.to, r.expiresAt, r.passwordHash ?? null, r.downloadable ?? true, r.createdBy]))!
  const id = await command(node, 'archive.extract', { clipId: c.id, stationId: r.station.id, from: r.from.toISOString(), to: r.to.toISOString(), format: r.format, segments: parts.map(s => ({ path: s.path, startedAt: s.started_at, endedAt: s.ended_at, codec: s.codec })) })
  void waitCommand(id, 3600_000).then(async x => { if (x?.status !== 'done') await q("update clips set status='failed', error=$2 where id=$1 and status='preparing'", [c.id, x?.error ?? 'No answer from the server']) }).catch(() => {})
  return c
}
export async function waitClip(id: string, ms: number): Promise<Row> {
  for (const end = Date.now() + ms; ;) {
    const c = await one('select * from clips where id=$1', [id])
    if (!c) throw notFound()
    if (c.status === 'failed') throw new ApiError(502, 'extract_failed', c.error ?? 'The recording could not be read')
    if (c.status === 'ready' || Date.now() > end) return c
    await new Promise(r => setTimeout(r, 200))
  }
}
