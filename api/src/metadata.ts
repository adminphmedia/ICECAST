import { q, one, type Row } from './db.ts'
import { settings } from './auth.ts'
import { env } from './env.ts'
import { command, nodeOnline, setNowPlaying, type TrackDetail } from './live.ts'
import { onAir, playoutLeads } from './playout.ts'
import { occurrences, type Occurrence } from './schedule.ts'
import { http } from './sms.ts'

/**
 * Where the title comes from. The inputs are ordered: the first one with a fresh title wins, the others wait.
 * Playout programs come before all of them, because they know what they play.
 */
export type Input = {
  id: string; type: 'icy' | 'push' | 'http-json' | 'http-xml' | 'http-text'; enabled: boolean; url: string | null; headers: Record<string, string>
  /** Where the values are, for example now.artist (JSON) or track/artist, track@artist (XML). */
  map: { artist: string | null; title: string | null; album: string | null; artworkUrl: string | null; isrc: string | null }; intervalSeconds: number; staleAfterMinutes: number
}
export type Rule = { field: 'artist' | 'title' | 'both'; match: string; regex: boolean; action: 'replace' | 'hide'; value: string }
export type Metadata = {
  inputs: Input[]; rules: Rule[]; normalise: { swap: boolean; brackets: boolean; caps: boolean }; delaySeconds: number; artworkLookup: boolean
  /** Text for DAB+ displays when no playout program sends its own. */
  dlsTemplate: string; dlsIdle: string
}
export const metadataDefaults: Metadata = { inputs: [{ id: 'stream', type: 'icy', enabled: true, url: null, headers: {}, map: { artist: null, title: null, album: null, artworkUrl: null, isrc: null }, intervalSeconds: 15, staleAfterMinutes: 0 }], rules: [], normalise: { swap: false, brackets: false, caps: false }, delaySeconds: 0, artworkLookup: false, dlsTemplate: '{artist} - {title}', dlsIdle: '{station}' }
export const metadataOf = (st: Row): Metadata => ({ ...metadataDefaults, ...st.metadata })

