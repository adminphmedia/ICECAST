import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import type { FastifyRequest } from 'fastify'
import { type App, z, Id, Paging, page } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, customerScope } from '../auth.ts'
import { env } from '../env.ts'
import { ApiError, conflict, forbidden, invalid, notFound } from '../errors.ts'
import { cents, costDefaults, customerStations, draftInvoice, economics, issueInvoice, METRICS, price, subscriptionDefaults, subscriptionOf, supplier, supplierDefaults, usageView, type Metric, type PlanData } from '../billing.ts'
import { invoicePdf, isdoc, variable } from '../invoices.ts'
import { bus } from '../live.ts'
import { imageUrl, storeImage } from '../playout.ts'
import { http } from '../sms.ts'
import { sendMail } from '../mail.ts'
import { csv } from '../tables.ts'
import { decrypt, encrypt } from '../crypto.ts'

const Money = z.number().min(0).max(1e9), M = z.enum(Object.keys(METRICS) as [Metric, ...Metric[]]), Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), Limits = z.partialRecord(M, z.number().min(0))
const Plan = z.object({ name: z.string().trim().min(1).max(100), active: z.boolean().default(true), description: z.string().max(2000).default(''), currency: z.enum(['CZK', 'EUR']).default('CZK'), basePrice: Money, vatRate: z.number().min(0).max(50).default(21), items: z.array(z.object({ metric: M, price: Money, included: z.number().min(0).default(0) })).max(20).default([]), limits: Limits.default({}), includes: z.array(z.enum(['icecast', 'dab'])).default(['icecast']), autoIssue: z.boolean().default(false), selfService: z.boolean().default(false), slaPercent: z.number().min(0).max(100).nullable().default(null) })
const Sub = z.object({ planId: z.uuid(), startsOn: z.iso.date().optional(), endsOn: z.iso.date().nullable().default(null), basePrice: Money.nullable().default(null), prices: z.partialRecord(M, Money).default({}), limits: Limits.default({}), discountPercent: z.number().min(0).max(100).default(0) })
const Str = z.string().max(500).nullable()
const planView = (p: Row) => ({ id: p.id as string, name: p.name as string, active: p.active as boolean, version: p.version as number, ...p.data as PlanData })
const subView = (s: Row, p: Row) => ({ planId: s.plan_id, plan: planView(p), startsOn: day(s.starts_on), endsOn: day(s.ends_on), ...subscriptionDefaults, ...s.data })
const day = (d: Date | string | null) => d === null ? null : typeof d === 'string' ? d.slice(0, 10) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

