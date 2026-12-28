import { createHmac } from 'node:crypto'
import { XMLParser } from 'fast-xml-parser'
import { q, one, type Row } from './db.ts'
import { derive, safeEqual } from './crypto.ts'
import { env } from './env.ts'
import { lookup } from './geo.ts'
import { touchNode } from './compile.ts'
import { http } from './sms.ts'
import { cents } from './billing.ts'

/** A campaign plays before the stream in the player and apps (preroll), on air through the AutoDJ (broadcast), or in place of a break for each listener of HLS (insert). */
export type CampaignData = {
  type: 'preroll' | 'broadcast' | 'insert'; stationIds: string[]; from: string; to: string; weekdays: number[]; hours: { from: string; to: string } | null; spotIds: string[]; vastUrl: string | null
  targetImpressions: number | null; maxPerListenerPerDay: number | null; countries: string[]; platforms: string[]; priority: number; price: { model: 'cpm' | 'fixed'; amount: number }; partners: { name: string; percent: number }[]
  everyMinutes: number; clickUrl: string | null
}
export const SPOT_STATES = ['waiting', 'approved', 'rejected'] as const
const localNow = (tz: string, at = new Date()) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map(x => [x.type, x.value])); return { day: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday!) + 1, time: `${p.hour}:${p.minute}` } }
export function runsNow(d: CampaignData, tz: string, at = new Date()): boolean {
  if (at < new Date(d.from) || at >= new Date(d.to)) return false
  const n = localNow(tz, at)
  if (d.weekdays.length && !d.weekdays.includes(n.day)) return false
  return !d.hours || (d.hours.from <= d.hours.to ? n.time >= d.hours.from && n.time < d.hours.to : n.time >= d.hours.from || n.time < d.hours.to)
}
export const spotView = (m: Row) => ({ id: m.id as string, name: m.name as string, sizeBytes: m.size_bytes as number, createdAt: m.created_at as Date, advertiser: (m.meta.advertiser ?? '') as string, seconds: (m.meta.seconds ?? null) as number | null, lufs: (m.meta.lufs ?? null) as number | null, gainDb: (m.meta.gainDb ?? 0) as number, status: (m.meta.status ?? 'waiting') as typeof SPOT_STATES[number], decidedBy: (m.meta.decidedBy ?? null) as string | null })
/** Spots that may go on air. */
export const approved = (ids: string[]) => q("select * from media_files where id=any($1) and kind='spot' and meta->>'status'='approved'", [ids])

const signKey = derive('ads'), mac = (s: string) => createHmac('sha256', signKey).update(s).digest('base64url').slice(0, 22)
export const adToken = (id: number) => `${id}.${mac(`imp|${id}`)}`
export const adId = (token: string): number | null => { const [id, s] = token.split('.'); return id && s && /^\d+$/.test(id) && safeEqual(s, mac(`imp|${id}`)) ? Number(id) : null }
/** A visitor is only a daily pseudonym of the address, enough for the limit per day. */
export const visitorOf = (ip: string, agent: string) => createHmac('sha256', signKey).update(`${new Date().toISOString().slice(0, 10)}|${ip}|${agent}`).digest('base64url').slice(0, 16)

