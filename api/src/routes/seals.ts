import { type App, z, Id, page, Paging } from '../http.ts'
import { createHash, randomBytes } from 'node:crypto'
import { q, one, type Row } from '../db.ts'
import { audit, stationOf } from '../auth.ts'
import { decrypt, encrypt } from '../crypto.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { archiveStorage } from '../compile.ts'
import { nodeOnline } from '../live.ts'
import { run } from './nodes.ts'

/** Archive that nobody can change without it being seen: every day gets a list of its files with their checksums, and every list holds the checksum of the one before. */
const Sealing = z.object({ enabled: z.boolean(), keepDays: z.number().int().min(1).max(3650) })
const Stamp = z.object({ url: z.url({ protocol: /^https?$/ }).max(500).nullable(), username: z.string().max(200).default(''), password: z.string().max(500).default('') })
const MASK = '********', sha = (t: string | Buffer) => createHash('sha256').update(t).digest('hex')

// ---- time stamps (RFC 3161) --------------------------------------------------------------------------------------------
const der = (tag: number, ...v: Buffer[]): Buffer => { const b = Buffer.concat(v), n = b.length; return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), b]) }
export function stampRequest(hash: string, nonce: Buffer): Buffer {
  return der(0x30, der(2, Buffer.from([1])), der(0x30, der(0x30, der(6, Buffer.from('608648016503040201', 'hex')), der(5)), der(4, Buffer.from(hash, 'hex'))), der(2, nonce), der(1, Buffer.from([255])))
}
/** Reads the answer. The signature itself is checked with the certificate of the authority, for example by openssl; here only that it is about our list. */
export function readStamp(b: Buffer, hash: string, nonce: Buffer): Date {
  const len = (p: number): [number, number] => b[p]! < 128 ? [b[p]!, p + 1] : [b.readUIntBE(p + 1, b[p]! & 127), p + 1 + (b[p]! & 127)]
  if (b[0] !== 0x30 || b.length < 9) throw new Error('The answer is not a time stamp')
  const [, a] = len(1), [, s] = len(a + 1), status = b[a] === 0x30 && b[s] === 2 ? b[s + 2]! : 9
  if (status > 1) throw new Error(`The authority refused the request (${status})`)
  if (!b.includes(Buffer.from(hash, 'hex')) || !b.includes(nonce)) throw new Error('The time stamp belongs to something else')
  const at = b.indexOf(nonce), t = [...b.toString('latin1', 0, at).matchAll(/\x18[\x0d-\x1f](\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:\.\d+)?Z/g)].at(-1)
  if (!t) throw new Error('The time is missing in the time stamp')
  return new Date(Date.UTC(+t[1]!, +t[2]! - 1, +t[3]!, +t[4]!, +t[5]!, +t[6]!))
}
type StampSettings = { url: string | null; username: string; passwordEnc: string | null }
const stamping = async (): Promise<StampSettings> => ({ url: null, username: '', passwordEnc: null, ...(await one("select value from settings where key='timestamping'"))?.value })
async function stamp(hash: string, s: StampSettings): Promise<{ token: Buffer; time: Date }> {
  // The first byte keeps the number positive and without padding.
  const nonce = randomBytes(8); nonce[0] = nonce[0]! & 0x7f | 0x40
  const r = await fetch(s.url!, { method: 'POST', signal: AbortSignal.timeout(20_000), headers: { 'Content-Type': 'application/timestamp-query', Accept: 'application/timestamp-reply', ...(s.username ? { Authorization: `Basic ${Buffer.from(`${s.username}:${s.passwordEnc ? decrypt(s.passwordEnc) : ''}`).toString('base64')}` } : {}) }, body: new Uint8Array(stampRequest(hash, nonce)) })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const token = Buffer.from(await r.arrayBuffer()); return { token, time: readStamp(token, hash, nonce) }
}

