import { q, one, tx, type Row } from './db.ts'
import { settings } from './auth.ts'
import { ApiError, conflict, notFound } from './errors.ts'
import { nodeData } from './network.ts'
import { recordingDefaults } from './compile.ts'
import { sendMail } from './mail.ts'

/** What can be counted. Everything comes from data the platform measures anyway. */
export const METRICS = { stations: 'pcs', mounts: 'pcs', listenersPeak: 'listeners', listeningHours: 'h', trafficGb: 'GB', storageGb: 'GB', archiveDays: 'days', transcriptMinutes: 'min' } as const
export type Metric = keyof typeof METRICS
export const METRIC_NAMES: Record<'cs' | 'en', Record<Metric, string>> = {
  cs: { stations: 'Stanice', mounts: 'Mountpointy', listenersPeak: 'Posluchači (špička)', listeningHours: 'Hodiny poslechu', trafficGb: 'Přenesená data (GB)', storageGb: 'Úložiště (GB, denní průměr)', archiveDays: 'Dny archivace (součet stanic)', transcriptMinutes: 'Přepis řeči (minuty)' },
  en: { stations: 'Stations', mounts: 'Mount points', listenersPeak: 'Listeners (peak)', listeningHours: 'Listening hours', trafficGb: 'Transferred data (GB)', storageGb: 'Storage (GB, daily average)', archiveDays: 'Days of archive (all stations)', transcriptMinutes: 'Speech transcripts (minutes)' },
}
export type PlanData = { description: string; currency: 'CZK' | 'EUR'; basePrice: number; vatRate: number; items: { metric: Metric; price: number; included: number }[]; limits: Partial<Record<Metric, number>>; includes: ('icecast' | 'dab')[]; autoIssue: boolean; selfService: boolean; slaPercent: number | null }
export type SubscriptionData = { basePrice: number | null; prices: Partial<Record<Metric, number>>; limits: Partial<Record<Metric, number>>; discountPercent: number }
export const subscriptionDefaults: SubscriptionData = { basePrice: null, prices: {}, limits: {}, discountPercent: 0 }
export type Supplier = { name: string; companyId: string | null; vatId: string | null; address: string; iban: string | null; swift: string | null; bankAccount: string | null; email: string | null; numberFormat: string; dueDays: number; footer: string; language: 'cs' | 'en'; autoDraft: boolean }
export const supplierDefaults: Supplier = { name: '', companyId: null, vatId: null, address: '', iban: null, swift: null, bankAccount: null, email: null, numberFormat: '{YYYY}{NNNN}', dueDays: 14, footer: '', language: 'cs', autoDraft: true }
export const supplier = async (): Promise<Supplier> => ({ ...supplierDefaults, ...(await one("select value from settings where key='billing'"))?.value })

export const cents = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const r3 = (n: number) => Math.round(n * 1000) / 1000

/** The month as local time sees it. Without a month the current one. */
export async function monthRange(month?: string): Promise<{ month: string; from: Date; to: Date; end: Date }> {
  const tz = (await settings()).timezone, r = (await one("select to_char(d,'YYYY-MM') m, d at time zone $2 a, (d+interval '1 month') at time zone $2 b from (select coalesce(to_date($1,'YYYY-MM')::timestamp, date_trunc('month', now() at time zone $2)) d) x", [month ?? null, tz]))!
  return { month: r.m, from: r.a, to: r.b < new Date() ? r.b : new Date(), end: r.b }
}
export async function usageOf(stations: Row[], from: Date, to: Date): Promise<Record<Metric, number>> {
  const ids = stations.map(s => s.id as string), day = (d: Date) => d.toISOString().slice(0, 10)
  const [m, p, b, s, t] = await Promise.all([
    one("select count(*) n from outputs where station_id=any($1) and enabled and data->>'type' in ('icecast','hls')", [ids]),
    one('select max(l) p, sum(l)/60 h from (select bucket, sum(listeners_sum::float8/samples) l from samples where station_id=any($1) and bucket>=$2 and bucket<$3 group by 1) x', [ids, from, to]),
    one('select coalesce(sum(bytes_out),0)::float8 b from samples where station_id=any($1) and bucket>=$2 and bucket<$3', [ids, from, to]),
    one('select avg(b) b from (select day, sum(archive_bytes+media_bytes)::float8 b from storage_daily where station_id=any($1) and day>=$2 and day<=$3 group by 1) x', [ids, day(from), day(to)]),
    one('select coalesce(sum(seconds),0)::float8 s from transcribed where station_id=any($1) and day>=$2 and day<=$3', [ids, day(from), day(to)]),
  ])
  return {
    stations: stations.length, mounts: m!.n, listenersPeak: Math.round(p!.p ?? 0), listeningHours: Math.round((p!.h ?? 0) * 10) / 10, trafficGb: r3(b!.b / 1e9), storageGb: r3((s!.b ?? 0) / 1e9),
    archiveDays: stations.reduce((n, x) => { const r = { ...recordingDefaults, ...x.recording }; return n + (r.enabled ? r.retentionDays : 0) }, 0), transcriptMinutes: Math.ceil(t!.s / 60),
  }
}
export const customerStations = (id: string) => q('select * from stations where customer_id=$1 and active', [id])
export async function subscriptionOf(customerId: string): Promise<{ row: Row; plan: Row; data: SubscriptionData; p: PlanData } | null> {
  const row = await one("select s.*, to_jsonb(p) plan from subscriptions s join plans p on p.id=s.plan_id where s.customer_id=$1 and s.starts_on<=current_date and (s.ends_on is null or s.ends_on>=current_date)", [customerId])
  return row && { row, plan: row.plan, data: { ...subscriptionDefaults, ...row.data }, p: row.plan.data }
}