export default async function (app: App) {
  const R = { config: { perm: 'billing:read' as const } }, W = { config: { perm: 'billing:write' as const } }, ANY = { config: { perm: 'any' as const } }
  const customerOf = async (req: FastifyRequest, id: string): Promise<Row> => { const s = await customerScope(req.actor), c = !s || s.includes(id) ? await one('select * from customers where id=$1', [id]) : null; if (!c) throw notFound(); return c }
  const staff = (req: FastifyRequest) => { if (req.actor.stationIds) throw forbidden() }

  // ---- plans and subscriptions ---------------------------------------------------------------------------
  // Customers see what they can order themselves.
  app.get('/plans', R, async req => (await q("select * from plans where $1 or (active and (data->>'selfService')::boolean) order by (data->>'basePrice')::numeric, name", [!req.actor.stationIds])).map(planView))
  app.post('/plans', { ...W, schema: { body: Plan } }, async (req, rep) => { const { name, active, ...d } = req.body, p = await one('insert into plans(name,active,data) values ($1,$2,$3) returning *', [name, active, JSON.stringify(d)]); await audit(req, 'plan-create', name); rep.code(201); return planView(p!) })
  app.put('/plans/:id', { ...W, schema: { params: Id, body: Plan } }, async req => { const { name, active, ...d } = req.body, p = await one('update plans set name=$2,active=$3,data=$4,version=version+1 where id=$1 returning *', [req.params.id, name, active, JSON.stringify(d)]); if (!p) throw notFound(); await audit(req, 'plan-update', name, d); return planView(p) })
  app.delete('/plans/:id', { ...W, schema: { params: Id } }, async (req, rep) => { const p = await one('delete from plans where id=$1 returning name', [req.params.id]); if (!p) throw notFound(); await audit(req, 'plan-delete', p.name); rep.code(204) })
  app.post('/plans/calculate', { ...R, schema: { body: z.object({ planId: z.uuid(), usage: z.partialRecord(M, z.number().min(0)), basePrice: Money.nullable().default(null), prices: z.partialRecord(M, Money).default({}), discountPercent: z.number().min(0).max(100).default(0), lang: z.enum(['cs', 'en']).default('cs') }) } }, async req => {
    const p = await one('select * from plans where id=$1', [req.body.planId]); if (!p || (req.actor.stationIds && !p.data.selfService)) throw notFound()
    return { ...price(p.data, { ...subscriptionDefaults, basePrice: req.body.basePrice, prices: req.body.prices, discountPercent: req.body.discountPercent }, req.body.usage, req.body.lang, p.name), currency: p.data.currency }
  })
  app.get('/customers/:id/subscription', { ...R, schema: { params: Id } }, async req => { const c = await customerOf(req, req.params.id), s = await one('select s.*, to_jsonb(p) plan from subscriptions s join plans p on p.id=s.plan_id where customer_id=$1', [c.id]); return s ? subView(s, s.plan) : { plan: null } })
  const subscribe = async (customerId: string, b: z.infer<typeof Sub>) => {
    if (!await one('select 1 from plans where id=$1', [b.planId])) throw invalid('planId', 'not_found', 'Unknown plan')
    const { planId, startsOn, endsOn, ...d } = b
    await q('insert into subscriptions(customer_id,plan_id,starts_on,ends_on,data) values ($1,$2,coalesce($3::date,current_date),$4,$5) on conflict (customer_id) do update set plan_id=excluded.plan_id,starts_on=case when $3::date is null then subscriptions.starts_on else excluded.starts_on end,ends_on=excluded.ends_on,data=excluded.data', [customerId, planId, startsOn ?? null, endsOn, JSON.stringify(d)])
  }
  app.put('/customers/:id/subscription', { ...W, schema: { params: Id, body: Sub } }, async req => { const c = await customerOf(req, req.params.id); await subscribe(c.id, req.body); await audit(req, 'subscription-update', c.name, req.body); const s = (await one('select s.*, to_jsonb(p) plan from subscriptions s join plans p on p.id=s.plan_id where customer_id=$1', [c.id]))!; return subView(s, s.plan) })
  app.delete('/customers/:id/subscription', { ...W, schema: { params: Id } }, async (req, rep) => { const c = await customerOf(req, req.params.id); await q('delete from subscriptions where customer_id=$1', [c.id]); await audit(req, 'subscription-delete', c.name); rep.code(204) })
  app.get('/customers/:id/usage', { ...R, schema: { params: Id, querystring: z.object({ month: Month.optional() }) } }, async req => usageView((await customerOf(req, req.params.id)).id, req.query.month))
  app.get('/customers/:id/children', { ...R, schema: { params: Id } }, async req => { const c = await customerOf(req, req.params.id); return Promise.all((await q('select * from customers where parent_id=$1 order by name', [c.id])).map(async x => ({ id: x.id, name: x.name, active: x.active, stations: (await customerStations(x.id)).length, usage: (await usageView(x.id)).items, plan: (await subscriptionOf(x.id))?.plan.name ?? null }))) })

  // ---- Czech register of companies -------------------------------------------------------------------------
  app.get('/customers/ares/:ico', { config: { perm: 'customers:write', rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { params: z.object({ ico: z.string().regex(/^\d{7,8}$/) }) } }, async req => {
    const { r, text } = await http('ARES', `https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/${req.params.ico.padStart(8, '0')}`, {}).catch(e => { throw new ApiError(502, 'ares_unavailable', (e as Error).message) })
    if (r.status === 404) throw notFound()
    if (!r.ok) throw new ApiError(502, 'ares_unavailable', `ARES answered ${r.status}`)
    const d = JSON.parse(text) as { ico: string; obchodniJmeno: string; dic?: string; sidlo?: { textovaAdresa?: string } }
    return { companyId: d.ico, name: d.obchodniJmeno, vatId: d.dic ?? null, address: d.sidlo?.textovaAdresa ?? null }
  })

  // ---- invoices -----------------------------------------------------------------------------------------------
  const invoice = (i: Row) => ({ id: i.id, number: i.number, customerId: i.customer_id, customer: i.data.customer.name, status: i.status === 'issued' && i.due_on && i.due_on < new Date(Date.now() - 86400e3) ? 'overdue' : i.status, month: i.month ? day(i.month)!.slice(0, 7) : null, issuedOn: day(i.issued_on), dueOn: day(i.due_on), paidOn: day(i.paid_on), currency: i.currency, net: i.data.net, vat: i.data.vat, vatRate: i.data.vatRate, total: i.total, lines: i.data.lines, usage: i.data.usage ?? null, exportedAt: i.data.exportedAt ?? null })
  const invoiceOf = async (req: FastifyRequest, id: string) => { const i = await one('select * from invoices where id=$1', [id]); if (!i || (req.actor.stationIds && i.status === 'draft')) throw notFound(); await customerOf(req, i.customer_id); return i }
  app.get('/invoices', { ...R, schema: { querystring: Paging.extend({ customerId: z.uuid().optional(), status: z.enum(['draft', 'issued', 'overdue', 'paid', 'cancelled']).optional(), month: Month.optional() }) } }, async req => page(req.query, "invoices where ($1::uuid[] is null or (customer_id=any($1) and status<>'draft')) and ($2::uuid is null or customer_id=$2) and ($3::text is null or status=$3 or ($3='overdue' and status='issued' and due_on<current_date)) and ($4::text is null or to_char(month,'YYYY-MM')=$4)", 'created_at desc', [await customerScope(req.actor), req.query.customerId ?? null, req.query.status ?? null, req.query.month ?? null], invoice))
  app.get('/invoices/:id', { ...R, schema: { params: Id } }, async req => invoice(await invoiceOf(req, req.params.id)))
  /** Drafts of one or all customers for a month. */
  app.post('/invoices', { ...W, schema: { body: z.object({ month: Month, customerId: z.uuid().optional() }) } }, async (req, rep) => {
    const list = req.body.customerId ? [await customerOf(req, req.body.customerId)] : await q('select c.* from customers c join subscriptions s on s.customer_id=c.id where c.active order by c.name'), made: Row[] = [], skipped: { customerId: string; name: string; reason: string }[] = []
    for (const c of list) try { made.push(await draftInvoice(c, req.body.month)) } catch (e) { if (req.body.customerId || !(e instanceof ApiError)) throw e; skipped.push({ customerId: c.id, name: c.name, reason: e.message }) }
    await audit(req, 'invoice-draft', req.body.month, { count: made.length })
    rep.code(201)
    return { items: made.map(invoice), skipped }
  })
  app.put('/invoices/:id', { ...W, schema: { params: Id, body: z.object({ lines: z.array(z.object({ text: z.string().min(1).max(300), metric: M.nullable().default(null), quantity: z.number(), included: z.number().default(0), unit: z.string().max(20).default('pcs'), unitPrice: z.number() })).min(1).max(100) }) } }, async req => {
    const i = await invoiceOf(req, req.params.id)
    if (i.status !== 'draft') throw conflict('status', 'An issued invoice cannot be changed')
    const lines = req.body.lines.map(l => ({ ...l, amount: cents(l.quantity * l.unitPrice) })), net = cents(lines.reduce((n, l) => n + l.amount, 0)), vat = cents(net * i.data.vatRate / 100)
    return invoice((await one('update invoices set total=$2, data=data||$3::jsonb where id=$1 returning *', [i.id, cents(net + vat), JSON.stringify({ lines, net, vat })]))!)
  })
  app.post('/invoices/:id/issue', { ...W, schema: { params: Id, body: z.object({ send: z.boolean().default(false) }).default({ send: false }) } }, async req => {
    const i = await issueInvoice(req.params.id); await audit(req, 'invoice-issue', i.number)
    let sent: boolean | null = null, error: string | null = null
    if (req.body.send) { const to = i.data.customer.email, cs = i.data.supplier.language === 'cs'; sent = false; if (!to) error = 'The customer has no e-mail address'; else try { await sendMail(to, cs ? `Faktura ${i.number}` : `Invoice ${i.number}`, cs ? `V příloze posíláme fakturu ${i.number}.` : `Please find the invoice ${i.number} attached.`, undefined, [{ filename: `${i.number}.pdf`, content: await invoicePdf(i), contentType: 'application/pdf' }, { filename: `${i.number}.isdoc`, content: Buffer.from(isdoc(i)), contentType: 'application/xml' }]); sent = true } catch (e) { error = (e as Error).message } }
    return { ...invoice(i), sent, sendError: error }
  })
  app.post('/invoices/:id/paid', { ...W, schema: { params: Id, body: z.object({ paidOn: z.iso.date().nullable() }) } }, async req => { const i = await one("update invoices set status=case when $2::date is null then 'issued' else 'paid' end, paid_on=$2 where id=$1 and status in ('issued','paid') returning *", [req.params.id, req.body.paidOn]); if (!i) throw conflict('status', 'Only an issued invoice can be paid'); await audit(req, 'invoice-paid', i.number, req.body); return invoice(i) })
  app.delete('/invoices/:id', { ...W, schema: { params: Id } }, async (req, rep) => {
    // A number once given stays in the series: the invoice is only cancelled.
    const i = await invoiceOf(req, req.params.id)
    if (i.status === 'draft') await q('delete from invoices where id=$1', [i.id]); else await q("update invoices set status='cancelled' where id=$1", [i.id])
    await audit(req, 'invoice-cancel', i.number ?? 'draft'); rep.code(204)
  })
  app.get('/invoices/:id/pdf', { ...R, schema: { params: Id } }, async (req, rep) => { const i = await invoiceOf(req, req.params.id); rep.type('application/pdf').header('Content-Disposition', `inline; filename="${i.number ?? 'draft'}.pdf"`); return rep.send(await invoicePdf(i)) })
  app.get('/invoices/:id/isdoc', { ...R, schema: { params: Id } }, async (req, rep) => { const i = await invoiceOf(req, req.params.id); if (!i.number) throw conflict('status', 'Issue the invoice first'); rep.type('application/xml; charset=utf-8').header('Content-Disposition', `attachment; filename="${i.number}.isdoc"`); return isdoc(i) })
  app.get('/invoices/export.csv', { ...W, schema: { querystring: z.object({ month: Month.optional() }) } }, async (req, rep) => {
    rep.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="invoices.csv"')
    return csv([['number', 'variable_symbol', 'customer', 'company_id', 'vat_id', 'issued', 'due', 'paid', 'net', 'vat', 'total', 'currency', 'status'], ...(await q("select * from invoices where number is not null and ($1::text is null or to_char(issued_on,'YYYY-MM')=$1) order by number", [req.query.month ?? null])).map(i => [i.number, variable(i), i.data.customer.name, i.data.customer.companyId, i.data.customer.vatId, day(i.issued_on), day(i.due_on), day(i.paid_on), i.data.net, i.data.vat, i.total, i.currency, i.status])])
  })
  /** The accounting system: every issued invoice is sent there as ISDOC. */
  const acc = async () => (await one("select value from settings where key='accounting'"))?.value as { url: string; tokenEnc: string | null } | undefined
  app.get('/billing/accounting', W, async () => { const a = await acc(), n = (await one("select count(*) filter (where data->>'exportedAt' is null) waiting, max(data->>'exportedAt') last from invoices where number is not null and status<>'cancelled'"))!; return { url: a?.url ?? null, tokenSet: !!a?.tokenEnc, waiting: n.waiting, lastExportAt: n.last } })
  app.put('/billing/accounting', { ...W, schema: { body: z.object({ url: z.url({ protocol: /^https?$/ }).max(500).nullable(), token: z.string().max(500).optional() }) } }, async (req, rep) => { const old = await acc(); if (!req.body.url) await q("delete from settings where key='accounting'"); else await q("insert into settings values ('accounting',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify({ url: req.body.url, tokenEnc: req.body.token === undefined ? old?.tokenEnc ?? null : req.body.token ? encrypt(req.body.token) : null })]); await audit(req, 'accounting-update', null); rep.code(204) })
  app.post('/billing/accounting/send', { ...W, schema: { body: z.object({ invoiceIds: z.array(z.uuid()).max(500).optional() }).default({}) } }, async req => {
    const a = await acc(); if (!a) throw new ApiError(409, 'not_configured', 'Fill in the address of the accounting system first')
    const out: { id: string; number: string; ok: boolean; error: string | null }[] = []
    for (const i of await q("select * from invoices where number is not null and status<>'cancelled' and (id=any($1) or ($1::uuid[] is null and data->>'exportedAt' is null)) order by number", [req.body.invoiceIds ?? null])) {
      let error: string | null = null
      try { const { r } = await http('The accounting system', a.url, { method: 'POST', headers: { 'Content-Type': 'application/xml', 'X-Invoice-Number': i.number, ...(a.tokenEnc ? { Authorization: `Bearer ${decrypt(a.tokenEnc)}` } : {}) }, body: isdoc(i) }); if (!r.ok) error = `The accounting system answered ${r.status}` } catch (e) { error = (e as Error).message }
      if (!error) await q("update invoices set data=data||jsonb_build_object('exportedAt',now()) where id=$1", [i.id])
      out.push({ id: i.id, number: i.number, ok: !error, error })
    }
    return out
  })
  app.get('/billing/supplier', W, supplier)
  app.put('/billing/supplier', { ...W, schema: { body: z.object({ name: z.string().min(1).max(200), companyId: Str, vatId: Str, address: z.string().min(1).max(500), iban: z.string().regex(/^[A-Z]{2}\d{2}[A-Z0-9 ]{10,40}$/).nullable(), swift: z.string().regex(/^[A-Z0-9]{8,11}$/).nullable(), bankAccount: Str, email: z.email().nullable(), numberFormat: z.string().max(30).regex(/^[^{}]*(\{(YYYY|YY|MM)\}[^{}]*)*\{N+\}[^{}]*$/), dueDays: z.number().int().min(0).max(365), footer: z.string().max(1000), language: z.enum(['cs', 'en']), autoDraft: z.boolean() }).partial() } }, async req => { const v = { ...supplierDefaults, ...await supplier(), ...req.body }; await q("insert into settings values ('billing',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify(v)]); await audit(req, 'supplier-update', null); return v })

  // ---- costs ---------------------------------------------------------------------------------------------------
  app.get('/costs', { ...R, schema: { querystring: z.object({ month: Month.optional() }) } }, async req => { staff(req); return economics(req.query.month) })
  app.put('/costs/settings', { ...W, schema: { body: z.object({ split: z.object({ compute: Money, storage: Money, traffic: Money }).refine(s => s.compute + s.storage + s.traffic > 0), aiPerMinute: Money, currency: z.enum(['CZK', 'EUR']), eurRate: z.number().positive().default(costDefaults.eurRate) }) } }, async req => { await q("insert into settings values ('costs',$1) on conflict (key) do update set value=excluded.value", [JSON.stringify(req.body)]); await audit(req, 'costs-update', null, req.body); return req.body })

  // ---- brand of a customer ------------------------------------------------------------------------------------
  const Brand = z.object({ productName: z.string().max(100).nullable().default(null), color: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().default(null), domain: z.string().toLowerCase().regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/).nullable().default(null), supportEmail: z.email().nullable().default(null) })
  const brand = (c: Row | null) => ({ productName: null, color: null, domain: null, supportEmail: null, logoUrl: null, ...c?.data.brand })
  app.get('/customers/:id/brand', { ...ANY, schema: { params: Id } }, async req => brand(await customerOf(req, req.params.id)))
  app.put('/customers/:id/brand', { config: { perm: 'customers:write' }, schema: { params: Id, body: Brand } }, async req => {
    const c = await customerOf(req, req.params.id)
    if (req.body.domain && await one("select 1 from customers where data->'brand'->>'domain'=$1 and id<>$2", [req.body.domain, c.id])) throw conflict('domain', 'The domain is already used')
    const n = (await one("update customers set data=jsonb_set(data,'{brand}',$2) where id=$1 returning *", [c.id, JSON.stringify({ ...c.data.brand, ...req.body })]))!
    await loadBrandOrigins(); await audit(req, 'brand-update', c.name, req.body)
    return brand(n)
  })
  app.post('/customers/:id/brand/logo', { config: { perm: 'customers:write' }, schema: { params: Id } }, async req => {
    const c = await customerOf(req, req.params.id), f = await req.file()
    if (!f) throw invalid('file', 'required', 'Choose a file')
    const b = await f.toBuffer(), sha = (await import('node:crypto')).createHash('sha256').update(b).digest('hex')
    await storeImage(sha, b)
    return brand((await one("update customers set data=jsonb_set(data,'{brand}',coalesce(data->'brand','{}')||$2::jsonb) where id=$1 returning *", [c.id, JSON.stringify({ logoUrl: imageUrl(sha), logoImage: sha })]))!)
  })
  /** The look of the signed-in user's interface, or of the sign-in page on a customer's own domain. */
  app.get('/brand', ANY, async req => { const id = req.actor.row?.customer_id ?? (req.actor.stationIds && (await one('select customer_id c from stations where id=any($1) and customer_id is not null limit 1', [[...req.actor.stationIds]]))?.c); const c = id ? await one("with recursive t as (select * from customers where id=$1 union all select c.* from customers c join t on c.id=t.parent_id) select * from t where data ? 'brand' limit 1", [id]) : null; return brand(c) })
  app.get('/public/brand', { config: { perm: 'public' }, schema: { querystring: z.object({ host: z.string().max(253) }) } }, async req => { const { domain, ...b } = brand(await one("select * from customers where active and data->'brand'->>'domain'=lower($1)", [req.query.host])); return b })

  // ---- requests ------------------------------------------------------------------------------------------------
  const FILES = `${env.dataDir}/tickets`
  const scope = async (req: FastifyRequest) => [await customerScope(req.actor), req.actor.username, req.actor.stationIds && [...req.actor.stationIds]] as const
  const MINE = "($1::uuid[] is null or (customer_id=any($1) and (station_id is null or station_id=any($3))) or created_by=$2)"
  const ticketOf = async (req: FastifyRequest, id: string) => { const t = await one(`select * from tickets where ${MINE} and id=$4`, [...await scope(req), id]); if (!t) throw notFound(); return t }
  const ticket = async (t: Row, staff: boolean, full = false) => ({ id: t.id, number: t.number, customerId: t.customer_id, customer: t.customer_id ? (await one('select name from customers where id=$1', [t.customer_id]))?.name ?? null : null, stationId: t.station_id, incidentId: t.incident_id, kind: t.kind, subject: t.subject, status: t.status, priority: t.priority, createdBy: t.created_by, createdAt: t.created_at, updatedAt: t.updated_at, closedAt: t.closed_at, order: t.data.order ?? null, ...(full ? { messages: (await q('select * from ticket_messages where ticket_id=$1 and ($2 or not internal) order by id', [t.id, staff])).map(m => ({ id: String(m.id), username: m.username, staff: m.staff, internal: m.internal, text: m.text, createdAt: m.created_at, files: m.files.map(({ path: _p, ...f }: Row) => f) })) } : {}) })
  const tell = async (t: Row, by: string, text: string, toStaff: boolean) => {
    const s = await supplier(), to = toStaff ? s.email : t.customer_id ? (await q("select email from users where customer_id=$1 and active and email is not null union select data->>'email' from customers where id=$1 and data->>'email' is not null", [t.customer_id])).map(r => r.email).join(', ') : null
    if (to) void sendMail(to, `#${t.number} ${t.subject}`, `${by}:\n\n${text}`).catch(() => {})
    bus.emit('ticket', { id: t.id, stationId: t.station_id, customerId: t.customer_id })
  }
  const Prio = z.enum(['low', 'normal', 'high', 'urgent'])
  app.get('/tickets', { ...ANY, schema: { querystring: Paging.extend({ status: z.enum(['open', 'waiting', 'solved', 'closed']).optional(), customerId: z.uuid().optional() }) } }, async req => { const p = await page(req.query, `tickets where ${MINE} and ($4::text is null or status=$4) and ($5::uuid is null or customer_id=$5)`, "status in ('solved','closed'), updated_at desc", [...await scope(req), req.query.status ?? null, req.query.customerId ?? null], r => r); return { ...p, items: await Promise.all(p.items.map(t => ticket(t, !req.actor.stationIds))) } })
  app.get('/tickets/:id', { ...ANY, schema: { params: Id } }, async req => ticket(await ticketOf(req, req.params.id), !req.actor.stationIds, true))
  app.post('/tickets', { ...ANY, schema: { body: z.object({ kind: z.enum(['question', 'fault', 'change', 'order']).default('question'), subject: z.string().trim().min(1).max(200), text: z.string().trim().min(1).max(20_000), priority: Prio.default('normal'), stationId: z.uuid().nullable().default(null), incidentId: z.uuid().nullable().default(null), customerId: z.uuid().optional(), order: z.object({ planId: z.uuid() }).optional() }) } }, async (req, rep) => {
    const b = req.body, own = await customerScope(req.actor)
    if (b.stationId && req.actor.stationIds && !req.actor.stationIds.has(b.stationId)) throw notFound()
    if (b.customerId && own && !own.includes(b.customerId)) throw notFound()
    if (b.incidentId && !await one('select 1 from incidents where id=$1 and ($2::uuid[] is null or station_id=any($2))', [b.incidentId, req.actor.stationIds && [...req.actor.stationIds]])) throw notFound()
    if ((b.kind === 'order') !== !!b.order) throw invalid('order', 'required', 'An order names the plan')
    if (b.order && !await one("select 1 from plans where id=$1 and active and ($2 or (data->>'selfService')::boolean)", [b.order.planId, !req.actor.stationIds])) throw invalid('order.planId', 'not_found', 'The plan cannot be ordered')
    const customer = b.customerId ?? req.actor.row?.customer_id ?? (b.stationId ? (await one('select customer_id c from stations where id=$1', [b.stationId]))?.c : own?.[0]) ?? null
    if (b.order && !customer) throw invalid('customerId', 'required', 'Choose the customer')
    const t = (await one('insert into tickets(customer_id,station_id,incident_id,kind,subject,priority,created_by,data) values ($1,$2,$3,$4,$5,$6,$7,$8) returning *', [customer, b.stationId, b.incidentId, b.kind, b.subject, b.priority, req.actor.username, JSON.stringify(b.order ? { order: { ...b.order, state: 'waiting' } } : {})]))!
    await q('insert into ticket_messages(ticket_id,username,staff,text) values ($1,$2,$3,$4)', [t.id, req.actor.username, !req.actor.stationIds, b.text])
    await tell(t, req.actor.username, b.text, !!req.actor.stationIds)
    rep.code(201)
    return ticket(t, !req.actor.stationIds, true)
  })
  app.post('/tickets/:id/messages', { ...ANY, schema: { params: Id, body: z.object({ text: z.string().trim().min(1).max(20_000), internal: z.boolean().default(false) }) } }, async (req, rep) => {
    const t = await ticketOf(req, req.params.id), isStaff = !req.actor.stationIds, internal = isStaff && req.body.internal
    await q('insert into ticket_messages(ticket_id,username,staff,internal,text) values ($1,$2,$3,$4,$5)', [t.id, req.actor.username, isStaff, internal, req.body.text])
    const n = (await one("update tickets set updated_at=now(), status=case when $2 then status when $3 then 'waiting' else 'open' end, closed_at=case when $2 or $3 then closed_at else null end where id=$1 returning *", [t.id, internal, isStaff]))!
    if (!internal) await tell(t, req.actor.username, req.body.text, !isStaff)
    rep.code(201)
    return ticket(n, isStaff, true)
  })
  const SAFE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8', mp3: 'audio/mpeg', wav: 'audio/wav', zip: 'application/zip' }
  app.post('/tickets/:id/files', { ...ANY, schema: { params: Id } }, async (req, rep) => {
    const t = await ticketOf(req, req.params.id), f = await req.file({ limits: { fileSize: 20 << 20 } })
    if (!f) throw invalid('file', 'required', 'Choose a file')
    const name = f.filename.replaceAll(/[/\\\0-\x1f"]/g, '_').slice(-150), ext = name.split('.').pop()!.toLowerCase()
    if (!SAFE[ext]) { f.file.resume(); throw invalid('file', 'unsupported_type', `Use one of: ${Object.keys(SAFE).join(', ')}`) }
    const body = await f.toBuffer(), id = randomUUID()
    await mkdir(FILES, { recursive: true }); await writeFile(`${FILES}/${id}`, body, { mode: 0o600 })
    await q('insert into ticket_messages(ticket_id,username,staff,text,files) values ($1,$2,$3,$4,$5)', [t.id, req.actor.username, !req.actor.stationIds, '', JSON.stringify([{ id, name, sizeBytes: body.length }])])
    await q('update tickets set updated_at=now() where id=$1', [t.id])
    rep.code(201)
    return ticket((await one('select * from tickets where id=$1', [t.id]))!, !req.actor.stationIds, true)
  })
  app.get('/tickets/:id/files/:fileId', { ...ANY, schema: { params: Id.extend({ fileId: z.uuid() }) } }, async (req, rep) => {
    const t = await ticketOf(req, req.params.id), f = (await one("select e from ticket_messages m, jsonb_array_elements(m.files) e where m.ticket_id=$1 and e->>'id'=$2 and ($3 or not m.internal)", [t.id, req.params.fileId, !req.actor.stationIds]))?.e
    if (!f) throw notFound()
    rep.type(SAFE[f.name.split('.').pop().toLowerCase()]!).header('Content-Length', f.sizeBytes).header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`)
    return rep.send(createReadStream(`${FILES}/${f.id}`))
  })
  app.put('/tickets/:id', { ...ANY, schema: { params: Id, body: z.object({ status: z.enum(['open', 'waiting', 'solved', 'closed']).optional(), priority: Prio.optional() }) } }, async req => {
    const t = await ticketOf(req, req.params.id)
    // The customer may only close its own request.
    if (req.actor.stationIds && (req.body.priority || req.body.status !== 'closed')) throw forbidden()
    const n = (await one("update tickets set status=coalesce($2,status), priority=coalesce($3,priority), updated_at=now(), closed_at=case when coalesce($2,status) in ('solved','closed') then coalesce(closed_at,now()) end where id=$1 returning *", [t.id, req.body.status ?? null, req.body.priority ?? null]))!
    await audit(req, 'ticket-update', `#${t.number}`, req.body)
    return ticket(n, !req.actor.stationIds, true)
  })
  /** An ordered service starts only after somebody approves it. */
  app.post('/tickets/:id/decide', { ...W, schema: { params: Id, body: z.object({ approve: z.boolean(), text: z.string().max(5000).default('') }) } }, async req => {
    const t = await ticketOf(req, req.params.id), o = t.data.order
    if (!o || o.state !== 'waiting') throw conflict('order', 'There is no order waiting')
    if (req.body.approve) { const old = await one('select data from subscriptions where customer_id=$1', [t.customer_id]); await subscribe(t.customer_id, { planId: o.planId, endsOn: null, ...subscriptionDefaults, ...old?.data }) }
    const n = (await one("update tickets set status='solved', closed_at=now(), updated_at=now(), data=jsonb_set(data,'{order,state}',$2) where id=$1 returning *", [t.id, JSON.stringify(req.body.approve ? 'approved' : 'rejected')]))!
    if (req.body.text) await q('insert into ticket_messages(ticket_id,username,staff,text) values ($1,$2,true,$3)', [t.id, req.actor.username, req.body.text])
    await tell(t, req.actor.username, req.body.text || (req.body.approve ? 'OK' : '–'), false)
    await audit(req, req.body.approve ? 'order-approve' : 'order-reject', `#${t.number}`)
    return ticket(n, true, true)
  })
}

/** Domains of customers may call the API from their own address. */
let origins = new Set<string>()
export async function loadBrandOrigins(): Promise<void> { origins = new Set((await q("select data->'brand'->>'domain' d from customers where active and data->'brand'->>'domain' is not null")).map(r => `https://${r.d}`)) }
export const isBrandOrigin = (o: string) => origins.has(o)
