import { type App, z, Id, page, Paging } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit } from '../auth.ts'
import { encrypt } from '../crypto.ts'
import { ApiError, conflict, invalid, notFound } from '../errors.ts'
import { env } from '../env.ts'
import { ACTIVE, budget, create, firstBoot, loadNow, priceOf, propose, retire, Scaling, scalingSettings, type ScalingSettings } from '../scaling.ts'

const MASK = '********', Body = Scaling.extend({ secret: z.string().max(500).default('') })
export default async function (app: App) {
  const R = { config: { perm: 'system:read' as const } }, W = { config: { perm: 'system:write' as const } }
  const server = (r: Row) => ({ id: r.id as string, name: r.name as string, status: r.status as 'proposed' | 'creating' | 'installing' | 'ready' | 'draining' | 'deleting' | 'deleted' | 'failed' | 'rejected' | 'expired', provider: r.provider as string, externalId: r.external_id as string | null, nodeId: r.node_id as string | null, ip: r.ip as string | null, monthlyCost: Number(r.monthly_cost), reason: r.reason as { percent?: number }, error: r.error as string | null, createdAt: r.created_at as Date, createdBy: r.created_by as string | null, approvedBy: r.approved_by as string | null, readyAt: r.ready_at as Date | null, drainUntil: r.drain_until as Date | null, removedAt: r.removed_at as Date | null })
  const view = async () => {
    const { secretEnc, ...s } = await scalingSettings(), b = await budget({ ...s, secretEnc }, 0), missing = [...(!secretEnc && s.provider === 'hetzner' ? ['token' as const] : []), ...(s.provider === 'webhook' && !s.webhookUrl ? ['webhook' as const] : []), ...(s.provider === 'webhook' && s.costPerServer === null ? ['price' as const] : []), ...(/^http:\/\/(localhost|127\.)/.test(env.publicUrl) ? ['public_url' as const] : [])]
    return { ...s, secret: secretEnc ? MASK : '', configured: !missing.length, missing, currency: 'EUR', now: { servers: b.servers, monthlyCost: b.cost, limit: b.limit, load: await loadNow({ ...s, secretEnc }) } }
  }
  const read = async (b: z.infer<typeof Body>): Promise<ScalingSettings> => { const { secret, ...s } = b; return { ...s, secretEnc: secret === MASK ? (await scalingSettings()).secretEnc : secret ? encrypt(secret) : null } }
  app.get('/autoscaling', R, view)
  app.put('/autoscaling', { ...W, schema: { body: Body } }, async req => {
    const s = await read(req.body)
    if (s.removeAtPercent >= s.addAtPercent) throw invalid('removeAtPercent', 'range', 'It has to be lower than the load at which a server is added')
    if (s.enabled && s.provider === 'hetzner' && !s.secretEnc) throw invalid('secret', 'required', 'Enter the token of the provider')
    if (s.enabled && s.provider === 'webhook' && !s.webhookUrl) throw invalid('webhookUrl', 'required', 'Enter the address of the webhook')
    if (s.enabled && s.provider === 'webhook' && s.costPerServer === null) throw invalid('costPerServer', 'required', 'Enter the price of a server')
    if (s.provider !== (await scalingSettings()).provider && await one(`select 1 from scale_servers where status in ${ACTIVE}`)) throw new ApiError(409, 'servers_running', 'Remove the added servers before changing the provider')
    await q("insert into settings(key,value) values ('autoscaling',$1) on conflict (key) do update set value=$1", [JSON.stringify(s)])
    await audit(req, 'autoscaling', s.mode, { enabled: s.enabled, maxServers: s.maxServers, maxMonthlyCost: s.maxMonthlyCost, provider: s.provider })
    return view()
  })
  /** Asks the provider for the price. Nothing is ordered. */
  app.post('/autoscaling/test', { ...W, schema: { body: Body } }, async req => { try { const s = await read(req.body), p = await priceOf(s); return { ok: true, monthlyCost: p as number | null, serversWithinLimit: p ? Math.min(s.maxServers, Math.floor(s.maxMonthlyCost / p)) : s.maxServers, script: firstBoot(s, '<code>'), error: null as string | null } } catch (e) { return { ok: false, monthlyCost: null, serversWithinLimit: 0, script: '', error: (e as Error).message } } })
  app.get('/autoscaling/servers', { ...R, schema: { querystring: Paging } }, async req => page(req.query, 'scale_servers', 'created_at desc', [], server))
  const of = async (id: string) => { const r = await one('select * from scale_servers where id=$1', [id]); if (!r) throw notFound(); return r }
  const go = async <T>(f: () => Promise<T>) => { try { return await f() } catch (e) { if (e instanceof ApiError) throw e; throw new ApiError(502, 'provider_error', (e as Error).message) } }
  /** Adds a server now, within the same limits. It costs money, so it has to be confirmed. */
  app.post('/autoscaling/servers', { ...W, schema: { body: z.object({ confirm: z.literal(true) }) } }, async (req, rep) => { const r = await go(async () => create((await propose(await scalingSettings(), { manual: true }, req.actor.username)).id, req.actor.username)); await audit(req, 'server-order', r.name, { monthlyCost: r.monthly_cost }); rep.code(201); return server(r) })
  app.post('/autoscaling/servers/:id/approve', { ...W, schema: { params: Id } }, async req => { const r = await go(() => create(req.params.id, req.actor.username)); await audit(req, 'server-order', r.name, { monthlyCost: r.monthly_cost }); return server(r) })
  app.post('/autoscaling/servers/:id/reject', { ...W, schema: { params: Id } }, async req => { const r = await one("update scale_servers set status='rejected' where id=$1 and status='proposed' returning *", [req.params.id]); if (!r) { await of(req.params.id); throw conflict('status', 'The proposal is no longer open') } await audit(req, 'server-reject', r.name); return server(r) })
  app.post('/autoscaling/servers/:id/remove', { ...W, schema: { params: Id, body: z.object({ confirm: z.literal(true), minutes: z.number().int().min(0).max(720).default(15) }) } }, async req => { const r = await of(req.params.id); if (!['installing', 'ready'].includes(r.status)) throw conflict('status', 'The server is not running'); await retire(r, req.body.minutes); await audit(req, 'server-remove', r.name); return server(await of(r.id)) })
}
