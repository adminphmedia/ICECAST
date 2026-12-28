import { type App, z } from '../http.ts'
import { q, one } from '../db.ts'
import { audit } from '../auth.ts'
import { decrypt, encrypt } from '../crypto.ts'
import { ApiError, invalid } from '../errors.ts'
import { env } from '../env.ts'
import { blocked, setProduction } from '../environment.ts'
import { stationExport } from './stations.ts'

/** Two installations: one for trying things, one for broadcasting. Stations go between them as an export; the test one holds the key. */
type Link = { url: string; keyEnc: string } | null
const MASK = '********', load = async (): Promise<Link> => (await one("select value from settings where key='production'"))?.value ?? null
export const loadEnvironment = async () => { const l = await load(); setProduction(l ? new URL(l.url).hostname : null) }

export default async function (app: App) {
  const R = { config: { perm: 'system:read' as const } }, W = { config: { perm: 'system:write' as const } }
  /** Everybody who signs in should see where they are. */
  app.get('/environment', { config: { perm: 'any' } }, async req => {
    const l = await load(), all = req.actor.permissions.has('system:read')
    return { name: env.environment, production: all && l ? { url: l.url, apiKey: MASK } : null, configured: env.environment === 'production' || !!l, blocked: all ? blocked.slice(0, 50) : [], allowed: all ? env.testAllow : [], command: './install-test.sh' }
  })
  const only = () => { if (env.environment !== 'test') throw new ApiError(409, 'not_test', 'This works only in the test environment') }
  const ask = async (l: Exclude<Link, null>, method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${l.url}/api/v1${path}`, { method, signal: AbortSignal.timeout(60_000), headers: { Authorization: `Bearer ${decrypt(l.keyEnc)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }).catch(e => { throw new ApiError(502, 'production_unreachable', (e as Error).message) }), v = await r.json().catch(() => null) as any
    if (!r.ok) throw new ApiError(502, 'production_refused', v?.error?.message ?? `HTTP ${r.status}`)
    return v
  }
  const need = async () => { only(); const l = await load(); if (!l) throw new ApiError(409, 'not_configured', 'Enter the address and the key of the production environment first'); return l }
  app.put('/environment/production', { ...W, schema: { body: z.object({ url: z.url({ protocol: /^https?$/ }).max(300).transform(u => u.replace(/\/+$/, '')), apiKey: z.string().min(8).max(300) }).nullable() } }, async req => {
    only()
    if (!req.body) { await q("delete from settings where key='production'"); setProduction(null); return { ok: true, stations: 0 } }
    const old = await load(), l = { url: req.body.url, keyEnc: req.body.apiKey === MASK && old ? old.keyEnc : encrypt(req.body.apiKey) }
    if (l.url === env.publicUrl) throw invalid('url', 'same', 'This is the address of the test environment itself')
    setProduction(new URL(l.url).hostname); const there = await ask(l, 'GET', '/environment'); if (there.name === 'test') throw invalid('url', 'test', 'There is another test environment at this address')
    const st = await ask(l, 'GET', '/stations/export')
    await q("insert into settings(key,value) values ('production',$1) on conflict (key) do update set value=$1", [JSON.stringify(l)]); await audit(req, 'environment-production', l.url)
    return { ok: true, stations: st.stations.length as number }
  })
  const local = async (req: { headers: { authorization?: string } }, dry: boolean, stations: unknown[]) => { const r = await app.inject({ method: 'POST', url: `/api/v1/stations/import?dryRun=${dry ? 1 : 0}`, headers: { authorization: req.headers.authorization ?? '' }, payload: { stations } }), v = r.json(); if (r.statusCode !== 200) throw new ApiError(r.statusCode, v?.error?.code ?? 'import_failed', v?.error?.message ?? 'The import failed'); return v }
  // Streams to servers of others stay with production: two installations must not send to one address.
  const own = (l: any[]) => l.map(s => ({ ...s, outputs: s.outputs.filter((o: any) => o.type !== 'remote'), routing: { ...s.routing, routes: s.routing.routes.filter((r: any) => s.outputs.some((o: any) => o.name === r.output && o.type !== 'remote')) } }))
  const Pick = z.object({ slugs: z.array(z.string().max(80)).max(2000).nullable().default(null), dryRun: z.boolean().default(true) })
  /** Takes the settings of stations from production. */
  app.post('/environment/pull', { ...W, schema: { body: Pick } }, async req => {
    const l = await need(), all = own((await ask(l, 'GET', '/stations/export')).stations), list = req.body.slugs ? all.filter(s => req.body.slugs!.includes(s.slug)) : all
    const r = await local(req, req.body.dryRun, list); if (!req.body.dryRun) await audit(req, 'environment-pull', l.url, { stations: list.length }); return r
  })
  /** Sends the tested settings to production. Passwords of studios, files and everything else there stay as they are. */
  app.post('/environment/promote', { ...W, schema: { body: Pick.extend({ slugs: z.array(z.string().max(80)).min(1).max(2000), confirm: z.boolean().default(false) }) } }, async req => {
    const l = await need(), b = req.body, ids = (await q('select id from stations where slug=any($1)', [b.slugs])).map(s => s.id as string); if (ids.length !== new Set(b.slugs).size) throw invalid('slugs', 'not_found', 'Some of the stations are not here')
    if (!b.dryRun && !b.confirm) throw invalid('confirm', 'required', 'Confirm that the settings in production are to be replaced')
    const r = await ask(l, 'POST', `/stations/import?dryRun=${b.dryRun ? 1 : 0}`, { stations: own((await stationExport(ids)).stations as any[]) })
    if (!b.dryRun) await audit(req, 'environment-promote', l.url, { stations: b.slugs }); return r
  })
}
