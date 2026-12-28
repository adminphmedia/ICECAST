import { createReadStream } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { type App, z, Id } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, stationOf } from '../auth.ts'
import { ApiError, conflict, notFound } from '../errors.ts'
import { monitorReport, nodeOnline, stationReport } from '../live.ts'
import { CONTROLS, PRESETS } from '../masterme.ts'
import { run } from './nodes.ts'
import { speechPath } from '../speech.ts'

type Measure = { lufs: number | null; lra: number | null; truePeak: number; crestDb: number; correlation: number; spectrum: number[] }
/** Comparisons of the sound before and after the processing. */
export default async function (app: App) {
  const RD = { perm: 'routing:read' as const }, view = (r: Row) => ({ id: r.id as string, status: r.status as 'working' | 'ready' | 'failed', error: r.error as string | null, seconds: r.data.seconds as number, by: r.created_by as string, createdAt: r.created_at as Date, processing: r.data.processing as Row, frequencies: (r.data.frequencies ?? []) as number[], before: (r.data.before ?? null) as Measure | null, after: (r.data.after ?? null) as Measure | null, audio: r.status === 'ready' ? { before: `/api/v1/stations/${r.station_id}/processing/comparisons/${r.id}/before.mp3`, after: `/api/v1/stations/${r.station_id}/processing/comparisons/${r.id}/after.mp3` } : null })
  const Check = Id.extend({ checkId: z.uuid() }), of = async (st: Row, id: string) => { const r = await one('select * from sound_checks where id=$1 and station_id=$2', [id, st.id]); if (!r) throw notFound(); return r }
  app.get('/processing/master-me', { config: RD }, async () => ({ presets: PRESETS, controls: Object.fromEntries(Object.entries(CONTROLS).map(([k, [type, min, max]]) => [k, { type, min, max }])) }))
  app.get('/stations/:id/processing/state', { config: RD, schema: { params: Id } }, async req => { const st = await stationOf(req, req.params.id), r = stationReport(st.node_id, st.id); return { onAir: !!r?.running, content: r?.content ?? null, speech: monitorReport(st.node_id, st.id)?.speech ?? null } })
  app.get('/stations/:id/processing/comparisons', { config: RD, schema: { params: Id } }, async req => (await q('select * from sound_checks where station_id=$1 order by created_at desc limit 50', [(await stationOf(req, req.params.id)).id])).map(view))
  app.get('/stations/:id/processing/comparisons/:checkId', { config: RD, schema: { params: Check } }, async req => view(await of(await stationOf(req, req.params.id), req.params.checkId)))
  app.post('/stations/:id/processing/compare', { config: { ...RD, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { params: Id, body: z.object({ seconds: z.number().int().min(5).max(60).default(15) }) } }, async (req, rep) => {
    const st = await stationOf(req, req.params.id)
    if (!nodeOnline(st.node_id)) throw new ApiError(502, 'node_offline', 'The server is not responding')
    if (await one("select 1 from sound_checks where station_id=$1 and status='working' and created_at>now()-interval '3 minutes'", [st.id])) throw conflict('seconds', 'A comparison is already running')
    const uploads = { before: crypto.randomUUID(), after: crypto.randomUUID() }, r = (await one('insert into sound_checks(station_id,data,created_by) values ($1,$2,$3) returning *', [st.id, JSON.stringify({ seconds: req.body.seconds, uploads, processing: st.processing }), req.actor.username]))!
    void run(st.node_id, 'processing.compare', { stationId: st.id, seconds: req.body.seconds, uploads }, (req.body.seconds + 90) * 1000)
      .then(x => q("update sound_checks set status='ready', data=data||$2 where id=$1", [r.id, JSON.stringify(x)]))
      .catch(e => q("update sound_checks set status='failed', error=$2 where id=$1", [r.id, (e as Error).message.slice(0, 300)])).catch(() => {})
    await audit(req, 'processing-compare', st.name); rep.code(202)
    return view(r)
  })
  app.get('/stations/:id/processing/comparisons/:checkId/:which', { config: RD, schema: { params: Check.extend({ which: z.enum(['before.mp3', 'after.mp3']) }) } }, async (req, rep) => {
    const r = await of(await stationOf(req, req.params.id), req.params.checkId), f = speechPath(r.data.uploads[req.params.which.slice(0, -4)]), size = await stat(f).then(s => s.size, () => 0)
    if (!size) throw notFound()
    rep.type('audio/mpeg').header('Content-Length', size)
    return rep.send(createReadStream(f))
  })
  app.delete('/stations/:id/processing/comparisons/:checkId', { config: { perm: 'stations:write' }, schema: { params: Check } }, async (req, rep) => { const r = await of(await stationOf(req, req.params.id), req.params.checkId); await removeChecks([r]); await audit(req, 'processing-compare-delete', null); rep.code(204) })

  /** Streams that devices announce in the network of the server, so that nobody has to copy their description by hand. */
  app.post('/nodes/:id/studio-streams', { config: { perm: 'system:read', rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { params: Id, body: z.object({ seconds: z.number().int().min(3).max(60).default(12) }) } }, async req => {
    const n = await one('select id from nodes where id=$1', [req.params.id]); if (!n) throw notFound()
    return { items: await run(n.id, 'net.streams', { seconds: req.body.seconds }, (req.body.seconds + 15) * 1000) as { name: string; origin: string; address: string | null; port: number | null; codec: string | null; sampleRate: number | null; channels: number | null; sdp: string }[] }
  })
}
async function removeChecks(list: Row[]): Promise<void> {
  for (const r of list) { for (const id of Object.values(r.data.uploads as Record<string, string>)) await rm(speechPath(id), { force: true }); await q('delete from sound_checks where id=$1', [r.id]) }
}
export async function tendSoundChecks(): Promise<void> {
  await q("update sound_checks set status='failed', error='No answer from the server' where status='working' and created_at<now()-interval '10 minutes'")
  await removeChecks(await q("select * from sound_checks where created_at<now()-interval '30 days'"))
}
