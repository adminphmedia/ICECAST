import type { FastifyBaseLogger, FastifyInstance, RawReplyDefaultExpression, RawRequestDefaultExpression, RawServerDefault } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { q, one, type Row } from './db.ts'
import { invalid } from './errors.ts'

export type App = FastifyInstance<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, FastifyBaseLogger, ZodTypeProvider>

export const Id = z.object({ id: z.uuid() })
export const Paging = z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) })
export const Range = z.object({ from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() })
export const Step = z.enum(['auto', 'minute', 'hour', 'day']).default('auto')

export function range(r: { from?: string; to?: string }): { from: Date; to: Date } {
  const to = r.to ? new Date(r.to) : new Date(), from = r.from ? new Date(r.from) : new Date(to.getTime() - 86400e3)
  if (from >= to) throw invalid('from', 'range', 'from must be before to')
  if (to.getTime() - from.getTime() > 800 * 86400e3) throw invalid('from', 'range', 'The period is too long')
  return { from, to }
}
/** PostgreSQL interval for the requested resolution, at most about 1500 points. */
export function stepOf(step: string, from: Date, to: Date): 'minute' | 'hour' | 'day' {
  const h = (to.getTime() - from.getTime()) / 3600e3
  if (step === 'auto') return h <= 24 ? 'minute' : h <= 24 * 45 ? 'hour' : 'day'
  if (step === 'minute' && h > 24 * 7) return 'hour'
  return step as 'minute' | 'hour' | 'day'
}

export async function page<T>(p: { page: number; pageSize: number }, from: string, order: string, params: unknown[], map: (r: Row) => T, select = '*'): Promise<{ items: T[]; page: number; pageSize: number; total: number }> {
  const [items, total] = await Promise.all([
    q(`select ${select} from ${from} order by ${order} limit ${p.pageSize} offset ${(p.page - 1) * p.pageSize}`, params),
    one(`select count(*) n from ${from}`, params),
  ])
  return { items: items.map(map), page: p.page, pageSize: p.pageSize, total: total!.n }
}
export { z }
