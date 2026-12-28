import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import PDFDocument from 'pdfkit'
import { q, one, type Row } from './db.ts'
import { settings, userActor } from './auth.ts'
import { env } from './env.ts'
import { group, heatmap, impact, playLog, programmes, rotation, societyRows, songs, summary } from './audience.ts'
import { availability, incidentView } from './incidents.ts'
import { sendMail } from './mail.ts'
import { type Cell, csv, xlsx } from './tables.ts'
import { timeseries } from './routes/stats.ts'
import { zoneOf } from './routes/programme.ts'

export const BLOCKS = ['summary', 'trend', 'heatmap', 'devices', 'apps', 'countries', 'programmes', 'tracks', 'artists', 'rotation', 'impact', 'incidents', 'availability', 'osa', 'intergram'] as const
export type Block = typeof BLOCKS[number]
export type ReportData = { blocks: Block[]; format: 'pdf' | 'xlsx' | 'csv'; period: 'yesterday' | 'last7days' | 'lastWeek' | 'lastMonth' | 'thisMonth'; schedule: 'daily' | 'weekly' | 'monthly' | null; at: string; recipients: string[]; language: 'cs' | 'en'; compare: boolean }

type Table = { block: Block; title: string; head: string[]; rows: Cell[][]; chart?: { labels: string[]; values: number[] } }
const L = {
  cs: { summary: 'Přehled', trend: 'Vývoj poslechovosti', heatmap: 'Poslech podle hodin', devices: 'Zařízení', apps: 'Přehrávače', countries: 'Země', programmes: 'Pořady', tracks: 'Nejhranější skladby', artists: 'Nejhranější interpreti', rotation: 'Opakování skladeb', impact: 'Vliv skladeb na poslech', incidents: 'Incidenty', availability: 'Dostupnost', osa: 'Hlášení pro OSA', intergram: 'Hlášení pro INTERGRAM',
    metric: 'Ukazatel', value: 'Hodnota', before: 'Předchozí období', change: 'Změna (%)', listeningHours: 'Hodiny poslechu', averageListeners: 'Průměr posluchačů', peak: 'Nejvíce posluchačů', sessions: 'Připojení', uniqueListeners: 'Různých posluchačů', averageSessionSeconds: 'Průměrná délka poslechu (min)', bytesOut: 'Přeneseno (GB)', time: 'Čas', average: 'Průměr', max: 'Maximum', group: 'Skupina', hours: 'Hodiny', share: 'Podíl (%)',
    artist: 'Interpret', title: 'Skladba', plays: 'Počet uvedení', composer: 'Autor', publisher: 'Vydavatel', isrc: 'ISRC', length: 'Délka (s)', total: 'Celkem (s)', day: 'Den', hour: 'Hodina', programme: 'Pořad', days: 'Vysíláno dnů', shortest: 'Nejkratší odstup (h)', averageGap: 'Průměrný odstup (h)', real: 'Změna posluchačů (%)', expected: 'Obvyklá změna (%)', reliable: 'Spolehlivé', yes: 'ano', no: 'ne', started: 'Začátek', duration: 'Trvání (min)', cause: 'Událost', station: 'Stanice', availabilityPercent: 'Dostupnost (%)', downSeconds: 'Výpadky (min)', album: 'Album', none: 'V tomto období nejsou žádná data.', page: 'Strana', days7: ['Po', 'Út', 'St', 'Čt', 'Pá', 'So', 'Ne'] },
  en: { summary: 'Overview', trend: 'Listening over time', heatmap: 'Listening by hour', devices: 'Devices', apps: 'Players', countries: 'Countries', programmes: 'Programmes', tracks: 'Most played songs', artists: 'Most played artists', rotation: 'Repeated songs', impact: 'Effect of songs on listening', incidents: 'Incidents', availability: 'Availability', osa: 'Report for OSA', intergram: 'Report for INTERGRAM',
    metric: 'Metric', value: 'Value', before: 'Previous period', change: 'Change (%)', listeningHours: 'Listening hours', averageListeners: 'Average listeners', peak: 'Most listeners', sessions: 'Sessions', uniqueListeners: 'Different listeners', averageSessionSeconds: 'Average session (min)', bytesOut: 'Transferred (GB)', time: 'Time', average: 'Average', max: 'Maximum', group: 'Group', hours: 'Hours', share: 'Share (%)',
    artist: 'Artist', title: 'Song', plays: 'Plays', composer: 'Composer', publisher: 'Publisher', isrc: 'ISRC', length: 'Length (s)', total: 'Total (s)', day: 'Day', hour: 'Hour', programme: 'Programme', days: 'Days on air', shortest: 'Shortest gap (h)', averageGap: 'Average gap (h)', real: 'Listener change (%)', expected: 'Usual change (%)', reliable: 'Reliable', yes: 'yes', no: 'no', started: 'Started', duration: 'Duration (min)', cause: 'Event', station: 'Station', availabilityPercent: 'Availability (%)', downSeconds: 'Outages (min)', album: 'Album', none: 'There are no data in this period.', page: 'Page', days7: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] },
}

