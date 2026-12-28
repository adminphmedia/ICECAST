import { type App, z, Id } from '../http.ts'
import { q, one, type Row } from '../db.ts'
import { audit, settings } from '../auth.ts'
import { conflict, notFound } from '../errors.ts'
import { adRevenue, type CampaignData } from '../ads.ts'
import { cents, monthRange } from '../billing.ts'
import { sendMail } from '../mail.ts'
import { fileName, render, TYPES } from '../reports.ts'

type Line = { campaignId: string; campaign: string; impressions: number; revenue: number; percent: number; amount: number }
const month = z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/)
const Partner = z.object({ name: z.string().trim().min(1).max(200), email: z.email().nullable().default(null), account: z.string().trim().max(100).default(''), note: z.string().max(1000).default(''), /** The statement goes by e-mail as soon as the month is closed. */ sendStatement: z.boolean().default(false) })
const Settings = z.object({ autoClose: z.boolean().default(false), closeDay: z.number().int().min(1).max(28).default(3), partners: z.array(Partner).max(500).default([]) })
type Settings = z.infer<typeof Settings>
const load = async (): Promise<Settings> => Settings.parse((await one("select value from settings where key='settlements'"))?.value ?? {})
const L = {
  cs: { title: 'Vyúčtování podílu na reklamě', lines: 'Kampaně', campaign: 'Kampaň', impressions: 'Zobrazení', revenue: 'Výnos', percent: 'Podíl', amount: 'Částka', total: 'Celkem k výplatě', facts: 'Údaje', number: 'Číslo', month: 'Měsíc', account: 'Účet', state: 'Stav', paid: 'Vyplaceno', states: { open: 'předběžné', closed: 'uzavřené', paid: 'vyplacené' } },
  en: { title: 'Statement of the share in advertising', lines: 'Campaigns', campaign: 'Campaign', impressions: 'Impressions', revenue: 'Revenue', percent: 'Share', amount: 'Amount', total: 'Total to pay', facts: 'Details', number: 'Number', month: 'Month', account: 'Account', state: 'State', paid: 'Paid on', states: { open: 'preliminary', closed: 'closed', paid: 'paid' } },
}

/** What every partner earned in a month: their share of the income of every campaign. */
async function earned(m: { from: Date; to: Date }): Promise<Map<string, Line[]>> {
  const camp = new Map((await q('select * from campaigns')).map(c => [c.id as string, c])), sum = new Map<string, { amount: number; impressions: number }>(), out = new Map<string, Line[]>()
  for (const r of await adRevenue(m.from, m.to)) { const x = sum.get(r.campaignId) ?? { amount: 0, impressions: 0 }; sum.set(r.campaignId, { amount: x.amount + r.amount, impressions: x.impressions + r.impressions }) }
  for (const [id, s] of sum) { const c = camp.get(id)!; for (const p of (c.data as CampaignData).partners) out.set(p.name, [...(out.get(p.name) ?? []), { campaignId: id, campaign: c.name, impressions: s.impressions, revenue: cents(s.amount), percent: p.percent, amount: cents(s.amount * p.percent / 100) }]) }
  return out
}
const total = (l: Line[]) => cents(l.reduce((n, x) => n + x.amount, 0))
const closedView = (r: Row) => ({ id: r.id as string | null, partner: r.partner as string, month: r.month as string, status: (r.paid_on ? 'paid' : 'closed') as 'open' | 'closed' | 'paid', number: r.number as string | null, amount: Number(r.amount), currency: 'CZK', lines: r.lines as Line[], closedAt: r.closed_at as Date | null, closedBy: r.closed_by as string | null, paidOn: r.paid_on as string | null, reference: r.reference as string, sentAt: r.sent_at as Date | null })
const SELECT = "select *, to_char(month,'YYYY-MM') as month, to_char(paid_on,'YYYY-MM-DD') as paid_on from settlements"
async function listOf(m: string) {
  const r = await monthRange(m), done = (await q(`${SELECT} where month=to_date($1,'YYYY-MM') order by partner`, [r.month])).map(closedView), open = [...await earned(r)].filter(([p]) => !done.some(d => d.partner === p))
  return { month: r.month, over: r.end <= new Date(), items: [...done, ...open.map(([partner, lines]) => ({ id: null, partner, month: r.month, status: 'open' as const, number: null, amount: total(lines), currency: 'CZK', lines, closedAt: null, closedBy: null, paidOn: null, reference: '', sentAt: null }))].sort((a, b) => a.partner.localeCompare(b.partner, 'cs')) }
}
type Item = Awaited<ReturnType<typeof listOf>>['items'][number]
async function statement(x: Item, format: 'pdf' | 'xlsx' | 'csv', lang: 'cs' | 'en'): Promise<Buffer> {
  const t = L[lang], p = (await load()).partners.find(p => p.name === x.partner), money = (n: number) => new Intl.NumberFormat(lang === 'cs' ? 'cs-CZ' : 'en-GB', { style: 'currency', currency: x.currency }).format(n)
  return render(format, `${t.title}: ${x.partner}`, x.month, [
    { block: 'summary', title: t.facts, head: ['', ''], rows: [[t.month, x.month], [t.number, x.number ?? '–'], [t.state, t.states[x.status]], ...(p?.account ? [[t.account, p.account]] : []), ...(x.paidOn ? [[t.paid, x.paidOn]] : []), [t.total, money(x.amount)]] },
    { block: 'summary', title: t.lines, head: [t.campaign, t.impressions, t.revenue, t.percent, t.amount], rows: x.lines.map(l => [l.campaign, l.impressions, money(l.revenue), `${l.percent} %`, money(l.amount)]) },
  ], lang)
}
async function send(x: Item): Promise<boolean> {
  const p = (await load()).partners.find(p => p.name === x.partner); if (!p?.email || !x.id) return false
  const title = `${L.cs.title} ${x.month}`; await sendMail(p.email, title, `${title}\n${L.cs.total}: ${x.amount} ${x.currency}`, undefined, [{ filename: `${fileName(`${x.partner} ${x.month}`)}.pdf`, content: await statement(x, 'pdf', 'cs'), contentType: TYPES.pdf }])
  await q('update settlements set sent_at=now() where id=$1', [x.id]); return true
}
/** Closes a month: from then on the amounts do not change any more. */
async function close(m: string, partners: string[] | null, by: string): Promise<Item[]> {
  const l = await listOf(m); if (!l.over) throw conflict('month', 'The month has not ended yet')
  const out: Item[] = []
  for (const x of l.items.filter(x => x.status === 'open' && (!partners || partners.includes(x.partner)))) {
    const r = await one("insert into settlements(partner,month,number,amount,lines,closed_by) values ($1,to_date($2,'YYYY-MM'),$2||'-'||lpad(((select coalesce(max(split_part(number,'-',3)::int),0) from settlements where month=to_date($2,'YYYY-MM'))+1)::text,3,'0'),$3,$4,$5) on conflict (partner,month) do nothing returning id", [x.partner, l.month, x.amount, JSON.stringify(x.lines), by])
    if (r) out.push(closedView((await one(`${SELECT} where id=$1`, [r.id]))!))
  }
  const auto = new Set((await load()).partners.filter(p => p.sendStatement).map(p => p.name)); for (const x of out) if (auto.has(x.partner)) await send(x).catch(() => {})
  return out
}
/** Once a day: closes the last month when the station wants it. */
export async function tendSettlements(): Promise<void> {
  const s = await load(); if (!s.autoClose) return
  const d = (await one("select extract(day from now() at time zone $1)::int d, to_char((now() at time zone $1)-interval '1 month','YYYY-MM') m", [(await settings()).timezone]))!
  if (d.d >= s.closeDay) await close(d.m, null, 'system')
}