export type Values = { artist: string | null; title: string | null; artworkUrl?: string | null } & TrackDetail
/** Hidden titles return null: the previous one stays. */
export function clean(m: Pick<Metadata, 'rules' | 'normalise'>, v: Values): Values | null {
  let artist = v.artist?.replace(/\s+/g, ' ').trim() || null, title = v.title?.replace(/\s+/g, ' ').trim() || null
  if (!artist && title) { const i = title.indexOf(' - '); if (i > 0) { artist = title.slice(0, i).trim(); title = title.slice(i + 3).trim() } }
  if (m.normalise.swap && artist) [artist, title] = [title, artist]
  const tidy = (s: string | null) => {
    if (s && m.normalise.brackets) s = s.replace(/\s*[([](?:official|audio|video|lyrics?|radio edit|remaster(?:ed)?|hd|hq|\d{4} remaster(?:ed)?)[^)\]]*[)\]]/gi, '').trim() || s
    if (s && m.normalise.caps && s.length > 3 && s === s.toUpperCase()) s = s.toLowerCase().replace(/(^|[\s\-(/])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase())
    return s
  }
  artist = tidy(artist); title = tidy(title)
  for (const r of m.rules) {
    let re: RegExp
    try { re = new RegExp(r.regex ? r.match : r.match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu') } catch { continue }
    const hit = (s: string | null) => s !== null && s.search(re) >= 0
    if (r.action === 'hide') { if (r.field !== 'title' && hit(artist) || r.field !== 'artist' && hit(title)) return null; continue }
    if (r.field !== 'title' && artist) artist = artist.replace(re, r.value).trim() || null
    if (r.field !== 'artist' && title) title = title.replace(re, r.value).trim() || null
  }
  return title ? { ...v, artist, title } : null
}

export type InputState = { at: number | null; checkedAt: number | null; error: string | null; value: Values | null }
const states = new Map<string, InputState>(), k = (st: string, input: string) => `${st}|${input}`
export const inputState = (stationId: string, id: string): InputState => states.get(k(stationId, id)) ?? { at: null, checkedAt: null, error: null, value: null }
const set = (st: string, id: string, x: Partial<InputState>) => states.set(k(st, id), { ...inputState(st, id), ...x })

/** What was written into the stream, so that its echo is not taken for a new title. */
const sent = new Map<string, string>()
const overwrote = new Map<string, string>()
const words = (v: Values) => (v.artist ? `${v.artist} - ${v.title}` : v.title!)

/** A title from one input. It is shown only when nothing more important has a fresh one. */
export async function offer(st: Row, inputId: string, v: Values, at = new Date(), listeners: number | null = null): Promise<void> {
  const m = metadataOf(st), i = m.inputs.findIndex(x => x.id === inputId), input = m.inputs[i]
  if (!input?.enabled || !v.title) return
  if (input.type === 'icy' && sent.get(st.id) === words(v)) { overwrote.delete(st.id); return }
  set(st.id, inputId, { at: Date.now(), error: null, value: v })
  if (await playoutLeads(st.id)) return
  const winner = m.inputs.slice(0, i).find(x => { const s = inputState(st.id, x.id); return x.enabled && s.at && s.value?.title && (!x.staleAfterMinutes || Date.now() - s.at < x.staleAfterMinutes * 60e3) })
  if (winner) {
    // A new song has just written its own title into the stream: put the title of the more important input back.
    // The same foreign title twice in a row is our own one, changed on the way, and is left alone.
    const w = input.type === 'icy' && clean(m, inputState(st.id, winner.id).value!)
    if (w && w.title && overwrote.get(st.id) !== words(v) && nodeOnline(st.node_id)) { overwrote.set(st.id, words(v)); sent.set(st.id, words(w)); await command(st.node_id, 'engine.meta', { stationId: st.id, artist: w.artist ?? '', title: w.title }) }
    return
  }
  const out = clean(m, v)
  if (!out) return
  if (m.artworkLookup && !out.artworkUrl) out.artworkUrl = await findArtwork(out).catch(() => null)
  const show = async () => {
    const { artist, title, artworkUrl, ...detail } = out
    // Titles changed by the rules, or from another input than the stream itself, are also written into the stream.
    if ((input.type !== 'icy' || words(out) !== words(v)) && sent.get(st.id) !== words(out) && nodeOnline(st.node_id)) { sent.set(st.id, words(out)); await command(st.node_id, 'engine.meta', { stationId: st.id, artist: artist ?? '', title }) }
    if (input.type === 'icy' && words(out) === words(v)) sent.delete(st.id)
    await setNowPlaying(st.id, artist, title!, artworkUrl ?? null, at, listeners, detail)
  }
  if (m.delaySeconds > 0) setTimeout(() => void show().catch(() => {}), m.delaySeconds * 1000).unref(); else await show()
}

// ---- reading other systems --------------------------------------------------------------------------
const entity = (s: string) => s.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1').replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (_, d, h, n) => d ? String.fromCodePoint(Number(d)) : h ? String.fromCodePoint(parseInt(h, 16)) : { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[n.toLowerCase() as string]!)
export function fromXml(text: string, path: string): string | null {
  const [tags, attr] = path.split('@') as [string, string?]
  let part = text, open = ''
  for (const t of tags.split(/[/.]/).filter(Boolean)) {
    const n = t.replace(/[^\w:-]/g, ''), m = new RegExp(`<${n}((?:\\s[^>]*?)?)(?:/>|>([\\s\\S]*?)</${n}\\s*>)`, 'i').exec(part)
    if (!m) return null
    open = m[1] ?? ''; part = m[2] ?? ''
  }
  if (attr) { const a = new RegExp(`\\s${attr.replace(/[^\w:-]/g, '')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(open); return a ? entity(a[1] ?? a[2] ?? '').trim() || null : null }
  return entity(part.trim()).trim() || null
}
export function fromJson(value: unknown, path: string): string | null {
  let v = value
  for (const p of path.split(/[.[\]]+/).filter(Boolean)) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[p] : undefined
  return typeof v === 'string' ? v.trim() || null : typeof v === 'number' ? String(v) : null
}
export async function readInput(i: Input): Promise<{ values: Values; raw: string }> {
  const { r, text } = await http('the address', i.url!, { headers: { 'User-Agent': 'ORCA-STREAM', ...i.headers }, signal: AbortSignal.timeout(10_000) })
  if (!r.ok) throw new Error(`The address answered ${r.status}`)
  if (text.length > 2e6) throw new Error('The answer is too long')
  let get: (p: string) => string | null = () => null
  if (i.type === 'http-json') { let j: unknown; try { j = JSON.parse(text) } catch { throw new Error('The answer is not JSON') } get = p => fromJson(j, p) } else if (i.type === 'http-xml') get = p => fromXml(text, p)
  const v = (p: string | null) => p ? get(p) : null
  const values: Values = i.type === 'http-text' ? { artist: null, title: text.split(/\r?\n/).find(l => l.trim())?.trim().slice(0, 500) ?? null } : { artist: v(i.map.artist), title: v(i.map.title), album: v(i.map.album), artworkUrl: v(i.map.artworkUrl), isrc: v(i.map.isrc) }
  if (values.artworkUrl && !/^https?:\/\//.test(values.artworkUrl)) values.artworkUrl = null
  return { values, raw: text.slice(0, 4000) }
}
const due = new Map<string, number>()
export async function pollInputs(): Promise<void> {
  const now = Date.now()
  await Promise.all((await q("select * from stations where active and metadata->'inputs' is not null")).flatMap(st => metadataOf(st).inputs.filter(i => i.enabled && i.url && i.type.startsWith('http-') && (due.get(k(st.id, i.id)) ?? 0) <= now).map(async i => {
    due.set(k(st.id, i.id), now + i.intervalSeconds * 1000)
    try {
      const { values } = await readInput(i), was = inputState(st.id, i.id).value
      set(st.id, i.id, { checkedAt: Date.now(), error: values.title ? null : 'No title was found in the answer' })
      if (values.title && (was?.title !== values.title || was?.artist !== values.artist || !inputState(st.id, i.id).at)) await offer(st, i.id, values)
      else if (values.title && !i.staleAfterMinutes) set(st.id, i.id, { at: Date.now() })
    } catch (e) { set(st.id, i.id, { checkedAt: Date.now(), error: (e as Error).message.slice(0, 200) }) }
  })))
}

/** Pictures from the public search of iTunes. Sends the artist and title there, so it is off until somebody turns it on. */
async function findArtwork(v: Values): Promise<string | null> {
  if (!v.artist || !v.title) return null
  const key = `${v.artist}|${v.title}`.toLowerCase(), c = await one("select url from artworks where key=$1 and checked_at>now()-interval '90 days'", [key])
  if (c) return c.url
  const r = await fetch(`${process.env.ORCA_ARTWORK_URL ?? 'https://itunes.apple.com/search'}?${new URLSearchParams({ term: `${v.artist} ${v.title}`, entity: 'song', limit: '1' })}`, { signal: AbortSignal.timeout(6000) })
  if (!r.ok) return null
  const hit = ((await r.json()) as { results?: { artistName?: string; artworkUrl100?: string }[] }).results?.[0], first = (s: string) => s.toLowerCase().split(/[\s,&]/)[0]!
  const url = hit?.artworkUrl100 && hit.artistName && first(hit.artistName) === first(v.artist) ? hit.artworkUrl100.replace('100x100', '600x600') : null
  await q('insert into artworks(key,url) values ($1,$2) on conflict (key) do update set url=excluded.url, checked_at=now()', [key, url])
  return url
}

// ---- programme on air -----------------------------------------------------------------------------------
const cache = new Map<string, { at: number; v: Occurrence | null }>()
export async function programmeNow(st: Row): Promise<{ title: string; host: string | null; from: Date; to: Date; artworkUrl: string | null } | null> {
  const c = cache.get(st.id)
  let v = c && Date.now() - c.at < 20e3 ? c.v : undefined
  if (v === undefined) {
    const now = new Date(), list = occurrences(await q('select * from programmes where station_id=$1', [st.id]), new Date(now.getTime() - 86400e3), new Date(now.getTime() + 60e3), (st.data.timezone as string) || (await settings()).timezone)
    v = list.findLast(o => o.from <= now && o.to > now) ?? null
    cache.set(st.id, { at: Date.now(), v })
  }
  if (v) return v
  const s = (await onAir(st.id))?.show
  return s ? { title: s.name, host: s.presenters.map(p => p.name).join(', ') || null, from: new Date(s.start), to: new Date(s.end), artworkUrl: s.imageUrl } : null
}
export type Fields = Record<'artist' | 'title' | 'album' | 'station' | 'url' | 'listeners' | 'programme' | 'host' | 'time' | 'artwork', string>
/** {artist} - {title}: a missing value takes the separator with it. */
export function fill(template: string, f: Partial<Fields>, encode: (s: string) => string = s => s): string {
  const has = (n: string) => !!f[n as keyof Fields]
  const t = encode === String || template.includes('://') ? template : template.replace(/\{(\w+)\}(\s*[-–|:•]\s*)(?=\{(\w+)\})/g, (m, a: string, _s, b: string) => has(a) && has(b) ? m : `{${a}}`)
  return t.replace(/\{(\w+)\}/g, (m, n: string) => n in names ? encode(f[n as keyof Fields] ?? '') : m).replace(/[ \t]{2,}/g, ' ').trim()
}
const names: Record<string, 1> = { artist: 1, title: 1, album: 1, station: 1, url: 1, listeners: 1, programme: 1, host: 1, time: 1, artwork: 1 }
/** DL Plus marks which part of the text is the artist and which the title. */
export function dls(template: string, f: Partial<Fields>) {
  const text = [...fill(template, f)].slice(0, 128).join(''), tags: { type: number; start: number; length: number }[] = []
  for (const [type, v] of [[4, f.artist], [1, f.title], [33, f.programme]] as const) { const i = v ? text.indexOf(v) : -1; if (i >= 0) tags.push({ type, start: [...text.slice(0, i)].length, length: [...v!].length }) }
  return { text, tags: tags.slice(0, 4), toggle: false, running: true }
}
export const playerUrl = (st: Row) => `${env.publicUrl}/player/${st.slug}`