/** Local midnight that starts the given day. */
async function dayStart(tz: string, back: number, part: 'day' | 'week' | 'month' = 'day', shift = 0): Promise<Date> {
  return (await one(`select (date_trunc('${part}', now() at time zone $1) - make_interval(days=>$2) + make_interval(${part === 'month' ? 'months' : part === 'week' ? 'weeks' : 'days'}=>$3)) at time zone $1 t`, [tz, back, shift]))!.t
}
export async function periodOf(p: ReportData['period'], tz: string): Promise<{ from: Date; to: Date }> {
  switch (p) {
    case 'yesterday': return { from: await dayStart(tz, 1), to: await dayStart(tz, 0) }
    case 'last7days': return { from: await dayStart(tz, 7), to: await dayStart(tz, 0) }
    case 'lastWeek': return { from: await dayStart(tz, 0, 'week', -1), to: await dayStart(tz, 0, 'week') }
    case 'lastMonth': return { from: await dayStart(tz, 0, 'month', -1), to: await dayStart(tz, 0, 'month') }
    case 'thisMonth': return { from: await dayStart(tz, 0, 'month'), to: new Date() }
  }
}

export async function build(stations: Row[], d: Pick<ReportData, 'blocks' | 'language' | 'compare'>, from: Date, to: Date): Promise<Table[]> {
  const t = L[d.language], ids = stations.map(s => s.id as string), tz = stations.length === 1 ? await zoneOf(stations[0]!) : (await settings()).timezone, pct = (n: number) => Math.round(n * 1000) / 10
  const when = (x: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'short' }).format(x), out: Table[] = []
  for (const b of d.blocks) {
    const add = (head: string[], rows: Cell[][], chart?: Table['chart']) => out.push({ block: b, title: t[b], head, rows, ...(chart ? { chart } : {}) })
    if (b === 'summary') {
      const now = await summary(ids, from, to), was = d.compare ? await summary(ids, new Date(2 * from.getTime() - to.getTime()), from) : null
      const v = (s: typeof now, k: keyof typeof now) => k === 'averageSessionSeconds' ? Math.round((s[k] as number) / 6) / 10 : k === 'bytesOut' ? Math.round((s[k] as number) / 1e8) / 10 : s[k] as number
      add([t.metric, t.value, ...(was ? [t.before, t.change] : [])], (['listeningHours', 'averageListeners', 'peak', 'uniqueListeners', 'sessions', 'averageSessionSeconds', 'bytesOut'] as const).map(k => [t[k], v(now, k), ...(was ? [v(was, k), v(was, k) ? Math.round((v(now, k) / v(was, k) - 1) * 1000) / 10 : null] : [])]))
    } else if (b === 'trend') {
      const step = to.getTime() - from.getTime() > 4 * 86400e3 ? 'day' : 'hour', all = await Promise.all(ids.map(id => timeseries(id, from, to, step, null, tz))), sum = new Map<string, { a: number; m: number }>()
      for (const p of all.flat()) { const k = when(p.time).slice(0, step === 'day' ? 10 : 16), x = sum.get(k) ?? { a: 0, m: 0 }; sum.set(k, { a: x.a + p.avgListeners, m: x.m + p.maxListeners }) }
      const rows = [...sum].sort(([a], [b]) => a < b ? -1 : 1)
      add([t.time, t.average, t.max], rows.map(([k, x]) => [k, Math.round(x.a * 10) / 10, x.m]), { labels: rows.map(([k]) => k.slice(5)), values: rows.map(([, x]) => x.a) })
    } else if (b === 'heatmap') {
      const h = await heatmap(ids, from, to, tz)
      add([t.hour, ...t.days7], Array.from({ length: 24 }, (_, i) => [`${i}:00`, ...t.days7.map((_, w) => h.find(x => x.weekday === w + 1 && x.hour === i)?.value ?? null)]))
    } else if (b === 'devices' || b === 'apps' || b === 'countries') add([t.group, t.hours, t.sessions, t.share], (await group(ids, b, from, to)).items.slice(0, 40).map(i => [i.key, i.value, i.sessions, pct(i.share)]))
    else if (b === 'programmes') add([t.programme, t.days, t.average, t.max], (await programmes(ids, from, to)).map(p => [p.programme, p.days, p.averageListeners, p.peak]))
    else if (b === 'tracks' || b === 'artists') add(b === 'tracks' ? [t.artist, t.title, t.plays, t.average] : [t.artist, t.plays, t.average], (await songs(ids, from, to, b)).slice(0, 200).map(s => b === 'tracks' ? [s.artist, s.title, s.plays, s.averageListeners] : [s.artist, s.plays, s.averageListeners]))
    else if (b === 'rotation') add([t.artist, t.title, t.plays, t.shortest, t.averageGap], (await rotation(ids, from, to)).shortestRepeats.map(r => [r.artist, r.title, r.plays, r.shortestHours, r.averageHours]))
    else if (b === 'impact') add([t.artist, t.title, t.plays, t.real, t.expected, t.reliable], (await impact(ids, from, to)).slice(0, 100).map(r => [r.artist, r.title, r.plays, pct(r.listenerChange), pct(r.expectedChange), r.reliable ? t.yes : t.no]))
    else if (b === 'incidents') add([t.started, t.station, t.cause, t.duration], (await Promise.all((await q("select i.*, s.name from incidents i left join stations s on s.id=i.station_id where i.station_id=any($1) and i.started_at<$3 and coalesce(i.ended_at,now())>$2 order by i.started_at limit 500", [ids, from, to])).map(async i => ({ ...i, title: (await incidentView(i as Row, d.language)).title })))).map((i: Row) => [when(i.started_at), i.name, i.title, Math.round(((i.ended_at ?? new Date()) - i.started_at) / 6000) / 10]))
    else if (b === 'availability') add([t.station, t.availabilityPercent, t.downSeconds], await Promise.all(stations.map(async s => { const a = await availability(s, from, to); return [s.name, a.percent, Math.round(((a as { downSeconds?: number }).downSeconds ?? 0) / 6) / 10] })))
    else {
      const rows = societyRows(await playLog(ids, from, to))
      add([t.artist, t.title, t.composer, t.album, t.publisher, t.isrc, t.length, t.plays, t.total], rows.map(r => [r.artist, r.title, [r.composer, r.lyricist].filter(Boolean).join(' / ') || null, r.album, r.publisher, r.isrc, r.seconds, r.plays, r.totalSeconds]))
    }
  }
  return out
}