export type Line = { text: string; metric: Metric | null; quantity: number; included: number; unit: string; unitPrice: number; amount: number }
/** The price of a month for the given amounts. One place for invoices, the calculator and margins. */
export function price(p: PlanData, d: SubscriptionData, usage: Partial<Record<Metric, number>>, lang: 'cs' | 'en', title: string): { lines: Line[]; net: number; vat: number; total: number } {
  const base = d.basePrice ?? p.basePrice, lines: Line[] = [{ text: title, metric: null, quantity: 1, included: 0, unit: 'pcs', unitPrice: base, amount: cents(base) }]
  for (const i of p.items) {
    const used = usage[i.metric] ?? 0, over = r3(Math.max(0, used - i.included)), unit = d.prices[i.metric] ?? i.price
    if (over > 0 && unit) lines.push({ text: METRIC_NAMES[lang][i.metric], metric: i.metric, quantity: over, included: i.included, unit: METRICS[i.metric], unitPrice: unit, amount: cents(over * unit) })
  }
  const sum = cents(lines.reduce((n, l) => n + l.amount, 0))
  if (d.discountPercent) lines.push({ text: `${lang === 'cs' ? 'Sleva' : 'Discount'} ${d.discountPercent} %`, metric: null, quantity: 1, included: 0, unit: 'pcs', unitPrice: -cents(sum * d.discountPercent / 100), amount: -cents(sum * d.discountPercent / 100) })
  const net = cents(lines.reduce((n, l) => n + l.amount, 0)), vat = cents(net * p.vatRate / 100)
  return { lines, net, vat, total: cents(net + vat) }
}
/** Usage next to the limits of the plan. Without a limit the number is only shown. */
export async function usageView(customerId: string, month?: string) {
  const m = await monthRange(month), sub = await subscriptionOf(customerId), u = await usageOf(await customerStations(customerId), m.from, m.to), limits = { ...sub?.p.limits, ...sub?.data.limits }
  return { month: m.month, from: m.from, to: m.to, items: (Object.keys(METRICS) as Metric[]).map(metric => { const limit = limits[metric] ?? null; return { metric, used: u[metric], limit, unit: METRICS[metric], percent: limit ? Math.round(u[metric] / limit * 1000) / 10 : null } }) }
}

