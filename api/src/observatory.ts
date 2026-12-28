import { q, one, type Row } from './db.ts'
import { nodeOnline } from './live.ts'
import { run } from './routes/nodes.ts'

export type ObservatorySettings = { everyMinutes: number; nodeIds: string[] | null; /** Ask the public directory radio-browser.info for the new address of a stream that has stopped. */ directory: boolean; /** Streams in the own network. Off, so that a foreign stream cannot redirect the server to a device behind the firewall. */ allowPrivate: boolean }
export const observatorySettings = async (): Promise<ObservatorySettings> => ({ everyMinutes: 15, nodeIds: null, directory: false, allowPrivate: false, ...(await one("select value from settings where key='observatory'"))?.value })
type Seen = { id: string; ok: boolean; error: string | null; httpStatus: number | null; finalUrl: string; movedTo: string | null; server: string | null; name: string | null; codec: string | null; bitrateKbps: number | null; title: string | null; firstAudioMs: number | null }
const WATCHED = ['codec', 'bitrateKbps', 'server', 'name', 'finalUrl'] as const

export async function note(o: Row, r: Seen): Promise<void> {
  const old = o.data as Partial<Seen>, change = (kind: string, before: unknown, after: unknown) => q('insert into observed_changes(observed_id,kind,before,after) values ($1,$2,$3,$4)', [o.id, kind, before === null || before === undefined ? null : String(before), after === null || after === undefined ? null : String(after)]), failures = r.ok ? 0 : o.failures + 1
  // One failed look means little, three in a row are an outage.
  const state = r.ok ? 'ok' : failures >= 3 ? 'failed' : o.state === 'new' ? 'new' : o.state
  if (state !== o.state && o.state !== 'new' || state === 'failed' && o.state === 'new') await change(state === 'ok' ? 'back' : 'stopped', null, r.error)
  // Titles change all the time and addresses often carry a one-time part, so only the place itself counts.
  const place = (u: unknown) => { try { const x = new URL(String(u)); return x.origin + x.pathname } catch { return null } }
  if (r.ok && old.finalUrl !== undefined) for (const k of WATCHED) { const [a, b] = k === 'finalUrl' ? [place(old[k]), place(r[k])] : [old[k], r[k]]; if (a !== b && b !== null) await change(k, a, b) }
  const proposal = r.ok && r.movedTo && r.movedTo !== o.url ? r.movedTo : state === 'failed' ? o.proposed_url : null
  if (proposal && proposal !== o.proposed_url) await change('moved', o.url, proposal)
  await q("update observed set state=$2, failures=$3, data=data||$4, proposed_url=$5, checked_at=now(), ok_at=case when $6 then now() else ok_at end where id=$1", [o.id, state, failures, JSON.stringify(r.ok ? { ...r, id: undefined } : { ok: false, error: r.error, httpStatus: r.httpStatus }), proposal, r.ok])
  if (state === 'failed' && o.state !== 'failed') await suggest(o)
}
const DIRECTORY = process.env.ORCA_RADIO_DIRECTORY ?? 'https://all.api.radio-browser.info'
/** Another address of a station of the same name. It is only proposed: a person decides. */
async function suggest(o: Row): Promise<void> {
  const tries: string[] = o.url.startsWith('http://') ? [o.url.replace('http://', 'https://')] : []
  if ((await observatorySettings()).directory) try {
    const r = await fetch(`${DIRECTORY}/json/stations/byname/${encodeURIComponent(o.name)}?limit=5&hidebroken=true&order=votes&reverse=true`, { headers: { 'User-Agent': 'ORCA-STREAM/1' }, signal: AbortSignal.timeout(10_000) }), l = await r.json() as { name: string; url_resolved?: string; url: string }[]
    tries.push(...l.filter(x => x.name.trim().toLowerCase() === o.name.trim().toLowerCase()).map(x => x.url_resolved || x.url))
  } catch { /* the directory is only a help */ }
  const list = [...new Set(tries)].filter(u => /^https?:\/\//.test(u) && u !== o.url).slice(0, 5), node = await worker()
  if (!list.length || !node) return
  const r = await run(node, 'observe', { allowPrivate: (await observatorySettings()).allowPrivate, items: list.map((url, i) => ({ id: String(i), url })) }, 90_000).catch(() => []) as Seen[], good = r.filter(x => x.ok).sort((a, b) => Number(a.id) - Number(b.id))[0]
  if (good) { const url = list[Number(good.id)]!; await q('update observed set proposed_url=$2 where id=$1', [o.id, url]); await q("insert into observed_changes(observed_id,kind,before,after) values ($1,'moved',$2,$3)", [o.id, o.url, url]) }
}
let turn = 0
async function worker(): Promise<string | null> {
  const s = await observatorySettings(), on = (await q('select id from nodes where not maintenance order by created_at')).map(n => n.id as string).filter(id => nodeOnline(id) && (!s.nodeIds || s.nodeIds.includes(id)))
  return on.length ? on[turn++ % on.length]! : null
}
export async function look(list: Row[]): Promise<void> {
  const node = await worker()
  if (!node || !list.length) return
  const r = await run(node, 'observe', { allowPrivate: (await observatorySettings()).allowPrivate, items: list.map(o => ({ id: o.id, url: o.url })) }, 110_000) as Seen[]
  for (const o of list) { const x = r.find(x => x.id === o.id); if (x) await note(o, x) }
}
export async function tendObservatory(): Promise<void> {
  const every = (await observatorySettings()).everyMinutes
  // Spread evenly, so that a thousand streams do not start at once.
  const list = await q("update observed set next_at=now()+make_interval(secs=>$1*(0.9+random()*0.2)) where id in (select id from observed where enabled and next_at<=now() order by next_at limit 60) returning *", [every * 60])
  await look(list)
}
/** Links from M3U and PLS lists, or lines "name;address;group". */
export function readList(text: string): { name: string; url: string; group: string }[] {
  const out: { name: string; url: string; group: string }[] = [], names = new Map([...text.matchAll(/^Title(\d+)=(.*)$/gim)].map(m => [m[1], m[2]!.trim()]))
  let name = '', group = ''
  for (const raw of text.replace(/^\ufeff/, '').split(/\r?\n/)) {
    const l = raw.trim(), inf = /^#EXTINF:(?:[^",]|"[^"]*")*,(.*)$/i.exec(l), file = /^File(\d+)=(https?:\/\/\S+)$/i.exec(l)
    if (inf) { name = inf[1]!.trim(); group = /group-title="([^"]*)"/i.exec(l)?.[1] ?? '' } else if (file) out.push({ name: names.get(file[1]!) || new URL(file[2]!).hostname, url: file[2]!, group: '' })
    else if (/^https?:\/\/\S+$/i.test(l)) { out.push({ name: name || new URL(l).hostname, url: l, group }); name = group = '' }
    else if (!l.startsWith('#')) {
      const c = l.split(l.includes(';') ? ';' : l.includes('\t') ? '\t' : ',').map(x => x.trim().replace(/^"(.*)"$/, '$1')), i = c.findIndex(x => /^https?:\/\/\S+$/i.test(x))
      if (i >= 0) { const rest = c.filter((_, k) => k !== i); out.push({ name: rest[0] || new URL(c[i]!).hostname, url: c[i]!, group: rest[1] ?? '' }) }
    }
  }
  return out.filter((x, i) => out.findIndex(y => y.url === x.url) === i)
}