const font = (n: string) => `${dirname(createRequire(import.meta.url).resolve('dejavu-fonts-ttf/package.json'))}/ttf/${n}.ttf`
/** An empty A4 page with fonts that have Czech letters. */
export function document(title: string) {
  const doc = new PDFDocument({ size: 'A4', margins: { top: 48, bottom: 48, left: 42, right: 42 }, bufferPages: true, info: { Title: title } }), parts: Buffer[] = []
  doc.on('data', (b: Buffer) => parts.push(b))
  doc.registerFont('text', font('DejaVuSans')).registerFont('bold', font('DejaVuSans-Bold'))
  return { doc, done: new Promise<Buffer>(r => doc.on('end', () => r(Buffer.concat(parts)))) }
}
export async function pdf(title: string, subtitle: string, tables: Table[], lang: 'cs' | 'en', color = '#1f6feb'): Promise<Buffer> {
  const { doc, done } = document(title)
  const width = doc.page.width - 84, bottom = () => doc.page.height - 60, num = (v: Cell) => v === null || v === undefined ? '' : typeof v === 'number' ? new Intl.NumberFormat(lang === 'cs' ? 'cs-CZ' : 'en-GB', { maximumFractionDigits: 1 }).format(v) : String(v)
  doc.font('bold').fontSize(20).fillColor('#15181d').text(title).font('text').fontSize(10).fillColor('#5b6472').text(subtitle).moveDown(1.2)
  for (const t of tables) {
    if (doc.y > bottom() - 110) doc.addPage()
    doc.x = 42
    doc.font('bold').fontSize(13).fillColor('#15181d').text(t.title, 42).moveDown(0.4)
    if (!t.rows.length) { doc.font('text').fontSize(9).fillColor('#5b6472').text(L[lang].none).moveDown(1.2); continue }
    if (t.chart && t.chart.values.length > 1) {
      const h = 110, y = doc.y, max = Math.max(1, ...t.chart.values), step = width / (t.chart.values.length - 1), at = (i: number) => [42 + i * step, y + h - t.chart!.values[i]! / max * (h - 6)] as const
      doc.lineWidth(0.5).strokeColor('#dfe3e8'); for (const g of [0, 0.5, 1]) doc.moveTo(42, y + h - g * (h - 6)).lineTo(42 + width, y + h - g * (h - 6)).stroke()
      doc.moveTo(...at(0)); t.chart.values.forEach((_, i) => doc.lineTo(...at(i))); doc.lineWidth(1.6).strokeColor(color).stroke()
      doc.font('text').fontSize(7).fillColor('#5b6472').text(num(max), 42, y - 3, { width: 60 })
      const every = Math.max(1, Math.ceil(t.chart.labels.length / 8)); t.chart.labels.forEach((l, i) => { if (i % every === 0) doc.text(l, 42 + i * step - 25, y + h + 4, { width: 50, align: 'center', lineBreak: false }) })
      doc.y = y + h + 22
    }
    const cols = t.head.length, texts = t.rows.map(r => r.map(num)), size = t.head.map((h, i) => Math.min(34, Math.max(5, h.length, ...texts.slice(0, 60).map(r => r[i]?.length ?? 0)))), total = size.reduce((a, b) => a + b, 0), w = size.map(s => s / total * width), right = t.head.map((_, i) => t.rows.some(r => typeof r[i] === 'number'))
    const line = (cells: string[], bold: boolean) => {
      doc.font(bold ? 'bold' : 'text').fontSize(cols > 7 ? 6.5 : 8)
      const h = Math.min(60, Math.max(...cells.map((c, i) => doc.heightOfString(c || ' ', { width: w[i]! - 6 })))) + 5
      if (doc.y + h > bottom()) { doc.addPage(); if (!bold) line(t.head, true) }
      const y = doc.y; let x = 42
      if (bold) doc.rect(42, y - 2, width, h).fill('#eef1f5')
      doc.font(bold ? 'bold' : 'text').fontSize(cols > 7 ? 6.5 : 8).fillColor('#15181d')
      cells.forEach((c, i) => { doc.text(c, x + 3, y + 1, { width: w[i]! - 6, height: h - 3, align: right[i] ? 'right' : 'left', ellipsis: true }); x += w[i]! })
      doc.moveTo(42, y + h - 2).lineTo(42 + width, y + h - 2).lineWidth(0.4).strokeColor('#dfe3e8').stroke()
      doc.y = y + h
    }
    line(t.head, true)
    for (const r of texts) line(r, false)
    doc.moveDown(1.6)
  }
  const pages = doc.bufferedPageRange().count
  for (let i = 0; i < pages; i++) { doc.switchToPage(i); doc.page.margins.bottom = 0; doc.font('text').fontSize(7).fillColor('#5b6472').text(`ORCA STREAM · ${L[lang].page} ${i + 1} / ${pages}`, 42, doc.page.height - 34, { width, align: 'right', lineBreak: false }) }
  doc.end()
  return done
}
export function render(format: ReportData['format'], title: string, subtitle: string, tables: Table[], lang: 'cs' | 'en'): Promise<Buffer> | Buffer {
  if (format === 'pdf') return pdf(title, subtitle, tables, lang)
  if (format === 'xlsx') return Buffer.from(xlsx(tables.map(t => ({ name: t.title, rows: [t.head, ...t.rows] }))))
  return Buffer.from(csv(tables.flatMap((t, i) => [...(i ? [[]] : []), ...(tables.length > 1 ? [[t.title]] : []), t.head, ...t.rows])))
}
export const TYPES = { pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv; charset=utf-8' }
export const runPath = (id: string) => `${env.dataDir}/reports/${id}`

/** Makes a report now. Kept for a year, sent only when asked. */
export async function runReport(r: Row, to: string[] | null, stationIds: string[], range?: { from: Date; to: Date }): Promise<Row> {
  const d = r.data as ReportData, tz = (await settings()).timezone, p = range ?? await periodOf(d.period, tz), stations = await q('select * from stations where id=any($1) order by name', [stationIds])
  const run = (await one('insert into report_runs(report_id,from_at,to_at,format) values ($1,$2,$3,$4) returning *', [r.id, p.from, p.to, d.format]))!
  try {
    const day = (x: Date) => new Intl.DateTimeFormat(d.language === 'cs' ? 'cs-CZ' : 'en-GB', { timeZone: tz, dateStyle: 'medium' }).format(x), subtitle = `${stations.map(s => s.name).slice(0, 8).join(', ')}${stations.length > 8 ? ` +${stations.length - 8}` : ''} · ${day(p.from)} – ${day(new Date(p.to.getTime() - 1000))}`
    const body = await render(d.format, r.name, subtitle, await build(stations, d, p.from, p.to), d.language)
    await mkdir(`${env.dataDir}/reports`, { recursive: true })
    await writeFile(runPath(run.id), body, { mode: 0o600 })
    if (to?.length) await sendMail(to.join(', '), `${r.name} · ${day(p.from)}`, subtitle, undefined, [{ filename: `${fileName(r.name)}.${d.format}`, content: body, contentType: TYPES[d.format] }])
    return (await one("update report_runs set status='done', size_bytes=$2, sent_to=$3 where id=$1 returning *", [run.id, body.length, to ?? []]))!
  } catch (e) { return (await one("update report_runs set status='failed', error=$2 where id=$1 returning *", [run.id, (e as Error).message.slice(0, 300)]))! }
}
export const fileName = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'report'
/** Which stations a report may contain. An owner who lost a station does not get its numbers any more. */
export async function stationsOf(r: Row): Promise<string[]> {
  // Made with an API key: only the stations it names.
  if (!r.owner_id) return r.station_ids
  const u = await one('select * from users where id=$1 and active', [r.owner_id])
  if (!u) return []
  const can = (await userActor(u, '')).stationIds, all = can ? [...can] : (await q('select id from stations')).map(s => s.id as string)
  return r.station_ids.length ? all.filter(id => r.station_ids.includes(id)) : all
}
export async function dueReports(): Promise<void> {
  const tz = (await settings()).timezone, p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map(x => [x.type, x.value])), now = `${p.hour}:${p.minute}`
  for (const r of await q("select * from reports where enabled and data->>'schedule' is not null and (last_run_at is null or last_run_at<now()-interval '20 hours')")) {
    const d = r.data as ReportData
    // A late start (the server was off) still sends it within two hours.
    const late = Number(now.slice(0, 2)) * 60 + Number(now.slice(3)) - Number(d.at.slice(0, 2)) * 60 - Number(d.at.slice(3))
    if (late < 0 || late > 120 || (d.schedule === 'weekly' && p.weekday !== 'Mon') || (d.schedule === 'monthly' && p.day !== '1')) continue
    await q('update reports set last_run_at=now() where id=$1', [r.id])
    await runReport(r, d.recipients, await stationsOf(r))
  }
  for (const x of await q("delete from report_runs where created_at<now()-interval '1 year' returning id")) await rm(runPath(x.id), { force: true })
}