// ---- lists ----------------------------------------------------------------------------------------------------------------
const view = (r: Row) => ({ id: r.id as string, number: r.number as number, day: r.day as string, files: r.files as number, bytes: Number(r.bytes), sha256: r.sha256 as string, previous: r.previous as string | null, createdAt: r.created_at as Date, keepUntil: r.keep_until as Date, stamped: !!r.token, stampedAt: r.stamped_at as Date | null, stampError: r.stamp_error as string | null, copied: r.copied as boolean })
const COLS = "id, station_id, number, to_char(day,'YYYY-MM-DD') as day, files, bytes, sha256, previous, created_at, keep_until, token, stamped_at, stamp_error, copied, manifest"
/** Makes the list of everything that is recorded and not listed yet, up to the end of the given day. */
export async function seal(st: Row, until: Date): Promise<Row | null> {
  const list = await q('select * from archive_segments where station_id=$1 and seal_id is null and ended_at<=$2 and not damaged order by started_at, point, id', [st.id, until]); if (!list.length) return null
  const last = await one('select number, sha256 from archive_seals where station_id=$1 order by number desc limit 1', [st.id]), number = (last?.number ?? 0) + 1, day = new Date(until.getTime() - 1).toISOString().slice(0, 10)
  const manifest = JSON.stringify({ format: 'orca-archive-1', station: { id: st.id, name: st.name }, number, day, previous: last?.sha256 ?? null, files: list.map(s => ({ path: s.path, point: s.point, from: s.started_at, to: s.ended_at, bytes: Number(s.size_bytes), sha256: s.sha256 })) }, null, 1)
  const keep = new Date(Date.now() + st.recording.seal.keepDays * 86400e3)
  const r = (await one(`with x as (insert into archive_seals(station_id,node_id,number,day,files,bytes,sha256,previous,manifest,keep_until) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *), y as (update archive_segments set seal_id=x.id, keep_until=$10 from x where archive_segments.id=any($11)) select ${COLS} from x`, [st.id, st.node_id, number, day, list.length, list.reduce((n, s) => n + Number(s.size_bytes), 0), sha(manifest), last?.sha256 ?? null, manifest, keep, list.map(s => s.id)]))!
  await finishSeal(r)
  return r
}
/** Time stamp and copy to the storage. Both are tried again until they work. */
async function finishSeal(r: Row): Promise<void> {
  const s = await stamping()
  if (!r.token && s.url) try { const t = await stamp(r.sha256, s); await q('update archive_seals set token=$2, stamped_at=$3, stamp_error=null where id=$1', [r.id, t.token, t.time]); r.token = t.token } catch (e) { await q('update archive_seals set stamp_error=$2 where id=$1', [r.id, (e as Error).message.slice(0, 300)]) }
  const st = await one('select node_id from stations where id=$1', [r.station_id])
  if (!r.copied && st && nodeOnline(st.node_id)) try { await run(st.node_id, 'archive.seal', { stationId: r.station_id, name: `${String(r.number).padStart(6, '0')}-${r.day}`, manifest: r.manifest, token: r.token ? Buffer.from(r.token).toString('base64') : null }, 60_000); await q('update archive_seals set copied=true where id=$1', [r.id]) } catch { /* the next round */ }
}
export async function tendSeals(): Promise<void> {
  // Two hours are enough for the last recording of the day, also with files of an hour.
  const day = new Date(Date.now() - 2 * 3600e3); day.setUTCHours(0, 0, 0, 0)
  for (const st of await q("select * from stations where (recording->'seal'->>'enabled')::boolean")) if (!await one('select 1 from archive_seals where station_id=$1 and day>=$2::date-1', [st.id, day.toISOString().slice(0, 10)])) await seal(st, day)
  const s = await stamping()
  for (const r of await q(`select ${COLS} from archive_seals where created_at>now()-interval '30 days' and (not copied or ($1 and token is null)) order by created_at limit 50`, [!!s.url])) await finishSeal(r)
}
/** Goes through the lists of a station: does every one follow the one before, and do the files that should exist still have their checksums? */
async function verifyChain(st: Row) {
  const list = await q(`select ${COLS} from archive_seals where station_id=$1 order by number`, [st.id]), problems: { number: number; day: string; type: 'changed' | 'missing_list' | 'broken_chain' | 'missing_file' | 'changed_file'; path: string | null }[] = []
  const have = new Map((await q('select path, sha256, damaged from archive_segments where station_id=$1 and seal_id is not null', [st.id])).map(s => [s.path as string, s])); let before: Row | null = null, files = 0
  for (const r of list) {
    const add = (type: typeof problems[number]['type'], path: string | null = null) => { if (problems.length < 200) problems.push({ number: r.number, day: r.day, type, path }) }
    if (sha(r.manifest) !== r.sha256) add('changed')
    if (r.number !== (before?.number ?? 0) + 1) add('missing_list')
    const m = JSON.parse(r.manifest); if (m.previous !== (before?.sha256 ?? null)) add('broken_chain')
    if (r.keep_until > new Date()) for (const f of m.files) { files++; const x = have.get(f.path); if (!x) add('missing_file', f.path); else if (x.damaged || x.sha256 !== f.sha256) add('changed_file', f.path) }
    before = r
  }
  return { ok: !problems.length, lists: list.length, files, problems, checkedAt: new Date() }
}