export default async function (app: App) {
  const R = { config: { perm: 'ads:read' as const } }, W = { config: { perm: 'ads:write' as const } }
  const of = async (id: string) => { const r = await one(`${SELECT} where id=$1`, [id]); if (!r) throw notFound(); return closedView(r) }
  const View = z.object({ format: z.enum(['pdf', 'xlsx', 'csv']).default('pdf'), lang: z.enum(['cs', 'en']).default('cs') })
  const file = async (rep: { type: (t: string) => { header: (a: string, b: string) => unknown }; send: (b: Buffer) => unknown }, x: Item, v: z.infer<typeof View>) => { const b = await statement(x, v.format, v.lang); rep.type(TYPES[v.format]).header('Content-Disposition', `attachment; filename="${fileName(`${x.partner} ${x.month}`)}.${v.format}"`); return rep.send(b) }
  app.get('/ads/settlements', { ...R, schema: { querystring: z.object({ month: month.optional() }) } }, async req => listOf(req.query.month ?? (await monthRange()).month))
  app.get('/ads/settlements/settings', R, load)
  app.put('/ads/settlements/settings', { ...W, schema: { body: Settings } }, async req => { await q("insert into settings(key,value) values ('settlements',$1) on conflict (key) do update set value=$1", [JSON.stringify(req.body)]); await audit(req, 'settlement-settings', '', { autoClose: req.body.autoClose }); return load() })
  app.post('/ads/settlements/close', { ...W, schema: { body: z.object({ month, partners: z.array(z.string()).max(500).nullable().default(null) }) } }, async req => { const r = await close(req.body.month, req.body.partners, req.actor.username); await audit(req, 'settlement-close', req.body.month, { partners: r.length }); return listOf(req.body.month) })
  app.get('/ads/settlements/preview', { ...R, schema: { querystring: View.extend({ month, partner: z.string().max(200) }) } }, async (req, rep) => { const x = (await listOf(req.query.month)).items.find(x => x.partner === req.query.partner); if (!x) throw notFound(); return file(rep, x, req.query) })
  app.get('/ads/settlements/:id/export', { ...R, schema: { params: Id, querystring: View } }, async (req, rep) => file(rep, await of(req.params.id), req.query))
  app.post('/ads/settlements/:id/paid', { ...W, schema: { params: Id, body: z.object({ paidOn: z.iso.date().nullable(), reference: z.string().max(200).default('') }) } }, async req => { const x = await of(req.params.id); await q('update settlements set paid_on=$2, reference=$3 where id=$1', [x.id, req.body.paidOn, req.body.reference]); await audit(req, 'settlement-paid', `${x.partner} ${x.month}`, req.body); return of(req.params.id) })
  app.post('/ads/settlements/:id/send', { ...W, schema: { params: Id } }, async req => { const x = await of(req.params.id); if (!await send(x)) throw conflict('email', 'Enter the e-mail of the partner first'); await audit(req, 'settlement-send', `${x.partner} ${x.month}`); return of(req.params.id) })
  /** Opens the month again for one partner, for example when the share was entered wrongly. */
  app.delete('/ads/settlements/:id', { ...W, schema: { params: Id } }, async (req, rep) => { const x = await of(req.params.id); if (x.status === 'paid') throw conflict('status', 'The settlement has already been paid'); await q('delete from settlements where id=$1', [x.id]); await audit(req, 'settlement-reopen', `${x.partner} ${x.month}`, { amount: x.amount }); rep.code(204) })
}