/** Prepares the invoice of a month. A draft is counted again until it is issued. */
export async function draftInvoice(customer: Row, month: string): Promise<Row> {
  const sub = await subscriptionOf(customer.id)
  if (!sub) throw conflict('customerId', 'The customer has no plan')
  const m = await monthRange(month), s = await supplier(), old = await one("select * from invoices where customer_id=$1 and month=to_date($2,'YYYY-MM') and status<>'cancelled'", [customer.id, m.month])
  if (old && old.status !== 'draft') throw conflict('month', 'The invoice for this month has already been issued')
  const usage = await usageOf(await customerStations(customer.id), m.from, m.to), c = price(sub.p, sub.data, usage, s.language, `${sub.plan.name} ${m.month}`)
  const data = { supplier: s, customer: { name: customer.name, ...customer.data, note: undefined, brand: undefined }, plan: { id: sub.plan.id, name: sub.plan.name, version: sub.plan.version }, usage, lines: c.lines, net: c.net, vat: c.vat, vatRate: sub.p.vatRate, period: { from: m.from, to: m.end } }
  return (await one(`insert into invoices(customer_id,month,currency,total,data) values ($1,to_date($2,'YYYY-MM'),$3,$4,$5) on conflict (customer_id,month) where month is not null and status<>'cancelled' do update set currency=excluded.currency,total=excluded.total,data=excluded.data where invoices.status='draft' returning *`, [customer.id, m.month, sub.p.currency, c.total, JSON.stringify(data)]))!
}
/** Numbers follow each other without a gap, so two issues at once must wait for each other. */
export async function issueInvoice(id: string): Promise<Row> {
  const tz = (await settings()).timezone
  return tx(async c => {
    await c.query('select pg_advisory_xact_lock(727002)')
    const i = (await c.query('select * from invoices where id=$1 for update', [id])).rows[0]
    if (!i) throw notFound()
    if (i.status !== 'draft') throw conflict('status', 'The invoice has already been issued')
    const s = { ...supplierDefaults, ...(await c.query("select value from settings where key='billing'")).rows[0]?.value } as Supplier
    if (!s.name || !s.address) throw new ApiError(409, 'supplier_missing', 'Fill in the details of the supplier first')
    const today = (await c.query("select to_char(now() at time zone $1,'YYYY-MM-DD') d", [tz])).rows[0].d as string, prefix = s.numberFormat.replace('{YYYY}', today.slice(0, 4)).replace('{YY}', today.slice(2, 4)).replace('{MM}', today.slice(5, 7)), hash = /\{(N+)\}/.exec(prefix)!, width = hash[1]!.length
    const [a, b] = [prefix.slice(0, hash.index), prefix.slice(hash.index + hash[0].length)], used = (await c.query("select number from invoices where number like $1", [`${(a + '%' + b).replace(/_/g, '\\_')}`])).rows.map(r => Number(r.number.slice(a.length, r.number.length - b.length || undefined))).filter(Number.isFinite)
    const number = a + String(Math.max(0, ...used) + 1).padStart(width, '0') + b
    return (await c.query("update invoices set status='issued', number=$2, issued_on=$3::date, due_on=$3::date+$4::int, data=data||jsonb_build_object('supplier',$5::jsonb) where id=$1 returning *", [id, number, today, s.dueDays, JSON.stringify(s)])).rows[0]
  })
}