type Vast = { mediaUrl: string; type: string; seconds: number; clickUrl: string | null; impression: string[]; start: string[]; complete: string[] }
const list = <T>(x: T | T[] | undefined): T[] => x === undefined || x === null ? [] : Array.isArray(x) ? x : [x], textOf = (x: any): string => String(typeof x === 'object' ? x?.['#text'] ?? '' : x ?? '').trim()
/** Reads a VAST answer of an advertising network, wrappers included. */
export async function readVast(url: string, depth = 0): Promise<Vast | null> {
  if (depth > 4 || !/^https?:\/\//.test(url)) return null
  const { r, text } = await http('The advertising network', url.replaceAll('[CACHEBUSTING]', String(Math.floor(Math.random() * 1e8))).replaceAll('[TIMESTAMP]', encodeURIComponent(new Date().toISOString())), { redirect: 'follow', signal: AbortSignal.timeout(3000) })
  if (!r.ok || text.length > 1 << 20) return null
  const ad = list(new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', processEntities: false }).parse(text)?.VAST?.Ad)[0], node = ad?.InLine ?? ad?.Wrapper
  if (!node) return null
  const linear = list(node.Creatives?.Creative).map((c: any) => c.Linear).find(Boolean), track = (e: string) => list(linear?.TrackingEvents?.Tracking).filter((t: any) => t['@event'] === e).map(textOf).filter(Boolean), impression = list(node.Impression).map(textOf).filter(Boolean)
  if (ad.Wrapper) {
    const inner = await readVast(textOf(node.VASTAdTagURI), depth + 1)
    return inner && { ...inner, impression: [...impression, ...inner.impression], start: [...track('start'), ...inner.start], complete: [...track('complete'), ...inner.complete] }
  }
  const files = list(linear?.MediaFiles?.MediaFile).filter((f: any) => /^audio\/(mpeg|mp3|mp4|aac|ogg|x-m4a)/.test(f['@type'] ?? '') && /^https?:/.test(textOf(f))), t = /^(\d+):(\d+):(\d+)/.exec(textOf(linear?.Duration))
  return files[0] ? { mediaUrl: textOf(files[0]), type: (files[0] as any)['@type'], seconds: t ? Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]) : 0, clickUrl: textOf(linear?.VideoClicks?.ClickThrough) || null, impression, start: track('start'), complete: track('complete') } : null
}
const trackers = new Map<number, { at: number; start: string[]; complete: string[] }>()
export function fire(id: number, what: 'start' | 'complete'): void {
  const t = trackers.get(id)
  for (const u of t?.[what] ?? []) void fetch(u, { signal: AbortSignal.timeout(5000), redirect: 'follow' }).then(r => r.arrayBuffer()).catch(() => {})
  if (t) t[what] = []
  for (const [k, v] of trackers) if (Date.now() - v.at > 3600e3) trackers.delete(k)
}
export type Ad = { token: string; campaignId: string; url: string; type: string; seconds: number | null; gainDb: number; clickUrl: string | null; source?: string }
/** What may be chosen for a break: the spot has to be ready on the server and fit into the time. */
export type AdPick = { type: 'insert'; ready: (source: string, gainDb: number, media: { url?: string }) => boolean; source: (m: Row) => string }
/** Chooses the advertisement for one listener who is about to start. Nothing without a campaign that fits. */
export async function chooseAd(st: Row, tz: string, who: { ip: string; agent: string; platform: string }, pick?: AdPick): Promise<Ad | null> {
  const kind = pick?.type ?? 'preroll'
  const country = lookup(who.ip).country, visitor = visitorOf(who.ip, who.agent)
  const rows = await q("select c.*, (select count(*) from impressions i where i.campaign_id=c.id and i.kind=$3 and i.time>now()-interval '1 day' and i.visitor=$2) mine, (select count(*) from impressions i where i.campaign_id=c.id and i.kind=$3) done from campaigns c where status='running' and data->>'type'=$3 and (data->'stationIds'='[]' or data->'stationIds' ? $1)", [st.id, visitor, kind])
  const fit = rows.filter(c => { const d = c.data as CampaignData; return runsNow(d, tz) && (!d.countries.length || (country && d.countries.includes(country))) && (!d.platforms.length || d.platforms.includes(who.platform)) && (!d.maxPerListenerPerDay || c.mine < d.maxPerListenerPerDay) && (!d.targetImpressions || c.done < d.targetImpressions) })
  // The highest priority first; among equals the one that is furthest behind its plan.
  const late = (c: Row) => { const d = c.data as CampaignData, a = Date.parse(d.from), b = Date.parse(d.to); return d.targetImpressions ? c.done / d.targetImpressions - (Date.now() - a) / (b - a) : 0 }
  for (const c of fit.sort((a, b) => b.data.priority - a.data.priority || late(a) - late(b))) {
    const d = c.data as CampaignData, add = async (spot: string | null) => (await one("insert into impressions(campaign_id,station_id,spot_id,kind,listeners,visitor,country,platform) values ($1,$2,$3,'offer',1,$4,$5,$6) returning id", [c.id, st.id, spot, visitor, country, who.platform]))!.id as number
    if (d.vastUrl) {
      const v = await readVast(d.vastUrl).catch(() => null)
      if (!v || (pick && !pick.ready(v.mediaUrl, 0, { url: v.mediaUrl }))) continue
      const id = await add(null)
      trackers.set(id, { at: Date.now(), start: [...v.impression, ...v.start], complete: v.complete })
      return { token: adToken(id), campaignId: c.id, url: v.mediaUrl, type: v.type, seconds: v.seconds, gainDb: 0, clickUrl: d.clickUrl ?? v.clickUrl, ...(pick ? { source: v.mediaUrl } : {}) }
    }
    const spots = (await approved(d.spotIds)).filter(m => !pick || pick.ready(pick.source(m), spotView(m).gainDb, {})), s = spots[Math.floor(Math.random() * spots.length)]
    if (s) { const v = spotView(s), id = await add(s.id); return { token: adToken(id), campaignId: c.id, url: `${env.publicUrl}/api/v1/public/ads/${adToken(id)}/audio`, type: s.content_type, seconds: v.seconds, gainDb: v.gainDb, clickUrl: d.clickUrl, ...(pick ? { source: pick.source(s) } : {}) } }
  }
  return null
}
/** The same advertisement in the form that players of other makers understand. */
export function vastXml(ad: Ad | null, name = 'ORCA STREAM'): string {
  if (!ad) return '<?xml version="1.0" encoding="UTF-8"?>\n<VAST version="4.2"/>\n'
  const u = `${env.publicUrl}/api/v1/public/ads/${ad.token}`, t = ad.seconds ?? 0, cd = (s: string) => `<![CDATA[${s.replaceAll(']]>', '')}]]>`, pad = (n: number) => String(Math.floor(n)).padStart(2, '0')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<VAST version="4.2" xmlns="http://www.iab.com/VAST"><Ad id="${ad.campaignId}" adType="audio"><InLine><AdSystem>ORCA STREAM</AdSystem><AdTitle>${cd(name)}</AdTitle><AdServingId>${ad.token}</AdServingId><Impression>${cd(`${u}/start.gif`)}</Impression><Creatives><Creative><Linear><Duration>${pad(t / 3600)}:${pad(t / 60 % 60)}:${pad(t % 60)}</Duration><TrackingEvents><Tracking event="complete">${cd(`${u}/complete.gif`)}</Tracking></TrackingEvents>${ad.clickUrl ? `<VideoClicks><ClickThrough>${cd(ad.clickUrl)}</ClickThrough></VideoClicks>` : ''}<MediaFiles><MediaFile delivery="progressive" type="${ad.type}" width="0" height="0">${cd(ad.url)}</MediaFile></MediaFiles></Linear></Creative></Creatives></InLine></Ad></VAST>\n`
}
/** An advertisement counts only when the player says that it has started; each step only once. */
export async function report(id: number, what: 'start' | 'complete', kind: 'preroll' | 'insert' = 'preroll'): Promise<boolean> {
  const r = what === 'start' ? await one("update impressions set kind=$2, time=now() where id=$1 and kind='offer' and time>now()-interval '10 minutes' returning id", [id, kind])
    // Nobody can hear a spot faster than it plays.
    : await one("update impressions i set completed_at=now() where i.id=$1 and i.kind=$2 and i.completed_at is null and i.time>now()-interval '10 minutes' and extract(epoch from now()-i.time)>=case when $2='insert' then 0.4 else 0.8 end*coalesce((select (m.meta->>'seconds')::float8 from media_files m where m.id=i.spot_id),0) returning id", [id, kind])
  if (r) fire(id, what)
  return !!r
}

/** The AutoDJ has just started this file. A spot of a campaign is written down with the number of people who listen. */
export async function spotOnAir(stationId: string, playlistId: string | null, spotId: string, at: Date, listeners: number): Promise<void> {
  if (playlistId) await q("insert into impressions(campaign_id,station_id,spot_id,kind,time,listeners) select id,$2,$3,'broadcast',$4,$5 from campaigns where id=$1", [playlistId, stationId, spotId, at, listeners])
}
/** Money earned in a period. A fixed price is spread evenly over the days of the campaign and over its stations. */
export async function adRevenue(from: Date, to: Date): Promise<{ stationId: string | null; platform: string; campaignId: string; amount: number; impressions: number }[]> {
  const out: Awaited<ReturnType<typeof adRevenue>> = []
  for (const c of await q("select * from campaigns where status<>'draft' and (data->>'from')::timestamptz<$2 and (data->>'to')::timestamptz>$1", [from, to])) {
    const d = c.data as CampaignData, by = await q("select station_id s, case when kind='broadcast' then 'broadcast' else coalesce(platform,'web') end p, sum(listeners)::int n from impressions where campaign_id=$1 and kind<>'offer' and time>=$2 and time<$3 group by 1,2", [c.id, from, to]), n = by.reduce((a, r) => a + r.n, 0)
    if (d.price.model === 'cpm') { for (const r of by) out.push({ stationId: r.s, platform: r.p, campaignId: c.id, amount: r.n / 1000 * d.price.amount, impressions: r.n }); continue }
    const a = Math.max(from.getTime(), Date.parse(d.from)), b = Math.min(to.getTime(), Date.parse(d.to)), part = d.price.amount * Math.max(0, b - a) / (Date.parse(d.to) - Date.parse(d.from))
    if (n) for (const r of by) out.push({ stationId: r.s, platform: r.p, campaignId: c.id, amount: part * r.n / n, impressions: r.n })
    else { const st = d.stationIds.length ? d.stationIds : (await q('select id from stations where active')).map(s => s.id as string); for (const s of st) out.push({ stationId: s, platform: d.type === 'broadcast' ? 'broadcast' : 'web', campaignId: c.id, amount: part / st.length, impressions: 0 }) }
  }
  return out
}
export async function campaignStats(c: Row, from?: Date, to?: Date) {
  const d = c.data as CampaignData, a = from ?? new Date(d.from), b = to ?? new Date(Math.min(Date.now() + 1000, Math.max(Date.parse(d.to), Date.parse(d.from) + 1)))
  const [t, st, pl, day] = await Promise.all([
    one("select coalesce(sum(listeners),0)::int n, count(*) filter (where kind='broadcast') plays, count(completed_at) c, count(*) filter (where kind<>'broadcast') p from impressions where campaign_id=$1 and kind<>'offer' and time>=$2 and time<$3", [c.id, a, b]),
    q("select i.station_id s, x.name, sum(listeners)::int n, count(*) plays, count(completed_at) c from impressions i left join stations x on x.id=i.station_id where campaign_id=$1 and kind<>'offer' and time>=$2 and time<$3 group by 1,2 order by 3 desc", [c.id, a, b]),
    q("select case when kind='broadcast' then 'broadcast' else coalesce(platform,'web') end p, sum(listeners)::int n from impressions where campaign_id=$1 and kind<>'offer' and time>=$2 and time<$3 group by 1 order by 2 desc", [c.id, a, b]),
    q("select to_char(time,'YYYY-MM-DD') d, sum(listeners)::int n from impressions where campaign_id=$1 and kind<>'offer' and time>=$2 and time<$3 group by 1 order by 1", [c.id, a, b]),
  ]), revenue = cents((await adRevenue(a, b)).filter(r => r.campaignId === c.id).reduce((n, r) => n + r.amount, 0))
  return { from: a, to: b, impressions: t!.n as number, plays: t!.plays as number, completed: t!.c as number, completionRate: t!.p ? Math.round(t!.c / t!.p * 1e4) / 1e4 : null, progress: d.targetImpressions ? Math.round(t!.n / d.targetImpressions * 1e4) / 1e4 : null, revenue,
    partners: d.partners.map(p => ({ ...p, amount: cents(revenue * p.percent / 100) })), byStation: st.map(r => ({ stationId: r.s, name: r.name, impressions: r.n, plays: r.plays, completed: r.c })), byPlatform: pl.map(r => ({ platform: r.p, impressions: r.n })), byDay: day.map(r => ({ day: r.d, impressions: r.n })) }
}
/** Starts and ends campaigns, every minute. */
export async function tendAds(): Promise<void> {
  const changed: Row[] = [
    ...await q("update campaigns set status='finished' where status='running' and (data->>'to')::timestamptz<=now() returning *"),
    ...await q("update campaigns c set status='finished' where status='running' and (data->>'targetImpressions')::int is not null and data->>'type'='broadcast' and (select coalesce(sum(listeners),0) from impressions i where i.campaign_id=c.id and i.kind='broadcast')>=(data->>'targetImpressions')::int returning *"),
  ]
  for (const c of changed) await touchCampaign(c)
  await q("delete from impressions where kind='offer' and time<now()-interval '1 day'")
}
export async function touchCampaign(c: Row): Promise<void> {
  if (c.data.type !== 'broadcast') return
  for (const n of await q("select distinct node_id from stations where ($1::uuid[]='{}' or id=any($1))", [c.data.stationIds])) await touchNode(n.node_id)
}
