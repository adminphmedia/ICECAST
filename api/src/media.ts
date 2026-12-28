import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { type Readable, Transform } from 'node:stream'
import type { MultipartFile } from '@fastify/multipart'
import { one, type Row } from './db.ts'
import { env } from './env.ts'
import { ApiError, invalid } from './errors.ts'

const TYPES: Record<string, string> = { mp3: 'audio/mpeg', aac: 'audio/aac', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav' }
/** What browsers record. Only for voices, which are mixed by FFmpeg before they are played. */
const RECORDED: Record<string, string> = { webm: 'audio/webm' }
export const mediaPath = (id: string) => `${env.dataDir}/media/${id}`

function looksLikeAudio(b: Buffer): boolean {
  const s = b.toString('latin1', 0, 12)
  return s.startsWith('ID3') || s.startsWith('OggS') || s.startsWith('fLaC') || (s.startsWith('RIFF') && s.slice(8) === 'WAVE') || s.slice(4, 8) === 'ftyp' || b.readUInt32BE(0) === 0x1a45dfa3 || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)
}

type Incoming = Pick<MultipartFile, 'filename'> & { file: Readable & { truncated?: boolean } }
export async function storeMedia(file: Incoming, kind: string, stationId: string | null): Promise<Row> {
  const name = file.filename.replaceAll(/[/\\\0-\x1f]/g, '_').slice(-200), ext = name.split('.').pop()!.toLowerCase()
  const big = kind === 'episode', limit = big ? '2 GB' : '100 MB', type = TYPES[ext] ?? (kind === 'voicetrack' ? RECORDED[ext] : undefined)
  if (!type) { file.file.resume(); throw invalid('file', 'unsupported_type', `Use one of: ${Object.keys(TYPES).join(', ')}`) }
  await mkdir(`${env.dataDir}/media`, { recursive: true })
  const id = randomUUID(), tmp = `${mediaPath(id)}.part`, hash = createHash('sha256')
  let size = 0, head = Buffer.alloc(0)
  try {
    await pipeline(file.file, new Transform({ transform(c: Buffer, _e, cb) { hash.update(c); size += c.length; if (head.length < 12) head = Buffer.concat([head, c.subarray(0, 12)]); cb(null, c) } }), createWriteStream(tmp))
    if (file.file.truncated) throw new ApiError(400, 'validation_failed', `The file is larger than ${limit}`, [{ path: 'file', code: 'too_large', message: `The file is larger than ${limit}` }])
    if (!looksLikeAudio(head)) throw invalid('file', 'not_audio', 'This is not an audio file')
    await rename(tmp, mediaPath(id))
  } finally { await rm(tmp, { force: true }) }
  return (await one('insert into media_files(id,station_id,kind,name,size_bytes,content_type,sha256) values ($1,$2,$3,$4,$5,$6,$7) returning *', [id, stationId, kind, name, size, type, hash.digest('hex')]))!
}
export const mediaView = (f: Row) => ({ id: f.id, name: f.name, kind: f.kind, sizeBytes: f.size_bytes, contentType: f.content_type, createdAt: f.created_at, path: `/files/${f.id}.${f.name.split('.').pop().toLowerCase()}` })