export type CostSettings = { split: { compute: number; storage: number; traffic: number }; aiPerMinute: number; currency: 'CZK' | 'EUR'; /** CZK for 1 EUR, for plans in the other currency. */ eurRate: number }
export const costDefaults: CostSettings = { split: { compute: 50, storage: 20, traffic: 30 }, aiPerMinute: 0, currency: 'CZK', eurRate: 25 }
/** Splits an amount to the cent, so that the parts always give the whole. */
export function share(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0), w = sum ? weights : weights.map(() => 1), s = sum || weights.length, whole = Math.round(total * 100), raw = w.map(x => whole * x / s), out = raw.map(Math.floor)
  let rest = whole - out.reduce((a, b) => a + b, 0)
  for (const i of raw.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0]).map(x => x[1])) { if (rest-- <= 0) break; out[i]!++ }
  return out.map(x => x / 100)
}
/** Costs of servers and AI, income from plans and advertising. The costs of stations add up to the costs of servers. */
export async function economics(month?: string) {
  const m = await monthRange(month), set: CostSettings = { ...costDefaults, ...(await one("select value from settings where key='costs'"))?.value }, part = (m.to.getTime() - m.from.getTime()) / (m.end.getTime() - m.from.getTime())
  const stations = await q('select * from stations where active order by name'), nodes = await q('select * from nodes order by name'), kinds = () => ({ servers: 0, storage: 0, traffic: 0, ai: 0 }), cost = new Map(stations.map(s => [s.id as string, kinds()]))
  const traffic = await q('select i.node_id n, x.station_id s, sum(x.bytes_out)::float8 b from samples x join instances i on i.id=x.instance_id where x.bucket>=$1 and x.bucket<$2 and x.station_id is not null group by 1,2', [m.from, m.to]), room = new Map((await q('select station_id s, avg(archive_bytes+media_bytes)::float8 b from storage_daily where day>=$1 and day<=$2 group by 1', [m.from.toISOString().slice(0, 10), m.to.toISOString().slice(0, 10)])).map(r => [r.s, r.b as number]))
  const nodeRows = nodes.map(n => {
    const d = nodeData(n), bytes = traffic.filter(t => t.n === n.id), here = stations.filter(s => s.node_id === n.id || bytes.some(b => b.s === s.id)), fixed = cents((d.monthlyCost ?? 0) * part), data = cents(bytes.reduce((a, b) => a + b.b, 0) / 1e12 * (d.trafficCostPerTb ?? 0))
    if (!here.length) return { nodeId: n.id as string, name: n.name as string, cost: cents(fixed + data), fixed, traffic: data, unassigned: cents(fixed + data) }
    const by = here.map(s => bytes.find(b => b.s === s.id)?.b ?? 0), [c, st, tr] = share(fixed, [set.split.compute, set.split.storage, set.split.traffic]), a = share(c!, here.map(() => 1)), b = share(st!, here.map(s => s.node_id === n.id ? room.get(s.id) ?? 0 : 0)), t = share(cents(tr! + data), by)
    here.forEach((s, i) => { const x = cost.get(s.id); if (x) { x.servers += a[i]!; x.storage += b[i]!; x.traffic += t[i]! } })
    return { nodeId: n.id as string, name: n.name as string, cost: cents(fixed + data), fixed, traffic: data, unassigned: 0 }
  })
  for (const r of await q('select station_id s, sum(seconds)::float8 x from transcribed where day>=$1 and day<=$2 group by 1', [m.from.toISOString().slice(0, 10), m.to.toISOString().slice(0, 10)])) { const c = cost.get(r.s); if (c) c.ai += cents(r.x / 60 * set.aiPerMinute) }
  const income = new Map(stations.map(s => [s.id as string, { plan: 0, ads: 0 }])), customers = await q('select * from customers order by name'), byCustomer: { customerId: string; name: string; revenue: number; cost: number; margin: number }[] = []
  for (const c of customers) {
    const mine = stations.filter(s => s.customer_id === c.id), sub = await subscriptionOf(c.id), inv = await one("select * from invoices where customer_id=$1 and month=to_date($2,'YYYY-MM') and status in ('issued','paid')", [c.id, m.month])
    const cur = inv?.currency ?? sub?.p.currency ?? set.currency, k = cur === set.currency ? 1 : cur === 'EUR' ? set.eurRate : 1 / set.eurRate, net = cents(k * (inv ? inv.data.net as number : sub ? price(sub.p, sub.data, await usageOf(mine, m.from, m.to), 'cs', '').net : 0))
    share(net, mine.map(() => 1)).forEach((x, i) => { income.get(mine[i]!.id)!.plan += x })
    if (net || mine.length) byCustomer.push({ customerId: c.id, name: c.name, revenue: net, cost: 0, margin: 0 })
  }
  const { adRevenue } = await import('./ads.ts')
  for (const r of await adRevenue(m.from, m.to)) { const x = r.stationId ? income.get(r.stationId) : null; if (x) x.ads += r.amount }
  const rows = stations.map(s => { const k = cost.get(s.id)!, i = income.get(s.id)!, c = cents(k.servers + k.storage + k.traffic + k.ai), r = cents(i.plan + i.ads); return { stationId: s.id as string, name: s.name as string, customerId: s.customer_id as string | null, cost: c, byKind: { servers: cents(k.servers), storage: cents(k.storage), traffic: cents(k.traffic), ai: cents(k.ai) }, revenue: r, revenueByKind: { plan: cents(i.plan), ads: cents(i.ads) }, margin: cents(r - c) } })
  for (const c of byCustomer) { const mine = rows.filter(r => r.customerId === c.customerId); c.cost = cents(mine.reduce((n, r) => n + r.cost, 0)); c.revenue = cents(c.revenue + mine.reduce((n, r) => n + r.revenueByKind.ads, 0)); c.margin = cents(c.revenue - c.cost) }
  // A station is cheaper where the transfer costs less.
  const days = Math.max(1 / 24, (m.to.getTime() - m.from.getTime()) / 86400e3), advice = stations.flatMap(s => {
    const here = nodes.find(n => n.id === s.node_id)!, tb = (traffic.find(t => t.n === s.node_id && t.s === s.id)?.b ?? 0) / days * 30 / 1e12, now = nodeData(here).trafficCostPerTb
    if (now === null) return []
    const best = nodes.filter(n => n.id !== here.id && !n.maintenance && n.public_host && nodeData(n).trafficCostPerTb !== null).sort((a, b) => nodeData(a).trafficCostPerTb! - nodeData(b).trafficCostPerTb!)[0], saving = best ? cents(tb * (now - nodeData(best).trafficCostPerTb!)) : 0
    return best && saving >= 50 ? [{ stationId: s.id as string, station: s.name as string, nodeId: best.id as string, node: best.name as string, monthlySaving: saving, terabytes: r3(tb) }] : []
  }).sort((a, b) => b.monthlySaving - a.monthlySaving)
  const total = (l: { cost: number }[]) => cents(l.reduce((n, r) => n + r.cost, 0)), revenue = cents(rows.reduce((n, r) => n + r.revenue, 0)), all = cents(total(nodeRows) + rows.reduce((n, r) => n + r.byKind.ai, 0))
  return { month: m.month, from: m.from, to: m.to, currency: set.currency, estimate: m.end > new Date(), settings: set, revenue, cost: all, margin: cents(revenue - all), stations: rows, customers: byCustomer, nodes: nodeRows, advice }
}