export default async function (app: App) {
  const R = { config: { perm: 'archive:read' as const } }, W = { config: { perm: 'archive:write' as const } }, SYS = { config: { perm: 'system:write' as const } }
  const settingsOf = async (st: Row) => {
    const s = await archiveStorage(), n = (await one('select count(*) n, count(token) t, count(*) filter (where copied) c, max(keep_until) k, max(created_at) a from archive_seals where station_id=$1', [st.id]))!, time = await stamping(), lock = s?.type === 's3' ? s.lockDays : null
    const set = { enabled: false, keepDays: 90, ...st.recording?.seal } as z.infer<typeof Sealing>
    return { ...set, lists: n.n as number, stamped: n.t as number, copied: n.c as number, lastAt: n.a as Date | null, keepUntil: n.k as Date | null, timestamping: !!time.url, storage: (s?.type ?? 'none') as 'none' | 'nas' | 's3', lockDays: lock, advice: [...(s?.type === 's3' ? lock ? lock < set.keepDays ? ['lock_shorter' as const] : [] : ['no_lock' as const] : ['no_s3' as const]), ...(time.url ? [] : ['no_timestamps' as const]), ...((st.recording?.storage ?? 'local') === 'local' ? ['only_local' as const] : [])] }
  }
  app.get('/stations/:id/archive/sealing', { ...R, schema: { params: Id } }, async req => settingsOf(await stationOf(req, req.params.id)))
  app.put('/stations/:id/archive/sealing', { ...W, schema: { params: Id, body: Sealing } }, async req => {
    const st = await stationOf(req, req.params.id), b = req.body, was = st.recording?.seal as z.infer<typeof Sealing> | undefined
    if (b.enabled && !st.recording?.enabled) throw invalid('enabled', 'not_recording', 'Turn on the recording first')
    if (b.enabled && st.recording.retentionDays < b.keepDays) throw invalid('keepDays', 'range', 'Recordings are kept for a shorter time than this')
    await q('update stations set recording=recording||$2 where id=$1', [st.id, JSON.stringify({ seal: b })])
    await audit(req, 'archive-sealing', st.name, { ...b, was: was ?? null })
    return settingsOf((await one('select * from stations where id=$1', [st.id]))!)
  })
  app.get('/stations/:id/archive/seals', { ...R, schema: { params: Id, querystring: Paging } }, async req => page(req.query, 'archive_seals where station_id=$1', 'number desc', [(await stationOf(req, req.params.id)).id], view, COLS))
  /** Everything finished until now, without waiting for the night. */
  app.post('/stations/:id/archive/seals', { ...W, schema: { params: Id } }, async (req, rep) => { const st = await stationOf(req, req.params.id); if (!st.recording?.seal?.enabled) throw conflict('enabled', 'Turn on the sealed archive first'); const r = await seal(st, new Date()); if (!r) throw new ApiError(409, 'nothing_new', 'There is no new recording to seal'); await audit(req, 'archive-seal', st.name, { number: r.number }); rep.code(201); return view((await one(`select ${COLS} from archive_seals where id=$1`, [r.id]))!) })
  app.post('/stations/:id/archive/seals/verify', { ...R, schema: { params: Id } }, async req => { const st = await stationOf(req, req.params.id), r = await verifyChain(st); await audit(req, 'archive-seals-verify', st.name, { ok: r.ok }); return r })
  const File = Id.extend({ sealId: z.uuid(), file: z.enum(['manifest.json', 'timestamp.tsr']) })
  app.get('/stations/:id/archive/seals/:sealId/:file', { ...R, schema: { params: File } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id), r = await one(`select ${COLS} from archive_seals where id=$1 and station_id=$2`, [req.params.sealId, st.id]); if (!r || (req.params.file === 'timestamp.tsr' && !r.token)) throw notFound()
    rep.header('Content-Disposition', `attachment; filename="${st.slug}-${r.day}-${r.number}${req.params.file === 'manifest.json' ? '.json' : '.tsr'}"`)
    if (req.params.file === 'manifest.json') { rep.type('application/json; charset=utf-8'); return rep.send(r.manifest) }
    rep.type('application/timestamp-reply'); return rep.send(r.token)
  })
  const stampView = async () => { const s = await stamping(); return { url: s.url, username: s.username, password: s.passwordEnc ? MASK : '' } }
  const read = async (b: z.infer<typeof Stamp>): Promise<StampSettings> => ({ url: b.url, username: b.username, passwordEnc: b.password === MASK ? (await stamping()).passwordEnc : b.password ? encrypt(b.password) : null })
  app.get('/archive/timestamping', SYS, stampView)
  app.put('/archive/timestamping', { ...SYS, schema: { body: Stamp } }, async req => { await q("insert into settings(key,value) values ('timestamping',$1) on conflict (key) do update set value=$1", [JSON.stringify(await read(req.body))]); await audit(req, 'timestamping', req.body.url ?? ''); return stampView() })
  app.post('/archive/timestamping/test', { ...SYS, schema: { body: Stamp } }, async req => { const s = await read(req.body); if (!s.url) throw invalid('url', 'required', 'Enter the address of the authority'); try { return { ok: true, time: (await stamp(sha('ORCA STREAM'), s)).time as Date | null, error: null as string | null } } catch (e) { return { ok: false, time: null, error: (e as Error).message } } })
}
