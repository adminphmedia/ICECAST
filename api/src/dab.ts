import { z } from 'zod'
import { q, one } from './db.ts'
import { decrypt } from './crypto.ts'

/**
 * Read-only view of the DAB+ system. Nothing here can change or stop it, and an outage of this side is not noticed there.
 * The shape of the data is an ASSUMPTION made before the interface of that system was known: everything unknown is left empty.
 */
export type DabSettings = { enabled: boolean; url: string; keyEnc: string | null; everySeconds: number }
export const dabSettings = async (): Promise<DabSettings> => ({ enabled: false, url: '', keyEnc: null, everySeconds: 15, ...(await one("select value from settings where key='dab'"))?.value })
const S = z.string().max(200), N = z.number().nullable().catch(null).default(null), T = S.nullable().catch(null).default(null), State = z.enum(['ok', 'warning', 'failed', 'unknown']).catch('unknown').default('unknown'), Ref = z.union([S, z.number()]).transform(String), list = <X extends z.ZodType>(x: X) => z.array(x).max(2000).default([])
export const DabData = z.object({
  updatedAt: z.iso.datetime({ offset: true }).nullable().catch(null).default(null),
  multiplexes: list(z.object({ id: Ref, name: S, ensembleId: T, channel: T, frequencyMhz: N, state: State, capacityCu: N, usedCu: N, services: list(z.object({ id: Ref, name: S, serviceId: T, state: State, bitrateKbps: N, codec: T, protection: T, sampleRate: N, channels: N, levelDb: N, dls: T, slideshow: z.boolean().nullable().catch(null).default(null) })) })),
  encoders: list(z.object({ id: Ref, name: S, serviceId: Ref.nullable().catch(null).default(null), state: State, input: T, bitrateKbps: N, levelDb: N, lastSeenAt: T })),
  transmitters: list(z.object({ id: Ref, name: S, site: T, multiplexId: Ref.nullable().catch(null).default(null), state: State, powerW: N, reflectedW: N, temperatureC: N, gpsLocked: z.boolean().nullable().catch(null).default(null) })),
  edi: list(z.object({ id: Ref, name: S, multiplexId: Ref.nullable().catch(null).default(null), from: T, to: T, state: State, delayMs: N, lostPackets: N })),
})
export type DabData = z.infer<typeof DabData>
let last: { at: Date; data: DabData } | null = null, error: string | null = null, tried = 0, loaded = false

export async function readDab(s: DabSettings): Promise<DabData> {
  const r = await fetch(s.url, { headers: { Accept: 'application/json', ...(s.keyEnc ? { Authorization: `Bearer ${decrypt(s.keyEnc)}` } : {}) }, signal: AbortSignal.timeout(5000), redirect: 'error' }).catch(e => { throw new Error(`The DAB+ system cannot be reached: ${((e as Error).cause as Error | undefined)?.message ?? (e as Error).message}`) })
  if (!r.ok) throw new Error(`The DAB+ system answered ${r.status}`)
  const d = DabData.safeParse(await r.json().catch(() => null))
  if (!d.success) throw new Error(`The answer of the DAB+ system has another shape: ${d.error.issues[0]?.path.join('.')} ${d.error.issues[0]?.message}`)
  return d.data
}
export async function tendDab(): Promise<void> {
  const s = await dabSettings()
  if (!loaded) { loaded = true; const v = (await one("select value from settings where key='dab-last'"))?.value; if (v) last = { at: new Date(v.at), data: v.data } }
  if (!s.enabled || !s.url || Date.now() - tried < s.everySeconds * 1000) return
  tried = Date.now()
  try {
    const data = await readDab(s), save = !last || Date.now() - last.at.getTime() > 60_000 || error !== null
    last = { at: new Date(), data }; error = null
    if (save) await q("insert into settings values ('dab-last',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify(last)])
  } catch (e) { error = (e as Error).message.slice(0, 300) }
}
export async function dabView(only: Set<string> | null) {
  const s = await dabSettings(), names = await q("select id, name, data->'externalIds'->>'dab' dab from stations where data->'externalIds'->>'dab' is not null"), d = last?.data ?? DabData.parse({}), station = (id: string) => { const x = names.find(n => n.dab === id); return x && (!only || only.has(x.id)) ? { id: x.id as string, name: x.name as string } : null }
  const multiplexes = d.multiplexes.map(m => ({ ...m, services: m.services.map(v => ({ ...v, station: station(v.id) })).filter(v => !only || v.station) })).filter(m => !only || m.services.length), mux = new Set(multiplexes.map(m => m.id)), svc = new Set(multiplexes.flatMap(m => m.services.map(v => v.id)))
  return { enabled: s.enabled, connected: s.enabled && last !== null && error === null, error, knownAt: last?.at ?? null, stale: last === null || Date.now() - last.at.getTime() > s.everySeconds * 3000 + 10_000, updatedAt: d.updatedAt, multiplexes,
    encoders: d.encoders.filter(e => !only || (e.serviceId && svc.has(e.serviceId))), transmitters: d.transmitters.filter(t => !only || (t.multiplexId && mux.has(t.multiplexId))), edi: only ? [] : d.edi }
}