/** Runs every hour: the size of storage once a day, limits, and drafts on the first day of a month. */
export async function tendBilling(): Promise<void> {
  await q("insert into storage_daily select current_date, s.id, coalesce((select sum(size_bytes) from archive_segments a where a.station_id=s.id),0), coalesce((select sum(size_bytes) from media_files m where m.station_id=s.id),0) from stations s on conflict (day,station_id) do update set archive_bytes=excluded.archive_bytes, media_bytes=excluded.media_bytes")
  const s = await supplier(), day = Number(new Intl.DateTimeFormat('en-GB', { timeZone: (await settings()).timezone, day: 'numeric' }).format(new Date()))
  for (const c of await q('select c.* from customers c join subscriptions x on x.customer_id=c.id where c.active')) {
    const u = await usageView(c.id), sent = (await one("select value from settings where key=$1", [`limits:${c.id}`]))?.value ?? {}, now: Record<string, number> = {}
    for (const i of u.items) if (i.percent !== null && i.percent >= 80) now[i.metric] = i.percent >= 100 ? 100 : 80
    const fresh = Object.entries(now).filter(([k, v]) => sent.month !== u.month || (sent[k] ?? 0) < v)
    if (fresh.length) {
      await q('insert into settings values ($1,$2) on conflict (key) do update set value=excluded.value', [`limits:${c.id}`, JSON.stringify({ month: u.month, ...now })])
      await q("insert into events(type,detail) values ('plan-limit',$1)", [JSON.stringify({ customer: c.name, ...Object.fromEntries(fresh.map(([k, v]) => [k, String(v)])) })])
      const to = [c.data.email, s.email].filter(Boolean).join(', '), cs = s.language === 'cs'
      if (to) await sendMail(to, cs ? `Využití služeb: ${c.name}` : `Use of services: ${c.name}`, fresh.map(([k]) => { const i = u.items.find(x => x.metric === k)!; return `${METRIC_NAMES[s.language][k as Metric]}: ${i.used} / ${i.limit} (${i.percent} %)` }).join('\n')).catch(() => {})
    }
    if (day <= 3 && s.autoDraft) {
      const prev = (await one("select to_char((now() at time zone $1)-interval '1 month','YYYY-MM') m", [(await settings()).timezone]))!.m as string, sub = await subscriptionOf(c.id)
      if (sub && sub.row.starts_on <= new Date(`${prev}-28T12:00:00Z`) && !await one("select 1 from invoices where customer_id=$1 and month=to_date($2,'YYYY-MM')", [c.id, prev])) {
        const i = await draftInvoice(c, prev)
        if (sub.p.autoIssue) await issueInvoice(i.id).catch(() => {})
      }
    }
  }
}
